#!/usr/bin/env node

// ============================================================
// verify-docs.mjs — 规划文档与治理约束的可执行检查器
// ============================================================
//
// 定位：与 `tools/verify-architecture.mjs` 同级的源码级门禁，只校验
// `.vscode/` 下的规划三件套、指北与受保护文件，不触碰产品运行时。
//
// 为什么需要它（2026-09-11 实测）：`findings.md` 曾达 356 行（硬上限 360）、
// `progress.md` 249 行（**已超硬上限 240**），`task_plan.md` 同时停在三个版本
// 状态上并残留过期风险；指北还写着早已改掉的 `:10`/`:50` 天气槽位。人工靠肉眼
// 看不出这些漂移，故固化为可执行断言。
//
// 两类断言：
//   - 硬断言：违反即 exit 1。只放真正的不变量（受保护文件存在性、防护层、
//     三件套硬上限、归档承接、指北当前不变量、源码交叉校验、版本一致性）。
//   - 软断言：只警告不失败。放会随版本/提交自然变化的数字（软目标、未推送提交数）。
//
// 设计约束：所有断言必须**与版本号无关**——不写死 0.9.x。版本一致性以
// `manifest.json` 为唯一真相源反查文档。

import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, '..');

const VSCODE_DIR = '.vscode';
const PLAN_DIR = `${VSCODE_DIR}/skills/planning-with-files`;
const ARCHIVE_DIR = `${PLAN_DIR}/archives`;

const failures = [];
const warnings = [];
let checksRun = 0;

function check(condition, description, details = '') {
  checksRun += 1;
  if (condition) return;
  failures.push(details ? `${description}: ${details}` : description);
}

function warn(condition, description, details = '') {
  if (condition) return;
  warnings.push(details ? `${description}: ${details}` : description);
}

async function read(relativePath) {
  try {
    return await readFile(path.join(repositoryRoot, relativePath), 'utf8');
  } catch {
    return null;
  }
}

async function exists(relativePath) {
  try {
    await stat(path.join(repositoryRoot, relativePath));
    return true;
  } catch {
    return false;
  }
}

async function mode(relativePath) {
  try {
    const info = await stat(path.join(repositoryRoot, relativePath));
    return info.mode & 0o777;
  } catch {
    return null;
  }
}

function lineCount(source) {
  if (source === null) return 0;
  const normalized = source.endsWith('\n') ? source.slice(0, -1) : source;
  return normalized.split('\n').length;
}

// ---------------------------------------------------------------
// 1) 受保护文件：清册是入口，其余条目从清册解析，避免两处各写一份名单
// ---------------------------------------------------------------

const REGISTRY = `${VSCODE_DIR}/_PROTECTED-FILES.md`;

async function verifyProtectedFiles() {
  const registry = await read(REGISTRY);
  check(registry !== null, 'protected file registry exists', REGISTRY);
  if (registry === null) return;

  // 清册表格行形如：| `.vscode/xxx.md` | 用途 | 理由 |
  const listed = [...registry.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)]
    .map((match) => match[1].trim())
    .filter((entry) => entry.startsWith(`${VSCODE_DIR}/`));

  check(listed.length > 0, 'registry lists at least one protected path', `${listed.length}`);
  for (const entry of listed) {
    // 0 字节也算存在：空占位可能是作者尚未回填，不是可删的临时物。
    check(await exists(entry), 'protected file exists', entry);
  }

  // 防护层 1 + 2：原始 DOM 存档必须带 HTML 注释标头且为只读位。
  const domArchives = [`${VSCODE_DIR}/开机+已设置好定时.md`, `${VSCODE_DIR}/关机.md`];
  for (const entry of domArchives) {
    const source = await read(entry);
    check(source !== null, 'DOM archive exists', entry);
    if (source === null) continue;
    check(
      source.startsWith('<!--') && source.slice(0, 400).includes('受保护文件'),
      'DOM archive keeps the protection header',
      entry
    );
    const bits = await mode(entry);
    check(bits === 0o444, 'DOM archive is read-only (0444)', `${entry} = ${bits?.toString(8)}`);
  }
}

// ---------------------------------------------------------------
// 2) 三件套预算：硬上限失败，软目标只警告
// ---------------------------------------------------------------

const SUITE_BUDGETS = [
  { file: 'task_plan.md', soft: 120, hard: 180 },
  { file: 'findings.md', soft: 260, hard: 360 },
  { file: 'progress.md', soft: 180, hard: 240 }
];

async function verifySuiteBudget() {
  for (const { file, soft, hard } of SUITE_BUDGETS) {
    const relativePath = `${PLAN_DIR}/${file}`;
    const source = await read(relativePath);
    check(source !== null, 'planning file exists', relativePath);
    if (source === null) continue;
    const lines = lineCount(source);
    check(lines <= hard, `${file} within hard cap`, `${lines} > ${hard}`);
    warn(lines <= soft, `${file} within soft target`, `${lines} > ${soft}（硬上限 ${hard}）`);
  }
}

