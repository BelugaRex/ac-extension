#!/usr/bin/env node
// GitHub issue 巡检（维护者工具，不进入扩展 ZIP）。
// 用途：公开仓库上用户会把弹窗快照（⚠️ 需要关注 / 🔧 自动修复 / ❌ 故障）报成 issue，
// 本脚本把「开放 issue + 待回应 + 上次巡检以来的新动态」收敛成一份紧凑报告，
// 供维护者每日一眼掌握，不必依赖 GitHub 通知设置。
//
// 用法：
//   node tools/check-issues.mjs            # 人读报告；同时更新 .vscode/issue-watch.json 基线
//   node tools/check-issues.mjs --peek     # 只读报告，不更新基线（适合复查）
//   node tools/check-issues.mjs --json     # 机器可读输出
//
// 无需登录令牌（公开仓库匿名 API 60 次/小时足够）；若设置 GITHUB_TOKEN 则走
// 认证通道（5000 次/小时）。仓库与状态文件路径可用环境变量覆盖：
//   ISSUE_REPO（默认 BelugaRex/ac-ust）、ISSUE_WATCH_STATE（默认 .vscode/issue-watch.json）

import fs from 'node:fs';
import path from 'node:path';

const REPO = process.env.ISSUE_REPO || 'BelugaRex/ac-ust';
const STATE_FILE = path.resolve(
  process.env.ISSUE_WATCH_STATE || '.vscode/issue-watch.json'
);
const OWNER = (process.env.ISSUE_REPO || REPO).split('/')[0];
const PEEK = process.argv.includes('--peek');
const AS_JSON = process.argv.includes('--json');
const DAY_MS = 24 * 60 * 60 * 1000;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

async function getJson(url) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const response = await fetch(url, { headers });
  if (!response.ok) {
    fail(`GitHub API ${response.status} ${response.statusText}：${url}`);
  }
  return response.json();
}

function age(from, to = Date.now()) {
  const days = Math.floor((to - new Date(from).getTime()) / DAY_MS);
  if (days < 1) return '今天';
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { lastRunAt: 0, seen: {} };
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

const state = loadState();
const now = Date.now();
const data = await getJson(
  `https://api.github.com/repos/${REPO}/issues?state=open&per_page=100&sort=created&direction=desc`
);
const openIssues = data.filter((item) => !item.pull_request);

// 两条通道的动态都用 updated_at 粗粒度捕捉：新 issue、新评论、标题编辑。
// 作者为 owner 的 issue（公告类）不算「待回应」，只列出来供提醒自己维护。
const report = [];
for (const issue of openIssues) {
  const seen = state.seen?.[issue.number];
  const updated = new Date(issue.updated_at).getTime();
  const isNew = !seen && issue.created_at >= new Date(now - 7 * DAY_MS).toISOString();
  const hasNewActivity = seen && updated > seen;
  let awaitingOwner = false;
  if (issue.user.login !== OWNER) {
    const comments = await getJson(
      `https://api.github.com/repos/${REPO}/issues/${issue.number}/comments`
    );
    awaitingOwner = !comments.some((comment) => comment.user.login === OWNER);
  }
  report.push({
    number: issue.number,
    title: issue.title,
    author: issue.user.login,
    createdAt: issue.created_at,
    age: age(issue.created_at, now),
    comments: issue.comments,
    awaitingOwner: issue.user.login !== OWNER ? awaitingOwner : false,
    announcement: issue.user.login === OWNER,
    isNew,
    hasNewActivity,
    url: issue.html_url,
    bodyHead: String(issue.body || '').replace(/\s+/g, ' ').slice(0, 100)
  });
}

if (AS_JSON) {
  console.log(JSON.stringify({ repo: REPO, generatedAt: new Date().toISOString(), report }, null, 2));
} else {
  if (report.length === 0) {
    console.log(`✓ ${REPO} 当前没有开放 issue`);
  }
  for (const item of report) {
    const flags = [
      item.isNew ? '新' : '',
      item.hasNewActivity ? '🔄有新动态' : '',
      item.awaitingOwner ? '⏳待回应' : '',
      item.announcement ? '📣公告(own)' : ''
    ].filter(Boolean).join(' ');
    console.log(
      `#${item.number} ${flags} [${item.author} · ${item.age}] `
      + `${item.title}${item.comments > 0 ? `（${item.comments} 条评论）` : ''}`
    );
    if (item.isNew || item.hasNewActivity) {
      console.log(`    ↳ ${item.bodyHead}${item.url}`);
    }
  }
  if (report.length > 0) {
    const awaiting = report.filter((item) => item.awaitingOwner).length;
    const fresh = report.filter((item) => item.isNew || item.hasNewActivity).length;
    console.log(`\n合计 ${report.length} 个开放 issue：⏳待回应 ${awaiting} 个，新动态 ${fresh} 个`);
  }
}

if (!PEEK) {
  const seen = { };
  for (const item of report) {
    const source = openIssues.find((issue) => issue.number === item.number);
    seen[item.number] = source.updated_at;
  }
  saveState({ lastRunAt: now, seen });
}
