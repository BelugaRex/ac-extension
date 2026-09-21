// AC-UST 长期稳定性巡检规则引擎（纯函数：无 chrome.* / DOM / fetch / 文件依赖）。
//
// 定位：`tools/stability-watch.mjs` 的判定内核。巡检工具负责「采样」（CDP 读
// storage + alarms，或离线快照文件），本引擎负责「判定」：把一份快照换算成结构
// 化 findings（error/warn/info/unknown），供 CLI 落盘、汇总与发布判据使用。
//
// 三大核心功能的巡检口径（作者 2026-09-20 需求：循环模式 / 智能模式 / 限时运行
// 要能自动记录长期稳定性，bug 修不完就不能推给用户）：
//   - 循环模式（pwm）：`schedule.mode` 字段是死字段（只写过 'pwm'），真判别源是
//     `smartMode.enabled === false && schedule.enabled`。巡检 ac-pwm 闹钟结构、
//     nextTriggerAt 新鲜度、页面定时器保险丝与计划的一致性（0.9.52 过期快照家族）、
//     重试闹钟孤儿、几何合法性。
//   - 智能模式（smart）：ac-smart 闹钟、smartNextTriggerAt、保险丝（smartState
//     语义 = **下一动作**，与 pwmState 同构）、smart 占空比合法性（30/0 连转、
//     30/30 哨兵、其余 on+off=30）、灵敏度 0~10、天气预取闹钟与失败事件。
//   - 限时运行（active-hours）：白名单配置合法性（非法 = 安全暂停 = 自动化静默
//     死亡）、边界闹钟 ac-active-boundary 存在性、时段外不得残留未来自动化闹钟
//     （用户安全特性，闹钟在时段外点火就是违令）。
//   - 平台（platform）：SW 崩溃循环、零闹钟结构（0.8.15 病历类）、双驱动闹钟并存、
//     看门狗/badge-tick 存活、闹钟-计划去同步、诊断事件增量与突发率。
//
// 三条设计纪律：
//   1) 证据缺失 ≠ 失败：快照没有 alarms（离线取证看不到活动闹钟）时，闹钟类检查
//      产出 unknown 而不是 error——不许让「看不到」冒充「坏了」。跨设备没有本地
//      可比对真相时一律放行，与 background.js 0.9.52 新鲜度闸门同一哲学。
//   2) 瞬态不得定罪：结构类 warn 标 sticky=true，同一 code 在上一份快照已出现时
//      升级为 error（escalateSticky）。45s 确认轮询、分钟级看门狗自愈都允许单份
//      快照处于 warn，连续出现才是病。
//   3) 采集失败与插件故障分开记录：本引擎只消费快照；CDP 连不上之类由 CLI 记为
//      collector-error，不进入插件健康度分母。

export const KNOWN_ALARMS = Object.freeze([
  'ac-pwm',
  'ac-smart',
  'ac-watchdog',
  'ac-badge-tick',
  'ac-page-timer-retry',
  'ac-active-boundary',
  'ac-smart-weather'
]);
const TRANSIENT_ALARM_PREFIX = 'ac-close-tab-';

// 判定常量（与 background.js 同口径的取值的理由写在各自注释里）。
const MINUTE = 60_000;                            // 毫秒/分钟：智能半点槽位算术用
const ALARM_TRIGGER_SYNC_TOLERANCE_MS = 90_000;   // 与 pageTimerProof 新鲜 grace 同值：秒级 slack + HH:MM 精度
const TRIGGER_OVERDUE_MS = 5 * 60_000;            // 看门狗 5min 粒度：超过它还没修就是病
const PAGE_TIMER_STALE_GRACE_MS = 5 * 60_000;     // 保险丝目标过期宽限（刚跨相位/刚点火都允许）
const RETRY_ORPHAN_GRACE_MS = 5 * 60_000;         // 重试闹钟超时未执行的宽限
const STEP_IN_FLIGHT_GRACE_MS = 6 * 60_000;       // 步骤在飞宽限：闹钟已触发、步骤执行中（无闹钟属正常），实测页面交互链可达 ~4min（2026-09-21 11:10:08 触发 → 11:14:12 提交）
const WARN_BURST_PER_HOUR = 6;                    // 同一 warn 码每小时超过此次数算突发
// 按设计自身节奏产生的 warn 码下限：统一阈值对这些码是误报。page-timer-adopt-stale
// 由 ac-watchdog（period=5min）每 5 分钟做一次新鲜度检查，设计频率即 12 次/h；且按已有
// 结论（UST 页面 picker 只在挂载时取一次，永不刷新）长寿标签页的读回**必然**为空、
// 必然拒绝采纳——即「持续突发」是设计态而非病态（现场 w2–w6 连续误报）。
const WARN_BURST_FLOOR_PER_HOUR = Object.freeze({
  'page-timer-adopt-stale': 12
});
const MIN_BURST_WINDOW_MS = 60_000;               // 防两份快照贴太近时比率爆炸
const SMART_SENTINEL_ON = 30;                     // 30/30 哨兵（语义 = 本轮不运行）
const SMART_SENTINEL_OFF = 30;
const SMART_CYCLE_MINUTES = 30;                   // = smart-mode.js SMART_MODE.CYCLE_MINUTES
const SENSITIVITY_MIN = 0;
const SENSITIVITY_MAX = 10;

