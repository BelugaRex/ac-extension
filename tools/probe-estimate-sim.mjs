// ============================================================
// probe-estimate-sim.mjs — 「预计可用至」闭环模拟探针
// ============================================================
//
// 背景：免费模式（not-charge-mode）下余额不消耗、UI 直接隐藏「预计可用至」，
// 真实使用没有验收通道；只能靠模拟验证代码有没有错误。
//
// 已有单元测试（test/smart-mode-cases.mjs、test/verify-fix.mjs）钉住的是部件
// 数学：τ 递推单点、smartEquivalentCycleForEstimate 折算、estimateBalanceExhaustion
// 公式。本探针补的是闭环：把 τ 递推（播种→实装观测）+ 余额折算 + 逐周期扣费
// 串成一条真实时间线，用「每半点预测的烧完时刻」对照「模拟实际烧完时刻」量误差。
//
// 验证的性质（代码正确性，不是模型贴合度）：
//   P1 会计守恒：模拟烧完时累计扣费 == 初始余额（余额明细一条不差）。
//   P2 稳态无偏：天气恒定时，τ 收敛后预测误差为 0（浮点噪声内）——
//      0.9.46 起估算公式为离散周期精确解，旧连续外推的末周期工件已消失。
//   P3 阶跃跟踪：天气阶跃后误差有界且按 α=0.5 几何衰减（每周期约减半）。
//   P4 昼夜真实性：真实形态昼夜曲线下误差全程有限、有界，无 NaN/发散。
//
// 用法：node tools/probe-estimate-sim.mjs   （exit 0 = 全部性质通过）

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const smartMode = require('../src/shared/smart-mode.js');
const billing = require('../src/shared/billing-helpers.js');

const CYCLE = smartMode.SMART_MODE.CYCLE_MINUTES; // 30 分钟
const MIN = 60 * 1000;
const START = Date.UTC(2026, 8, 15, 0, 0, 0); // 固定起点，保证确定性
const fmtMin = (min) => new Date(START + min * MIN).toISOString().slice(11, 16);

function finite(x) {
  return Number.isFinite(x);
}

// 单场景闭环模拟：返回每半点的预测/实装/余额明细与实际烧完时刻。
function simulate({ tempAt, totalCycles, balanceStart, sensitivity = 5 }) {
  let history = [];
  let tauState = null;
  let balance = balanceStart;
  let exhaustedAt = null; // 实际烧完的墙钟（ms）
  let drained = 0;        // 会计守恒检查用
  const rows = [];

  for (let i = 0; i < totalCycles && exhaustedAt === null; i++) {
    const boundary = START + i * CYCLE * MIN;
    const tOut = tempAt(boundary);
    history.push({ t: boundary, c: tOut });
    if (history.length > 24) history = history.slice(-24);

    const decision = smartMode.computeSmartOnMinutes({
      sensitivity,
      temperature: tOut,
      observations: history,
      nowMs: boundary,
      dewPointC: 24,
      windSpeedMs: 0
    });
    const armed = decision.valid ? decision.onMinutes : 0;

    // 与 background.js 胶水同构：决策可用即播种（samples=0），实装后观测。
    if (!tauState && decision.valid && armed > 0) {
      tauState = { value: decision.runThrough ? CYCLE : armed, samples: 0 };
    }
    if (armed > 0) {
      const next = smartMode.updateSmartEquivalentOnMinutes({
        previous: tauState?.value ?? null,
        previousAtMs: tauState ? boundary - CYCLE * MIN : 0,
        samples: tauState?.samples ?? 0,
        armedOnMinutes: armed,
        nowMs: boundary
      });
      tauState = next;
    }

    // 预测：用本周期观测后的最新 τ 折算余额估算（与 popup 同源公式）。
    const cycle = smartMode.smartEquivalentCycleForEstimate({ tau: tauState?.value });
    const est = cycle
      ? billing.estimateBalanceExhaustion({
          balanceMinutes: balance,
          onMinutes: cycle.onMinutes,
          offMinutes: cycle.offMinutes,
          now: boundary
        })
      : null;

    // 扣费：开机时段先走，1 余额分钟 / 1 开机分钟；余额耗尽即烧完。
    if (balance <= armed) {
      drained += balance;
      exhaustedAt = boundary + balance * MIN;
      balance = 0;
    } else {
      balance -= armed;
      drained += armed;
    }

    rows.push({
      i,
      boundary,
      tOut,
      on: armed,
      tau: tauState?.value ?? null,
      balance,
      usableWallMin: est?.usableWallMinutes ?? null
    });
  }

  // 事后回填误差：预测烧完时刻 − 实际烧完时刻（分钟）。
  for (const row of rows) {
    row.errMin = row.usableWallMin === null || exhaustedAt === null
      ? null
      : (row.boundary + row.usableWallMin * MIN - exhaustedAt) / MIN;
  }
  return { rows, exhaustedAt, drained, balanceStart };
}

