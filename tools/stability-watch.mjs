// AC-UST 长期稳定性巡检工具（作者 2026-09-20 需求：自动记录插件长期运行是否稳定，
// 覆盖循环模式 / 智能模式 / 限时运行三个核心功能；bug 修不完就不能推给用户）。
//
// 四种子命令：
//   sample   采一份快照（默认 CDP 直连本地浏览器 SW；--source file 走离线快照），
//            过 rules 引擎判定，追加到 JSONL 账本并打印 findings。
//   watch    按 --interval 秒循环采样，持续记录；error 出现即时告警，Ctrl-C 汇总。
//   report   汇总账本窗口内的稳定性，输出文本/Markdown；--release-gate 给出
//            「能不能推给用户」的结论并以退出码表达（0 可推 / 1 不可推 / 3 证据不足）。
//   self-test 不连浏览器，跑 test/stability-rules-cases.mjs 的规则引擎夹具。
//
// 证据来源：
//   活采（CDP）：浏览器需在 chrome://inspect/#remote-debugging 打开远程调试
//     （Windows 是 edge://inspect）。端口从 ~/.config/*/DevToolsActivePort 自动
//     发现，失败回退 9222；多扩展都有 background.js SW 时用 --extension-id 点名。
//   离线：LevelDB 取证导出（.vscode/skills/planning-with-files/tools/leveldb-forensics.py
//     重建 ac_schedule / ac_diagnostic_log）+ 手工补的快照字段。离线看不到活动
//     闹钟，闹钟类检查降级 unknown（看不到 ≠ 坏）。
//
// 账本：默认 <repo>/.test-tmp/stability/samples-YYYYMMDD.jsonl（.gitignore 已忽略），
// 每行 { kind:'sample'|'collector-error', at, ... }。采集失败与插件故障分开记账：
// collector-error 不进插件健康度分母，但进报告的证据完整率。
//
// 安全边界：本工具只读扩展自己的 storage/alarms，不点击页面、不写 schedule、
// 不碰 dist/。它观察空调计划，绝不代替扩展操作空调。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  evaluateSample,
  summarizeRecords,
  assessRelease,
  normalizeSnapshot
} from './stability-rules.mjs';
import {
  readDevToolsPort,
  listTargets,
  filterServiceWorkers,
  extensionIdOf,
  connectServiceWorker
} from './cdp-min.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_STORE = path.join(ROOT, '.test-tmp', 'stability');

// SW 探针：在扩展 service worker 上下文执行，取计划真相源、诊断日志与活动闹钟。
// wallClockMinutes 必须在这里取（时段白名单按浏览器本地时间解释，工具机可能是
// 另一个时区）。返回纯 JSON（CDP returnByValue 要求可序列化）。
export const SW_PROBE = `(async () => {
  const keys = await chrome.storage.local.get(['ac_schedule', 'ac_diagnostic_log']);
  const alarms = await chrome.alarms.getAll();
  const local = new Date();
  return {
    schedule: keys.ac_schedule ?? null,
    diagnosticLog: Array.isArray(keys.ac_diagnostic_log) ? keys.ac_diagnostic_log : [],
    alarms: alarms.map(a => ({
      name: a.name,
      scheduledTime: Number(a.scheduledTime) || 0,
      periodInMinutes: Number.isFinite(Number(a.periodInMinutes)) ? Number(a.periodInMinutes) : null
    })),
    wallClockMinutes: local.getHours() * 60 + local.getMinutes(),
    meta: {
      extensionId: chrome.runtime.id,
      extensionVersion: chrome.runtime.getManifest().version
    }
  };
})()`;

// ---- 参数解析（零依赖，子命令 + --flag value / --boolean）----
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

const SEVERITY_BADGE = { error: '❌', warn: '⚠️', info: 'ℹ️', unknown: '❓' };

function printFindings(findings) {
  if (findings.length === 0) {
    console.log('✅ 无异常');
    return;
  }
  for (const item of findings) {
    console.log(`${SEVERITY_BADGE[item.severity] || '?'} [${item.feature}] ${item.code} — ${item.detail}`);
  }
}

// ---- 账本 ----
function ensureStore(store) {
  fs.mkdirSync(store, { recursive: true });
}

function storeFile(store, at) {
  const d = new Date(at);
  const pad = n => String(n).padStart(2, '0');
  return path.join(store, `samples-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.jsonl`);
}

function appendRecord(store, record) {
  ensureStore(store);
  fs.appendFileSync(storeFile(store, record.at), `${JSON.stringify(record)}\n`);
}

