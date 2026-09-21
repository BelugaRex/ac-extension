#!/usr/bin/env node
// 全量测试入口：任何改动后运行一次，覆盖插件全部可自动化功能面。
//
// 默认档（源码档，不触碰 dist/，符合指北「开发期间不运行 build.sh」纪律）：
//   node test/run-all.mjs
// 完整档（候选冻结 / 发版前）：
//   node test/run-all.mjs --with-build
//
// 环境受限、需按需手跑的项不在本脚本内（见 test/README.md）：
//   - xvfb-run -a node test/e2e-background-timer.cjs [dist]（需 Xvfb 虚拟显示）
//   - node test/e2e-verify.cjs / e2e-background-repair.cjs（需桌面环境）
//   - node test/weather-live-smoke.cjs（需外网）

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const withBuild = process.argv.includes('--with-build');
const node = process.execPath;

const baseSteps = [
  { name: '图标契约 verify-icon.py', cmd: 'python3', args: ['test/verify-icon.py'] },
  { name: '架构门禁 verify-architecture.mjs', cmd: node, args: ['tools/verify-architecture.mjs'] },
  { name: '文档门禁 verify-docs.mjs', cmd: node, args: ['tools/verify-docs.mjs'] },
];
const buildStep = { name: '构建 dist/ + ZIP (build.sh)', cmd: 'bash', args: ['build.sh'] };
const sourceSuite = [
  { name: '单元回归 verify-fix.mjs', cmd: node, args: ['test/verify-fix.mjs'] },
  { name: 'Picker E2E（源码 content.js）', cmd: node, args: ['test/e2e-picker-ok.cjs'] },
];
const distSuite = [
  { name: 'Picker E2E（dist/content.js）', cmd: node, args: ['test/e2e-picker-ok.cjs', 'dist/src/content/content.js'] },
];

const steps = withBuild
  ? [...baseSteps, buildStep, ...sourceSuite, ...distSuite]
  : [...baseSteps, ...sourceSuite];

function lastLines(text, count) {
  const lines = text.split('\n').filter(line => line.trim() !== '');
  return lines.slice(-count).join('\n');
}

console.log(`AC-UST 全量测试（${withBuild ? '完整档：含 build.sh + dist 双跑' : '源码档：不触碰 dist/'}）`);
console.log('');

const failures = [];
for (const [index, step] of steps.entries()) {
  process.stdout.write(`[${index + 1}/${steps.length}] ${step.name} — `);
  const result = spawnSync(step.cmd, step.args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status === 0) {
    console.log(`PASS\n${lastLines(output, 1) || '(无输出)'}\n`);
  } else {
    failures.push(step.name);
    console.log(`FAIL (exit ${result.status ?? `signal ${result.signal}`})\n${lastLines(output, 40)}\n`);
  }
}

console.log('='.repeat(72));
if (failures.length > 0) {
  console.error(`全量测试失败：${failures.length}/${steps.length} 项未通过`);
  for (const name of failures) console.error(`  FAIL ${name}`);
  process.exit(1);
}
console.log(`全量测试通过：${steps.length}/${steps.length} 项（${withBuild ? '完整档' : '源码档'}）`);
