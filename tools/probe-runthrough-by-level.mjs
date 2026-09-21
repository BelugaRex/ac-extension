// 探索脚本（不改产品代码）：连转/顶格在各灵敏度档的触发画像。
// 问题：是否应该「只有 10 档才触发连转」？否则会不会一直卡在 25 分钟上限？
// 方法：全部走真实 smart-mode.js 管线（computeSmartOnMinutes / clampAndRoundOnMinutes /
//       RUNTHROUGH 判定），与 tools/probe-diurnal.mjs 同一口径。
// 用法：node tools/probe-runthrough-by-level.mjs [对照连转线] [对照零点]
//   第 1 个参数：假设连转线（如 27），与产品现值对照；
//   第 2 个参数：假设零点（如 23），追加「仅改零点」与「组合」情景，全因子对照；
//   只在探针里注入仿真，不改 smart-mode.js 的任何产品常量。
import smartMode from '../src/shared/smart-mode.js';

const {
  SMART_MODE,
  computeSmartOnMinutes,
  deriveDewPoint,
  clampAndRoundOnMinutes
} = smartMode;

const CYCLE = SMART_MODE.CYCLE_MINUTES; // 30
const kOf = (level) => 0.50 + (level / 10) * 1.0;

// 对照情景：无参数 → 只跑产品现值；给 rt → 加「仅抬线」；再给 comfort →
// 追加「仅改零点」与「组合」，形成全因子对照，便于分离各自贡献。
const rtArg = process.argv[2] !== undefined ? Number(process.argv[2]) : null;
const comfortArg = process.argv[3] !== undefined ? Number(process.argv[3]) : null;
const PROD_RT = SMART_MODE.RUNTHROUGH_OVER_MIN;
const PROD_COMFORT = SMART_MODE.T_COMFORT_C;
const scenarios = [{ rt: PROD_RT, comfort: PROD_COMFORT, tag: '产品现值' }];
if (rtArg !== null && Number.isFinite(rtArg) && rtArg !== PROD_RT) {
  scenarios.push({ rt: rtArg, comfort: PROD_COMFORT, tag: `仅抬线 折算>${rtArg}` });
}
if (comfortArg !== null && Number.isFinite(comfortArg) && comfortArg !== PROD_COMFORT) {
  scenarios.push({ rt: PROD_RT, comfort: comfortArg, tag: `仅零点 ${comfortArg}°C` });
  if (rtArg !== null && Number.isFinite(rtArg) && rtArg !== PROD_RT) {
    scenarios.push({ rt: rtArg, comfort: comfortArg, tag: `组合 折算>${rtArg}+零点${comfortArg}°C` });
  }
}

// ---- 与产品一致的判定（同 probe-diurnal 的 decideFromAtIn；rtMin/comfortC 可注入假设值） ----
function decideFromAtIn(atIn, k, rtMin = PROD_RT, comfortC = PROD_COMFORT) {
  const tRaw = k * SMART_MODE.LOAD_GAIN_MIN_PER_C * (atIn - comfortC);
  const rounded = Math.round(tRaw);
  if (rounded > rtMin) {
    return { on: CYCLE, off: 0, runThrough: true, tRaw };
  }
  const on = clampAndRoundOnMinutes(tRaw);
  return { on, off: CYCLE - on, runThrough: false, tRaw };
}

// ---- 1) 静态阈值：每档的「顶格 25/5 起点」与「连转起点」 ----
function profileFor(rtMin, comfortC) {
  console.log(
    `零点 ${comfortC}°C，增益 ${SMART_MODE.LOAD_GAIN_MIN_PER_C} min/°C，` +
    `连转线 折算>${rtMin}（tRaw≥${(rtMin + 0.5).toFixed(1)}），ON_MAX=${SMART_MODE.ON_MAX} min`
  );
  console.log('\n档位  K     顶格25/5起点(AT)  连转起点(AT)  25/5带宽');
  const sweep = [];
  for (let lv = 0; lv <= 10; lv++) {
    const k = kOf(lv);
    let capAt = null;
    let rtAt = null;
    for (let at = comfortC; at <= 60.0; at += 0.01) {
      const d = decideFromAtIn(at, k, rtMin, comfortC);
      if (capAt === null && d.on === SMART_MODE.ON_MAX && !d.runThrough) capAt = at;
      if (d.runThrough) {
        rtAt = at;
        break;
      }
    }
    const width = rtAt !== null && capAt !== null ? rtAt - capAt : NaN;
    sweep.push({ lv, k, capAt, rtAt, width });
    const fmt = (v) => (v === null ? '不可达' : `${v.toFixed(2)}°C`);
    console.log(
      `${String(lv).padStart(2)}   ${k.toFixed(1)}   ${fmt(capAt).padStart(14)}  ` +
      `${fmt(rtAt).padStart(12)}  ${rtAt === null ? '—' : `${width.toFixed(2)}°C`}`
    );
  }
  return sweep;
}
for (const sc of scenarios) {
  console.log(`\n===== ${sc.tag}：连转线 折算>${sc.rt}，零点 ${sc.comfort}°C =====`);
  profileFor(sc.rt, sc.comfort);
}