// 读回窗口内所有记录（按天文件扫描，解析失败的行跳过并计数）。
// longrun-mcp.mjs 的 report 复用同一读取口径（MCP 探针上的是同一本账）。
export function readRecords(store, windowMs, now) {
  if (!fs.existsSync(store)) return { records: [], skipped: 0 };
  const files = fs.readdirSync(store)
    .filter(name => /^samples-\d{8}\.jsonl$/.test(name))
    .sort();
  const from = Number.isFinite(windowMs) && windowMs > 0 ? now - windowMs : 0;
  const records = [];
  let skipped = 0;
  for (const name of files) {
    const text = fs.readFileSync(path.join(store, name), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && Number(record.at) >= from) records.push(record);
      } catch (_) {
        skipped += 1;
      }
    }
  }
  records.sort((a, b) => a.at - b.at);
  return { records, skipped };
}

function lastSampleRecord(store) {
  if (!fs.existsSync(store)) return null;
  const files = fs.readdirSync(store)
    .filter(name => /^samples-\d{8}\.jsonl$/.test(name))
    .sort()
    .reverse();
  for (const name of files) {
    const lines = fs.readFileSync(path.join(store, name), 'utf8')
      .split('\n')
      .filter(line => line.trim())
      .reverse();
    for (const line of lines) {
      try {
        const record = JSON.parse(line);
        if (record?.kind === 'sample') return record;
      } catch (_) { /* 跳过坏行 */ }
    }
  }
  return null;
}

// ---- 采样 ----
async function collectViaCdp(options) {
  const explicitPort = options.port ? Number(options.port) : null;
  const discovered = explicitPort ? null : readDevToolsPort();
  const port = explicitPort || discovered?.port || 9222;
  if (!explicitPort && discovered) {
    console.log(`CDP 端点：${discovered.browser} DevToolsActivePort → ${port}`);
  } else if (explicitPort) {
    console.log(`CDP 端点：--port 指定 → ${port}`);
  } else {
    console.log(`CDP 端点：未发现 DevToolsActivePort，回退默认 → ${port}`);
  }

  const targets = await listTargets(port).catch(error => {
    throw new Error(`连不上 127.0.0.1:${port}：${error.message}。浏览器需在 chrome://inspect/#remote-debugging 打开远程调试`);
  });
  let workers = filterServiceWorkers(targets, options['extension-id'] || null);
  if (workers.length === 0) {
    throw new Error(
      `端口 ${port} 上没有 background.js service worker 目标。`
      + '请确认：浏览器已打开远程调试（chrome://inspect/#remote-debugging）、'
      + '扩展已加载且 SW 存活；多扩展同名时用 --extension-id <32位ID> 点名。'
    );
  }
  if (workers.length > 1 && !options['extension-id']) {
    const list = workers.map(t => `  ${extensionIdOf(t) || '?'}  ${t.url}`).join('\n');
    throw new Error(`发现 ${workers.length} 个 background.js SW，无法判定归属：\n${list}\n用 --extension-id 点名。`);
  }

  let lastError = null;
  for (const target of workers) {
    const session = await connectServiceWorker(target, {}).catch(error => {
      lastError = error;
      return null;
    });
    if (!session) continue;
    try {
      const value = await session.evaluate(SW_PROBE, { timeoutMs: Number(options['probe-timeout']) || 20000 });
      if (!value || typeof value !== 'object') throw new Error('SW 探针返回非对象');
      return { ...value, at: Date.now() };
    } finally {
      session.close();
    }
  }
  throw lastError || new Error('所有候选 SW 探针失败');
}

