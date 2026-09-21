#!/usr/bin/env node
// AC-UST 两天级全功能 soak 编排工具（作者 2026-09-20 需求：持续最少两天、覆盖所有
// 模式的配合——循环模式 / 智能模式 / 限时运行 + 平台结构，执行面走 Chrome MCP）。
//
// 与 tools/stability-watch.mjs 的分工：
//   stability-watch = 无人值守骨架（CDP 直连，watch 循环采样，规则引擎判定）；
//   longrun-mcp      = 场景编排与 MCP 面（探针上账、阶段核对、跨阶段报告）。
// 两者共用同一本 JSONL 账本（.test-tmp/stability/）与同一记录语义
// （stability-watch 导出的 recordSample）——watch 后台持续采样，智能体在阶段
// 边界用 Chrome MCP 补检查点、执行注入，report 汇总时不分来源。
//
// 实测对象 = 外侧 Chrome 里 Load Unpacked 的那个 dist/ 构建（用户真机插件）。
// 所以 init 会把 manifest.json 的版本号钉进场景为 expectedVersion：活体探针
// 回报的 extensionVersion 与它不符 = 采的不是待验证构建，直接判 fail。
//
// 子命令：
//   probe                      打印给 Chrome MCP evaluate_script 用的 SW 探针与用法
//   record <file.json|->       把 MCP 探针输出录入账本（--source 默认 mcp）
//   tick [file.json|->]        智能体侧一轮监管闭环：上账 → 修复决策 → MCP 片段
//                              （--done <rung> --outcome ok|failed 回写执行结果）
//   init [--at ms]             按模板生成锚定场景 + 打印启动核对清单
//   phase [--scenario f]       当前应处阶段 + 照单执行项（含 MCP 注入片段）
//   report [--scenario f]      跨阶段核对 + 覆盖矩阵 + 发布判据（退出码 0/1/3）
//
// 安全边界：只读 storage/alarms 做判定；注入只改 schedule 的驱动配置与会话态
// 字段，不直接操作空调（开关动作永远由扩展自己按计划执行）。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  SW_PROBE,
  DEFAULT_STORE,
  readRecords,
  recordSample,
  appendRecord,
  REARM_SNIPPET
} from './stability-watch.mjs';
import { decideRepair, REPAIR_RUNGS } from './soak-repair.mjs';
import {
  summarizeRecords,
  assessRelease,
  isWithinActiveMinutes,
  parseHHMM
} from './stability-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TEMPLATE = path.join(ROOT, 'test', 'longrun-scenario.json');
const DEFAULT_SCENARIO = path.join(ROOT, '.test-tmp', 'longrun', 'scenario.json');

// ---- 参数解析（与 stability-watch 同口径）----
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const [key, inline] = token.slice(2).split('=');
    if (inline !== undefined) {
      args[key] = inline;
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const SEVERITY_BADGE = { error: '❌', warn: '⚠️', info: 'ℹ️' };

function manifestVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version || '';
  } catch (_) {
    return '';
  }
}

// 用户硬性要求：稳定性测试的对象是 dist/ 构建（外侧 Chrome 加载的就是它）。
// init 必须证明 dist 与源码同版本，否则拒绝锚定——两天后才在 report 里撞上
// version-drift 就太迟了。返回 { ok, reason } 由调用方决定退路。
function verifyDistBuild(rootVersion) {
  const distManifest = path.join(ROOT, 'dist', 'manifest.json');
  if (!fs.existsSync(distManifest)) {
    return { ok: false, reason: 'dist/manifest.json 不存在——先 bash ./build.sh 冻结构建' };
  }
  let distVersion = '';
  try {
    distVersion = JSON.parse(fs.readFileSync(distManifest, 'utf8')).version || '';
  } catch (_) {
    return { ok: false, reason: 'dist/manifest.json 无法解析——重建：bash ./build.sh' };
  }
  if (!distVersion) {
    return { ok: false, reason: 'dist/manifest.json 缺 version 字段——重建：bash ./build.sh' };
  }
  if (rootVersion && distVersion !== rootVersion) {
    return {
      ok: false,
      reason: `dist 版本 ${distVersion} ≠ 源码 ${rootVersion}——dist 落后于源码，重建：bash ./build.sh`
    };
  }
  return { ok: true, distVersion };
}