const STICKY_CODES = new Set([
  'automation-alarm-missing',
  'automation-trigger-overdue',
  'pwm-fuse-missing',
  'pwm-fuse-expired',
  'pwm-proof-missing',
  'pwm-on-prearm-failed',
  'smart-fuse-missing',
  'smart-fuse-expired',
  'smart-duty-invalid',
  'boundary-alarm-missing',
  'smart-weather-alarm-missing',
  'watchdog-missing'
]);

// ---- 快照归一化 ----
// 接受三种形状，全部归一为同一快照：
//   A. CDP 直采：{ at, schedule, diagnosticLog, alarms, wallClockMinutes, meta }
//   B. LevelDB 取证导出：{ 'ac_schedule': {...}, 'ac_diagnostic_log': [...] }
//   C. 简写：{ schedule, diagnosticLog, alarms }
// alarms 为 null/缺失 = 无活动闹钟证据（离线路径常态），闹钟类检查转 unknown。
export function normalizeSnapshot(raw, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = raw && typeof raw === 'object' ? raw : {};

  let schedule = null;
  if (source.schedule && typeof source.schedule === 'object') schedule = source.schedule;
  else if (source.ac_schedule && typeof source.ac_schedule === 'object') schedule = source.ac_schedule;
  else if (!source.diagnosticLog && !source.ac_diagnostic_log
      && (typeof source.enabled === 'boolean' || source.smartMode || source.pwmState)) {
    // 裸 schedule 形状（CLI --source file 也会先包一层，这里是双保险）：
    // 顶层直接就是 ac_schedule 的字段。用特征键识别，避免把包装形状误判。
    schedule = source;
  }

  let diagnosticLog = null;
  const rawLog = source.diagnosticLog ?? source.ac_diagnostic_log;
  if (Array.isArray(rawLog)) diagnosticLog = rawLog;

  let alarms = null;
  const rawAlarms = source.alarms;
  if (Array.isArray(rawAlarms)) {
    alarms = rawAlarms
      .filter(alarm => alarm && typeof alarm === 'object' && typeof alarm.name === 'string')
      .map(alarm => ({
        name: alarm.name,
        scheduledTime: Number(alarm.scheduledTime) || 0,
        periodInMinutes: Number.isFinite(Number(alarm.periodInMinutes)) ? Number(alarm.periodInMinutes) : null
      }));
  } else if (rawAlarms === null) {
    alarms = null;
  }

  const at = Number.isFinite(source.at) && source.at > 0
    ? Number(source.at)
    : (Number.isFinite(opts.at) && opts.at > 0 ? Number(opts.at) : now);

  // 闹钟表与白名单都按**浏览器本地时间**解释。CDP 探针在 SW 上下文里取
  // wallClockMinutes；离线快照没有该字段时退回工具机本地时间（同一台机的常规
  // 场景；跨机取证必须显式带 wallClockMinutes，否则时段判断按工具机时区算）。
  let wallClockMinutes = null;
  if (Number.isInteger(source.wallClockMinutes)
      && source.wallClockMinutes >= 0 && source.wallClockMinutes <= 1439) {
    wallClockMinutes = source.wallClockMinutes;
  } else {
    const local = new Date(at);
    wallClockMinutes = local.getHours() * 60 + local.getMinutes();
  }

  return {
    at,
    schedule,
    diagnosticLog,
    alarms,
    wallClockMinutes,
    meta: source.meta && typeof source.meta === 'object' ? source.meta : {}
  };
}

// 与 background.js::parseHHMM / isWithinActiveHours 同口径（非法配置 = 安全暂停）。
export function parseHHMM(value) {
  if (typeof value !== 'string') return -1;
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return -1;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return -1;
  return hour * 60 + minute;
}

export function isWithinActiveMinutes(activeHours, minutes) {
  if (!activeHours || !activeHours.enabled) return true;   // 未启用 = 永远在时段内
  const start = parseHHMM(activeHours.start);
  const end = parseHHMM(activeHours.end);
  if (start < 0 || end < 0 || start >= end) return false;  // 非法配置安全暂停
  return minutes >= start && minutes < end;
}

// 功能活跃度：三个核心功能各自是否在本份快照中「在岗」。
// pwm / smart 互斥（smartMode.enabled 是唯一驱动判别源）；active-hours 是两者
// 共用的白名单开关，独立在岗。
export function computeActivity(snapshot) {
  const schedule = snapshot.schedule;
  const smartEnabled = !!schedule?.smartMode?.enabled;
  const activeHoursEnabled = !!schedule?.activeHours?.enabled;
  return {
    pwm: !!schedule?.enabled && !smartEnabled,
    smart: !!schedule?.enabled && smartEnabled,
    activeHours: activeHoursEnabled,
    enabled: !!schedule?.enabled,
    insideWindow: isWithinActiveMinutes(schedule?.activeHours, snapshot.wallClockMinutes)
  };
}

function finding(severity, feature, code, detail, extra = {}) {
  return {
    severity,
    feature,
    code,
    detail,
    kind: STICKY_CODES.has(code) ? 'state' : 'event',
    ...extra
  };
}

