#!/usr/bin/env node
// soak 哨兵：把 48h 无人值守接进代理会话的最后一环。
//
// 代理（Copilot）无法在两轮对话之间自主醒来，但异步终端命令退出时会被自动
// 唤醒。本进程就是这个唤醒器：平时安静轮询，只在四类事件发生时退出——
//   exit 0  ALERT.md 有新增（告警去重后仍发出来了，需要代理看一眼）
//   exit 1  watch 进程死亡（台架自身故障，比插件 bug 更要紧）
//   exit 2  心跳到点（一切正常，醒来发一句进展再重新挂上）
//   exit 3  --max-hours 总时长到点，通知代理出收尾报告
//
// 用法：
//   node tools/soak-sentinel.mjs --pid <watchPid> \
//        [--heartbeat-hours 4] [--max-hours 48] [--interval-sec 60] \
//        [--store .test-tmp/stability]
//
// 设计：log 账本本身就是记忆——代理醒来后读 ALERT.md 增量 + report 即可
// 无损接上，不依赖会话上下文（作者 2026-09-20「每分钟读一次过去一分钟的
// log 维持超长任务」的落地形态：分钟级轮询在哨兵进程里，代理只在事件时醒）。
// 哨兵必须跑在代理会话的异步终端里才能在退出时唤醒代理；watch 本体应
// setsid nohup 独立存活，终端关闭也不中断巡检与记账。

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);

function argValue(name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
}

function argFlag(name) {
  return args.includes(`--${name}`);
}

const store = path.resolve(argValue('store') || '.test-tmp/stability');
const alertFile = path.join(store, 'ALERT.md');
const watchPid = Number(argValue('pid')) || null;
const heartbeatMs = (Number(argValue('heartbeat-hours')) || 4) * 3600000;
const maxMs = (Number(argValue('max-hours')) || 48) * 3600000;
const pollMs = (Number(argValue('interval-sec')) || 60) * 1000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const startTime = Date.now();

function fileBytes() {
  try {
    return fs.statSync(alertFile).size;
  } catch (_) {
    return 0;
  }
}

function watchAlive() {
  if (!watchPid) return true;   // 未点名 pid 时只看护告警文件
  try {
    process.kill(watchPid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function printStatus(event) {
  const lines = [
    `事件: ${event}`,
    `看护时长: ${((Date.now() - startTime) / 3600000).toFixed(1)}h（自 ${new Date(startTime).toLocaleString('zh-CN', { hour12: false })} 起）`,
    `账本目录: ${store}`,
    '接手指引: 读 ALERT.md 新增段 → node tools/stability-watch.mjs report --hours 48',
    'MCP 闭环: node tools/longrun-mcp.mjs probe → MCP evaluate_script(sw-N) →',
    '          node tools/longrun-mcp.mjs tick <probe.json> → 照片段执行',
    '          → tick --done <rung> --outcome ok|failed 回写 → 重新挂哨兵'
  ];
  console.log(lines.join('\n'));
}

// 从挂哨兵那一刻往后看告警，不翻旧账（旧账已在上一轮处理过）
let offset = argFlag('from-start') ? 0 : fileBytes();
let nextHeartbeat = startTime + heartbeatMs;

for (;;) {
  await sleep(pollMs);

  const size = fileBytes();
  if (size > offset) {
    const fd = fs.openSync(alertFile, 'r');
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    offset = size;
    console.log(buf.toString('utf8'));
    printStatus('ALERT.md 新增告警');
    process.exit(0);
  }
  if (size < offset) offset = size;   // 收件箱被人工清空：对齐到新基线

  if (!watchAlive()) {
    printStatus(`watch 进程 (pid ${watchPid}) 已退出`);
    process.exit(1);
  }

  const now = Date.now();
  if (now - startTime >= maxMs) {                 // 总时长判断先于心跳：48h 整点报收尾而非心跳
    printStatus('总时长到点，出收尾报告');
    process.exit(3);
  }
  if (now >= nextHeartbeat) {
    printStatus('心跳：窗口内无新增告警，watch 存活');
    process.exit(2);
  }
}
