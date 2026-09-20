// soak 台架自动监管夹具（tools/soak-repair.mjs 纯引擎 + summarizeRecords repair 统计）。
// 覆盖四组：
//   S  连击语义（streak 起点：修复/采集失败不打断，不含码样本重置）
//   R  修复决策（宽限/阶梯/冷却/熔断/优先级/采集断流特例/升级）
//   A  告警决策（error 馻发即喊、去重、warn 不喊、修复/升级随动作喊）
//   Z  report 汇总的 repair 台账
//   M  智能体侧 MCP 闭环（tick 的执行手册与待回写决策配对）
// 执行胶水（CDP 四级修复 / MCP tick 片段）与告警分发（soak-alert.mjs）属 IO 面，
// 不在本夹具内；M 组只铉决策与执行手册的结构契约。

import { decideRepair, decideAlert, renderAlertText, streakStartForCode, COLLECTOR_CODE, REPAIR_RUNGS } from '../tools/soak-repair.mjs';
import { summarizeRecords } from '../tools/stability-rules.mjs';
import { REPAIR_MCP_PLAYBOOK, pendingDecisionFrom } from '../tools/longrun-mcp.mjs';

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const now = new Date(2026, 8, 20, 12, 0, 0, 0).getTime();

const finding = (code, severity = 'error') => ({ code, severity, feature: 'platform', detail: `detail:${code}` });
const sampleAt = (at, codes) => ({
  kind: 'sample',
  at,
  findings: codes.map(([code, severity]) => finding(code, severity)),
  snapshot: {}
});
const repairAt = (at, code, rung, outcome = 'failed', action = 'repair') =>
  ({ kind: 'repair', at, code, rung, outcome, action });
const collectorAt = at => ({ kind: 'collector-error', at, source: 'cdp', error: '连不上' });

