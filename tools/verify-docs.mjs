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

import { readFile, readdir, stat } from 'node:fs/promises';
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

// 只取某个二级标题到下一个二级标题之间的正文。清册里若出现示例表，全文件扫描会把
// 示例行的首个反引号单元格误当成路径；限定小节同时也让「路径必须列在受保护文件表
// 里」这件事变得可断言。
function extractSection(source, heading) {
  const start = source.indexOf(`## ${heading}`);
  if (start < 0) return null;
  const rest = source.slice(start);
  const next = rest.indexOf('\n## ', 1);
  return next < 0 ? rest : rest.slice(0, next);
}

async function verifyProtectedFiles() {
  const registry = await read(REGISTRY);
  check(registry !== null, 'protected file registry exists', REGISTRY);
  if (registry === null) return;

  const section = extractSection(registry, '受保护文件');
  check(section !== null, 'registry has a 受保护文件 section', REGISTRY);
  if (section === null) return;

  // 行形如：| `.vscode/xxx.md` | 用途 | 理由 |
  const rows = [...section.matchAll(/^\|\s*`([^`]+)`\s*\|([^|]*)\|/gm)]
    .map((match) => ({ path: match[1].trim(), purpose: match[2].trim() }));

  check(rows.length > 0, 'registry table lists at least one protected path', `${rows.length}`);
  for (const row of rows) {
    // 0 字节也算存在：空占位可能是作者尚未回填，不是可删的临时物。
    check(await exists(row.path), 'protected file exists', row.path);
  }

  // 前缀策略显式断言，而不是静默过滤掉不合规条目——过滤等于漏检。
  const outsideVscode = rows.map((row) => row.path)
    .filter((entry) => !entry.startsWith(`${VSCODE_DIR}/`));
  check(outsideVscode.length === 0,
    'registry paths all live under .vscode/ (extend the checker if this changes)',
    outsideVscode.join(', '));

  // DOM 存档从清册派生，而不是在代码里再抄一份名单：清册新增第三个原始 DOM 存档
  // 时，防护层检查会自动覆盖它，而不是只查存在性却跳过 0444/标头。
  // 可机读线索只有「用途」列：两条原始存档都是「UST 房控页 …」，其余受保护文件
  // 都不是页面快照（其中一条写「同上」，所以不能只认 `DOM` 字样）。
  const domArchives = rows
    .filter((row) => row.purpose.includes('房控页') || row.purpose.includes('DOM'))
    .map((row) => row.path);
  check(domArchives.length >= 2,
    'registry marks the raw DOM archives in its purpose column',
    `只识别到 ${domArchives.length} 条；请在用途列写明「UST 房控页」或扩展选择器`);
  for (const entry of domArchives) {
    const source = await read(entry);
    check(source !== null, 'DOM archive exists', entry);
    if (source === null) continue;
    // 结构判定而非字节偏移：允许标头被重写，也允许前置空行或 BOM。
    check(/<!--[\s\S]{0,600}受保护文件/.test(source.slice(0, 800)),
      'DOM archive keeps the protection header', entry);
    // 判「没有写位」而不是精确 0444：0400 / 0440 等只读位同样合格。
    const bits = await mode(entry);
    check(bits !== null && (bits & 0o222) === 0,
      'DOM archive is read-only (no write bit)', `${entry} = ${bits?.toString(8)}`);
  }
}

// ---------------------------------------------------------------
// 2) 三件套预算：硬上限失败，软目标只警告
// ---------------------------------------------------------------
// 2026-09-20 上调（作者指示「优化一下三件套的上限」）。原值 task_plan 120/180、
// findings 260/360、progress 180/240。上调理由：三份按用途分工后，task_plan 长期贴着
// 软目标运行、findings 的耐久事实面（PWM/智能天气/占空比/诊断/测试治理）本身在增长，
// 每次交接都要先压缩才动笔，反而挤掉当前状态与风险说明。上调同时保留 2:3 的软/硬比例
// 与「超出软目标先去重」的纪律——提高天花板不等于放宽容积。
// 注意：本表与 `.vscode/ac-ust指北.md` 的预算句是两份手写真相源，改这里必须同步改那
// 一句（无交叉断言兜底）。
const SUITE_BUDGETS = [
  { file: 'task_plan.md', soft: 150, hard: 225 },
  { file: 'findings.md', soft: 320, hard: 480 },
  { file: 'progress.md', soft: 240, hard: 360 }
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

async function verifyArchives() {
  let entries = [];
  try {
    entries = (await readdir(path.join(repositoryRoot, ARCHIVE_DIR)))
      .filter((name) => name.endsWith('.md'))
      .sort();
  } catch {
    entries = [];
  }
  check(entries.length >= 2,
    'archives directory holds archived planning files', `${entries.length}`);

  const contents = [];
  for (const name of entries) {
    const source = await read(`${ARCHIVE_DIR}/${name}`);
    check((source?.length ?? 0) > 500, 'archive is non-empty', name);
    contents.push(source ?? '');
  }

  // 不指名具体文件：归档轮换、改名、继续切分都不应让检查失败，但这两条不变量
  // 必须有文件承载。各版本 ZIP SHA-256 在工作区内的唯一副本就在归档里——
  // ZIP 不入 Git，`.vscode/` 又被 gitignore。
  const all = contents.join('\n');
  check(/ZIP SHA-256 `[0-9a-f]{64}`/.test(all),
    'some archive retains full ZIP SHA-256 values (ZIP is not in git)');
  check(all.includes('冷启动先验'),
    'some archive retains content compressed out of findings.md');
}

// ---------------------------------------------------------------
// 4) 指北：当前架构不变量必须写下来，过期表述必须清掉
// ---------------------------------------------------------------

const ZHINAN = `${VSCODE_DIR}/ac-ust指北.md`;

// 只做**正向断言**：要求当前真值出现在指北里，不禁止提及被替换掉的旧值。
// 早先的写法用 `!includes(旧串)`，结果把「已从 :10/:50 改为 :25/:55」这类**记录
// 决策**的合法文字判成违规，也把「决定不显示过渡态标识」这种该被记下来的决策
// 变成禁区，自相矛盾。正向断言同样能挡住「指北还停在旧值」，而且允许记录历史。
// 残余风险：指北若同时写旧值和新值且旧值放在肯定句里，本检查看不出——由人工复核。
const ZHINAN_REQUIRED = [
  'updateSmartEquivalentOnMinutes',
  'smartEquivalentCycleForEstimate',
  'isSmartNoRunSentinel',
  '`offMinutes === 0`',
  '`duty = on/(on+off)`',
  '`weather.fetchedAt`',
  '`:25`/`:55`',
  'PAGE_TIMER_WRITE_TIMEOUT_MS`（80s',
  'PAGE_TIMER_EXTEND_MIN_SLACK_MS',
  'smart-runthrough-extend-skipped',
  'leveldb-forensics.py',
  'duty-scalar-test.py',
  'verify-docs.mjs'
];

