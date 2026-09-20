// 两天级 soak 编排夹具（tools/longrun-mcp.mjs 纯逻辑面）。
// 覆盖三组：
//   W  阶段时钟窗（日界内窗、跨午夜窗、phaseAt 命中与落空）
//   X  跨阶段核对（driver-mismatch / window-alarm-leak / version-drift /
//      version-mix / 相位翻转计数 / 覆盖统计）
//   J  注入片段契约（sync 通道、syncedAt 未来值、未知注入）
// verifyDistBuild 依赖真实 dist/ 文件属 IO 面，不在纯逻辑夹具内（init 门禁已实测）。

import {
  phaseWindow,
  phaseAt,
  crossCheck,
  injectionSnippet
} from '../tools/longrun-mcp.mjs';

const MINUTE = 60000;

// 锚定日：2026-09-20（fixture 时间轴，与 stability-rules-cases 同口径）
const anchor = new Date(2026, 8, 20, 0, 0, 0, 0).getTime();
const at = (day, hour, minute = 0) =>
  new Date(2026, 8, 20 + (day - 1), hour, minute, 0, 0).getTime();
const minutesOf = (day, hour, minute) => {
  const d = new Date(at(day, hour, minute));
  return d.getHours() * 60 + d.getMinutes();
};

const scenario = {
  id: 'fixture-soak',
  anchorAt: anchor,
  expectedVersion: '0.9.52',
  activeHours: { enabled: true, start: '08:00', end: '23:00' },
  requireDrivers: ['smart', 'pwm'],
  phases: [
    { id: 'p-smart', label: 'P1 智能白天', day: 1, clock: { from: '08:00', to: '23:00' }, expect: { driver: 'smart', alarms: ['ac-smart', 'ac-watchdog'] } },
    { id: 'n-night', label: 'P2 跨午夜限时', day: 1, clock: { from: '23:00', to: '08:00' }, expect: { driver: 'none' } },
    { id: 'p-pwm', label: 'P3 循环白天', day: 2, clock: { from: '08:00', to: '23:00' }, expect: { driver: 'pwm', alarms: ['ac-pwm'] } }
  ]
};

function schedule({ smart = false, enabled = true, pwmState = 'off', smartState = 'off' } = {}) {
  return {
    enabled,
    onMinutes: 20,
    offMinutes: 40,
    pwmState,
    smartState,
    smartMode: { enabled: smart, sensitivity: 5 },
    activeHours: { enabled: true, start: '08:00', end: '23:00' }
  };
}

function sample(atMs, sched, alarms = [], version = '0.9.52') {
  const d = new Date(atMs);
  return {
    kind: 'sample',
    at: atMs,
    source: 'mcp',
    snapshot: {
      schedule: sched,
      alarms,
      diagnosticLog: [],
      wallClockMinutes: d.getHours() * 60 + d.getMinutes(),
      meta: { extensionVersion: version, extensionId: 'fixture' }
    }
  };
}