// ---- 场景加载与阶段时间窗 ----
function loadScenario(file) {
  const target = file ? path.resolve(String(file)) : DEFAULT_SCENARIO;
  const chosen = fs.existsSync(target) ? target : DEFAULT_TEMPLATE;
  const scenario = JSON.parse(fs.readFileSync(chosen, 'utf8'));
  return { scenario, file: chosen, anchored: chosen === DEFAULT_SCENARIO };
}

// 阶段时钟窗：anchor 日历日 + day-1 偏移，HH:MM 当地时间。to ≤ from 视为跨午夜自动 +1 天。
function phaseWindow(scenario, phase, fallbackAnchor) {
  const anchor = Number(scenario.anchorAt) || fallbackAnchor;
  const base = new Date(anchor);
  const fromMinutes = parseHHMM(phase.clock.from);
  const toMinutes = parseHHMM(phase.clock.to);
  if (fromMinutes < 0 || toMinutes < 0) return null;
  const from = new Date(base.getFullYear(), base.getMonth(), base.getDate() + (phase.day - 1), 0, fromMinutes, 0, 0).getTime();
  const to = new Date(base.getFullYear(), base.getMonth(), base.getDate() + (phase.day - 1) + (toMinutes <= fromMinutes ? 1 : 0), 0, toMinutes, 0, 0).getTime();
  return { from, to, anchorAt: anchor };
}

function phaseAt(scenario, at) {
  for (const phase of scenario.phases || []) {
    if (!phase.clock) continue;
    const window = phaseWindow(scenario, phase, at);
    if (window && at >= window.from && at < window.to) return { phase, window };
  }
  return null;
}

// ---- MCP 探针片段（阶段执行单用）----
// 配置类注入一律走 chrome.storage.sync（ac_schedule_sync）——这是扩展对外部配置
// 变更的唯一受支持路径：onChanged-sync → tryAdoptSyncedState 会重建闹钟基础设施
// （smartModeChanged/activeHoursChanged → rescheduleActiveBoundary 等）。
// 直接写 storage.local 只同步内存、故意不重排闹钟（防 runPwmStep 写盘抖动），
// 注入会静默失效。syncedAt 取 +60s 未来值，避开 lastSyncedAt 自回环抑制。
function injectionSnippet(id) {
  const syncPayload = extra => `(async () => {
  const keys = await chrome.storage.local.get('ac_schedule');
  const s = keys.ac_schedule || {};
  const now = Date.now();
  const smart = ${extra.smartExpr};
  const state = smart ? (s.smartState || 'off') : (s.pwmState || 'off');
  const payload = {
    enabled: !!s.enabled,
    onMinutes: s.onMinutes,
    offMinutes: s.offMinutes,
    activeHours: ${extra.activeHoursExpr},
    smartMode: { enabled: smart, sensitivity: s.smartMode?.sensitivity ?? 5 },
    phase: { schemaVersion: 1, mode: smart ? 'smart' : 'pwm', state, nextTriggerAt: 0, clockPlannedAt: 0 },
    pwmState: state,
    nextTriggerAt: 0,
    smartClockPlannedAt: 0,
    syncedAt: now + 60000
  };
  if (smart) {
    payload.smartState = state;
    payload.smartNextTriggerAt = 0;
    if (s.smartEquivalentOn) payload.smartEquivalentOn = { ...s.smartEquivalentOn };
  } else {
    payload.pwmClockPlannedAt = 0;
  }
  ${extra.payloadExtra || ''}
  await chrome.storage.sync.set({ ac_schedule_sync: payload });
  return { ok: true, driver: smart ? 'smart' : 'pwm', activeHours: payload.activeHours };
})()`;
  const switchDriver = driver => syncPayload({
    smartExpr: driver === 'smart' ? 'true' : 'false',
    activeHoursExpr: `s.activeHours ? { ...s.activeHours } : { enabled: false, start: '08:00', end: '23:00' }`
  });
  const activeHoursOn = syncPayload({
    smartExpr: `!!s.smartMode?.enabled`,
    activeHoursExpr: `{ enabled: true, start: '08:00', end: '23:00' }`
  });
  // 全天运行：关闭限时运行（保留既有 start/end，恢复时限运行可一键回到同一窗口）。
  // 用户侧语义 = popup「限时运行」拨杆关闭；SW 合并后回到时段内 → 立即起一轮。
  const activeHoursOff = syncPayload({
    smartExpr: `!!s.smartMode?.enabled`,
    activeHoursExpr: `{ enabled: false, start: s.activeHours?.start || '08:00', end: s.activeHours?.end || '23:00' }`
  });
  const staleWrite = syncPayload({
    smartExpr: 'true',
    activeHoursExpr: `s.activeHours ? { ...s.activeHours } : { enabled: false, start: '08:00', end: '23:00' }`,
    payloadExtra: `payload.smartEquivalentOn = { value: 1, updatedAtMs: 1, samples: 0 };  // 陈旧学习态：应被 newer-wins 拒绝`
  });
  switch (id) {
    case 'mode-switch-to-smart':
      return { kind: 'evaluate', code: switchDriver('smart'), note: '经 sync 通道切智能模式；SW 合并后重建闹钟基础设施（ac-smart 接手，无相位移本地起新一轮）' };
    case 'mode-switch-to-pwm':
      return { kind: 'evaluate', code: switchDriver('pwm'), note: '经 sync 通道切循环模式；SW 合并后重建闹钟基础设施（ac-pwm 接手）' };
    case 'active-hours-on':
      return { kind: 'evaluate', code: activeHoursOn, note: '经 sync 通道启用限时运行（08:00–23:00）；activeHoursChanged → 补布 ac-active-boundary' };
    case 'active-hours-off':
      return { kind: 'evaluate', code: activeHoursOff, note: '经 sync 通道关闭限时运行（全天运行）；回到时段内 → 立即起一轮恢复自动控制' };
    case 'stale-storage-write':
      return { kind: 'evaluate', code: staleWrite, note: '经 sync 通道写陈旧 smartEquivalentOn：newer-wins 应拒绝（value 不得变 1、samples 不得归 0）' };
    case 'sw-reload':
      return { kind: 'mcp', note: '调 Chrome MCP reload_extension（扩展 ID 见场景 extensionId）强制 SW 重启，验证看门狗/恢复链路' };
    case 'page-refresh':
      return { kind: 'mcp', note: '对 HKUST 页面标签调 Chrome MCP navigate_page reload，验证页读采纳与 pinned 偏好' };
    default:
      return { kind: 'unknown', note: `未知注入：${id}` };
  }
}