// 把上一份快照出现过的 state 类 finding codes 收集成集合，供升级判定。
function previousStateCodes(previous) {
  if (!previous || !Array.isArray(previous.findings)) return new Set();
  return new Set(
    previous.findings
      .filter(item => item && item.severity === 'warn' && item.kind !== 'event' && typeof item.code === 'string')
      .map(item => item.code)
  );
}

// sticky 升级：上一份快照同码 warn 仍在 → error。只升 state 类，事件类（诊断码
// 计数等）按突发率单独判定，不因「错误还在犯」重复升级。
function escalateSticky(findings, previous) {
  const previousCodes = previousStateCodes(previous);
  return findings.map(item => {
    if (item.severity !== 'warn' || item.kind !== 'state') return item;
    if (!previousCodes.has(item.code)) return item;
    return {
      ...item,
      severity: 'error',
      escalated: true,
      detail: `${item.detail}（上一份快照同码仍在，连续出现 → 升级为 error）`
    };
  });
}

function activeAlarm(snapshot, name) {
  if (!Array.isArray(snapshot.alarms)) return undefined;
  return snapshot.alarms.find(alarm => alarm.name === name);
}

function automationAlarmName(snapshot) {
  return snapshot.schedule?.smartMode?.enabled ? 'ac-smart' : 'ac-pwm';
}

function activeTriggerAt(snapshot) {
  const schedule = snapshot.schedule;
  if (!schedule) return 0;
  return Number(schedule.smartMode?.enabled ? schedule.smartNextTriggerAt : schedule.nextTriggerAt) || 0;
}

