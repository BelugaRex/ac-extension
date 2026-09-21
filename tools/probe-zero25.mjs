// 0.9.44-dev 零点 23→25 夹具重钉验算脚本：所有数值直接来自真实 smart-mode.js 模块输出。
// 自检三重：
//   S1 常量守卫——模块 T_COMFORT_C 必须是 25，防止对错构建跑数；
//   S2 独立复算——用脚本内联 Magnus/Steadman（不调用模块函数）重算 HKO 用例，
//      与模块输出对拍到 1e-9，证明「模块→脚本」链路一致；
//   S3 边界反证——二分求连转翻转温度，核对与注释门槛（体感 34.17/38.75°C）一致。
// 用法：node tools/probe-zero25.mjs
import smartMode from '../src/shared/smart-mode.js';

const rtNight = new Date(2026, 8, 9, 22, 30, 0, 0).getTime();
const rtNoon = new Date(2026, 8, 9, 13, 0, 0, 0).getTime();

let failed = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};

// ---- S1 常量守卫 ----
check('S1 T_COMFORT_C === 25', smartMode.SMART_MODE.T_COMFORT_C === 25,
  `got ${smartMode.SMART_MODE.T_COMFORT_C}`);

// ---- 夹具全量（与 0.9.43 probe-zero23 同一用例集，零点变 25 后的期望值） ----
const fixtures = [
  ['smartDefault      s5  T30        dew=auto24', {
    sensitivity: 5, temperature: 30,
    observations: [{ t: rtNight, c: 30 }], nowMs: rtNight
  }],
  ['smartPrecise      s10 T25        dew=auto24', {
    sensitivity: 10, temperature: 25,
    observations: [{ t: rtNight, c: 25 }], nowMs: rtNight
  }],
  ['smartCold         s5  T18        dew=auto24', {
    sensitivity: 5, temperature: 18,
    observations: [{ t: rtNight, c: 18 }], nowMs: rtNight
  }],
  ['smartHot          s10 T35        dew=auto24', {
    sensitivity: 10, temperature: 35,
    observations: [{ t: rtNight, c: 35 }], nowMs: rtNight
  }],
  ['edgeLower 27.8    s10 T27.8      dew=auto24', {
    sensitivity: 10, temperature: 27.8,
    observations: [{ t: rtNight, c: 27.8 }], nowMs: rtNight
  }],
  ['edgeUpper 28.0    s10 T28.0      dew=auto24', {
    sensitivity: 10, temperature: 28.0,
    observations: [{ t: rtNight, c: 28.0 }], nowMs: rtNight
  }],
  ['hotLineMid        s5  T27        dew=auto24', {
    sensitivity: 5, temperature: 27,
    observations: [{ t: rtNight, c: 27 }], nowMs: rtNight
  }],
  ['hotLineLow        s0  T27        dew=auto24', {
    sensitivity: 0, temperature: 27,
    observations: [{ t: rtNight, c: 27 }], nowMs: rtNight
  }],
  ['hotHumidS7        s7  T29 dew=26', {
    sensitivity: 7, temperature: 29,
    observations: [{ t: rtNight, c: 29 }], nowMs: rtNight, dewPointC: 26
  }],
  ['hotDryS7          s7  T29 dew=18', {
    sensitivity: 7, temperature: 29,
    observations: [{ t: rtNight, c: 29 }], nowMs: rtNight, dewPointC: 18
  }],
  ['belowLineHumid    s5  T26.5 dew=26', {
    sensitivity: 5, temperature: 26.5,
    observations: [{ t: rtNight, c: 26.5 }], nowMs: rtNight, dewPointC: 26
  }],
  ['belowLineDry      s5  T26.5 dew=18', {
    sensitivity: 5, temperature: 26.5,
    observations: [{ t: rtNight, c: 26.5 }], nowMs: rtNight, dewPointC: 18
  }],
  ['smartSolarNoon    s10 T32.5      dew=auto24', {
    sensitivity: 10, temperature: 32.5,
    observations: [{ t: rtNoon, c: 32.5 }], nowMs: rtNoon
  }],
  ['ewmaRunThrough    s10 seq+4      dew=auto24', {
    sensitivity: 10, temperature: 34.4,
    observations: [
      { t: rtNight - 10 * 60000, c: 34.4 },
      { t: rtNight - 70 * 60000, c: 34.8 },
      { t: rtNight - 130 * 60000, c: 35.2 },
      { t: rtNight - 190 * 60000, c: 35.9 }
    ], nowMs: rtNight
  }],
  ['e2e-step4 29.9    s10 T29.9 dew=10 w=0', {
    sensitivity: 10, temperature: 29.9,
    observations: [{ t: rtNight, c: 29.9 }], nowMs: rtNight,
    dewPointC: 10, windSpeedMs: 0
  }],
  ['e2e-step4 32.3    s10 T32.3 dew=10 w=0', {
    sensitivity: 10, temperature: 32.3,
    observations: [{ t: rtNight, c: 32.3 }], nowMs: rtNight,
    dewPointC: 10, windSpeedMs: 0
  }],
  ['HKO 32.6/RH67     s5  T=32.6 dew=逆推 w=16km/h', (() => {
    const w = smartMode.parseTseungKwanOWeather({
      temperatureCsv: '\uFEFFDate time,Automatic Weather Station,Air Temperature(degree Celsius)\r\n'
        + '202608241510,Sai Kung,33.3\r\n202608241510,Clear Water Bay,32.6\r\n',
      humidityCsv: 'Date time,Automatic Weather Station,Relative Humidity(percent)\n'
        + '202608241510,HK Observatory,73\n202608241510,Clear Water Bay,67\n',
      windCsv: 'Date time,Automatic Weather Station,Direction,Speed,Gust\n'
        + '202608241510,Sai Kung,South,10,21\n202608241510,Tseung Kwan O,Southwest,16,26\n'
    });
    return {
      sensitivity: 5, temperature: w.temperature,
      observations: [{ t: rtNight, c: w.temperature }], nowMs: rtNight,
      dewPointC: w.dewPoint, windSpeedMs: w.windSpeedMs
    };
  })()],
  ['HKO 32.6/RH55     s5  T=32.6 dew=逆推 w=16km/h', (() => {
    const w = smartMode.parseTseungKwanOWeather({
      temperatureCsv: '\uFEFFDate time,Automatic Weather Station,Air Temperature(degree Celsius)\r\n'
        + '202608241510,Sai Kung,33.3\r\n202608241510,Clear Water Bay,32.6\r\n',
      humidityCsv: 'Date time,Automatic Weather Station,Relative Humidity(percent)\n'
        + '202608241510,HK Observatory,73\n202608241510,Clear Water Bay,55\n',
      windCsv: 'Date time,Automatic Weather Station,Direction,Speed,Gust\n'
        + '202608241510,Sai Kung,South,10,21\n202608241510,Tseung Kwan O,Southwest,16,26\n'
    });
    return {
      sensitivity: 5, temperature: w.temperature,
      observations: [{ t: rtNight, c: w.temperature }], nowMs: rtNight,
      dewPointC: w.dewPoint, windSpeedMs: w.windSpeedMs
    };
  })()]
];