export function runLongrunMcpCases(assertPass) {
  // ---- W 阶段时钟窗 ----
  {
    const dayWin = phaseWindow(scenario, scenario.phases[0], anchor);
    assertPass(dayWin.from === at(1, 8) && dayWin.to === at(1, 23), 'W1: 白天窗 08:00–23:00 边界精确');

    const nightWin = phaseWindow(scenario, scenario.phases[1], anchor);
    assertPass(nightWin.from === at(1, 23) && nightWin.to === at(2, 8), 'W2: 跨午夜窗 to≤from 自动 +1 天');

    assertPass(phaseAt(scenario, at(1, 10))?.phase.id === 'p-smart', 'W3: Day1 10:00 命中智能阶段');
    assertPass(phaseAt(scenario, at(1, 23, 30))?.phase.id === 'n-night', 'W3: Day1 23:30 命中夜窗（from 含端点）');
    assertPass(phaseAt(scenario, at(2, 2))?.phase.id === 'n-night', 'W3: Day2 02:00 仍属 Day1 夜窗');
    assertPass(phaseAt(scenario, at(2, 8))?.phase.id === 'p-pwm', 'W3: Day2 08:00 翻转入循环阶段（夜窗 to 排他）');
    assertPass(phaseAt(scenario, at(1, 7, 59)) === null, 'W4: Day1 07:59 无窗（计划外时段）');
  }

  // ---- X 跨阶段核对 ----
  {
    // 干净场景：智能阶段正常 + 夜间全关 + 循环阶段正常
    const clean = [
      sample(at(1, 10), schedule({ smart: true }), [
        { name: 'ac-smart', scheduledTime: at(1, 10, 15), periodInMinutes: 15 },
        { name: 'ac-watchdog', scheduledTime: at(1, 10, 20), periodInMinutes: 20 }
      ]),
      sample(at(1, 23, 30), schedule({ smart: true }), [
        { name: 'ac-watchdog', scheduledTime: at(1, 23, 50), periodInMinutes: 20 }
      ]),
      sample(at(2, 2), schedule({ smart: true }), [
        { name: 'ac-watchdog', scheduledTime: at(2, 2, 20), periodInMinutes: 20 }
      ]),
      sample(at(2, 10), schedule({ smart: false, pwmState: 'on' }), [
        { name: 'ac-pwm', scheduledTime: at(2, 10, 15), periodInMinutes: 60 }
      ])
    ];
    const cleanReport = crossCheck(clean, scenario);
    assertPass(cleanReport.findings.length === 0, 'X1: 干净窗口零违例');
    assertPass(cleanReport.phaseCounts['p-smart'] === 1 && cleanReport.phaseCounts['p-pwm'] === 1
      && cleanReport.phaseCounts['n-night'] === 2, 'X1: 阶段覆盖计数正确');
    assertPass(cleanReport.driversSeen.includes('smart') && cleanReport.driversSeen.includes('pwm'),
      'X1: 驱动覆盖 smart+pwm');
    assertPass(cleanReport.flips.pwm === 1, 'X1: pwm 相位翻转 1 次（off→on）');

    // driver-mismatch：智能阶段里驱动却是 pwm
    const wrongDriver = [
      sample(at(1, 10), schedule({ smart: false, pwmState: 'on' }), [
        { name: 'ac-pwm', scheduledTime: at(1, 10, 15), periodInMinutes: 60 }
      ])
    ];
    const mismatch = crossCheck(wrongDriver, scenario);
    assertPass(mismatch.findings.some(f => f.code === 'driver-mismatch' && f.severity === 'error'),
      'X2: 阶段内驱动不符 → error');

    // window-alarm-leak：时段外残留驱动闹钟
    const leak = [
      sample(at(2, 3), schedule({ smart: false, enabled: true }), [
        { name: 'ac-pwm', scheduledTime: at(2, 3, 15), periodInMinutes: 60 }
      ])
    ];
    const leakReport = crossCheck(leak, scenario);
    assertPass(leakReport.findings.some(f => f.code === 'window-alarm-leak' && f.severity === 'error'),
      'X3: 时段外残留 ac-pwm 闹钟 → error');

    // version-drift + version-mix：混入旧版本采样
    const drift = [
      sample(at(1, 10), schedule({ smart: true })),
      sample(at(1, 11), schedule({ smart: true }), [], '0.9.51')
    ];
    const driftReport = crossCheck(drift, scenario);
    assertPass(driftReport.findings.some(f => f.code === 'version-drift' && f.severity === 'error'),
      'X4: 活体版本 ≠ 期望 → error（采错构建）');
    assertPass(driftReport.findings.some(f => f.code === 'version-mix'),
      'X4: 窗口内多版本 → warn 提示分段解读');
  }

  // ---- J 注入片段契约 ----
  {
    const switchSmart = injectionSnippet('mode-switch-to-smart');
    assertPass(switchSmart.kind === 'evaluate' && switchSmart.code.includes('ac_schedule_sync'),
      'J1: 模式切换走 chrome.storage.sync 通道（唯一受支持路径）');
    assertPass(switchSmart.code.includes('syncedAt: now + 60000'),
      'J2: syncedAt 取 +60s 未来值，避开 lastSyncedAt 自回环抑制');
    const activeHours = injectionSnippet('active-hours-on');
    assertPass(activeHours.code.includes("start: '08:00', end: '23:00'"),
      'J3: 限时运行注入 08:00–23:00');
    const activeHoursOff = injectionSnippet('active-hours-off');
    assertPass(activeHoursOff.kind === 'evaluate'
        && activeHoursOff.code.includes('ac_schedule_sync')
        && activeHoursOff.code.includes('enabled: false')
        && activeHoursOff.code.includes("s.activeHours?.start"),
      'J6: 全天运行注入（关闭限时运行）经同一 sync 通道并保留既有窗口');
    const stale = injectionSnippet('stale-storage-write');
    assertPass(stale.code.includes('smartEquivalentOn') && stale.code.includes('updatedAtMs: 1'),
      'J4: 陈旧学习态注入（newer-wins 应拒绝）');
    assertPass(injectionSnippet('no-such-injection').kind === 'unknown', 'J5: 未知注入显式标注');
    assertPass(injectionSnippet('sw-reload').kind === 'mcp', 'J5: SW 重载注入走 MCP 原生面');
  }

  // ---- 时间轴常数自检（防 fixture 自身漂移）----
  assertPass(minutesOf(1, 14, 0) === 14 * 60, 'W0: fixture 时钟换算自洽');
  assertPass(Number.isFinite(anchor) && MINUTE > 0, 'W0: fixture 常数自洽');
}