// ---- 主判定 ----
// previous：上一份「sample」记录的落盘内容（{ at, findings, snapshot }）或 null。
export function evaluateSample(rawSnapshot, previous = null, options = {}) {
  const snapshot = normalizeSnapshot(rawSnapshot, options);
  const now = Number.isFinite(options.now) ? options.now : snapshot.at;
  const activity = computeActivity(snapshot);
  const findings = [];
  const schedule = snapshot.schedule;
  const warnBurstPerHour = Number.isFinite(options.warnBurstPerHour)
    ? options.warnBurstPerHour
    : WARN_BURST_PER_HOUR;

  // ---- 证据面 ----
  if (!schedule) {
    const hasAlarmEvidence = Array.isArray(snapshot.alarms) && snapshot.alarms.length > 0;
    if (hasAlarmEvidence) {
      findings.push(finding('error', 'platform', 'schedule-lost',
        'storage 无 ac_schedule 但存在活动闹钟：计划真相源丢失，闹钟在驱动作业'));
    } else {
      findings.push(finding('info', 'platform', 'not-initialized',
        'storage 无 ac_schedule 且无活动闹钟：扩展未初始化或从未启用（新装/重置态）'));
    }
    return { snapshot, activity, findings, diagnostics: { baseline: true, newErrors: [], newWarns: [] } };
  }
  if (!Array.isArray(snapshot.alarms)) {
    findings.push(finding('info', 'platform', 'alarm-evidence-missing',
      '快照无活动闹钟证据（离线取证路径常态）：闹钟结构类检查降级为 unknown'));
  }

  // ---- 平台：SW 崩溃循环 / 初始化失败 ----
  const diagDelta = computeDiagnosticDelta(snapshot, previous, now, warnBurstPerHour);
  findings.push(...diagDelta.findings);

  // ---- 平台：看门狗与 badge-tick 存活 ----
  // activeHours 时段外，边界关断路径（background.js teardown）会按设计 clear
  // ac-watchdog/ac-badge-tick（0.9.x 起过夜静默只有 boundary/weather 两个闹钟），
  // 此时缺失是预期态而非结构缺陷；仅时段内缺失才构成告警。
  if (Array.isArray(snapshot.alarms)) {
    if (activity.insideWindow) {
      if (!activeAlarm(snapshot, 'ac-watchdog')) {
        findings.push(finding('error', 'platform', 'watchdog-missing',
          'ac-watchdog 缺失：看门狗是 0.9.34+ 零闹钟自愈的唯一通道，缺失即结构缺陷'));
      }
      if (!activeAlarm(snapshot, 'ac-badge-tick')) {
        findings.push(finding('warn', 'platform', 'badge-tick-missing',
          'ac-badge-tick 缺失：徽标循环每分钟自建，持续缺失说明 SW 主循环已停'));
      }
    }
    // 未知 ac-* 闹钟：命名泄漏（漏 clear 的临时闹钟）的早期信号。
    for (const alarm of snapshot.alarms) {
      if (KNOWN_ALARMS.includes(alarm.name)) continue;
      if (alarm.name.startsWith(TRANSIENT_ALARM_PREFIX)) continue;
      if (!alarm.name.startsWith('ac-')) continue;
      findings.push(finding('info', 'platform', 'unexpected-alarm',
        `未登记的 ac-* 闹钟：${alarm.name}`));
    }
  }

  // ---- 平台：自动化闹钟结构（0.8.15 零闹钟病历类）----
  const driverAlarm = automationAlarmName(snapshot);
  const otherAlarm = driverAlarm === 'ac-pwm' ? 'ac-smart' : 'ac-pwm';
  const triggerAt = activeTriggerAt(snapshot);
  const liveDriver = activeAlarm(snapshot, driverAlarm);
  const liveOther = activeAlarm(snapshot, otherAlarm);

  if (activity.enabled && Array.isArray(snapshot.alarms)) {
    if (liveDriver && liveOther) {
      findings.push(finding('error', 'platform', 'dual-automation-alarms',
        `${driverAlarm} 与 ${otherAlarm} 同时存在：自动化驱动互斥，双闹钟会争夺同一台空调`));
    }
    if (!liveDriver && liveOther) {
      findings.push(finding('error', 'platform', 'wrong-driver-alarm',
        `smartMode.enabled=${!!schedule.smartMode?.enabled} 但活动驱动闹钟是 ${otherAlarm}（期望 ${driverAlarm}）`));
    }
    if (!liveDriver && !liveOther) {
      if (activity.insideWindow) {
        if (triggerAt > 0 && triggerAt <= now) {
          const overdueMs = now - triggerAt;
          if (overdueMs <= STEP_IN_FLIGHT_GRACE_MS) {
            findings.push(finding('warn', 'platform', 'automation-alarm-missing',
              `已启用、时段内、触发时刻过去 ${Math.round(overdueMs / 1000)}s 且 ${driverAlarm} 缺失：`
              + '多为步骤在飞（闹钟已触发、执行中——实测页面交互链可达 ~4min）或创建竞态；'
              + '超过在飞宽限仍无闹钟才是结构死'));
          } else {
            findings.push(finding('error', 'platform', 'zero-alarm-structure',
              `已启用且无任何驱动闹钟，触发时刻已过去 ${Math.round(overdueMs / 1000)}s：`
              + '没有闹钟会来点火（0.8.15 病历类：计划在但结构死）'));
          }
        } else if (triggerAt > now) {
          findings.push(finding('warn', 'platform', 'automation-alarm-missing',
            `已启用、时段内、触发时刻在未来 ${Math.round((triggerAt - now) / 1000)}s，但 ${driverAlarm} 缺失：`
            + '可能为分相位步骤执行中（45s 确认轮询链），也可能闹钟创建失败'));
        } else {
          findings.push(finding('warn', 'platform', 'automation-alarm-missing',
            `已启用、时段内，但无驱动闹钟且触发时刻为 0：计划尚未建立（若为刚启用则为创建窗口，连续出现即病）`));
        }
      } else {
        findings.push(finding('info', 'platform', 'outside-window-paused',
          '已启用但当前在运行时段外：按设计暂停（无驱动闹钟为预期态）'));
      }
    }

    // 闹钟-计划去同步：活闹钟时刻与计划触发时刻偏差超过容差。
    if (liveDriver && triggerAt > 0) {
      const drift = Math.abs(liveDriver.scheduledTime - triggerAt);
      if (drift > ALARM_TRIGGER_SYNC_TOLERANCE_MS) {
        findings.push(finding('warn', 'platform', 'alarm-trigger-desync',
          `${driverAlarm} scheduledTime 与计划触发时刻偏差 ${Math.round(drift / 1000)}s > ${ALARM_TRIGGER_SYNC_TOLERANCE_MS / 1000}s：`
          + 'storage 计划与活闹钟不是同一份真相'));
      }
    }
  }

  // ---- 平台：触发时刻过期（模式相关）----
  if (activity.enabled && triggerAt > 0 && triggerAt + TRIGGER_OVERDUE_MS < now) {
    const overdueSeconds = Math.round((now - triggerAt) / 1000);
    if (activity.insideWindow) {
      findings.push(finding('warn', 'platform', 'automation-trigger-overdue',
        `${driverAlarm === 'ac-smart' ? 'smartNextTriggerAt' : 'nextTriggerAt'} 已过期 ${overdueSeconds}s：`
        + '看门狗应已在 5min 内自愈，未自愈即病'));
    } else {
      findings.push(finding('info', 'platform', 'trigger-overdue-outside-window',
        `触发时刻已过期 ${overdueSeconds}s 但当前在时段外：按设计暂停（时钟停在跨界时刻）`));
    }
  }

  // ---- 限时运行（active-hours）----
  if (activity.activeHours) {
    const ah = schedule.activeHours;
    const start = parseHHMM(ah.start);
    const end = parseHHMM(ah.end);
    if (start < 0 || end < 0 || start >= end) {
      findings.push(finding('error', 'active-hours', 'active-hours-config-invalid',
        `activeHours 配置非法（start=${ah.start}, end=${ah.end}）：isWithinActiveHours 安全返回 false，`
        + '自动化将永远暂停且用户无感——必须让用户看出「限时运行把自己锁死了」'));
    }
    if (activity.enabled && Array.isArray(snapshot.alarms)) {
      if (!activeAlarm(snapshot, 'ac-active-boundary')) {
        findings.push(finding('warn', 'active-hours', 'boundary-alarm-missing',
          'ac-active-boundary 缺失：进出运行时界的暂停/恢复将不按时发生'));
      }
      // 时段外残留未来驱动闹钟 = 违令（用户安全特性）。刚跨边界时关机链可能还在
      // 跑（数秒级），用 60s 容差区分「执行中」与「真的没清」。
      if (!activity.insideWindow) {
        const outsideAlarms = [driverAlarm, otherAlarm]
          .map(name => activeAlarm(snapshot, name))
          .filter(Boolean);
        for (const alarm of outsideAlarms) {
          if (alarm.scheduledTime > now + 60_000 || alarm.scheduledTime <= now - 60_000) {
            findings.push(finding('error', 'active-hours', 'outside-window-but-armed',
              `运行时段外仍存在驱动闹钟 ${alarm.name}（scheduledTime=${new Date(alarm.scheduledTime).toISOString()}）：`
              + '限时运行是用户安全特性，时段外点火即违令'));
          } else {
            findings.push(finding('warn', 'active-hours', 'outside-window-alarm-draining',
              `运行时段外驱动闹钟 ${alarm.name} 正在收敛（scheduledTime 距今 ≤60s）：`
              + '若跨边界后持续出现即为关机链卡死'));
          }
        }
      }
    }
  }

  // ---- 循环模式（pwm）----
  if (activity.pwm) {
    const onMinutes = Number(schedule.onMinutes);
    const offMinutes = Number(schedule.offMinutes);
    if (!Number.isFinite(onMinutes) || onMinutes <= 0
        || !Number.isFinite(offMinutes) || offMinutes <= 0) {
      findings.push(finding('error', 'pwm', 'pwm-geometry-invalid',
        `on/off 时长非法（on=${schedule.onMinutes}, off=${schedule.offMinutes}）：`
        + 'computeExpectedTriggerFromPageTimer 对非正时长整体返回 null，对齐链宁可不动作'));
    }

    // pwmState 语义 = 下一动作；'off' = AC 正开，页面定时器就是关机保险丝。
    if (schedule.pwmState === 'off') {
      const hasTimer = schedule.pageTimerMinutes !== null
        && schedule.pageTimerMinutes !== undefined
        && Number(schedule.pageTimerMinutes) > 0;
      const targetAt = Number(schedule.pageTimerTargetAt) || 0;
      // 证明缺失分两种形态（2026-09-21 10:07 现场实证）：布防报错（pageTimerError
      // 非空，含停机边界 hold 的「补设 1 分钟」文本）= 保险丝真没确认，AC 有跑飞
      // 风险；布防成功但证明没落盘 = armPowerOffTimerEnsuringOn 恒定 deferVerification、
      // 成功返回不带证明，PWM 调用方 resolvePageTimerArmHold 未写回
      // schedule.pageTimerMinutes/TargetAt（smart 路径 runSmartStep 有写回，PWM 漏了）
      // ——保险丝实数在页且按时兑现，但停机边界误判「证明缺失」走 hold 多一次往返、
      // 病历 ❌、跨设备新鲜度闸门缺本地真相。修复随下版（mid-soak 冻结产品代码）。
      const armFailed = String(schedule.pageTimerError || '').length > 0;
      if (!hasTimer && armFailed) {
        findings.push(finding('warn', 'pwm', 'pwm-fuse-missing',
          'pwmState=off（AC 正开）且布防未确认（pageTimerError 非空）：保险丝缺失，AC 不会自动关闭'));
      } else if (!hasTimer) {
        findings.push(finding('warn', 'pwm', 'pwm-proof-missing',
          'pwmState=off（ON 相位已提交）但 storage 无页面定时器证明：PWM 布防成功路径未写回 proof'
          + '（恒 deferVerification + resolvePageTimerArmHold 漏写，smart 路径有写回）——保险丝实数在页'
          + '且按时兑现，但停机边界误判证明缺失走 hold 往返、病历与跨设备新鲜度缺本地真相'));
      } else if (targetAt > 0 && targetAt + PAGE_TIMER_STALE_GRACE_MS < now) {
        findings.push(finding('warn', 'pwm', 'pwm-fuse-expired',
          `页面定时器目标 ${new Date(targetAt).toISOString()} 已过期 ${Math.round((now - targetAt) / 60000)}min：`
          + '长寿页 picker 是挂载时一次性快照（0.9.52 家族），保险丝按陈旧快照计'));
      } else if (targetAt > 0 && Math.abs(targetAt - triggerAt) > ALARM_TRIGGER_SYNC_TOLERANCE_MS) {
        findings.push(finding('warn', 'pwm', 'pwm-fuse-desync',
          `页面定时器目标与 nextTriggerAt 偏差 ${Math.round(Math.abs(targetAt - triggerAt) / 1000)}s：`
          + '保险丝与计划不是同一个关机边界'));
      }
    }

    // 重试闹钟孤儿：pwmRetryScheduledAt 过去超过宽限而没有活的 page-timer-retry。
    const retryAt = Number(schedule.pwmRetryScheduledAt) || 0;
    if (retryAt > 0 && retryAt + RETRY_ORPHAN_GRACE_MS < now) {
      const retryAlarm = activeAlarm(snapshot, 'ac-page-timer-retry');
      if (Array.isArray(snapshot.alarms) && !retryAlarm) {
        findings.push(finding('warn', 'pwm', 'pwm-retry-orphan',
          `pwmRetryScheduledAt=${new Date(retryAt).toISOString()} 已过去但 ac-page-timer-retry 不存活：`
            + '手动关机重试丢失'));
      }
    }
  }

  // ---- 智能模式（smart）----
  if (activity.smart) {
    const sensitivity = Number(schedule.smartMode?.sensitivity);
    if (!Number.isInteger(sensitivity)
        || sensitivity < SENSITIVITY_MIN || sensitivity > SENSITIVITY_MAX) {
      findings.push(finding('error', 'smart', 'smart-sensitivity-invalid',
        `灵敏度档位非法（${schedule.smartMode?.sensitivity}）：合法区间 ${SENSITIVITY_MIN}~${SENSITIVITY_MAX}`));
    }

    const onMinutes = Number(schedule.onMinutes);
    const offMinutes = Number(schedule.offMinutes);
    const sentinel = onMinutes === SMART_SENTINEL_ON && offMinutes === SMART_SENTINEL_OFF;
    if (!sentinel) {
      const sumOk = onMinutes + offMinutes === SMART_CYCLE_MINUTES;
      const rangeOk = onMinutes >= 0 && onMinutes <= SMART_CYCLE_MINUTES
        && offMinutes >= 0 && offMinutes <= SMART_CYCLE_MINUTES;
      if (!sumOk || !rangeOk) {
        findings.push(finding('warn', 'smart', 'smart-duty-invalid',
          `智能占空比非法（on=${schedule.onMinutes}, off=${schedule.offMinutes}）：`
          + `合法形态为 on+off=${SMART_CYCLE_MINUTES}（0≤on≤25）或 30/30 哨兵`));
      }
    }

    if (schedule.smartState === 'off') {
      // smartState='off' = AC 正开，页面定时器必须是有效保险丝。
      const hasTimer = schedule.pageTimerMinutes !== null
        && schedule.pageTimerMinutes !== undefined
        && Number(schedule.pageTimerMinutes) > 0;
      const targetAt = Number(schedule.pageTimerTargetAt) || 0;
      if (!hasTimer) {
        findings.push(finding('warn', 'smart', 'smart-fuse-missing',
          'smartState=off（AC 正开）但无保险丝：ON 窗口不会自动收尾'));
      } else if (targetAt > 0 && targetAt + PAGE_TIMER_STALE_GRACE_MS < now) {
        findings.push(finding('warn', 'smart', 'smart-fuse-expired',
          `ON 窗口保险丝 ${new Date(targetAt).toISOString()} 已过期 ${Math.round((now - targetAt) / 60000)}min：`
          + '看门狗应补保险丝（smart-on-fuse-healed），未补即病'));
      }
    }

    // 0.9.53 漏节点检测：正在等开机（smartState='on'）而驱动触发锚在更晚边界，
    // 且当前半点槽位的补开锚点仍有跑道——「开机半点被静默顺延」的指纹
    // （2026-09-20 soak 15:30 现场家族；产品侧看门狗 healSmartMissedOnNode 同源，
    // 台架这层是纵深防御：产品自愈失效时由修复阶梯接管）。
    if (schedule.smartState === 'on'
        && onMinutes > 0 && onMinutes < SMART_CYCLE_MINUTES
        && !(Number(schedule.smartRetryScheduledAt) > 0)) {
      const pendingTriggerAt = Number(schedule.smartNextTriggerAt) || 0;
      const plannedOnAt = Number(schedule.smartPlannedOnAt) || 0;
      const fuseTargetAt = Number(schedule.pageTimerTargetAt) || 0;
      if (pendingTriggerAt > now && plannedOnAt === 0 && fuseTargetAt === 0) {
        const slotDate = new Date(now);
        const slotOffsetMs = (slotDate.getMinutes() % 30) * MINUTE
          + slotDate.getSeconds() * 1000 + slotDate.getMilliseconds();
        const slotStartAt = now - slotOffsetMs;
        const cycleMs = SMART_CYCLE_MINUTES * MINUTE;
        if (pendingTriggerAt >= slotStartAt + cycleMs) {
          const anchorAt = Math.max(
            slotStartAt + (SMART_CYCLE_MINUTES - onMinutes) * MINUTE,
            now + 60000
          );
          if (anchorAt < slotStartAt + cycleMs) {
            findings.push(finding('error', 'smart', 'smart-on-missed-node',
              `半点 ${new Date(slotStartAt).toLocaleTimeString()} 的开机节点被跳过`
              + `（下一触发 ${new Date(pendingTriggerAt).toLocaleTimeString()}、`
              + `补开锚点仍有跑道）：无保险丝、无补开在飞、无重试在排，`
              + '属静默顺延——重布 ac-smart 到该边界即可走迟到补开'));
          }
        }
      }
    }

    if (Array.isArray(snapshot.alarms) && !activeAlarm(snapshot, 'ac-smart-weather')) {
      findings.push(finding('warn', 'smart', 'smart-weather-alarm-missing',
        'ac-smart-weather 缺失：天气预取停滞，体感估计将随 EWMA 超龄出局'));
    }

    const equivalent = schedule.smartEquivalentOn;
    if (equivalent && typeof equivalent === 'object' && equivalent.value !== undefined) {
      const value = Number(equivalent.value);
      if (!Number.isFinite(value) || value < 0 || value > SMART_CYCLE_MINUTES) {
        findings.push(finding('warn', 'smart', 'smart-equivalent-on-invalid',
          `smartEquivalentOn.value=${equivalent.value} 越界（合法 0~${SMART_CYCLE_MINUTES}）`));
      }
    }
  }

  return {
    snapshot,
    activity,
    findings: escalateSticky(findings, previous),
    diagnostics: diagDelta
  };
}