for (const [name, input] of fixtures) {
  const d = smartMode.computeSmartOnMinutes(input);
  console.log(
    `${name}  =>  tRaw=${d.tRaw?.toFixed(4)} atIn=${d.atIn?.toFixed(3)} `
    + `runThrough=${d.runThrough === true} on=${d.onMinutes} off=${d.offMinutes}`
  );
}

// ---- S2 独立复算：内联 Magnus/Steadman，不经过模块函数，对拍 HKO RH55 用例 ----
{
  const T = 32.6, RH = 55, windKmh = 16;
  const es = 6.112 * Math.exp((17.67 * T) / (T + 243.5));   // 饱和水汽压
  const e = es * RH / 100;                                   // 实际水汽压
  const ln = Math.log(e / 6.112);
  const td = (243.5 * ln) / (17.67 - ln);                    // Magnus 逆推露点
  const eTd = 6.112 * Math.exp((17.67 * td) / (td + 243.5)); // 正向回算水汽压
  const atIn = T + 0.33 * eTd - 0.7 * (windKmh / 3.6) - 4;   // Steadman
  const tRaw = 1.0 * 2 * (atIn - 25);                        // K=1.0（档5），零点 25
  const w = smartMode.parseTseungKwanOWeather({
    temperatureCsv: '\uFEFFDate time,Automatic Weather Station,Air Temperature(degree Celsius)\r\n'
      + '202608241510,Sai Kung,33.3\r\n202608241510,Clear Water Bay,32.6\r\n',
    humidityCsv: 'Date time,Automatic Weather Station,Relative Humidity(percent)\n'
      + '202608241510,HK Observatory,73\n202608241510,Clear Water Bay,55\n',
    windCsv: 'Date time,Automatic Weather Station,Direction,Speed,Gust\n'
      + '202608241510,Sai Kung,South,10,21\n202608241510,Tseung Kwan O,Southwest,16,26\n'
  });
  const d = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: w.temperature,
    observations: [{ t: rtNight, c: w.temperature }], nowMs: rtNight,
    dewPointC: w.dewPoint, windSpeedMs: w.windSpeedMs
  });
  const atOk = Math.abs(d.atIn - atIn) < 1e-9;
  const tOk = Math.abs(d.tRaw - tRaw) < 1e-9;
  check('S2 独立复算 atIn 对拍', atOk, `inline=${atIn.toFixed(6)} module=${d.atIn.toFixed(6)}`);
  check('S2 独立复算 tRaw 对拍', tOk, `inline=${tRaw.toFixed(6)} module=${d.tRaw.toFixed(6)}`);
}