// ---- record ----
// 读入探针 JSON（文件或 stdin），容错 MCP 包装与二次序列化。
function readProbeInput(input) {
  const text = input === '-'
    ? fs.readFileSync(0, 'utf8')
    : fs.readFileSync(path.resolve(input), 'utf8');
  let parsed = JSON.parse(text);
  if (typeof parsed === 'string') parsed = JSON.parse(parsed);   // 容错：二次序列化
  if (parsed && typeof parsed === 'object' && parsed.result && typeof parsed.result === 'object') {
    parsed = parsed.result;                                        // 容错：MCP 包装形状
  }
  return parsed;
}

async function runRecord(options) {
  const parsed = readProbeInput(String(options._[0] || '-'));
  const store = String(options.store || DEFAULT_STORE);
  const { record, evaluation } = recordSample(store, parsed, {
    now: options.at ? Number(options.at) : undefined,
    source: options.source || 'mcp'
  });
  const version = record.snapshot?.meta?.extensionVersion || 'unknown';
  const active = Object.entries(record.activity)
    .filter(([key, value]) => key !== 'enabled' && key !== 'insideWindow' && value)
    .map(([key]) => key).join(',') || '（三大功能均未在岗）';
  console.log(`上账 ${formatTime(record.at)}（来源 ${record.source}，版本 ${version}，在岗：${active}，窗口${record.activity.insideWindow ? '内' : '外'}）`);
  for (const item of record.findings) {
    console.log(`${SEVERITY_BADGE[item.severity] || '?'} [${item.feature}] ${item.code} — ${item.detail}`);
  }
  if (record.findings.length === 0) console.log('✅ 无异常');
  return record;
}

