// 探索脚本（不改产品代码）：昼夜开机时长剖析 + 候选杠杆对比。
// 基线（A）直接调用真实 smart-mode.js 的 computeSmartOnMinutes；
// 变体（B/C/D）在脚本侧复用模块返回的 atIn 做偏移后走同一套钳制/取整/连转管线，
// 管线函数（clampAndRoundOnMinutes / RUNTHROUGH 判定）同样取自真实模块，保证口径一致。
// 用法：node tools/probe-diurnal.mjs
import smartMode from '../src/shared/smart-mode.js';

const {
  SMART_MODE,
  computeSmartOnMinutes,
  vaporPressureFromDewPoint,
  deriveDewPoint,
  clampAndRoundOnMinutes
} = smartMode;

// ---- 典型 9 月香港昼夜曲线：按小时给出气温/湿度/风 ----
// 来源：HKO 九月气候 normals 量级（夜低 27.3 / 午高 33.0），夜间高湿、午后海风。
// 0.9.48 起温湿源已由将军澳换清水湾（白天实测低约 2.4°C / 湿 14 个 RH 点），本
// 曲线保持 normals 量级不变；换站差可由脚本的杠杆偏移（B/C/D 变体）按 ΔT 复核。
const HOUR_CURVE = [
  //        T      RH   wind(m/s)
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

const DAY_START = 8;   // 白天窗口 [08:00, 22:00)
const NIGHT_START = 22; // 夜间窗口 [22:00, 08:00)

// ---- 与产品一致的连转判定（四舍五入后 > 27 → 30/0） ----
function decideFromAtIn(atIn, k) {
  const tRaw = k * SMART_MODE.LOAD_GAIN_MIN_PER_C * (atIn - SMART_MODE.T_COMFORT_C);
  const roundedRaw = Math.round(tRaw);
  if (roundedRaw > SMART_MODE.RUNTHROUGH_OVER_MIN) {
    return { on: SMART_MODE.CYCLE_MINUTES, off: 0, tRaw, runThrough: true };
  }
  const on = clampAndRoundOnMinutes(tRaw);
  return { on, off: SMART_MODE.CYCLE_MINUTES - on, tRaw, runThrough: false };
}

// ---- 候选杠杆（脚本侧 what-if，只动体感输入，其余管线不变） ----
const LEVERS = {
  A: { label: 'A 现状（零点25 / K=1.0 / 湿度不封顶）', shift: () => 0 },
  // B：白天体感偏置 −2°C（10:00–17:59 边界生效 → 白天少开约 4 分钟/周期）
  B: { label: 'B 白天偏置 −2°C（10–18h）', shift: (hour) => (hour >= 10 && hour < 18 ? -2 : 0) },
  // C：湿度项封顶——0.33e 超过 6°C 的部分不再计入（对昼/夜同时生效）
  C: { label: 'C 湿度项封顶 min(0.33e, 6°C)', shift: () => 0, capE: 6 },
  // D：纯夜间额外开 +4 分钟（22:00–07:59 边界生效）
  D: { label: 'D 夜间 +4 min（22–08h）', shift: () => 0, nightBoost: (hour) => (hour >= 22 || hour < 8 ? 4 : 0) },
  // E：B + D 组合（白天减、夜间加，重分配而非全局增减）
  E: { label: 'E 组合：白天 −2°C（10–18h）+ 夜间 +4 min（22–08h）', shift: (hour) => (hour >= 10 && hour < 18 ? -2 : 0), nightBoost: (hour) => (hour >= 22 || hour < 8 ? 4 : 0) },
  // F：全时段 AT −2°C。零点 23 时代此列预演「零点 25」（K·2·(AT−25) ≡ K·2·((AT−2)−23)）；
  // 模块零点已改 25 后，基线 A 即零点 25，本列等价于零点 27（保留作对照）。
  F: { label: 'F 全时段 AT−2°C（现等价零点27）', shift: () => -2 }
};

function runDay(sensitivity, dayOffsetMin = 0) {
  // 构造 3 天观测序列（前一日 + 当日 + 后一日同曲线），保证全天决策点 EWMA 都有足够新鲜的观测
  const baseMs = new Date(2026, 8, 18, 0, 0, 0, 0).getTime(); // 09-18 00:00 本地（脚本仅用相对权重）
  const obs = [];
  for (let d = -1; d <= 1; d++) {
    for (let h = 0; h < 24; h++) {
      obs.push({ t: baseMs + (d * 24 + h) * 3600e3, c: HOUR_CURVE[h][0] });
    }
  }

  const k = 0.50 + (sensitivity / 10) * 1.0;
  const rows = [];
  for (let slot = 0; slot < 48; slot++) {
    const nowMs = baseMs + slot * 1800e3; // 当天 00:00–23:30
    const h = Math.floor(slot / 2);
    const [tOut, rh, wind] = HOUR_CURVE[h];
    const dewPoint = deriveDewPoint(tOut, rh);
    const r = computeSmartOnMinutes({
      sensitivity,
      observations: obs,
      nowMs,
      dewPointC: dewPoint,
      windSpeedMs: wind
    });
    const e = vaporPressureFromDewPoint(dewPoint);
    const eTerm = SMART_MODE.VAPOR_COEF * e;

    // 基线 A：直接用模块决策
    const onA = r.runThrough ? 30 : r.onMinutes;

    // 变体：脚本侧按偏移后 atIn 走同一管线
    const mk = (atShift, nightBoostFn, capE) => {
      let atShifted = r.atIn + atShift;
      if (capE !== undefined && eTerm > capE) atShifted -= (eTerm - capE);
      let d = decideFromAtIn(atShifted, k);
      if (nightBoostFn) {
        const boost = nightBoostFn(h);
        // 只在非连转且真有加成时修改决策：连转 30 已是上限，加成不应把它钳回 25
        if (boost > 0 && !d.runThrough) {
          d.on = Math.min(SMART_MODE.ON_MAX, d.on + boost);
          d.off = SMART_MODE.CYCLE_MINUTES - d.on;
        }
      }
      return d.on;
    };

    rows.push({
      slot, hour: h, half: slot % 2 ? '30' : '00',
      tOut, dewPoint, tIn: r.tIn, atIn: r.atIn, eTerm,
      on: {
        A: onA,
        B: mk(LEVERS.B.shift(h), null),
        C: mk(0, null, LEVERS.C.capE),
        D: mk(0, LEVERS.D.nightBoost),
        E: mk(LEVERS.E.shift(h), LEVERS.E.nightBoost),
        F: mk(LEVERS.F.shift(h), null)
      }
    });
  }
  return rows;
}

function agg(rows, key, night) {
  const sel = rows.filter(r => night
    ? (r.hour >= NIGHT_START || r.hour < DAY_START)
    : (r.hour >= DAY_START && r.hour < NIGHT_START));
  const total = sel.reduce((s, r) => s + r.on[key], 0);
  return { total, mean: total / sel.length, n: sel.length };
}

const sensitivity = 5; // 档 5 → K=1.0（popup 默认）
const rows = runDay(sensitivity);

console.log(`K = ${0.50 + sensitivity / 10 * 1.0}（灵敏度档 ${sensitivity}），零点 ${SMART_MODE.T_COMFORT_C}°C，增益 ${SMART_MODE.LOAD_GAIN_MIN_PER_C} min/°C`);
console.log('时刻   T_out  Td     T_in(EWMA)  AT_in  0.33e |  A现  B昼减  C湿帽  D夜增  E组合  F零25');
for (const r of rows.filter(x => x.slot % 2 === 0)) {
  const hh = String(r.hour).padStart(2, '0');
  console.log(
    `${hh}:00  ${r.tOut.toFixed(1)}  ${r.dewPoint.toFixed(1)}  ${r.tIn.toFixed(2)}       ${r.atIn.toFixed(2)}  ${r.eTerm.toFixed(2)} |  ` +
    `${String(r.on.A).padStart(2)}    ${String(r.on.B).padStart(2)}     ${String(r.on.C).padStart(2)}     ${String(r.on.D).padStart(2)}     ${String(r.on.E).padStart(2)}     ${String(r.on.F).padStart(2)}`
  );
}

console.log('\n--- 聚合（每 30 分钟周期的平均 ON 分钟数） ---');
for (const key of ['A', 'B', 'C', 'D', 'E', 'F']) {
  const day = agg(rows, key, false), night = agg(rows, key, true);
  const total = day.total + night.total;
  console.log(
    `${LEVERS[key].label}\n` +
    `   白天(08–22) 均值 ${day.mean.toFixed(1)} min/周期（合计 ${day.total} min） | ` +
    `夜间(22–08) 均值 ${night.mean.toFixed(1)} min/周期（合计 ${night.total} min） | 全天 ${total} min | 昼/夜比 ${(day.mean / night.mean).toFixed(2)}`
  );
}

// 连转（30/0）出现的边界数（基线 A）
const rtCount = rows.filter(r => r.on.A === 30).length;
console.log(`\n基线 A 连转（30/0）边界数：${rtCount}/48`);
