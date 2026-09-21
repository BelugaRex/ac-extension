// 0.9.43 零点 25→23 夹具重钉验算脚本：所有数值直接来自真实 smart-mode.js 模块输出。
// 用法：node tools/probe-zero23.mjs
import smartMode from '../src/shared/smart-mode.js';

const rtNight = new Date(2026, 8, 9, 22, 30, 0, 0).getTime();
const rtNoon = new Date(2026, 8, 9, 13, 0, 0, 0).getTime();

console.log('SMART_MODE.T_COMFORT_C =', smartMode.SMART_MODE.T_COMFORT_C);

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
  ['edgeLower 25.8    s10 T25.8      dew=auto24', {
    sensitivity: 10, temperature: 25.8,
    observations: [{ t: rtNight, c: 25.8 }], nowMs: rtNight
  }],
  ['edgeUpper 26.0    s10 T26.0      dew=auto24', {
    sensitivity: 10, temperature: 26.0,
    observations: [{ t: rtNight, c: 26.0 }], nowMs: rtNight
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

// 连转门槛注释数值：满档/档位5 需要的体感温度与折合室内温度（露点回退 24）
const e24 = smartMode.vaporPressureFromDewPoint(24);
const atOffset = 0.33 * e24 - 4; // w=0
for (const K of [1.5, 1.0]) {
  const atNeeded = smartMode.SMART_MODE.T_COMFORT_C + 26.5 / (2 * K);
  console.log(`K=${K}: runThrough 需 AT >= ${atNeeded.toFixed(2)}°C，露点24静风折合室内 T = ${(atNeeded - atOffset).toFixed(2)}°C (0.33e(24)=${(0.33 * e24).toFixed(2)})`);
}