// ---- tick：智能体侧一轮 MCP 监管闭环 ----
// 为何存在：watch --repair 的采样与修复胶水走 CDP 直连，而真机（用户日常 Chrome）
// 不开远程调试 → 那条链路只剩 collector-error。真机唯一可达的采样通道是 Chrome MCP，
// 而 MCP 只能由智能体调用。于是把「一轮监管」收敛成一条命令：
//   MCP 探针 → tick（上账 → 与 watch 同源的 decideRepair 决策 → 打印 MCP 片段）
//   → 智能体照片段执行 → tick --done <rung> --outcome ok|failed 回写闭环。
// 决策语义与 watch --repair 完全一致（同一引擎、同一账本、同一阶梯），差别只在
// 执行胶水的传输层：CDP → MCP。安全边界不变：只碰扩展基础设施，绝不代点空调。
const REPAIR_MCP_PLAYBOOK = Object.freeze({
  'sw-wake': {
    target: 'service-worker',
    snippet: "'1'",
    note: '在扩展 SW 上下文 evaluate_script 任意表达式，唤醒休眠的 SW'
  },
  'rearm-config': {
    target: 'service-worker',
    snippet: REARM_SNIPPET,
    note: 'sync 通道重布闹钟（enabled/onMinutes/offMinutes/activeHours/smartMode）'
  },
  'page-refresh': {
    target: 'page',
    snippet: "setTimeout(() => location.reload(), 0); 'reload-scheduled'",
    note: '在 UST 页面 target 上 evaluate，刷新页面重建消息通道'
  },
  'extension-reload': {
    target: 'extensions-page',
    snippet: "chrome.developerPrivate.reload('<扩展ID>', { failQuietly: false }); 'reload-requested'",
    note: '最后手段：需 chrome://extensions 标签页 target'
  }
});

function repairPolicyFromOptions(options) {
  return {
    graceMs: options['repair-grace'] ? Number(options['repair-grace']) * 1000 : undefined,
    cooldownMs: options['repair-cooldown'] ? Number(options['repair-cooldown']) * 1000 : undefined,
    maxPerHour: options['repair-max-per-hour'] ? Number(options['repair-max-per-hour']) : undefined
  };
}

// 最近一条尚未回写的修复决策（tick 落 repair-decision，--done 时配对成 repair）。
// 纯函数形式供夹具覆盖；pendingDecision 只负责从账本读窗口。
export function pendingDecisionFrom(records) {
  const list = Array.isArray(records) ? records : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const record = list[i];
    if (record?.kind === 'repair') return null;
    if (record?.kind === 'repair-decision') return record;
  }
  return null;
}

function pendingDecision(store, now) {
  const { records } = readRecords(store, 24 * 3600000, now);
  return pendingDecisionFrom(records);
}

async function runTick(options) {
  const store = String(options.store || DEFAULT_STORE);
  const now = Date.now();

  // 1) 回写上一轮修复结果（闭环的另一半）。
  if (options.done) {
    const rung = String(options.done);
    if (!REPAIR_RUNGS.includes(rung)) {
      throw new Error(`未知修复级别：${rung}（应为 ${REPAIR_RUNGS.join(' / ')}）`);
    }
    const pending = pendingDecision(store, now);
    const outcome = options.outcome === 'failed' ? 'failed' : 'ok';
    const repairRecord = {
      kind: 'repair',
      at: options.at ? Number(options.at) : now,
      source: 'mcp',
      action: 'repair',
      rung,
      code: options.code ? String(options.code) : (pending?.code || 'unknown'),
      severity: options.severity ? String(options.severity) : (pending?.severity || 'error'),
      reason: options.reason ? String(options.reason) : (pending?.reason || '智能体经 Chrome MCP 执行'),
      outcome,
      detail: options.detail ? String(options.detail) : ''
    };
    appendRecord(store, repairRecord);
    if (!options.json) {
      const badge = outcome === 'ok' ? '✅' : '⚠️';
      console.log(`回写修复：${rung} → ${badge} ${outcome}（${repairRecord.code}）${repairRecord.detail ? ` — ${repairRecord.detail}` : ''}`);
    }
  }

  // 2) 采样上账：给了探针输入（文件或 '-'）就录这一轮。
  let fresh = null;
  if (options._[0]) fresh = await runRecord(options);

  // 3) 决策：与 watch --repair 同一引擎、同一账本。
  const { records } = readRecords(store, 24 * 3600000, now);
  const latest = [...records].reverse()
    .find(record => record?.kind === 'sample' || record?.kind === 'collector-error') || null;
  const latestKind = latest?.kind === 'collector-error' ? 'collector-error' : 'sample';
  const findings = Array.isArray(latest?.findings) ? latest.findings : [];
  const decision = decideRepair({ latestKind, findings, records, now, policy: repairPolicyFromOptions(options) });

  if (options.json) {
    console.log(JSON.stringify({
      tick: {
        at: now,
        store,
        freshAt: fresh?.at || null,
        latestKind,
        latestAt: latest?.at || null,
        decision,
        playbook: decision.action === 'repair' ? REPAIR_MCP_PLAYBOOK[decision.rung] || null : null
      }
    }));
    return;
  }

  console.log(`最新采样：${latest ? formatTime(latest.at) : '（账本无样本）'}（${latestKind}）`);
  if (decision.action === 'wait') {
    console.log('决策：等待 — 无开放发现，或仍在宽限/冷却期内（交给扩展自愈）。');
    return;
  }

  appendRecord(store, {
    kind: 'repair-decision',
    at: now,
    source: 'mcp',
    action: decision.action,
    code: decision.code,
    severity: decision.severity,
    rung: decision.rung || null,
    reason: decision.reason
  });

  if (decision.action === 'escalate') {
    console.log(`🔔 升级：${decision.code}（${decision.severity}）— ${decision.reason}`);
    console.log('   阶梯已打满仍复发：停止自动修复，等人工介入（AI 侧同步报给作者）。');
    return;
  }

  const play = REPAIR_MCP_PLAYBOOK[decision.rung];
  console.log(`🔧 决策：修复 ${decision.code}（${decision.severity}）→ ${decision.rung}`);
  console.log(`   依据：${decision.reason}`);
  if (play) {
    console.log(`   MCP 目标：${play.target} — ${play.note}`);
    console.log(`   MCP 片段：${play.snippet}`);
  }
  console.log(`   回写：node tools/longrun-mcp.mjs tick --done ${decision.rung} --outcome ok --detail "<实况>"`);
}