// ---- 2) 九月典型日仿真：每档 48 个半点边界的三类分布 ----
// 来源：HKO 九月气候 normals 量级（夜低 27.3 / 午高 33.0），与 probe-diurnal 同曲线。
const HOUR_CURVE = [
  /* 00 */ [28.0, 86, 1.5],
  /* 01 */ [27.8, 87, 1.5],
  /* 02 */ [27.6, 88, 1.5],
  /* 03 */ [27.5, 88, 1.5],
  /* 04 */ [27.4, 89, 1.5],
  /* 05 */ [27.3, 89, 1.5],
  /* 06 */ [27.5, 88, 2.0],
  /* 07 */ [28.2, 85, 2.0],
  /* 08 */ [29.2, 82, 2.5],
  /* 09 */ [30.2, 79, 2.5],
  /* 10 */ [31.0, 76, 2.5],
  /* 11 */ [31.8, 73, 2.5],
  /* 12 */ [32.4, 71, 3.5],
  /* 13 */ [32.8, 70, 3.5],
  /* 14 */ [33.0, 69, 3.5],
  /* 15 */ [32.9, 70, 3.5],
  /* 16 */ [32.5, 72, 3.5],
  /* 17 */ [31.8, 75, 3.0],
  /* 18 */ [31.0, 78, 3.0],
  /* 19 */ [30.2, 80, 2.0],
  /* 20 */ [29.6, 82, 2.0],
  /* 21 */ [29.0, 84, 2.0],
  /* 22 */ [28.5, 85, 1.5],
  /* 23 */ [28.2, 86, 1.5]
];

function simulateDay(level) {
  const baseMs = new Date(2026, 8, 19, 0, 0, 0, 0).getTime(); // 09-19 00:00 本地
  const obs = [];
  for (let d = -1; d <= 1; d++) {
    for (let h = 0; h < 24; h++) {
      obs.push({ t: baseMs + (d * 24 + h) * 3600e3, c: HOUR_CURVE[h][0] });
    }
  }
  const details = [];
  for (let slot = 0; slot < 48; slot++) {
    const nowMs = baseMs + slot * 1800e3;
    const h = Math.floor(slot / 2);
    const [tOut, rh, wind] = HOUR_CURVE[h];
    const dewPoint = deriveDewPoint(tOut, rh);
    const r = computeSmartOnMinutes({
      sensitivity: level,
      observations: obs,
      nowMs,
      dewPointC: dewPoint,
      windSpeedMs: wind
    });
    details.push({ slot, hour: h, on: r.runThrough ? CYCLE : r.onMinutes, run: !!r.runThrough, at: r.atIn });
  }
  return { details };
}

// 按假设连转线对同一天 details 重新分类（与产品管线同一判定式）。
function classify(details, level, rtMin, comfortC) {
  const k = kOf(level);
  const counts = { normal: 0, cap: 0, run: 0 };
  for (const d of details) {
    const dec = decideFromAtIn(d.at, k, rtMin, comfortC);
    if (dec.runThrough) counts.run++;
    else if (dec.on >= SMART_MODE.ON_MAX) counts.cap++;
    else counts.normal++;
  }
  return counts;
}

const dayCache = new Map();
const getDay = (lv) => {
  if (!dayCache.has(lv)) dayCache.set(lv, simulateDay(lv));
  return dayCache.get(lv);
};

console.log('\n--- 九月典型日（normals 曲线）48 个半点边界分布 ---');
for (const sc of scenarios) {
  console.log(`\n[${sc.tag}：连转线 折算>${sc.rt}，零点 ${sc.comfort}°C]`);
  console.log('档位  正常(<25)  顶格25/5  连转30/0');
  for (let lv = 0; lv <= 10; lv++) {
    const counts = classify(getDay(lv).details, lv, sc.rt, sc.comfort);
    console.log(
      `${String(lv).padStart(2)}      ${String(counts.normal).padStart(5)}      ` +
      `${String(counts.cap).padStart(5)}      ${String(counts.run).padStart(5)}`
    );
  }
}

// ---- 3) 档 10 的全天曲线（直观感受顶格带与连转何时出现） ----
const top = getDay(10);
console.log('\n--- 档 10 全天整点边界（EWMA 体感 / 建议） ---');
for (const d of top.details.filter((x) => x.slot % 2 === 0)) {
  const tag = d.run ? '30/0 连转' : `on=${d.on}`;
  console.log(`${String(d.hour).padStart(2)}:00  AT_in=${d.at.toFixed(2)}°C  ${tag}`);
}