// ---- 诊断事件增量 ----
// ac_diagnostic_log 上限 50 条、环形淘汰。增量按时间戳 > previous.at 计；
// 首份快照只做基线（把现存条目当历史，不计数），避免新窗口开局即一片红。
function computeDiagnosticDelta(snapshot, previous, now, warnBurstPerHour) {
  const log = Array.isArray(snapshot.diagnosticLog) ? snapshot.diagnosticLog : [];
  const previousAt = previous && Number.isFinite(previous.at) ? Number(previous.at) : null;
  const fresh = previousAt === null
    ? []
    : log.filter(entry => entry && Number(entry.timestamp) > previousAt);

  const newErrors = fresh
    .filter(entry => entry.level === 'error')
    .map(entry => ({ timestamp: entry.timestamp, source: entry.source, message: entry.message }));
  const warnCounts = new Map();
  for (const entry of fresh) {
    if (entry.level !== 'warn') continue;
    warnCounts.set(entry.source, (warnCounts.get(entry.source) || 0) + 1);
  }

  const findings = [];
  if (previousAt !== null && newErrors.length > 0) {
    const summary = newErrors
      .map(entry => `${entry.source}×1`)
      .join('、');
    const codes = [...new Set(newErrors.map(entry => entry.source))].join('、');
    findings.push(finding('error', 'platform', 'diagnostic-error',
      `窗口内新增 error 级诊断 ${newErrors.length} 条（${summary}）：codes=${codes}`));
  }
  // pwm 开机步预布防失败：保险丝写不进就绝不点开机（安全口径），本轮 on 槽位流失到
  // 下一边界。smart 侧有等价 smart-on-missed-node（error，状态指纹确证自愈失败）；
  // pwm 侧只有诊断痕迹，按「瞬态不得定罪」先 warn，连续出现由 escalateSticky 升级。
  const prearmFailures = fresh.filter(entry => entry.source === 'pwm-prearm-failed');
  if (prearmFailures.length > 0) {
    const latest = new Date(Math.max(...prearmFailures.map(entry => Number(entry.timestamp) || 0))).toISOString();
    findings.push(finding('warn', 'pwm', 'pwm-on-prearm-failed',
      `循环模式开机步预布防失败 ${prearmFailures.length} 次（最近 ${latest}）：保险丝未确认故未点开机，`
      + 'on 槽位顺延下一边界——单次按设计自愈，连续出现即开机链病'));
  }
  if (previousAt !== null) {
    const elapsedMs = Math.max(now - previousAt, MIN_BURST_WINDOW_MS);
    const elapsedHours = elapsedMs / 3600000;
    for (const [source, count] of warnCounts) {
      const rate = count / elapsedHours;
      const threshold = Math.max(
        warnBurstPerHour,
        WARN_BURST_FLOOR_PER_HOUR[source] || 0
      );
      if (rate > threshold) {
        findings.push(finding('warn', 'platform', `diagnostic-warn-burst:${source}`,
          `warn 码 ${source} 窗口内 ${count} 次（${rate.toFixed(1)} 次/h > ${threshold}）：`
          + '偶发按设计消化，持续突发即病'));
      }
    }
  }
  if (previousAt === null && log.length > 0) {
    findings.push(finding('info', 'platform', 'diagnostic-baseline',
      `首份快照：现存诊断 ${log.length} 条计为历史基线，不计数`));
  }
  return { findings, baseline: previousAt === null, newErrors, newWarns: [...warnCounts.entries()].map(([source, count]) => ({ source, count })) };
}