// ---- init ----
function runInit(options) {
  const rootVersion = manifestVersion();
  const dist = verifyDistBuild(rootVersion);
  if (!dist.ok) {
    console.error(`✖ dist 构建校验未通过：${dist.reason}`);
    console.error('  稳定性测试对象必须是 dist/（外侧 Chrome 加载的就是它），拒绝锚定。');
    process.exitCode = 1;
    return;
  }
  const expectedVersion = dist.distVersion;   // 钉 dist 版本：活体探针比对的就是它
  const templatePath = options.template ? path.resolve(String(options.template)) : DEFAULT_TEMPLATE;
  const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const anchorAt = options.at ? Number(options.at) : Date.now();
  const scenario = {
    ...template,
    template: false,
    anchorAt,
    expectedVersion,
    anchorNote: `由 longrun-mcp init 于 ${formatTime(anchorAt)} 锚定；模板 ${path.relative(ROOT, templatePath)}`
  };
  const outPath = DEFAULT_SCENARIO;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(scenario, null, 2)}\n`);
  const durationMs = (scenario.durationHours || 48) * 3600000;

  console.log(`场景已锚定：${outPath}`);
  console.log(`  锚点 ${formatTime(anchorAt)}，计划时长 ${scenario.durationHours}h → 结束 ${formatTime(anchorAt + durationMs)}`);
  console.log(`  ✅ dist 构建校验通过：dist 版本 ${dist.distVersion} = 源码 ${rootVersion}，测试对象 = dist/`);
  console.log(`  期望版本 ${expectedVersion}（活体探针版本不符 = 采错构建，报告直接 fail）`);
  console.log('');
  console.log('启动核对清单（按序执行）：');
  console.log(`  1. dist/ 已过校验（版本 = 源码 = ${expectedVersion}）。确认外侧 Chrome 加载的就是 dist/：`);
  console.log('     chrome://extensions 看路径为仓库 dist/ 目录、版本号与上面一致；不一致则 Chrome MCP reload_extension 重载');
  console.log('  1.5 按当前场景阶段准备驱动与限时运行：以 scenario.phases 的 injections/notes 为准，');
  console.log('      popup 手动设置与 sync 通道注入口径一致；阶段边界先切换后采样，activeHours 保持现场值');
  console.log('  2. 起无人值守骨架（同一本账本，夜间/会话外持续采样）：');
  console.log('     node tools/stability-watch.mjs watch --interval 300 &');
  console.log('  3. 每次阶段边界：node tools/longrun-mcp.mjs phase 取执行单');
  console.log('  4. 智能体检查点：Chrome MCP evaluate_script（serviceWorkerId 指向扩展 SW）跑 probe 输出，');
  console.log('     存 JSON 后 node tools/longrun-mcp.mjs record <file> 上账');
  console.log('  5. 收尾：node tools/longrun-mcp.mjs report --release-gate');
  return scenario;
}

// ---- phase ----
function runPhase(options) {
  const { scenario, file, anchored } = loadScenario(options.scenario);
  const now = options.at ? Number(options.at) : Date.now();
  if (!anchored) {
    console.log(`⚠️ 未找到锚定场景 ${DEFAULT_SCENARIO}，按模板演示（anchorAt=now）`);
  }
  const hit = phaseAt(scenario, now);
  console.log(`场景 ${scenario.id || '(未命名)'}（${path.relative(ROOT, file)}）@ ${formatTime(now)}`);
  if (!hit) {
    console.log('当前不在任何阶段时钟窗内（计划外时段）——仍按当前计划实况采样即可。');
    return;
  }
  const { phase, window } = hit;
  console.log(`阶段：${phase.label || phase.id}（${formatTime(window.from)} → ${formatTime(window.to)}）`);
  const expect = phase.expect || {};
  console.log(`  期望驱动：${expect.driver || '（不限）'}`);
  console.log(`  期望闹钟：${(expect.alarms || []).join(', ') || '（不限）'}`);
  console.log(`  期望在岗：${(expect.activity || []).join(', ') || '（不限）'}`);
  if (phase.notes) console.log(`  说明：${phase.notes}`);
  const injections = phase.injections || [];
  if (injections.length > 0) {
    console.log('  注入执行单（经 Chrome MCP 在扩展 SW 上下文执行）：');
    for (const id of injections) {
      const snippet = injectionSnippet(id);
      console.log(`    ▸ ${id} [${snippet.kind}] — ${snippet.note}`);
      if (snippet.code) console.log(snippet.code.split('\n').map(line => `      ${line}`).join('\n'));
    }
  } else {
    console.log('  注入执行单：本阶段无计划注入（观察态）。');
  }
  console.log('  采样：后台 watch 每 5 分钟自动；本阶段至少一次 MCP 检查点（probe → record）。');
}

// ---- 跨阶段核对 ----
function crossCheck(records, scenario) {
  const findings = [];
  const phaseCounts = {};
  const driversSeen = new Set();
  const alarmsSeen = new Map();
  const diagnosticSources = new Map();
  const versions = new Set();
  let pwmFlips = 0;
  let smartFlips = 0;
  let previous = null;

  for (const record of records) {
    if (record?.kind !== 'sample') continue;
    const snap = record.snapshot || {};
    const schedule = snap.schedule || null;
    versions.add(snap.meta?.extensionVersion || 'unknown');

    const hit = phaseAt(scenario, record.at);
    if (hit) phaseCounts[hit.phase.id] = (phaseCounts[hit.phase.id] || 0) + 1;

    for (const alarm of snap.alarms || []) {
      alarmsSeen.set(alarm.name, (alarmsSeen.get(alarm.name) || 0) + 1);
    }
    for (const entry of snap.diagnosticLog || []) {
      if (entry?.source) diagnosticSources.set(entry.source, (diagnosticSources.get(entry.source) || 0) + 1);
    }

    if (!schedule) { previous = record; continue; }

    // 版本漂移：活体不是待验证构建
    if (scenario.expectedVersion && snap.meta?.extensionVersion
        && snap.meta.extensionVersion !== scenario.expectedVersion) {
      findings.push({
        severity: 'error', code: 'version-drift', at: record.at,
        detail: `活体版本 ${snap.meta.extensionVersion} ≠ 期望 ${scenario.expectedVersion}`
      });
    }

    const activeHours = schedule.activeHours || scenario.activeHours;
    const minutes = snap.wallClockMinutes;
    const inside = isWithinActiveMinutes(activeHours, minutes);
    const driver = schedule.smartMode?.enabled ? 'smart' : (schedule.enabled ? 'pwm' : 'none');
    if (inside && driver !== 'none') driversSeen.add(driver);

    // 边界宽限 5 分钟（23:00 关机翻转 / 08:00 开机翻转的过渡态）
    const startM = parseHHMM(activeHours?.start);
    const endM = parseHHMM(activeHours?.end);
    const nearEdge = activeHours?.enabled && (
      (endM >= 0 && minutes >= endM && minutes < endM + 5)
      || (startM >= 0 && minutes >= startM - 5 && minutes < startM)
    );

    if (activeHours?.enabled && !inside && !nearEdge) {
      const leak = (snap.alarms || []).find(a => a.name === 'ac-pwm' || a.name === 'ac-smart');
      if (leak) {
        findings.push({
          severity: 'error', code: 'window-alarm-leak', at: record.at,
          detail: `时段外仍有 ${leak.name} 闹钟（${formatTime(leak.scheduledTime)}）`
        });
      }
      if (schedule.pwmState === 'on' || schedule.smartState === 'on') {
        findings.push({
          severity: 'warn', code: 'night-state-on', at: record.at,
          detail: `时段外状态未关（pwm=${schedule.pwmState}, smart=${schedule.smartState}）`
        });
      }
    }

    if (hit && inside && expectDriverInWindow(hit.phase)) {
      const expected = hit.phase.expect.driver;
      if (driver !== expected) {
        findings.push({
          severity: 'error', code: 'driver-mismatch', at: record.at,
          detail: `${hit.phase.id} 期望 ${expected}，实测 ${driver}`
        });
      }
      const expectedAlarms = hit.phase.expect.alarms || [];
      const missing = expectedAlarms.filter(
        name => !(snap.alarms || []).some(a => a.name === name)
      );
      if (missing.length > 0) {
        findings.push({
          severity: 'warn', code: 'phase-alarm-missing', at: record.at,
          detail: `${hit.phase.id} 缺闹钟：${missing.join(', ')}`
        });
      }
    }

    if (previous?.snapshot?.schedule) {
      if (previous.snapshot.schedule.pwmState !== schedule.pwmState) pwmFlips += 1;
      if (previous.snapshot.schedule.smartState !== schedule.smartState) smartFlips += 1;
    }
    previous = record;
  }

  if (scenario.expectedVersion && versions.size > 1) {
    findings.push({
      severity: 'warn', code: 'version-mix', at: records[records.length - 1]?.at || Date.now(),
      detail: `窗口内出现多个版本：${[...versions].join(', ')}（跨版本采样需分段解读）`
    });
  }

  return {
    findings,
    phaseCounts,
    driversSeen: [...driversSeen],
    alarmsSeen,
    diagnosticSources,
    versions: [...versions],
    flips: { pwm: pwmFlips, smart: smartFlips }
  };
}

function expectDriverInWindow(phase) {
  return phase?.expect?.driver && phase.expect.driver !== 'none';
}

// ---- report ----
async function runReport(options) {
  const now = Date.now();
  const { scenario, file, anchored } = loadScenario(options.scenario);
  if (!anchored) console.log(`⚠️ 未找到锚定场景，按模板统计（跨阶段核对已跳过）：${file}`);
  const store = String(options.store || DEFAULT_STORE);
  const durationHours = options.hours ? Number(options.hours) : (scenario.durationHours || 48);
  const windowMs = durationHours * 3600000;
  const { records, skipped } = readRecords(store, windowMs, now);
  const summary = summarizeRecords(records, { now, windowMs });
  const cross = crossCheck(records, scenario);

  console.log(`AC-UST 两天级 soak 报告（场景 ${scenario.id || '(未命名)'}）`);
  console.log(`窗口：${formatTime(summary.window.from)} ~ ${formatTime(summary.window.to)}（${durationHours}h）`);
  console.log(`采样：${summary.totals.samples} 成功 / ${summary.totals.collectorErrors} 采集失败`
    + `（成功率 ${summary.totals.successRate === null ? '—' : (summary.totals.successRate * 100).toFixed(0) + '%'}）`);
  console.log(`版本分布：${summary.byVersion.map(item => `${item.version}×${item.count}`).join('，') || '—'}`);
  if (skipped > 0) console.log(`跳过的坏行：${skipped}`);

  console.log('');
  console.log('阶段覆盖：');
  for (const phase of scenario.phases || []) {
    const count = cross.phaseCounts[phase.id] || 0;
    console.log(`  ${count > 0 ? '✅' : '❌'} ${phase.label || phase.id}：${count} 份`);
  }

  console.log('');
  console.log('驱动覆盖（窗口内实测）：');
  for (const driver of scenario.requireDrivers || []) {
    console.log(`  ${cross.driversSeen.includes(driver) ? '✅' : '❌'} ${driver}`);
  }
  console.log(`  相位翻转：pwm ${cross.flips.pwm} 次 / smart ${cross.flips.smart} 次`);
  console.log(`  观测到的闹钟：${[...cross.alarmsSeen.entries()].map(([name, n]) => `${name}×${n}`).join('，') || '—'}`);
  console.log(`  诊断事件源：${[...cross.diagnosticSources.entries()].map(([name, n]) => `${name}×${n}`).join('，') || '—'}`);

  console.log('');
  const allFindings = [...cross.findings];
  if (allFindings.length === 0) {
    console.log('跨阶段核对：✅ 无违例');
  } else {
    console.log('跨阶段核对违例：');
    for (const item of allFindings) {
      console.log(`  ${SEVERITY_BADGE[item.severity] || '?'} ${item.code} — ${item.detail}（${formatTime(item.at)}）`);
    }
  }

  // 判定：规则引擎发布判据 ⊕ 场景覆盖要求
  const engine = assessRelease(summary, {
    minSamples: options['min-samples'] ? Number(options['min-samples']) : undefined,
    minSuccessRate: options['min-success'] ? Number(options['min-success']) : undefined
  });
  const missingDrivers = (scenario.requireDrivers || []).filter(d => !cross.driversSeen.includes(d));
  const missingPhases = (scenario.phases || []).filter(p => !(cross.phaseCounts[p.id] > 0)).map(p => p.id);
  const crossErrors = cross.findings.filter(item => item.severity === 'error').length;

  let verdict = 'pass';
  const reasons = [...engine.reasons];
  if (crossErrors > 0) {
    verdict = 'fail';
    reasons.unshift(`跨阶段核对 ${crossErrors} 条 error 级违例`);
  }
  if (missingDrivers.length > 0) {
    verdict = verdict === 'fail' ? verdict : 'inconclusive';
    reasons.push(`驱动覆盖缺口：${missingDrivers.join(', ')}（窗口内未观测到在岗）`);
  }
  if (missingPhases.length > 0) {
    verdict = verdict === 'fail' ? verdict : 'inconclusive';
    reasons.push(`阶段覆盖缺口：${missingPhases.join(', ')}（无采样落入该时钟窗）`);
  }
  if (summary.totals.samples < 6) {
    verdict = verdict === 'fail' ? verdict : 'inconclusive';
    reasons.push(`样本不足（${summary.totals.samples} < 6）——两天 soak 应达 100+ 份`);
  }

  console.log('');
  console.log('soak 判据：');
  if (reasons.length === 0) {
    console.log('结论：可推送（窗口内无 error、证据链完整、驱动与阶段全覆盖）');
  } else {
    for (const reason of reasons) console.log(`  - ${reason}`);
    console.log(`结论：${verdict === 'fail' ? '不可推送' : '证据不足，不能判过'}`);
  }
  if (options['release-gate']) {
    process.exitCode = verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 3;
  }
}

// ---- 测试导出（夹具面：纯逻辑，无 IO）----
export {
  phaseWindow,
  phaseAt,
  crossCheck,
  injectionSnippet,
  verifyDistBuild,
  REPAIR_MCP_PLAYBOOK
};

// ---- 入口 ----
async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'help';
  const options = parseArgs(argv.slice(1));

  if (options.help || options.h || command === 'help') {
    console.log([
      '用法：node tools/longrun-mcp.mjs <probe|record|tick|init|phase|report> [选项]',
      '',
      'probe                 打印 Chrome MCP 探针（在扩展 SW 上下文 evaluate_script）',
      'record <file.json|->  录入 MCP 探针输出到账本（--store/--at/--source）',
      'tick [file.json|->]   一轮 MCP 监管闭环：上账 → 修复决策 → 打印 MCP 片段',
      '      --done <rung> --outcome ok|failed --detail <文本>   回写上一轮修复结果',
      '      --repair-grace 秒 / --repair-cooldown 秒 / --repair-max-per-hour N  同 watch',
      '      --json           只输出机器可读决策 JSON',
      'init [--at ms]        模板 → 锚定场景 .test-tmp/longrun/scenario.json',
      'phase [--scenario f]  当前阶段执行单（含 MCP 注入片段）',
      'report [--hours N]    跨阶段核对 + 覆盖矩阵（--release-gate 出退出码）'
    ].join('\n'));
    return;
  }

  switch (command) {
    case 'probe': {
      console.log('# 在 Chrome MCP 里对扩展 service worker 执行 evaluate_script：');
      console.log('#   evaluate_script(function: <下面这段>, serviceWorkerId: <sw-N>)');
      console.log('# 把返回 JSON 存盘后：node tools/longrun-mcp.mjs record <file>');
      console.log('');
      console.log(SW_PROBE);
      break;
    }
    case 'record':
      await runRecord(options);
      break;
    case 'tick':
      await runTick(options);
      break;
    case 'init':
      runInit(options);
      break;
    case 'phase':
      runPhase(options);
      break;
    case 'report':
      await runReport(options);
      break;
    default:
      console.error(`未知子命令：${command}（probe|record|tick|init|phase|report）`);
      process.exitCode = 1;
  }
}

// 仅作为 CLI 入口直接执行时才跑 main（被夹具 import 时静默，只复用导出的纯逻辑）
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(`longrun-mcp 失败：${error?.message || String(error)}`);
    process.exitCode = 1;
  });
}
