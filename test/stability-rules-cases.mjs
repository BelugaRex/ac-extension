// 长期稳定性巡检规则引擎夹具（tools/stability-rules.mjs + tools/cdp-min.mjs 帧层）。
// 判定口径对应作者 2026-09-20 需求：循环模式 / 智能模式 / 限时运行三个核心功能的
// 长期稳定性要能被自动记录，bug 修不完不能推给用户。
//
// 夹具分六组：
//   S  帧层（cdp-min 纯编解码：客户端掩码帧、服务端分片/延续帧/ping）
//   N  快照归一化（CDP 直采 / LevelDB 导出 / 简写三形状）
//   P  平台结构（零闹钟、双驱动、去同步、看门狗、sticky 升级）
//   C  循环模式（保险丝缺失/过期/去同步、重试孤儿、几何非法）
//   I  智能模式（灵敏度、占空比形态、保险丝、天气闹钟、等效 on）
//   H  限时运行（配置非法、时段外残留闹钟、边界闹钟、暂停态）
//   R  汇总与发布判据（report 口径、三档结论）

import {
  evaluateSample,
  normalizeSnapshot,
  summarizeRecords,
  assessRelease,
  parseHHMM,
  isWithinActiveMinutes,
  computeActivity,
  KNOWN_ALARMS
} from '../tools/stability-rules.mjs';
import { encodeClientTextFrame, decodeServerFrames } from '../tools/cdp-min.mjs';

const HOUR = 3600000;
const MINUTE = 60000;

// 固定本地时间轴：2026-09-20 12:00（active-hours 窗口 08:00-20:00 内）。
const now = new Date(2026, 8, 20, 12, 0, 0, 0).getTime();
const at = (hour, minute = 0) => new Date(2026, 8, 20, hour, minute, 0, 0).getTime();
const minutesOf = (hour, minute = 0) => hour * 60 + minute;

function baseSchedule(overrides = {}) {
  return {
    enabled: true,
    mode: 'pwm',
    onMinutes: 20,
    offMinutes: 40,
    pwmState: 'on',
    nextTriggerAt: at(12, 20),
    smartState: 'on',
    smartNextTriggerAt: 0,
    smartPlannedOnAt: 0,
    smartOnBoundaryAt: 0,
    pageTimerMinutes: null,
    pageTimerTargetAt: 0,
    pageTimerRetryAt: 0,
    pageTimerRetryMinutes: 0,
    pageTimerRetryShutdownRevision: 0,
    smartRetryKind: '',
    smartRetryBoundaryAt: 0,
    smartRetryScheduledAt: 0,
    pwmRetryKind: '',
    pwmRetryBoundaryAt: 0,
    pwmRetryScheduledAt: 0,
    activeHours: { enabled: false, start: '08:00', end: '20:00' },
    smartMode: { enabled: false, sensitivity: 5 },
    smartEquivalentOn: null,
    ...overrides
  };
}

function baseAlarms(overrides = []) {
  const list = [
    { name: 'ac-pwm', scheduledTime: at(12, 20), periodInMinutes: null },
    { name: 'ac-watchdog', scheduledTime: at(12, 5), periodInMinutes: 5 },
    { name: 'ac-badge-tick', scheduledTime: at(12, 1), periodInMinutes: null }
  ];
  return [...list, ...overrides];
}

function snapshot(overrides = {}) {
  return normalizeSnapshot({
    at: now,
    wallClockMinutes: minutesOf(12, 0),
    schedule: baseSchedule(overrides.schedule || {}),
    alarms: overrides.alarms === undefined ? baseAlarms(overrides.alarmExtras || []) : overrides.alarms,
    diagnosticLog: overrides.diagnosticLog || [],
    meta: overrides.meta || { extensionVersion: '0.9.52' }
  }, { now });
}

function evaluate(raw, previous = null, options = {}) {
  return evaluateSample(raw, previous, { now, ...options });
}

function codesOf(result, severity) {
  return result.findings
    .filter(item => !severity || item.severity === severity)
    .map(item => item.code);
}

function hasCode(result, code, severity) {
  return result.findings.some(item => item.code === code
    && (!severity || item.severity === severity));
}