// ---------------------------------------------------------------
// 3) 归档承接：被压缩掉的历史必须仍可追溯
// ---------------------------------------------------------------

const ARCHIVE_BASELINES = [
  'progress-v0.5.6-v0.7.0.md',
  'progress-v0.7.0-v0.8.1.md'
];

async function verifyArchives() {
  for (const name of ARCHIVE_BASELINES) {
    const source = await read(`${ARCHIVE_DIR}/${name}`);
    check(source !== null && source.length > 500, 'baseline archive is non-empty', name);
  }

  // 2026-09-11 去重时被压缩掉的两份逐字原文。ZIP 不入 Git、`.vscode` 又在
  // .gitignore 里，各版本 ZIP SHA-256 在工作区内的唯一副本就是这份归档。
  const findingsArchive = await read(`${ARCHIVE_DIR}/findings-2026-09-11-pre-merge.md`);
  check(
    findingsArchive !== null && findingsArchive.length > 5000,
    'pre-merge findings archive is non-empty',
    `${findingsArchive?.length ?? 0} chars`
  );
  check(
    typeof findingsArchive === 'string' && findingsArchive.includes('冷启动先验'),
    'pre-merge findings archive retains merged-away sections'
  );

  const progressArchive = await read(`${ARCHIVE_DIR}/progress-2026-09-11-pre-merge.md`);
  check(
    progressArchive !== null && progressArchive.length > 5000,
    'pre-merge progress archive is non-empty',
    `${progressArchive?.length ?? 0} chars`
  );
  check(
    typeof progressArchive === 'string' && /ZIP SHA-256 `[0-9a-f]{64}`/.test(progressArchive),
    'pre-merge progress archive retains full ZIP SHA-256 values'
  );
}

// ---------------------------------------------------------------
// 4) 指北：当前架构不变量必须写下来，过期表述必须清掉
// ---------------------------------------------------------------

const ZHINAN = `${VSCODE_DIR}/ac-ust指北.md`;

const ZHINAN_REQUIRED = [
  'updateSmartEquivalentOnMinutes',
  'smartEquivalentCycleForEstimate',
  '`offMinutes === 0`',
  '`duty = on/(on+off)`',
  '`weather.fetchedAt`',
  'leveldb-forensics.py',
  'duty-scalar-test.py',
  'verify-docs.mjs'
];

const ZHINAN_FORBIDDEN = [
  ['`:10`/`:50`', '天气预取槽位已是 :25/:55'],
  ['过渡态标识', '作者已定不显示任何「数据积累中」类标识'],
  ['PAGE_TIMER_WRITE_TIMEOUT_MS=60000', '探针上限已是 80000']
];

async function verifyZhinan() {
  const source = await read(ZHINAN);
  check(source !== null, 'zhinan exists', ZHINAN);
  if (source === null) return;

  for (const needle of ZHINAN_REQUIRED) {
    check(source.includes(needle), 'zhinan documents current invariant', needle);
  }
  for (const [needle, why] of ZHINAN_FORBIDDEN) {
    check(!source.includes(needle), 'zhinan drops superseded wording', `${needle} — ${why}`);
  }

  // 受保护文件硬约束段必须仍在（防护层 3）。
  check(source.includes('受保护文件'), 'zhinan keeps the protected-files clause');
}

// ---------------------------------------------------------------
// 5) 源码交叉校验：文档声称的事实必须与源码一致
// ---------------------------------------------------------------