function collectViaFile(options) {
  const file = path.resolve(String(options.file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const wrapped = raw && typeof raw === 'object'
    ? (raw.ac_schedule || raw.schedule || raw.diagnosticLog || raw.ac_diagnostic_log ? raw : { schedule: raw })
    : raw;
  const snapshot = normalizeSnapshot(wrapped, {
    at: options.at ? Number(options.at) : fs.statSync(file).mtimeMs
  });
  return snapshot;
}

// 采样落账（sample/watch 与 longrun-mcp record 共用的唯一账本语义）：
// 归一化 → 以上一份样本做上下文判定 → 组装记录 → 追加 JSONL。
// snapshot 已是 CDP/文件/MCP 三种来源之一的原始探针输出；options.source 标明来源。
export function recordSample(store, snapshot, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const previous = lastSampleRecord(store);
  const evaluation = evaluateSample(snapshot, previous ? {
    at: previous.at,
    findings: Array.isArray(previous.findings) ? previous.findings : []
  } : null, {
    now,
    warnBurstPerHour: options['warn-per-hour'] ? Number(options['warn-per-hour']) : undefined
  });

  const record = {
    kind: 'sample',
    at: now,
    source: options.source || 'cdp',
    sampleAt: evaluation.snapshot.at,
    activity: evaluation.activity,
    findings: evaluation.findings,
    snapshot: {
      schedule: evaluation.snapshot.schedule,
      diagnosticLog: evaluation.snapshot.diagnosticLog,
      alarms: evaluation.snapshot.alarms,
      wallClockMinutes: evaluation.snapshot.wallClockMinutes,
      meta: evaluation.snapshot.meta
    }
  };
  appendRecord(store, record);
  return { ok: true, record, evaluation };
}

// ---- sample / watch ----
async function runSample(options, { quiet = false } = {}) {
  const now = Date.now();
  const store = String(options.store || DEFAULT_STORE);
  const source = options.source || 'cdp';

  let snapshot = null;
  let collectorError = null;
  try {
    snapshot = source === 'file' ? collectViaFile(options) : await collectViaCdp(options);
  } catch (error) {
    collectorError = error?.message || String(error);
  }

  if (collectorError) {
    const record = { kind: 'collector-error', at: now, source, error: collectorError };
    appendRecord(store, record);
    console.log(`❌ 采集失败（已记 collector-error，不计入插件健康度）：${collectorError}`);
    return { ok: false, record };
  }

  const { record, evaluation } = recordSample(store, snapshot, { now, source, ...options });

  if (!quiet) {
    const version = evaluation.snapshot.meta?.extensionVersion || 'unknown';
    const activityLabel = Object.entries(evaluation.activity)
      .filter(([key, value]) => key !== 'enabled' && key !== 'insideWindow' && value)
      .map(([key]) => key)
      .join(',') || '（三大功能均未在岗：enabled=false）';
    console.log(`采样 ${formatTime(now)}（版本 ${version}，在岗：${activityLabel}）`);
    printFindings(evaluation.findings);
  }
  return { ok: true, record };
}

async function runWatch(options) {
  const intervalSec = options.interval ? Number(options.interval) : 300;
  const maxSamples = options.samples ? Number(options.samples) : Infinity;
  let done = 0;
  let stop = false;
  const stopSignal = () => { stop = true; };
  process.on('SIGINT', stopSignal);
  process.on('SIGTERM', stopSignal);

  console.log(`持续巡检：每 ${intervalSec}s 一份快照，上限 ${Number.isFinite(maxSamples) ? maxSamples : '∞'} 份；Ctrl-C 收尾。`);
  while (!stop && done < maxSamples) {
    const result = await runSample(options, { quiet: false });
    done += 1;
    if (options['stop-on-error'] && result.record?.findings?.some(item => item.severity === 'error')) {
      console.log('出现 error 级 finding，按 --stop-on-error 停止。');
      break;
    }
    if (done >= maxSamples || stop) break;
    await new Promise(resolve => setTimeout(resolve, intervalSec * 1000));
  }
  console.log(`巡检结束：本次 ${done} 份快照。`);
  await runReport(options);
}

// ---- report ----
async function runReport(options) {
  const now = Date.now();
  const store = String(options.store || DEFAULT_STORE);
  const windowMs = options.hours ? Number(options.hours) * 3600000 : 24 * 3600000;
  const { records } = readRecords(store, windowMs, now);
  const summary = summarizeRecords(records, { now, windowMs });

  if (options.format === 'json') {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(renderReport(summary));
  }

  if (options['release-gate']) {
    const assessment = assessRelease(summary, {
      minSamples: options['min-samples'] ? Number(options['min-samples']) : undefined,
      minSuccessRate: options['min-success'] ? Number(options['min-success']) : undefined
    });
    console.log('');
    console.log('发布判据（--release-gate）：');
    if (assessment.reasons.length === 0) {
      console.log('结论：可推送（窗口内无 error、无持续告警、证据链完整）');
    } else {
      for (const reason of assessment.reasons) console.log(`  - ${reason}`);
      console.log(`结论：${assessment.verdict === 'fail' ? '不可推送' : '证据不足，不能判过'}`);
    }
    process.exitCode = assessment.verdict === 'pass' ? 0 : assessment.verdict === 'fail' ? 1 : 3;
  }
}

function renderReport(summary) {
  const lines = [];
  lines.push('AC-UST 长期稳定性巡检报告');
  lines.push(`窗口：${formatTime(summary.window.from)} ~ ${formatTime(summary.window.to)}`);
  lines.push(`采样：${summary.totals.samples} 份成功 / ${summary.totals.collectorErrors} 份采集失败`
    + `（成功率 ${summary.totals.successRate === null ? '—' : (summary.totals.successRate * 100).toFixed(0) + '%'}）`);
  if (summary.byVersion.length > 0) {
    lines.push(`版本分布：${summary.byVersion.map(item => `${item.version}×${item.count}`).join('，')}`);
  }
  lines.push('');
  lines.push('| 功能 | 活跃采样 | ❌ | ⚠️ | 干净 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const [name, stats] of Object.entries(summary.features)) {
    lines.push(`| ${name} | ${stats.active} | ${stats.error} | ${stats.warn} | ${stats.clean} |`);
  }
  lines.push('');
  if (summary.incidents.length === 0) {
    lines.push('事件台账：窗口内无 error/warn 级 finding。');
  } else {
    lines.push('事件台账（按码聚合）：');
    lines.push('| 码 | 级别 | 次数 | 出现采样数 | 首现 | 末现 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const item of summary.incidents) {
      lines.push(`| ${item.code} | ${item.severity} | ${item.count} | ${item.samples} | ${formatTime(item.firstAt)} | ${formatTime(item.lastAt)} |`);
    }
  }
  if (summary.collectorErrorList.length > 0) {
    lines.push('');
    lines.push(`采集失败 ${summary.collectorErrorList.length} 次（不计入插件健康度，但影响证据完整率）：`);
    for (const item of summary.collectorErrorList.slice(-5)) {
      lines.push(`  - ${formatTime(item.at)} ${item.error}`);
    }
  }
  if (summary.latest) {
    lines.push('');
    lines.push(`最新快照 ${formatTime(summary.latest.at)}：`);
    for (const item of summary.latest.findings) {
      lines.push(`  ${SEVERITY_BADGE[item.severity] || '?'} [${item.feature}] ${item.code} — ${item.detail}`);
    }
  }
  return lines.join('\n');
}

// ---- self-test ----
async function runSelfTest() {
  const module = await import('../test/stability-rules-cases.mjs');
  let failed = 0;
  const assertPass = (ok, name, detail) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  ${detail}` : ''}`);
    if (!ok) failed += 1;
  };
  module.runStabilityRulesCases(assertPass);
  console.log('');
  if (failed > 0) {
    console.error(`规则引擎自检失败：${failed} 条`);
    process.exitCode = 1;
    return;
  }
  console.log('规则引擎自检通过');
}