export function runStabilityRulesCases(assertPass) {
  // ---- S: 帧层 ----
  {
    const text = JSON.stringify({ id: 1, method: 'Runtime.evaluate' });
    const frame = encodeClientTextFrame(text);
    assertPass(frame[0] === 0x81, 'S1: 客户端文本帧 FIN+opcode=1');
    assertPass((frame[1] & 0x80) !== 0, 'S1: 客户端帧置掩码位（RFC 6455 强制）');
    const { frames, rest } = decodeServerFrames(frame);
    assertPass(rest.length === 0 && frames.length === 1, 'S1: 帧完整解析无残余');

    // 服务端帧分两段送达：第一段只有帧头 + 部分载荷。
    const body = Buffer.from('{"id":1}', 'utf8');
    const serverFrame = Buffer.concat([Buffer.from([0x81, body.length]), body]);
    const half = Math.floor(serverFrame.length / 2);
    const first = decodeServerFrames(serverFrame.subarray(0, half));
    assertPass(first.frames.length === 0 && first.rest.length === half, 'S2: 半帧不解析，残余留存');
    const second = decodeServerFrames(Buffer.concat([first.rest, serverFrame.subarray(half)]));
    assertPass(second.frames.length === 1 && JSON.parse(second.frames[0].payload.toString()).id === 1,
      'S2: 拼接后完整解出');

    // 延续帧（opcode 0）合并进同一条消息。
    const frag1 = Buffer.concat([Buffer.from([0x01, 3]), Buffer.from('{"a', 'utf8')]);
    const frag2 = Buffer.concat([Buffer.from([0x80, 4]), Buffer.from('":1}', 'utf8')]);
    const merged = decodeServerFrames(Buffer.concat([frag1, frag2]));
    assertPass(merged.frames.length === 1
      && JSON.parse(merged.frames[0].payload.toString()).a === 1, 'S3: 延续帧合并');

    // ping 帧单独上抛，不吞消息。
    const ping = Buffer.concat([Buffer.from([0x89, 0]), Buffer.alloc(0)]);
    const pingResult = decodeServerFrames(Buffer.concat([serverFrame, ping]));
    assertPass(pingResult.frames.filter(f => f.opcode === 0x9).length === 1
      && pingResult.frames.filter(f => f.opcode === 0x1).length === 1, 'S4: ping 与文本帧共存');
  }

  // ---- N: 快照归一化 ----
  {
    const cdp = normalizeSnapshot({ at: now, schedule: { enabled: true }, alarms: [], wallClockMinutes: 720 }, { now });
    assertPass(cdp.schedule?.enabled === true && Array.isArray(cdp.alarms), 'N1: CDP 形状归一');
    const leveldb = normalizeSnapshot({ ac_schedule: { enabled: false }, ac_diagnostic_log: [{ timestamp: now, level: 'error', source: 'init', message: 'x' }] }, { now });
    assertPass(leveldb.schedule?.enabled === false && leveldb.diagnosticLog?.length === 1, 'N2: LevelDB 导出形状归一');
    assertPass(leveldb.alarms === null, 'N2: LevelDB 导出无 alarms 证据（null）');
    const bare = normalizeSnapshot({ enabled: true, onMinutes: 20 }, { now });
    assertPass(bare.schedule?.enabled === true, 'N3: 裸 schedule 形状归一');
    const explicit = normalizeSnapshot({ at: now, wallClockMinutes: minutesOf(21, 0), schedule: {} }, { now });
    assertPass(explicit.wallClockMinutes === minutesOf(21, 0), 'N4: wallClockMinutes 显式优先');
  }

  // ---- 解析与活跃度 ----
  {
    assertPass(parseHHMM('08:00') === 480 && parseHHMM('23:59') === 1439, 'P0: parseHHMM 合法值');
    assertPass(parseHHMM('25:00') === -1 && parseHHMM('8:5') === -1, 'P0: parseHHMM 拒非法');
    assertPass(isWithinActiveMinutes({ enabled: true, start: '08:00', end: '20:00' }, minutesOf(12)) === true
      && isWithinActiveMinutes({ enabled: true, start: '08:00', end: '20:00' }, minutesOf(21)) === false, 'P0: 时段判断');
    assertPass(isWithinActiveMinutes({ enabled: false }, minutesOf(3)) === true, 'P0: 未启用 = 永远在时段内');
    const activity = computeActivity(snapshot());
    assertPass(activity.pwm && !activity.smart && !activity.activeHours && activity.insideWindow,
      'P0: pwm 在岗判别（smartMode.enabled=false）');
    const smartActivity = computeActivity(snapshot({ schedule: baseSchedule({ smartMode: { enabled: true, sensitivity: 5 }, smartNextTriggerAt: at(12, 30) }) }));
    assertPass(smartActivity.smart && !smartActivity.pwm, 'P0: smart 在岗判别');
    assertPass(KNOWN_ALARMS.includes('ac-pwm') && KNOWN_ALARMS.includes('ac-active-boundary'), 'P0: 已登记闹钟表');
  }

  // ---- P: 平台结构 ----
  {
    const clean = evaluate(snapshot());
    assertPass(clean.findings.length === 0, `P1: 健康 PWM 快照零 finding（实际 ${codesOf(clean).join(',')}）`);

    const zeroAlarm = evaluate(snapshot({
      alarms: [],
      schedule: baseSchedule({ nextTriggerAt: at(11, 30) })   // 触发时刻已过去 30min
    }));
    assertPass(hasCode(zeroAlarm, 'zero-alarm-structure', 'error'), 'P2: 已启用+无闹钟+触发已过去 → error（0.8.15 病历类）');

    const inFlight = evaluate(snapshot({
      alarms: [{ name: 'ac-watchdog', scheduledTime: at(12, 5), periodInMinutes: 5 }, { name: 'ac-badge-tick', scheduledTime: at(12, 1) }],
      schedule: baseSchedule({ nextTriggerAt: at(11, 57) })   // 过去 3min：步骤在飞窗内（实测链 ~4min）
    }));
    assertPass(hasCode(inFlight, 'automation-alarm-missing', 'warn') && !hasCode(inFlight, 'zero-alarm-structure'),
      'P2: 触发过去 ≤6min 且无闹钟 → warn（步骤在飞：11:10 触发→11:14 提交实证，不判结构死）');

    const futureMissing = evaluate(snapshot({
      alarms: [{ name: 'ac-watchdog', scheduledTime: at(12, 5), periodInMinutes: 5 }, { name: 'ac-badge-tick', scheduledTime: at(12, 1) }]
    }));
    assertPass(hasCode(futureMissing, 'automation-alarm-missing', 'warn'), 'P3: 触发在未来且闹钟缺失 → warn');
    const escalated = evaluate(snapshot({
      alarms: [{ name: 'ac-watchdog', scheduledTime: at(12, 5), periodInMinutes: 5 }, { name: 'ac-badge-tick', scheduledTime: at(12, 1) }]
    }), { at: now - 5 * MINUTE, findings: [{ code: 'automation-alarm-missing', severity: 'warn', kind: 'state' }] });
    assertPass(hasCode(escalated, 'automation-alarm-missing', 'error'), 'P3: sticky 连续出现 → 升级 error');

    const dual = evaluate(snapshot({ alarmExtras: [{ name: 'ac-smart', scheduledTime: at(12, 40) }] }));
    assertPass(hasCode(dual, 'dual-automation-alarms', 'error'), 'P4: ac-pwm+ac-smart 并存 → error');

    const wrongDriver = evaluate(snapshot({
      schedule: baseSchedule({ smartMode: { enabled: true, sensitivity: 5 }, smartNextTriggerAt: at(12, 30) }),
      alarms: baseAlarms()   // 只有 ac-pwm，没有 ac-smart
    }));
    assertPass(hasCode(wrongDriver, 'wrong-driver-alarm', 'error'), 'P5: smart 启用但活动驱动是 ac-pwm → error');

    const noWatchdog = evaluate(snapshot({
      alarms: [{ name: 'ac-pwm', scheduledTime: at(12, 20) }, { name: 'ac-badge-tick', scheduledTime: at(12, 1) }]
    }));
    assertPass(hasCode(noWatchdog, 'watchdog-missing', 'error'), 'P6: 看门狗缺失 → error');

    const desync = evaluate(snapshot({
      alarms: [
        { name: 'ac-pwm', scheduledTime: at(12, 25), periodInMinutes: null },   // 与 nextTriggerAt 12:20 差 5min
        { name: 'ac-watchdog', scheduledTime: at(12, 5), periodInMinutes: 5 },
        { name: 'ac-badge-tick', scheduledTime: at(12, 1) }
      ]
    }));
    assertPass(hasCode(desync, 'alarm-trigger-desync', 'warn'), 'P7: 活闹钟与计划触发偏差 > 90s → warn');

    const fresh = evaluate(normalizeSnapshot({ at: now, schedule: null, alarms: [], wallClockMinutes: minutesOf(12) }, { now }));
    assertPass(hasCode(fresh, 'not-initialized', 'info'), 'P8: 无计划无闹钟 → info（新装态不定罪');

    const lost = evaluate(normalizeSnapshot({ at: now, schedule: null, alarms: [{ name: 'ac-watchdog', scheduledTime: now, periodInMinutes: 5 }], wallClockMinutes: minutesOf(12) }, { now }));
    assertPass(hasCode(lost, 'schedule-lost', 'error'), 'P8: 无计划但有闹钟 → error（真相源丢失）');

    const unknownAlarm = evaluate(snapshot({ alarmExtras: [{ name: 'ac-close-tab-123', scheduledTime: now + 60000 }, { name: 'ac-mystery', scheduledTime: now + 60000 }] }));
    assertPass(hasCode(unknownAlarm, 'unexpected-alarm', 'info') && !codesOf(unknownAlarm).includes('unexpected-alarm:ac-close-tab-123'),
      'P9: 未登记 ac-* 闹钟 → info；ac-close-tab-* 前缀豁免');

    const degraded = evaluate(normalizeSnapshot({ at: now, schedule: baseSchedule(), alarms: null, wallClockMinutes: minutesOf(12) }, { now }));
    assertPass(hasCode(degraded, 'alarm-evidence-missing', 'info')
      && !degraded.findings.some(item => item.code === 'watchdog-missing'),
      'P10: alarms 证据缺失 → 闹钟类检查降级 info，不误报 error');
  }

  // ---- C: 循环模式 ----
  {
    const proofMissing = evaluate(snapshot({ schedule: baseSchedule({ pwmState: 'off', pageTimerMinutes: null, pageTimerTargetAt: 0 }) }));
    assertPass(hasCode(proofMissing, 'pwm-proof-missing', 'warn'),
      'C1: PWM ON 相位提交后证明未落盘 → pwm-proof-missing warn（2026-09-21 实证：deferVerification + PWM 调用方漏写回；保险丝实数在页）');

    const fuseMissing = evaluate(snapshot({ schedule: baseSchedule({ pwmState: 'off', pageTimerMinutes: null, pageTimerTargetAt: 0, pageTimerError: '原页面关机定时器缺失，已补设 1 分钟定时器；本轮不推进且不点击开关' }) }));
    assertPass(hasCode(fuseMissing, 'pwm-fuse-missing', 'warn'), 'C1: 布防报错（pageTimerError 非空）→ pwm-fuse-missing warn（保险丝真缺）');

    const fuseExpired = evaluate(snapshot({
      schedule: baseSchedule({ pwmState: 'off', pageTimerMinutes: 30, pageTimerTargetAt: at(11, 0) })   // 1 小时前
    }));
    assertPass(hasCode(fuseExpired, 'pwm-fuse-expired', 'warn'), 'C2: 保险丝目标过期 > 5min → warn（0.9.52 陈旧快照家族）');
    const fusePersisted = evaluate(snapshot({
      schedule: baseSchedule({ pwmState: 'off', pageTimerMinutes: 30, pageTimerTargetAt: at(11, 0) })
    }), { at: now - 5 * MINUTE, findings: [{ code: 'pwm-fuse-expired', severity: 'warn', kind: 'state' }] });
    assertPass(hasCode(fusePersisted, 'pwm-fuse-expired', 'error'), 'C2: 保险丝过期连续出现 → error');

    const fuseDesync = evaluate(snapshot({
      schedule: baseSchedule({ pwmState: 'off', pageTimerMinutes: 30, pageTimerTargetAt: at(12, 50) })   // nextTriggerAt=12:20
    }));
    assertPass(hasCode(fuseDesync, 'pwm-fuse-desync', 'warn'), 'C3: 保险丝与 nextTriggerAt 偏差 > 90s → warn');

    const geometry = evaluate(snapshot({ schedule: baseSchedule({ onMinutes: 0, offMinutes: 0 }) }));
    assertPass(hasCode(geometry, 'pwm-geometry-invalid', 'error'), 'C4: on/off 非正 → error');

    const retryOrphan = evaluate(snapshot({
      schedule: baseSchedule({ pwmRetryScheduledAt: at(11, 0) }),   // 1 小时前
      alarms: baseAlarms()                                            // 无 ac-page-timer-retry
    }));
    assertPass(hasCode(retryOrphan, 'pwm-retry-orphan', 'warn'), 'C5: 重试时间过去但重试闹钟不存活 → warn');
  }

  // ---- I: 智能模式 ----
  {
    const smartBase = {
      smartMode: { enabled: true, sensitivity: 5 },
      onMinutes: 23,
      offMinutes: 7,
      // 健康几何：ON 窗口锚在槽内 B+(30−on)=12:07（2026-09-20 漏节点规则引入后钉死：
      // 「等开机而触发锚在下一半点」= 节点被顺延的病理指纹，不再是合法健康态）。
      smartNextTriggerAt: at(12, 7),
      smartState: 'on',
      pwmState: 'on'
    };
    const healthy = evaluate(normalizeSnapshot({
      at: now,
      wallClockMinutes: minutesOf(12),
      schedule: baseSchedule(smartBase),
      alarms: [
        { name: 'ac-smart', scheduledTime: at(12, 7), periodInMinutes: null },
        { name: 'ac-smart-weather', scheduledTime: at(12, 25), periodInMinutes: null },
        { name: 'ac-watchdog', scheduledTime: at(12, 5), periodInMinutes: 5 },
        { name: 'ac-badge-tick', scheduledTime: at(12, 1) }
      ]
    }, { now }));
    assertPass(healthy.findings.length === 0, `I1: 健康智能快照零 finding（实际 ${codesOf(healthy).join(',')}）`);

    const badSensitivity = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, smartMode: { enabled: true, sensitivity: 15 } }) }));
    assertPass(hasCode(badSensitivity, 'smart-sensitivity-invalid', 'error'), 'I2: 灵敏度越界 → error');

    const sentinelOk = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, onMinutes: 30, offMinutes: 30 }) }));
    assertPass(!hasCode(sentinelOk, 'smart-duty-invalid'), 'I3: 30/30 哨兵合法');
    const runThroughOk = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, onMinutes: 30, offMinutes: 0 }) }));
    assertPass(!hasCode(runThroughOk, 'smart-duty-invalid'), 'I3: 30/0 连转合法');
    const badDuty = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, onMinutes: 60, offMinutes: 60 }) }));
    assertPass(hasCode(badDuty, 'smart-duty-invalid', 'warn'), 'I3: 60/60 越界 → warn');

    const smartFuseMissing = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, smartState: 'off', pageTimerMinutes: null, pageTimerTargetAt: 0 }) }));
    assertPass(hasCode(smartFuseMissing, 'smart-fuse-missing', 'warn'), 'I4: smartState=off（AC 正开）无保险丝 → warn');

    const smartFuseExpired = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, smartState: 'off', pageTimerMinutes: 10, pageTimerTargetAt: at(11, 30) }) }));
    assertPass(hasCode(smartFuseExpired, 'smart-fuse-expired', 'warn'), 'I5: ON 窗口保险丝过期 → warn');

    const noWeatherAlarm = evaluate(snapshot({ schedule: baseSchedule(smartBase) }));
    assertPass(hasCode(noWeatherAlarm, 'smart-weather-alarm-missing', 'warn'), 'I6: ac-smart-weather 缺失 → warn');

    const badEquivalent = evaluate(snapshot({ schedule: baseSchedule({ ...smartBase, smartEquivalentOn: { value: 45, updatedAtMs: now, samples: 3 } }) }));
    assertPass(hasCode(badEquivalent, 'smart-equivalent-on-invalid', 'warn'), 'I7: 等效 on 越界 → warn');

    // I8：开机半点被静默顺延（2026-09-20 soak 15:30 现场家族）——等开机（smartState='on'）
    //     + 无保险丝（AC 关）+ 无补开在飞 + 无重试 + 驱动锚在下一半点 → error；
    //     周期内正常顺延（T 在槽内）、补开锚点无跑道、整周期关（on=0）、重试在飞都不报。
    const missedNodeBase = {
      ...smartBase,
      onMinutes: 25,
      offMinutes: 5,
      smartState: 'on',
      smartNextTriggerAt: at(13, 0),
      smartPlannedOnAt: 0,
      pageTimerTargetAt: 0,
      smartRetryScheduledAt: 0
    };
    const missedNodeAlarms = [
      { name: 'ac-smart', scheduledTime: at(13, 0), periodInMinutes: null },
      { name: 'ac-smart-weather', scheduledTime: at(12, 55), periodInMinutes: null },
      { name: 'ac-watchdog', scheduledTime: at(12, 50), periodInMinutes: 5 },
      { name: 'ac-badge-tick', scheduledTime: at(12, 51) }
    ];
    const slotMissed = evaluate(normalizeSnapshot({
      at: at(12, 51),
      wallClockMinutes: minutesOf(12, 51),
      schedule: baseSchedule(missedNodeBase),
      alarms: missedNodeAlarms
    }, { now: at(12, 51) }), null, { now: at(12, 51) });
    assertPass(hasCode(slotMissed, 'smart-on-missed-node', 'error'),
      'I8: 12:51 仍在等开机但触发锚在 13:00（下一半点）→ error smart-on-missed-node（15:30 现场指纹）');

    const inSlotDefer = evaluate(normalizeSnapshot({
      at: at(12, 33),
      wallClockMinutes: minutesOf(12, 33),
      schedule: baseSchedule({ ...missedNodeBase, smartNextTriggerAt: at(12, 35) }),
      alarms: [
        { name: 'ac-smart', scheduledTime: at(12, 35), periodInMinutes: null },
        { name: 'ac-smart-weather', scheduledTime: at(12, 25), periodInMinutes: null },
        { name: 'ac-watchdog', scheduledTime: at(12, 30), periodInMinutes: 5 },
        { name: 'ac-badge-tick', scheduledTime: at(12, 33) }
      ]
    }, { now: at(12, 33) }), null, { now: at(12, 33) });
    assertPass(!hasCode(inSlotDefer, 'smart-on-missed-node'),
      'I8: 触发锚在本槽内（12:35 开机）→ 不报');

    const runwayExhausted = evaluate(normalizeSnapshot({
      at: at(12, 59),
      wallClockMinutes: minutesOf(12, 59),
      schedule: baseSchedule(missedNodeBase),
      alarms: missedNodeAlarms
    }, { now: at(12, 59) }), null, { now: at(12, 59) });
    assertPass(!hasCode(runwayExhausted, 'smart-on-missed-node'),
      'I8: 补开锚点已无跑道（12:59 才发现）→ 不报（顺延下一半点本就正确）');

    const wholeCycleOff = evaluate(normalizeSnapshot({
      at: at(12, 51),
      wallClockMinutes: minutesOf(12, 51),
      schedule: baseSchedule({ ...missedNodeBase, onMinutes: 0, offMinutes: 30 }),
      alarms: missedNodeAlarms
    }, { now: at(12, 51) }), null, { now: at(12, 51) });
    assertPass(!hasCode(wholeCycleOff, 'smart-on-missed-node'),
      'I8: on=0 整周期关是合法决策 → 不报');

    const retryInFlight = evaluate(normalizeSnapshot({
      at: at(12, 51),
      wallClockMinutes: minutesOf(12, 51),
      schedule: baseSchedule({ ...missedNodeBase, smartRetryScheduledAt: at(12, 55) }),
      alarms: missedNodeAlarms
    }, { now: at(12, 51) }), null, { now: at(12, 51) });
    assertPass(!hasCode(retryInFlight, 'smart-on-missed-node'),
      'I8: 重试闹钟在排 = 已有链路接管 → 不报');
  }

  // ---- H: 限时运行 ----
  {
    const ahWindow = { enabled: true, start: '08:00', end: '20:00' };
    const badConfig = evaluate(normalizeSnapshot({
      at: now, wallClockMinutes: minutesOf(12),
      schedule: baseSchedule({ activeHours: { enabled: true, start: '20:00', end: '08:00' } }
      ),
      alarms: []
    }, { now }));
    assertPass(hasCode(badConfig, 'active-hours-config-invalid', 'error'), 'H1: 白名单 start≥end → error（安全暂停锁死）');

    const outsideArmed = evaluate(normalizeSnapshot({
      at: now, wallClockMinutes: minutesOf(21),
      schedule: baseSchedule({ activeHours: ahWindow, nextTriggerAt: at(21, 10) }),
      alarms: [
        { name: 'ac-pwm', scheduledTime: at(21, 10), periodInMinutes: null },
        { name: 'ac-watchdog', scheduledTime: at(21, 5), periodInMinutes: 5 },
        { name: 'ac-badge-tick', scheduledTime: at(21, 1) }
      ]
    }, { now }));
    assertPass(hasCode(outsideArmed, 'outside-window-but-armed', 'error'), 'H2: 时段外残留驱动闹钟 → error（安全违令）');

    const outsidePaused = evaluate(normalizeSnapshot({
      at: now, wallClockMinutes: minutesOf(21),
      schedule: baseSchedule({ activeHours: ahWindow }),
      alarms: [
        { name: 'ac-watchdog', scheduledTime: at(21, 5), periodInMinutes: 5 },
        { name: 'ac-badge-tick', scheduledTime: at(21, 1) }
      ]
    }, { now }));
    assertPass(hasCode(outsidePaused, 'outside-window-paused', 'info')
      && !outsidePaused.findings.some(item => item.severity === 'error'),
      'H3: 时段外暂停态 → info，不得误报 error');

    const outsideTeardown = evaluate(normalizeSnapshot({
      at: now, wallClockMinutes: minutesOf(23),
      schedule: baseSchedule({
        activeHours: { enabled: true, start: '08:00', end: '23:00' },
        pwmState: 'off',
        nextTriggerAt: 0,
        pageTimerTargetAt: 0,
        smartNextTriggerAt: 0,
        smartClockPlannedAt: 0
      }),
      alarms: [
        { name: 'ac-active-boundary', scheduledTime: at(8, 0), periodInMinutes: null },
        { name: 'ac-smart-weather', scheduledTime: at(23, 25), periodInMinutes: null }
      ]
    }, { now }));
    assertPass(
      !hasCode(outsideTeardown, 'watchdog-missing')
      && !hasCode(outsideTeardown, 'badge-tick-missing')
      && hasCode(outsideTeardown, 'outside-window-paused', 'info'),
      'H3b: 时段外关断拆除 watchdog/badge-tick → 预期态，不报 error/warn'
    );

    const boundaryMissing = evaluate(snapshot({
      schedule: baseSchedule({ activeHours: ahWindow }),
      alarms: baseAlarms()   // 无 ac-active-boundary
    }));
    assertPass(hasCode(boundaryMissing, 'boundary-alarm-missing', 'warn'), 'H4: 边界闹钟缺失 → warn');

    const outsideDraining = evaluate(normalizeSnapshot({
      at: now, wallClockMinutes: minutesOf(21),
      schedule: baseSchedule({ activeHours: ahWindow }),
      alarms: [
        { name: 'ac-pwm', scheduledTime: now + 30_000, periodInMinutes: null },
        { name: 'ac-watchdog', scheduledTime: at(21, 5), periodInMinutes: 5 },
        { name: 'ac-badge-tick', scheduledTime: at(21, 1) }
      ]
    }, { now }));
    assertPass(hasCode(outsideDraining, 'outside-window-alarm-draining', 'warn')
      && !hasCode(outsideDraining, 'outside-window-but-armed'),
      'H5: 时段外闹钟 30s 内将点火 → warn（收敛中，不立即定罪）');
  }

  // ---- D: 诊断增量 ----
  {
    const withHistory = {
      at: now,
      wallClockMinutes: minutesOf(12),
      schedule: baseSchedule(),
      alarms: baseAlarms(),
      diagnosticLog: [
        { timestamp: now - 10 * MINUTE, level: 'error', source: 'init', message: '历史错误' },
        { timestamp: now - 30 * MINUTE, level: 'warn', source: 'toggle-state-first', message: 'w1' }
      ]
    };
    const baseline = evaluate(withHistory);
    assertPass(hasCode(baseline, 'diagnostic-baseline', 'info')
      && !hasCode(baseline, 'diagnostic-error'),
      'D1: 首份快照现存诊断计为基线，不报 error');

    const withNew = {
      ...withHistory,
      diagnosticLog: [
        ...withHistory.diagnosticLog,
        { timestamp: now - 4 * MINUTE, level: 'error', source: 'smart-step', message: '本轮失败' }
      ]
    };
    const delta = evaluate(withNew, { at: now - 5 * MINUTE, findings: [] });
    assertPass(hasCode(delta, 'diagnostic-error', 'error'), 'D2: 窗口内新增 error 级诊断 → error');

    const burst = evaluate({
      ...withHistory,
      diagnosticLog: [
        ...withHistory.diagnosticLog,
        ...Array.from({ length: 8 }, (_, i) => ({ timestamp: now - i * MINUTE, level: 'warn', source: 'toggle-state-first', message: `w${i}` }))
      ]
    }, { at: now - 40 * MINUTE, findings: [] });
    assertPass(hasCode(burst, 'diagnostic-warn-burst:toggle-state-first', 'warn'), 'D3: 同码 warn 突发 > 6 次/h → warn');

    const quietDelta = evaluate(withHistory, { at: now - 5 * MINUTE, findings: [] });
    assertPass(!quietDelta.findings.some(item => item.code === 'diagnostic-error'), 'D4: 窗口内无新增诊断 → 静默');

    const prearm = evaluate({
      ...withHistory,
      diagnosticLog: [
        ...withHistory.diagnosticLog,
        { timestamp: now - 4 * MINUTE, level: 'warn', source: 'pwm-prearm-failed', message: '输入框未接受时间 12:15' }
      ]
    }, { at: now - 5 * MINUTE, findings: [] });
    assertPass(hasCode(prearm, 'pwm-on-prearm-failed', 'warn'), 'D5: pwm 开机步 prearm 失败入窗 → warn（on 槽位顺延）');

    // D6/D6A: 按设计自身节奏产生的 warn 码（page-timer-adopt-stale 由 period=5min 的
    // ac-watchdog 驱动 = 12 次/h）不得被统一 6/h 阈值误报突发；超过其设计下限才报。
    const staleDesignRate = evaluate({
      ...withHistory,
      diagnosticLog: [
        ...withHistory.diagnosticLog,
        ...Array.from({ length: 8 }, (_, i) => ({
          timestamp: now - i * 5 * MINUTE, level: 'warn', source: 'page-timer-adopt-stale', message: `s${i}`
        }))
      ]
    }, { at: now - 40 * MINUTE, findings: [] });
    assertPass(!hasCode(staleDesignRate, 'diagnostic-warn-burst:page-timer-adopt-stale', 'warn'),
      'D6: 设计内频率的 warn 码（page-timer-adopt-stale = 12 次/h）不被 6/h 统一阈值误报突发');

    const staleOverRate = evaluate({
      ...withHistory,
      diagnosticLog: [
        ...withHistory.diagnosticLog,
        ...Array.from({ length: 20 }, (_, i) => ({
          timestamp: now - i * 2 * MINUTE, level: 'warn', source: 'page-timer-adopt-stale', message: `s${i}`
        }))
      ]
    }, { at: now - 40 * MINUTE, findings: [] });
    assertPass(hasCode(staleOverRate, 'diagnostic-warn-burst:page-timer-adopt-stale', 'warn'),
      'D6A: 超过设计下限（30 次/h > 12）仍报突发，下限不是免报金牌');

    const prearmPersisted = evaluate({
      ...withHistory,
      diagnosticLog: [
        ...withHistory.diagnosticLog,
        { timestamp: now - 4 * MINUTE, level: 'warn', source: 'pwm-prearm-failed', message: 'again' }
      ]
    }, { at: now - 5 * MINUTE, findings: [{ code: 'pwm-on-prearm-failed', severity: 'warn', kind: 'state' }] });
    assertPass(hasCode(prearmPersisted, 'pwm-on-prearm-failed', 'error'), 'D5: prearm 失败连续出现 → error（开机链病）');
  }

  // ---- R: 汇总与发布判据 ----
  {
    const sampleRecord = (ts, findings, activity) => ({
      kind: 'sample', at: ts, activity: activity || { pwm: true, smart: false, activeHours: false },
      findings,
      snapshot: { meta: { extensionVersion: '0.9.52' } }
    });
    const records = [
      { kind: 'collector-error', at: now - 30 * MINUTE, source: 'cdp', error: '浏览器关了' },
      ...Array.from({ length: 10 }, (_, i) => sampleRecord(now - (50 - i * 5) * MINUTE, [])),
      sampleRecord(now - 30 * MINUTE, [{ code: 'watchdog-missing', severity: 'error', feature: 'platform', kind: 'state' }]),
      sampleRecord(now - 20 * MINUTE, [{ code: 'watchdog-missing', severity: 'error', feature: 'platform', kind: 'state' }]),
      sampleRecord(now - 10 * MINUTE, [{ code: 'pwm-fuse-expired', severity: 'warn', feature: 'pwm', kind: 'state' }])
    ];
    const summary = summarizeRecords(records, { now, windowMs: 60 * MINUTE });
    assertPass(summary.totals.samples === 13 && summary.totals.collectorErrors === 1, 'R1: 汇总计数（采集失败单列）');
    assertPass(summary.incidents.find(item => item.code === 'watchdog-missing')?.samples === 2, 'R1: 事件按码聚合采样数');
    assertPass(summary.features.pwm.error === 0 && summary.features.pwm.warn === 1, 'R1: pwm 功能健康度');
    assertPass(summary.byVersion.length === 1 && summary.byVersion[0].version === '0.9.52', 'R1: 版本分布');

    const failing = assessRelease(summary, { minSamples: 12 });
    assertPass(failing.verdict === 'fail' && failing.reasons.some(r => r.includes('watchdog-missing')), 'R2: 有 error → fail');

    const cleanRecords = Array.from({ length: 20 }, (_, i) => sampleRecord(now - (60 - i * 3) * MINUTE, []));
    const clean = assessRelease(summarizeRecords(cleanRecords, { now, windowMs: 90 * MINUTE }), { minSamples: 12 });
    assertPass(clean.verdict === 'pass', 'R3: 全绿窗口 → pass');

    const sparse = assessRelease(summarizeRecords(records.slice(0, 1), { now, windowMs: 60 * MINUTE }), { minSamples: 12 });
    assertPass(sparse.verdict === 'inconclusive', 'R4: 无采样 → inconclusive（不算过）');

    const thin = assessRelease(summarizeRecords([sampleRecord(now - 30 * MINUTE, [])], { now, windowMs: 60 * MINUTE }), { minSamples: 12 });
    assertPass(thin.verdict === 'inconclusive' && thin.reasons.some(r => r.includes('样本数')), 'R4: 样本不足 → inconclusive');
  }
}