async function verifySourceAgreement() {
  const smartPhase = await read('smart-phase.js');
  check(
    typeof smartPhase === 'string'
      && smartPhase.includes('setMinutes(25')
      && smartPhase.includes('setMinutes(55'),
    'smart-phase.js prefetch slots are :25/:55'
  );

  const billing = await read('billing-helpers.js');
  if (typeof billing === 'string') {
    // 只校验守卫行本身：注释里会提到被替换掉的旧守卫 off <= 0，不算违规。
    const guardLines = billing
      .split('\n')
      .filter((line) => line.includes('!Number.isFinite(off)'));
    check(guardLines.length === 1, 'billing guard appears exactly once', `${guardLines.length}`);
    check(
      guardLines.length === 1 && guardLines[0].includes('off < 0'),
      'billing guard accepts off === 0 (run-through duty = 1)',
      guardLines[0]?.trim()
    );
  } else {
    check(false, 'billing-helpers.js readable');
  }

  const smartMode = await read('smart-mode.js');
  if (typeof smartMode === 'string') {
    const exported = smartMode.slice(smartMode.lastIndexOf('return {'));
    check(
      exported.includes('updateSmartEquivalentOnMinutes'),
      'smart-mode.js exports updateSmartEquivalentOnMinutes'
    );
    check(
      exported.includes('smartEquivalentCycleForEstimate'),
      'smart-mode.js exports smartEquivalentCycleForEstimate'
    );
    check(
      smartMode.includes('EQUIVALENT_ON_SEED_MINUTES: 10'),
      'smart-mode.js seeds equivalent-on at 10 minutes'
    );
  } else {
    check(false, 'smart-mode.js readable');
  }

  const verifyFix = await read('test/verify-fix.mjs');
  check(
    typeof verifyFix === 'string' && verifyFix.includes('连轴转 offMinutes=0 折算 duty=1'),
    'verify-fix pins run-through duty = 1'
  );

  const smartModeCases = await read('test/smart-mode-cases.mjs');
  const tauCases = typeof smartModeCases === 'string'
    ? (smartModeCases.match(/smart-tau:/g) ?? []).length
    : 0;
  check(tauCases >= 7, 'smart-mode-cases pins the τ estimator', `${tauCases} assertions`);

  // 指北声明的闹钟职责必须都能在 background.js 找到。
  const background = await read('background.js');
  const alarms = typeof background === 'string'
    ? [...new Set([...background.matchAll(/'(ac-[a-z-]+)'/g)].map((match) => match[1]))]
    : [];
  const declaredAlarms = typeof (await read(ZHINAN)) === 'string'
    ? [...new Set([...(await read(ZHINAN)).matchAll(/`(ac-[a-z-]+)`/g)].map((m) => m[1]))]
    : [];
  check(declaredAlarms.length > 0, 'zhinan declares alarm responsibilities');
  for (const alarm of declaredAlarms) {
    check(alarms.includes(alarm), 'declared alarm exists in background.js', alarm);
  }
}

// ---------------------------------------------------------------
// 6) 版本一致性：manifest.json 是唯一真相源，文档必须跟上
// ---------------------------------------------------------------

async function verifyVersionAgreement() {
  const manifest = await read('manifest.json');
  let version = null;
  try {
    version = JSON.parse(manifest ?? '{}').version ?? null;
  } catch {
    version = null;
  }
  check(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version),
    'manifest.json exposes a semver version', String(version));
  if (typeof version !== 'string') return;

  // 必须按完整令牌匹配：`includes()` 会让 0.9.15 满足 0.9.1，于是 manifest 回退
  // 到短版本号而文档残留长版本号时静默通过。前后禁止紧邻数字或点。
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const versionPattern = new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`);
  for (const file of ['task_plan.md', 'progress.md']) {
    const source = await read(`${PLAN_DIR}/${file}`);
    check(
      typeof source === 'string' && versionPattern.test(source),
      `${file} references the manifest version`,
      `期望出现完整版本令牌 ${version}`
    );
  }
}

// ---------------------------------------------------------------
// 7) 软断言：会随提交自然变化的数字
// ---------------------------------------------------------------

async function verifyCommitDrift() {
  const state = await read(`${PLAN_DIR}/progress.md`);
  const plan = await read(`${PLAN_DIR}/task_plan.md`);
  const stated = [state, plan]
    .filter((source) => typeof source === 'string')
    .map((source) => source.match(/`origin`\s*\*\*(\d+)\s*个提交/)?.[1])
    .filter((value) => value !== undefined)
    .map(Number);
  // 解析不到就报警告，不静默返回：静默空跑会让这条检查在被改写措辞后永久失效，
  // 而它正是当初抓到「文档写 11、实际 12」的那条。
  if (stated.length === 0) {
    warn(false, 'stated unpushed commit count was parsed from the planning files',
      '未匹配到「`origin` **N 个提交」句式，本项检查已失效');
    return;
  }

  const unique = [...new Set(stated)];
  warn(unique.length === 1, 'planning files agree on unpushed commit count', unique.join(' vs '));

  let actual = null;
  try {
    actual = Number(execFileSync(
      'git',
      ['rev-list', '--count', 'origin/beta-rex..HEAD'],
      { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim());
  } catch {
    return; // 无 remote 或无上游：无法比对，不算违规
  }
  warn(
    unique.length === 1 && unique[0] === actual,
    'stated unpushed commit count matches git',
    `文档 ${unique.join('/')} vs 实际 ${actual}`
  );
}

// ---------------------------------------------------------------

async function main() {
  await verifyProtectedFiles();
  await verifySuiteBudget();
  await verifyArchives();
  await verifyZhinan();
  await verifySourceAgreement();
  await verifyVersionAgreement();
  await verifyCommitDrift();

  for (const warning of warnings) {
    console.log(`  ! ${warning}`);
  }

  if (failures.length > 0) {
    console.error(`Documentation verification failed (${failures.length}/${checksRun} checks):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Documentation verification passed (${checksRun} checks${warnings.length ? `, ${warnings.length} warnings` : ''}).`);
}

main().catch((error) => {
  console.error(`Documentation verification could not run: ${error.stack || error.message}`);
  process.exitCode = 1;
});