export function runSoakRepairCases(assertPass) {
  // ---- S 连击语义 ----
  {
    const records = [
      sampleAt(now - 50 * MINUTE, []),
      sampleAt(now - 40 * MINUTE, [['watchdog-missing', 'error']]),   // 连击起点
      repairAt(now - 30 * MINUTE, 'watchdog-missing', 'sw-wake'),
      collectorAt(now - 20 * MINUTE),                                 // 采集失败不打断
      sampleAt(now - 10 * MINUTE, [['watchdog-missing', 'error']])
    ];
    assertPass(streakStartForCode(records, 'watchdog-missing') === now - 40 * MINUTE,
      'S1: 连击跨修复与采集失败延续');
    const recordsHealed = [
      sampleAt(now - 40 * MINUTE, [['watchdog-missing', 'error']]),
      sampleAt(now - 20 * MINUTE, []),                                // 已自愈：重置
      sampleAt(now - 10 * MINUTE, [['watchdog-missing', 'error']])
    ];
    assertPass(streakStartForCode(recordsHealed, 'watchdog-missing') === now - 10 * MINUTE,
      'S2: 自愈后连击重置（宽限期重新起算）');
    const collectorStreak = [sampleAt(now - 30 * MINUTE, []), collectorAt(now - 20 * MINUTE), collectorAt(now - 5 * MINUTE)];
    assertPass(streakStartForCode(collectorStreak, COLLECTOR_CODE) === now - 20 * MINUTE,
      'S3: 采集断流连击从首个失败起算');
  }

  // ---- R 修复决策 ----
  {
    // R1：无开放发现
    const idle = decideRepair({ latestKind: 'sample', findings: [], records: [], now, policy: {} });
    assertPass(idle.action === 'wait' && idle.reason.includes('无开放发现'), 'R1: 干净窗口 → wait');

    // R2：宽限期内不出手（把第一道防线留给扩展自身）
    const fresh = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: [sampleAt(now - 10 * MINUTE, [['watchdog-missing', 'error']])],
      now, policy: { graceMs: 30 * MINUTE }
    });
    assertPass(fresh.action === 'wait' && fresh.reason.includes('宽限'), 'R2: 宽限期内 → wait（不掩盖产品自愈）');

    // R3：超宽限无历史 → 阶梯第一级
    const first = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: [sampleAt(now - 40 * MINUTE, [['watchdog-missing', 'error']]), sampleAt(now - 5 * MINUTE, [['watchdog-missing', 'error']])],
      now, policy: { graceMs: 30 * MINUTE }
    });
    assertPass(first.action === 'repair' && first.rung === 'sw-wake', 'R3: 超宽限 → repair(sw-wake)');

    // R4：阶梯推进
    const ladderRecords = [
      sampleAt(now - 40 * MINUTE, [['watchdog-missing', 'error']]),
      sampleAt(now - 20 * MINUTE, [['watchdog-missing', 'error']]),
      repairAt(now - 18 * MINUTE, 'watchdog-missing', 'sw-wake'),
      sampleAt(now - 5 * MINUTE, [['watchdog-missing', 'error']])
    ];
    const second = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: ladderRecords,
      now, policy: { graceMs: 30 * MINUTE, cooldownMs: 10 * MINUTE }
    });
    assertPass(second.action === 'repair' && second.rung === 'rearm-config', 'R4: 首级无效 → repair(rearm-config)');

    // R5：同码冷却
    const cooling = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: [...ladderRecords],
      now, policy: { graceMs: 30 * MINUTE, cooldownMs: 20 * MINUTE }
    });
    assertPass(cooling.action === 'wait' && cooling.reason.includes('冷却'), 'R5: 冷却期内 → wait');

    // R6：阶梯打满 → escalate
    const exhausted = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: [
        sampleAt(now - 60 * MINUTE, [['watchdog-missing', 'error']]),
        repairAt(now - 50 * MINUTE, 'watchdog-missing', 'sw-wake'),
        repairAt(now - 40 * MINUTE, 'watchdog-missing', 'rearm-config'),
        repairAt(now - 30 * MINUTE, 'watchdog-missing', 'page-refresh'),
        repairAt(now - 20 * MINUTE, 'watchdog-missing', 'extension-reload'),
        sampleAt(now - 5 * MINUTE, [['watchdog-missing', 'error']])
      ],
      now, policy: { graceMs: 30 * MINUTE, cooldownMs: 5 * MINUTE }
    });
    assertPass(exhausted.action === 'escalate' && exhausted.code === 'watchdog-missing', 'R6: 阶梯打满 → escalate');

    // R7：小时级熔断
    const storm = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: [
        repairAt(now - 50 * MINUTE, 'a', 'sw-wake'),
        repairAt(now - 40 * MINUTE, 'b', 'sw-wake'),
        repairAt(now - 30 * MINUTE, 'c', 'sw-wake'),
        sampleAt(now - 40 * MINUTE, [['watchdog-missing', 'error']])
      ],
      now, policy: { graceMs: 30 * MINUTE, maxPerHour: 3 }
    });
    assertPass(storm.action === 'wait' && storm.reason.includes('熔断'), 'R7: 1 小时 3 次已达上限 → wait');

    // R8：error 优先于 warn（两码连击都超宽限，纯比严重级）
    const both = decideRepair({
      latestKind: 'sample',
      findings: [finding('pwm-fuse-expired', 'warn'), finding('watchdog-missing', 'error')],
      records: [
        sampleAt(now - 40 * MINUTE, [['pwm-fuse-expired', 'warn'], ['watchdog-missing', 'error']]),
        sampleAt(now - 10 * MINUTE, [['pwm-fuse-expired', 'warn'], ['watchdog-missing', 'error']])
      ],
      now, policy: { graceMs: 30 * MINUTE }
    });
    assertPass(both.action === 'repair' && both.code === 'watchdog-missing', 'R8: error 优先于 warn');

    // R9：采集断流特例 → 直接 extension-reload
    const blind = decideRepair({
      latestKind: 'collector-error',
      findings: [],
      records: [collectorAt(now - 40 * MINUTE), collectorAt(now - 5 * MINUTE)],
      now, policy: { graceMs: 30 * MINUTE }
    });
    assertPass(blind.action === 'repair' && blind.rung === 'extension-reload', 'R9: 采集断流 → repair(extension-reload)');

    // R10：周期级发现按码短宽限——指纹本身已证明扩展放弃本周期（顺延到下一边界），
    // 默认 30min 宽限会让发现随边界自清、连击归零、永远进不了修复阶梯。
    const nodeMissed = decideRepair({
      latestKind: 'sample',
      findings: [finding('smart-on-missed-node')],
      records: [sampleAt(now - 6 * MINUTE, [['smart-on-missed-node', 'error']])],
      now, policy: { graceMs: 30 * MINUTE }
    });
    assertPass(nodeMissed.action === 'repair' && nodeMissed.rung === 'sw-wake',
      'R10: smart-on-missed-node 按码宽限 5min——6min 连击即 repair(sw-wake)');

    const sameAgeGeneric = decideRepair({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      records: [sampleAt(now - 6 * MINUTE, [['watchdog-missing', 'error']])],
      now, policy: { graceMs: 30 * MINUTE }
    });
    assertPass(sameAgeGeneric.action === 'wait',
      'R10: 同龄通用码不受覆盖影响，仍等满默认宽限 → wait');
  }

  // ---- A 告警决策 ----
  {
    // A1：error 首现立即喊（不等修复宽限）
    const firstSight = decideAlert({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      decision: null,
      recentAlerts: [],
      now, policy: { minIntervalMs: 30 * MINUTE }
    });
    assertPass(firstSight.send && firstSight.items[0].level === 'bug', 'A1: error 馻发即喊');

    // A2：同码去重
    const dedup = decideAlert({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      decision: null,
      recentAlerts: [{ key: 'watchdog-missing#sighted', at: now - 5 * MINUTE }],
      now, policy: { minIntervalMs: 30 * MINUTE }
    });
    assertPass(!dedup.send, 'A2: 去重窗口内不重发');

    // A3：warn 不主动喊
    const warnOnly = decideAlert({
      latestKind: 'sample',
      findings: [finding('pwm-fuse-expired', 'warn')],
      decision: null,
      recentAlerts: [],
      now, policy: {}
    });
    assertPass(!warnOnly.send, 'A3: warn 级不触发推送（台账可见）');

    // A4：修复/升级随动作喊
    const withRepair = decideAlert({
      latestKind: 'sample',
      findings: [finding('watchdog-missing')],
      decision: { action: 'repair', code: 'watchdog-missing', rung: 'rearm-config', reason: '连击未自愈' },
      recentAlerts: [{ key: 'watchdog-missing#sighted', at: now - 5 * MINUTE }],
      now, policy: { minIntervalMs: 30 * MINUTE }
    });
    assertPass(withRepair.send && withRepair.items.some(item => item.level === 'repair'), 'A4: 台架修复启动 → 喊');

    // A5：采集断流 24h 去重
    const collectorOnce = decideAlert({
      latestKind: 'collector-error',
      findings: [],
      decision: null,
      recentAlerts: [{ key: `${COLLECTOR_CODE}#sighted`, at: now - 1 * HOUR }],
      now, policy: {}
    });
    assertPass(!collectorOnce.send, 'A5: 采集断流 24h 去重（防失明刷屏）');
  }

  // ---- 文案与汇总 ----
  {
    const text = renderAlertText([{ level: 'bug', code: 'x', text: 'error 级发现：x' }], { now });
    assertPass(text.includes('AC-UST soak') && text.includes('error 级发现'), 'Z1: 告警文案单行可推送');

    const summary = summarizeRecords([
      sampleAt(now - 10 * MINUTE, []),
      repairAt(now - 9 * MINUTE, 'a', 'sw-wake', 'ok'),
      repairAt(now - 8 * MINUTE, 'b', 'rearm-config', 'failed'),
      repairAt(now - 7 * MINUTE, 'c', null, 'escalated', 'escalate')
    ], { now, windowMs: 60 * MINUTE });
    assertPass(summary.repairs.total === 3 && summary.repairs.ok === 1 && summary.repairs.failed === 1
      && summary.repairs.escalated === 1, 'Z2: report repair 台账计数');
    assertPass(summary.repairs.byRung['sw-wake'] === 1 && summary.repairs.byRung['rearm-config'] === 1,
      'Z3: byRung 分级统计');
  }

  // ---- M 智能体侧 MCP 闭环（tick）----
  {
    // M1：执行手册覆盖整个修复阶梯（缺一级 = 决策出来后无手可执）
    const missing = REPAIR_RUNGS.filter(rung => {
      const play = REPAIR_MCP_PLAYBOOK[rung];
      return !play || !play.target || !play.snippet || !play.note;
    });
    assertPass(missing.length === 0, `M1: MCP 执行手册覆盖全部阶梯（缺：${missing.join(',') || '无'}）`);

    // M2：未回写的决策能被找到（--done 靠它补齐 code/severity，阶梯计数才不会错位）
    const pending = pendingDecisionFrom([
      sampleAt(now - 10 * MINUTE, []),
      { kind: 'repair-decision', at: now - 5 * MINUTE, code: 'smart-on-missed-node', severity: 'error', rung: 'sw-wake' }
    ]);
    assertPass(pending?.code === 'smart-on-missed-node', 'M2: 待回写决策可定位');

    // M3：决策已被 repair 回写后不再重复配对（防重复回写与阶梯错位）
    assertPass(pendingDecisionFrom([
      { kind: 'repair-decision', at: now - 5 * MINUTE, code: 'x', severity: 'error', rung: 'sw-wake' },
      repairAt(now - 4 * MINUTE, 'x', 'sw-wake', 'ok')
    ]) === null, 'M3: 已回写决策不再配对');
  }
}