// ---- 入口 ----
async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'sample';
  const options = parseArgs(argv.slice(1));

  if (options.help || options.h || command === 'help') {
    console.log([
      '用法：node tools/stability-watch.mjs <sample|watch|report|self-test> [选项]',
      '',
      'sample  采一份快照并判定（默认 CDP；--source file --file <json> 走离线快照）',
      'watch   持续巡检（--interval 秒，默认 300；--samples N；--stop-on-error）',
      'report  汇总报告（--hours 24；--format text|md|json；--release-gate）',
      'self-test  跑规则引擎夹具（不连浏览器）',
      '',
      '通用：--store <目录>（默认 .test-tmp/stability）--extension-id <32位ID>',
      '      --port <端口>（默认读 DevToolsActivePort，回退 9222）',
      '      --warn-per-hour <n>（warn 突发阈值，默认 6）'
    ].join('\n'));
    return;
  }

  switch (command) {
    case 'sample':
    case 'once': {
      const result = await runSample(options);
      if (!result.ok) process.exitCode = 1;   // 采集失败是工具故障：cron 需要非零码感知
      break;
    }
    case 'watch':
      await runWatch(options);
      break;
    case 'report':
      await runReport(options);
      break;
    case 'self-test':
      await runSelfTest();
      break;
    default:
      console.error(`未知子命令：${command}（sample|watch|report|self-test）`);
      process.exitCode = 1;
  }
}

// 直接执行才跑 CLI；被 longrun-mcp.mjs 等 import 时只导出符号，不触发入口
// （否则 import 方会连带收到本文件的 argv 解析与退出码污染）。
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch (_) {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch(error => {
    console.error(`stability-watch 失败：${error?.message || String(error)}`);
    process.exitCode = 1;
  });
}