// ---- 记录汇总（report 子命令与测试共用）----
// records：落盘行数组。sample 行 = { kind:'sample', at, snapshot, activity, findings, diagnostics }；
// collector 行 = { kind:'collector-error', at, error }（采集失败，不进插件分母）。
export function summarizeRecords(records, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
    ? options.windowMs
    : 24 * 3600000;
  const from = now - windowMs;

  const valid = records.filter(record => record && typeof record === 'object');
  const inWindow = valid.filter(record => Number(record.at) >= from);
  const samples = inWindow.filter(record => record.kind === 'sample');
  const collectorErrors = inWindow.filter(record => record.kind === 'collector-error');
  const repairs = inWindow.filter(record => record.kind === 'repair');

  const featureInit = () => ({ active: 0, error: 0, warn: 0, clean: 0 });
  const features = { pwm: featureInit(), smart: featureInit(), 'active-hours': featureInit(), platform: featureInit() };
  const incidents = new Map();
  const byVersion = new Map();
  let latest = null;

  for (const record of samples) {
    if (!latest || record.at >= latest.at) latest = record;
    const activity = record.activity || {};
    const recordFindings = Array.isArray(record.findings) ? record.findings : [];
    const version = record.snapshot?.meta?.extensionVersion || 'unknown';
    byVersion.set(version, (byVersion.get(version) || 0) + 1);
    for (const [name, stats] of Object.entries(features)) {
      const active = name === 'platform' ? true : !!activity[name];
      if (!active) continue;
      stats.active += 1;
      const relevant = recordFindings.filter(item => item && item.feature === name);
      const hasError = relevant.some(item => item.severity === 'error');
      const hasWarn = relevant.some(item => item.severity === 'warn');
      if (hasError) stats.error += 1;
      else if (hasWarn) stats.warn += 1;
      else stats.clean += 1;
    }
    for (const item of recordFindings) {
      if (item.severity !== 'error' && item.severity !== 'warn') continue;
      const key = item.code;
      const current = incidents.get(key) || {
        code: key,
        severity: item.severity,
        feature: item.feature,
        count: 0,
        firstAt: record.at,
        lastAt: record.at,
        samples: new Set()
      };
      current.count += 1;
      current.lastAt = Math.max(current.lastAt, record.at);
      current.firstAt = Math.min(current.firstAt, record.at);
      current.severity = current.severity === 'error' || item.severity === 'error' ? 'error' : 'warn';
      current.samples.add(record.at);
      incidents.set(key, current);
    }
  }

  const incidentList = [...incidents.values()]
    .map(item => ({ ...item, samples: item.samples.size }))
    .sort((a, b) => (b.severity === 'error' ? 1 : 0) - (a.severity === 'error' ? 1 : 0)
      || b.count - a.count || a.firstAt - b.firstAt);

  return {
    window: { from, to: now, windowMs },
    totals: {
      samples: samples.length,
      collectorErrors: collectorErrors.length,
      successRate: inWindow.length === 0 ? null : samples.length / inWindow.length,
      firstAt: samples.length > 0 ? Math.min(...samples.map(record => record.at)) : null,
      lastAt: samples.length > 0 ? Math.max(...samples.map(record => record.at)) : null
    },
    byVersion: [...byVersion.entries()].map(([version, count]) => ({ version, count })),
    features,
    incidents: incidentList,
    latest,
    collectorErrorList: collectorErrors.map(record => ({ at: record.at, error: record.error })),
    repairs: {
      total: repairs.length,
      ok: repairs.filter(record => record.outcome === 'ok').length,
      failed: repairs.filter(record => record.outcome === 'failed').length,
      escalated: repairs.filter(record => record.action === 'escalate').length,
      byRung: repairs.reduce((acc, record) => {
        if (record.action !== 'repair') return acc;
        acc[record.rung || 'unknown'] = (acc[record.rung || 'unknown'] || 0) + 1;
        return acc;
      }, {})
    }
  };
}