// ---- S3 连转边界二分：s10（K=1.5）单点/露点24 下 30/0 翻转温度 ----
{
  let lo = 25, hi = 35; // lo 侧应非连转，hi 侧应连转
  const isRT = (t) => smartMode.computeSmartOnMinutes({
    sensitivity: 10, temperature: t,
    observations: [{ t: rtNight, c: t }], nowMs: rtNight
  }).runThrough === true;
  if (isRT(lo) || !isRT(hi)) {
    check('S3 二分前提', false, `lo=${lo} rt=${isRT(lo)}, hi=${hi} rt=${isRT(hi)}`);
  } else {
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (isRT(mid)) hi = mid; else lo = mid;
    }
    const flip = (lo + hi) / 2;
    // 理论翻转点：rounded(K·2·(AT−25)) > 27 ⇔ AT ≥ 27.5/(K·2)+25；露点24 → 0.33e≈9.84，静风 → T = AT − 0.33·e(24) + 4
    const e24 = 6.112 * Math.exp((17.67 * 24) / (24 + 243.5));
    const tTheory = 27.5 / (1.5 * 2) + 25 - 0.33 * e24 + 4;
    check('S3 连转翻转温度 vs 理论', Math.abs(flip - tTheory) < 1e-6,
      `flip=${flip.toFixed(4)} theory=${tTheory.toFixed(4)}`);
  }
  // 档 5（K=1.0）连转门槛：AT ≥ 27.5/(1.0·2)+25 = 38.75°C；露点24单点 → 室外 T ≥ 32.91°C 才连转。
  // （首版断言误用「室内等价」对照，已修正；0.9.45 连转线上调后上侧样例从 32.5°C 移到 33°C。）
  const e24 = 6.112 * Math.exp((17.67 * 24) / (24 + 243.5));
  const flipS5 = 27.5 / (1.0 * 2) + 25 - 0.33 * e24 + 4;
  const below = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 32,
    observations: [{ t: rtNight, c: 32 }], nowMs: rtNight
  });
  const above = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 33,
    observations: [{ t: rtNight, c: 33 }], nowMs: rtNight
  });
  check('S3 档5 门槛下 32°C 不连转', below.runThrough !== true, `on=${below.onMinutes}`);
  check('S3 档5 门槛上 33°C 连转', above.runThrough === true, `flipTheory=${flipS5.toFixed(4)}`);
}

console.log(failed === 0 ? '\n自检全部通过' : `\n自检失败 ${failed} 项`);
process.exitCode = failed === 0 ? 0 : 1;