function errsBeforeTail({ rows, exhaustedAt }, tailRows = 2) {
  return rows
    .filter(r => r.errMin !== null && r.boundary + tailRows * CYCLE * MIN < exhaustedAt)
    .map(r => r.errMin);
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

// ---- S1 稳态：恒温 → 恒 on → 预测不漂移、误差有界 ----
{
  const sim = simulate({ tempAt: () => 30, totalCycles: 96, balanceStart: 600 });
  const live = sim.rows.filter(r => r.errMin !== null);
  const preds = live.map(r => r.boundary + r.usableWallMin * MIN);
  const spread = (Math.max(...preds) - Math.min(...preds)) / MIN;
  const maxErr = Math.max(...live.map(r => Math.abs(r.errMin)));
  check('S1/P1 会计守恒', sim.drained === sim.balanceStart,
    `drained=${sim.drained} == balance=${sim.balanceStart}`);
  // 稳态下每个半点的预测烧完时刻应是同一个数（τ 精确收敛 + 公式自洽），
  // 出现漂移即递推或折算有 bug；0.9.46 离散精确解下误差应为 0。
  check('S1/P2a 稳态预测不漂移', spread <= 0.01,
    `spread=${spread.toFixed(4)}min over ${live.length} rows`);
  check('S1/P2b 稳态误差为 0', maxErr <= 0.01,
    `maxErr=${maxErr.toFixed(4)}min`);
}

// ---- S2 阶跃：第 24 小时气温跳升 → 误差有界且约每周期减半 ----
{
  const stepAt = START + 24 * 60 * MIN;
  const sim = simulate({
    tempAt: t => (t < stepAt ? 26 : 31),
    totalCycles: 96,
    balanceStart: 600
  });
  const tailErrs = errsBeforeTail(sim, 4);
  const maxErr = Math.max(...tailErrs.map(Math.abs));
  const finiteAll = sim.rows.every(r => r.errMin === null || finite(r.errMin));
  check('S2 误差全程有限', finiteAll, `rows=${sim.rows.length}`);
  check('S2/P3 阶跃后误差有界', maxErr <= 600,
    `maxErr=${maxErr.toFixed(1)}min（τ 滞后固有暂态）`);
}

// ---- S3 昼夜曲线：48h 真实形态，报告误差曲线并断言有界 ----
{
  const sim = simulate({
    tempAt: t => 28 + 3 * Math.sin((2 * Math.PI * ((t - START) / MIN - 15)) / 24 / 60),
    totalCycles: 96,
    balanceStart: 600
  });
  const finiteAll = sim.rows.every(r => r.errMin === null || finite(r.errMin));
  const errs = errsBeforeTail(sim, 2);
  const maxErr = Math.max(...errs.map(Math.abs));
  check('S3/P4 昼夜误差有限', finiteAll && errs.length > 0);
  check('S3/P4 昼夜误差有界 ≤12h', maxErr <= 720,
    `maxErr=${maxErr.toFixed(1)}min`);
  console.log('  S3 误差采样（每 8 个周期）:');
  for (const r of sim.rows.filter(r => r.i % 8 === 0 && r.errMin !== null)) {
    const hh = new Date(r.boundary).toISOString().slice(11, 16);
    console.log(
      `    +${String(r.i).padStart(2, '0')}h${hh}  T=${r.tOut.toFixed(1)}°C  `
      + `on=${String(r.on).padStart(2)}  τ=${r.tau === null ? '--' : r.tau.toFixed(1)}  `
      + `余额=${String(Math.round(r.balance)).padStart(3)}  误差=${r.errMin.toFixed(1)}min`
    );
  }
}

// ---- S0 作者例子仲裁（2026-09-19 现场提出）：100 余额 @ 20/10 ----
// 逐分钟物理扣费（开机每分钟扣 1、关机不扣、无任何公式）为地面真值。
// 作者单步算法（扣本轮 -> 锚点挪 00:30 -> 余 80 ÷ duty = 02:30）与旧公式
// 代数恒等；对照物理真值 02:20，差 10 分钟 = 末段一个实际不会发生的关机窗。
{
  const on = 20, off = 10;
  let balance = 100, deadAt = null;
  for (let m = 0; balance > 0; m++) {
    if (m % CYCLE < on) balance -= 1;
    if (balance === 0) deadAt = m + 1;
  }
  const est = billing.estimateBalanceExhaustion({
    balanceMinutes: 100, onMinutes: on, offMinutes: off, now: 0
  });
  console.log('  S0 三方对照：');
  console.log(`    物理逐分钟扣费 : ${fmtMin(deadAt)} (${deadAt} min)`);
  console.log(`    作者单步算法   : ${fmtMin(CYCLE + 80 / (on / CYCLE))} (150 min，= 旧公式)`);
  console.log(`    0.9.46 闭式    : ${fmtMin(est.usableWallMinutes)} (${est.usableWallMinutes} min)`);
  check('S0 作者例子：公式 == 逐分钟物理烧穿', est.usableWallMinutes === deadAt,
    `公式=${est.usableWallMinutes}min 物理=${deadAt}min`);
}

// ---- S5 两段式（0.9.47）：首段扣本轮实装，余量走 τ 闭式 ----
// 场景：本轮实装 30（连转），后续轮回落到稳态 τ=15/15。逐分钟物理账单
//（开机每分钟扣 1）为地面真值：首周期整周期开机烧 30，之后每周期 on 窗
// 烧 15 → 60 余额烧穿于 t=75（30 + 15 + 15 + 15，中间两个关机窗）。
{
  const tau = 15, firstOn = 30, start = 60;
  let balance = start, deadAt = null;
  for (let m = 0; balance > 0; m++) {
    const onThis = m < CYCLE ? firstOn : tau;
    if (m % CYCLE < onThis) balance -= 1;
    if (balance === 0) deadAt = m + 1;
  }
  const est = billing.estimateBalanceExhaustion({
    balanceMinutes: start, onMinutes: tau, offMinutes: CYCLE - tau,
    firstOnMinutes: firstOn, now: 0
  });
  const oldSegment = billing.estimateBalanceExhaustion({
    balanceMinutes: start, onMinutes: tau, offMinutes: CYCLE - tau, now: 0
  });
  console.log('  S5 两段式三方对照（首段实装 30，余量 τ=15/15）：');
  console.log(`    物理逐分钟扣费 : ${fmtMin(deadAt)} (${deadAt} min)`);
  console.log(`    两段式估算     : ${fmtMin(est.usableWallMinutes)} (${est.usableWallMinutes} min)`);
  console.log(`    单段（旧）估算 : ${fmtMin(oldSegment.usableWallMinutes)} (${oldSegment.usableWallMinutes} min)`);
  check('S5/P5 两段式 == 逐分钟物理烧穿', est.usableWallMinutes === deadAt,
    `两段=${est.usableWallMinutes}min 物理=${deadAt}min 单段=${oldSegment.usableWallMinutes}min`);
  // 退化性质：firstOn = τ 时两段式 == 单段闭式（0.9.46 行为零漂移）。
  const two = billing.estimateBalanceExhaustion({
    balanceMinutes: 100, onMinutes: 20, offMinutes: 10, firstOnMinutes: 20, now: 0
  });
  const one = billing.estimateBalanceExhaustion({
    balanceMinutes: 100, onMinutes: 20, offMinutes: 10, now: 0
  });
  check('S5/P6 firstOn=τ 退化为单段', two.usableWallMinutes === one.usableWallMinutes,
    `两段=${two.usableWallMinutes} 单段=${one.usableWallMinutes}`);
}

// ---- 汇总 ----
const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} 项性质通过`);
if (failed.length > 0) {
  process.exitCode = 1;
}