// 发布判据（纯函数）：把汇总换算成「能不能推给用户」。
// 三档结论：pass / fail / inconclusive（证据不足不算过，也不算不过）。
export function assessRelease(summary, options = {}) {
  const minSamples = Number.isFinite(options.minSamples) ? options.minSamples : 12;
  const minSuccessRate = Number.isFinite(options.minSuccessRate) ? options.minSuccessRate : 0.8;
  const staleHours = Number.isFinite(options.staleHours) ? options.staleHours : 2;
  const reasons = [];

  if (summary.totals.samples === 0) {
    return { verdict: 'inconclusive', reasons: ['窗口内没有任何采样记录'] };
  }
  if (summary.totals.successRate !== null && summary.totals.successRate < minSuccessRate) {
    reasons.push(`采样成功率 ${(summary.totals.successRate * 100).toFixed(0)}% < ${minSuccessRate * 100}%：证据链不完整`);
  }
  if (summary.totals.samples < minSamples) {
    reasons.push(`样本数 ${summary.totals.samples} < ${minSamples}：窗口太短，看不出长期稳定性`);
  }
  if (summary.totals.lastAt !== null) {
    const staleHoursActual = (summary.window.to - summary.totals.lastAt) / 3600000;
    if (staleHoursActual > staleHours) {
      reasons.push(`最新采样距现在 ${staleHoursActual.toFixed(1)}h：巡检已停，不能代表当前状态`);
    }
  }

  const errorIncidents = summary.incidents.filter(item => item.severity === 'error');
  const persistentErrors = errorIncidents.filter(item => item.samples >= 2);
  if (errorIncidents.length > 0) {
    reasons.push(`error 级事件 ${errorIncidents.length} 类（${errorIncidents.map(item => item.code).join('、')}）`);
  }
  if (persistentErrors.length > 0) {
    reasons.push(`其中持续出现（≥2 次采样）的错误 ${persistentErrors.length} 类，属于修不完的那类 bug`);
  }

  const latestErrors = Array.isArray(summary.latest?.findings)
    ? summary.latest.findings.filter(item => item.severity === 'error')
    : [];
  if (latestErrors.length > 0) {
    reasons.push(`最新一份快照仍有 ${latestErrors.length} 条 error（${latestErrors.map(item => item.code).join('、')}）`);
  }

  if (reasons.length === 0) {
    return { verdict: 'pass', reasons: [] };
  }
  const hardFail = errorIncidents.length > 0 || latestErrors.length > 0;
  return { verdict: hardFail ? 'fail' : 'inconclusive', reasons };
}