async function verifyZhinan() {
  const source = await read(ZHINAN);
  check(source !== null, 'zhinan exists', ZHINAN);
  if (source === null) return;

  for (const needle of ZHINAN_REQUIRED) {
    check(source.includes(needle), 'zhinan documents current invariant', needle);
  }

  // 受保护文件硬约束段必须仍在（防护层 3）。
  check(source.includes('受保护文件'), 'zhinan keeps the protected-files clause');
}

// ---------------------------------------------------------------
// 5) 源码交叉校验：文档声称的事实必须与源码一致
// ---------------------------------------------------------------

async function verifySourceAgreement() {
  const smartPhase = await read('src/background/scheduling/smart-phase.js');
  check(
    typeof smartPhase === 'string'
      && smartPhase.includes('setMinutes(25')
      && smartPhase.includes('setMinutes(55'),
    'smart-phase.js prefetch slots are :25/:55'
  );

  const billing = await read('src/shared/billing-helpers.js');
  if (typeof billing === 'string') {
    // off 必须走严格转换：`Number(null) === 0` 会把「字段缺失」静默当成
    // off = 0（连轴转、duty = 1），返回一个明确乐观的估算而不是 null。
    check(billing.includes('const off = finiteMinutes(offMinutes);'),
      'billing converts offMinutes strictly (missing must not become 0)');
    check(/off === null \|\| off < 0/.test(billing),
      'billing guard rejects missing off but accepts off === 0 (run-through duty = 1)');
  } else {
    check(false, 'billing-helpers.js readable');
  }

  const smartMode = await read('src/shared/smart-mode.js');
  if (typeof smartMode === 'string') {
    // 切片靠位置（模块末尾的 IIFE return）。模块内一旦出现更靠后的 `return {`，
    // 切片会指错地方——先自校验切片里含一个必然导出的符号，避免静默假通过。
    const exported = smartMode.slice(smartMode.lastIndexOf('\n  return {'));
    check(exported.includes('SMART_MODE'),
      'smart-mode.js export block extraction is sane',
      '切片内应含 SMART_MODE');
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

  // 指北声明的闹钟职责必须都能在 background.js 找到。字符类含数字，因为
  // `ac-close-tab-` 这类动态前缀在运行时会拼上数字 id。指北只读一次。
  const zhinan = await read(ZHINAN);
  const background = await read('src/background/background.js');
  const alarms = typeof background === 'string'
    ? new Set([...background.matchAll(/'((?:ac-)[a-z0-9_-]+)'/g)].map((match) => match[1]))
    : new Set();
  const declaredAlarms = typeof zhinan === 'string'
    ? [...new Set([...zhinan.matchAll(/`((?:ac-)[a-z0-9_-]+)`/g)].map((m) => m[1]))]
    : [];
  check(declaredAlarms.length > 0, 'zhinan declares alarm responsibilities');
  for (const alarm of declaredAlarms) {
    check(alarms.has(alarm), 'declared alarm exists in background.js', alarm);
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
// 7) 未推送状态：只断言「已声明」，不比对数字
// ---------------------------------------------------------------

async function verifyUnpushedNote() {
  // 早先比对「领先 N 个提交」的精确数字，但那个数字每提交一次就漂移一次，是纯粹的
  // 维护税（本项目已为它改过四次）。改为断言两个文件都声明了未推送状态，并把数字
  // 从文档里去掉——消除这类错误，而不是持续修它。
  for (const file of ['task_plan.md', 'progress.md']) {
    const source = await read(`${PLAN_DIR}/${file}`);
    check(typeof source === 'string' && /未\s*push|未推送/.test(source),
      `${file} states that the branch has unpushed commits`);
  }
}

// ---------------------------------------------------------------

async function main() {
  await verifyProtectedFiles();
  await verifySuiteBudget();
  await verifyArchives();
  await verifyZhinan();
  await verifySourceAgreement();
  await verifyVersionAgreement();
  await verifyUnpushedNote();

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
