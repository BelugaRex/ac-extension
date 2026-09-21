import smartMode from '../src/shared/smart-mode.js';

export function runSmartModeCases(assertPass) {
  // K 映射（档位 0→0.50，档位 10→1.50，档位 5→1.00 即作者标定基准）
  assertPass(Math.abs(smartMode.sensitivityToK(0) - 0.50) < 1e-9, 'smart: K(档位0)=0.50');
  assertPass(Math.abs(smartMode.sensitivityToK(10) - 1.50) < 1e-9, 'smart: K(档位10)=1.50');
  assertPass(Math.abs(smartMode.sensitivityToK(5) - 1.00) < 1e-9, 'smart: K(档位5)=1.00');
  assertPass(smartMode.sensitivityToK(-1) === 0.50, 'smart: K 下限截断到 0.50');
  assertPass(smartMode.sensitivityToK(11) === 1.50, 'smart: K 上限截断到 1.50');
  assertPass(smartMode.sensitivityToK(undefined) === 0.50, 'smart: K 非法输入回退 0.50');

  const normalizeSmartSensitivity = smartMode.normalizeSmartSensitivity;
  assertPass(typeof normalizeSmartSensitivity === 'function',
    'smart: 灵敏度兼容归一化由 smart-mode.js 提供共享纯函数');
  if (typeof normalizeSmartSensitivity === 'function') {
    assertPass([
      [undefined, 5],
      [Number.NaN, 5],
      [-1, 0],
      [4.5, 5],
      [10, 10],
      [50, 5],
      [100, 10]
    ].every(([input, expected]) => normalizeSmartSensitivity(input) === expected),
    'smart: 灵敏度归一化覆盖非法值、边界、四舍五入与旧版 0~100 值');
  }

  // 水汽压（Magnus 公式）
  assertPass(Math.abs(smartMode.vaporPressureFromDewPoint(25) - 31.67) < 0.5,
    'smart: 露点 25°C → 水汽压 ≈31.7 hPa');

  // 室内温度估计（纯 EWMA：0.9.41 移除太阳项——宿舍可拉窗帘，直射得热可忽略）
  const rtNight = new Date(2026, 8, 9, 22, 30, 0, 0).getTime();
  const rtNoon = new Date(2026, 8, 9, 13, 0, 0, 0).getTime();
  const ewmaNight = smartMode.estimateIndoorTemperature(
    [{ t: rtNight - 10 * 60000, c: 30.4 }], rtNight);
  const ewmaNoon = smartMode.estimateIndoorTemperature(
    [{ t: rtNoon - 10 * 60000, c: 30.4 }], rtNoon);
  assertPass(ewmaNight.valid && ewmaNoon.valid && ewmaNight.tIn === ewmaNoon.tIn,
    'smart: 移除太阳项后室内估计与时刻无关（正午=夜间）');
  const rtEstimate = smartMode.estimateIndoorTemperature([
    { t: rtNight - 10 * 60000, c: 30.4 },
    { t: rtNight - 70 * 60000, c: 30.8 },
    { t: rtNight - 130 * 60000, c: 31.2 },
    { t: rtNight - 190 * 60000, c: 31.9 }
  ], rtNight);
  assertPass(rtEstimate.valid && Math.abs(rtEstimate.tIn - 30.88) < 0.05,
    'smart: EWMA τ=3h 序列估计 T_in ≈ 30.88（夜间无太阳项）');

  // 主入口：默认场景
  const smartDefault = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 30,
    observations: [{ t: rtNight, c: 30 }], nowMs: rtNight
  });
  assertPass(smartDefault.valid === true && smartDefault.runThrough !== true
      && Math.abs(smartDefault.tRaw - 21.69) < 0.02
      && smartDefault.onMinutes === 22 && smartDefault.offMinutes === 8,
    'smart: 默认场景 T_in=30 → 体感 35.8 → 需求 21.7 → 22/8（档位5 K=1.0，零点 25°C）');

  const smartPrecise = smartMode.computeSmartOnMinutes({
    sensitivity: 10,
    temperature: 25,
    observations: [{ t: rtNight, c: 25 }],
    nowMs: rtNight
  });
  assertPass(smartPrecise.valid === true
      && Math.abs(smartPrecise.tRaw - 17.53) < 0.02
      && !Number.isInteger(smartPrecise.tRaw)
      && smartPrecise.onMinutes === 18
      && smartPrecise.offMinutes === 12,
    'smart: K/T_in/tRaw 保留浮点，仅最终 onMinutes 量化供显示与控制');

  // 热夜 27°C：线性映射按比例给量（中档 20/10、低档 10/20，无直开线）
  const hotLineMid = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 27,
    observations: [{ t: rtNight, c: 27 }], nowMs: rtNight
  });
  assertPass(hotLineMid.valid === true && hotLineMid.runThrough !== true
      && hotLineMid.onMinutes === 16 && hotLineMid.offMinutes === 14,
    'smart: 热洋 27°C 中档 → 16/14（线性映射按比例给量）');

  const hotLineLow = smartMode.computeSmartOnMinutes({
    sensitivity: 0, temperature: 27,
    observations: [{ t: rtNight, c: 27 }], nowMs: rtNight
  });
  assertPass(hotLineLow.onMinutes === 8 && hotLineLow.offMinutes === 22,
    'smart: 热夜低档按比例少开（0.5×2×7.84 → 8/22）');

  // 湿度进入决策：热夜线以下同温不同露点给出不同时长（Steadman 水汽压项）
  const humidSubLine = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 26.5,
    observations: [{ t: rtNight, c: 26.5 }], nowMs: rtNight, dewPointC: 26
  });
  const drySubLine = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 26.5,
    observations: [{ t: rtNight, c: 26.5 }], nowMs: rtNight, dewPointC: 18
  });
  assertPass(humidSubLine.runThrough !== true
      && humidSubLine.onMinutes === 17 && humidSubLine.offMinutes === 13
      && drySubLine.onMinutes === 9 && drySubLine.offMinutes === 21,
    'smart: 线下湿度仍影响时长（露点 26 → 17/13，露点 18 → 9/21）');

  const legacyPrecipitationOverrides = [
    { rainMm: -1 },
    { rainMm: 0 },
    { rainMm: 1000 },
    { rainMm: Number.MAX_VALUE },
    { rainMm: null },
    { rainMm: Number.NaN },
    { rainfall: 1000 },
    { precipitation: 1000 },
    { rain: 1000 }
  ];
  const legacyRainDecisions = legacyPrecipitationOverrides.map(override => smartMode.computeSmartOnMinutes({
    sensitivity: 5,
    temperature: 30,
    observations: [{ t: rtNight, c: 30 }],
    nowMs: rtNight,
    ...override
  }));
  assertPass(legacyRainDecisions.every(decision => (
    ['valid', 'onMinutes', 'offMinutes', 'k', 'tIn', 'tRaw', 'reason']
      .every(key => Object.is(decision[key], smartDefault[key]))
  )), 'smart: 旧对象携带任意 rain/rainfall/precipitation 字段也不改变决策与 reason');
  assertPass(['rainOnTimeFactor', 'applyRainOnTimeAdjustment', 'finalizeRainAdjustedOnMinutes']
    .every(name => typeof smartMode[name] === 'undefined'),
  'smart: 雨量修正函数不再属于纯决策接口');
  assertPass(['RAIN_FULL_EFFECT_MM', 'RAIN_MIN_FACTOR', 'RAIN_CURVE_ALPHA']
    .every(name => !(name in smartMode.SMART_MODE)),
  'smart: SMART_MODE 不再保留雨量控制参数');
  assertPass(!('rainFactor' in smartDefault) && !('rainAdjustedMinutes' in smartDefault),
    'smart: 决策结果不再输出雨量修正元数据');

  const smartHotLegacyRain = smartMode.computeSmartOnMinutes({
    sensitivity: 10,
    temperature: 35,
    observations: [{ t: rtNight, c: 35 }],
    nowMs: rtNight,
    rainMm: Number.MAX_VALUE
  });
  assertPass(smartHotLegacyRain.runThrough === true
      && smartHotLegacyRain.onMinutes === 30 && smartHotLegacyRain.offMinutes === 0,
    'smart: 极端旧雨量字段也不能改变高温连轴转决策（30/0）');

  // 压缩机保护：1~4 分钟 → 强制 0
  assertPass(smartMode.clampAndRoundOnMinutes(1.0) === 0, 'smart: 压缩机保护 1 → 0');
  assertPass(smartMode.clampAndRoundOnMinutes(2.2) === 0, 'smart: 压缩机保护 2.2 → 0');
  assertPass(smartMode.clampAndRoundOnMinutes(4.0) === 0, 'smart: 压缩机保护 4 → 0');
  assertPass(smartMode.clampAndRoundOnMinutes(0.4) === 0, 'smart: 0.4 舍入 0');
  assertPass(smartMode.clampAndRoundOnMinutes(5.2) === 5, 'smart: 5.2 舍入 5');
  assertPass(smartMode.clampAndRoundOnMinutes(25) === 25
      && smartMode.clampAndRoundOnMinutes(26) === 25
      && smartMode.clampAndRoundOnMinutes(70) === 25,
    'smart: 开启上限截断 25，30 分钟周期至少保留 5 分钟关闭窗口');
  assertPass(smartMode.clampAndRoundOnMinutes(-5) === 0, 'smart: 下限截断 0');

  // 冷天 → 体感 23.8 低于零点 25，需求 −2.3 下限截断 → 不开启
  const smartCold = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: 18,
    observations: [{ t: rtNight, c: 18 }], nowMs: rtNight
  });
  assertPass(smartCold.valid === true && smartCold.onMinutes === 0,
    'smart: 冷天 T_in=18 体感 23.8 → 需求 −2.3 下限截断 → 不开启');

  // 极热 + 满灵敏度 → 连轴转 30/0（30 分钟周期）
  const smartHot = smartMode.computeSmartOnMinutes({
    sensitivity: 10, temperature: 35,
    observations: [{ t: rtNight, c: 35 }], nowMs: rtNight
  });
  assertPass(smartHot.runThrough === true
      && smartHot.onMinutes === 30 && smartHot.offMinutes === 0,
    'smart: 极热满灵敏度 → 连轴转 30/0，顺延到下一半点重估');

  // 非法天气 → valid=false（调用方退化为手动时长）
  const smartBad = smartMode.computeSmartOnMinutes({
    sensitivity: 5, temperature: null, dewPoint: 24, windSpeedMs: 1.5
  });
  assertPass(smartBad.valid === false, 'smart: 非法天气 valid=false');

  // 露点逆推（Magnus）：由气温 + 湿度推导露点（HKO 开放数据不直接提供露点）
  const smartDew = smartMode.deriveDewPoint(30, 80);
  assertPass(smartDew !== null && Math.abs(smartDew - 26.2) < 0.5,
    'smart: deriveDewPoint(30°C, 80%) ≈ 26.2°C');

  // HKO 三源解析：温湿取 Clear Water Bay（0.9.48 混站）、风取 Tseung Kwan O
  const hkoWeather = smartMode.parseTseungKwanOWeather({
    temperatureCsv: '\uFEFFDate time,Automatic Weather Station,Air Temperature(degree Celsius)\r\n'
      + '202608241510,Sai Kung,33.3\r\n202608241510,Clear Water Bay,32.6\r\n',
    humidityCsv: 'Date time,Automatic Weather Station,Relative Humidity(percent)\n'
      + '202608241510,HK Observatory,73\n202608241510,Clear Water Bay,67\n',
    windCsv: 'Date time,Automatic Weather Station,Direction,Speed,Gust\n'
      + '202608241510,Sai Kung,South,10,21\n202608241510,Tseung Kwan O,Southwest,16,26\n'
  });
  assertPass(hkoWeather !== null
      && hkoWeather.temperature === 32.6
      && hkoWeather.relativeHumidity === 67
      && Math.abs(hkoWeather.windSpeedMs - 16 / 3.6) < 1e-9
      && hkoWeather.observedAt === Date.UTC(2026, 7, 24, 15, 10) - 8 * 60 * 60 * 1000
      && !('rainMm' in hkoWeather)
      && Number.isFinite(hkoWeather.dewPoint),
    'smart: HKO 三源解析（温湿 CWB、风 TKO）并推导露点，记录源数据观测时刻（HKT）');

  assertPass(hkoWeather?.windFallback === false,
    'smart: 风取到 TKO 行时 windFallback=false（0.9.49 诊断标记）');
  assertPass(smartMode.parseTseungKwanOWeather({
    temperatureCsv: 'Date time,Automatic Weather Station,Temperature\n202608241510,Clear Water Bay,32.6\n',
    humidityCsv: 'Date time,Automatic Weather Station,Humidity\n202608241510,Clear Water Bay,67\n',
    windCsv: 'Date time,Automatic Weather Station,Direction,Speed,Gust\n202608241510,Sai Kung,South,10,21\n'
  })?.windFallback === true,
    'smart: 风缺 TKO 行时 windFallback=true（0.9.49 供后台记 smart-wind-missing）');

  assertPass(smartMode.parseTseungKwanOWeather({
    temperatureCsv: 'Date time,Automatic Weather Station,Temperature\n202608241510,Sai Kung,33.3\n',
    humidityCsv: 'Date time,Automatic Weather Station,Humidity\n202608241510,Clear Water Bay,67\n'
  }) === null, 'smart: 缺少 CWB 气温时拒绝借用其他站点');

  const preparedBoundary = new Date(2026, 7, 24, 16, 30, 0, 0).getTime();
  const preparedWeather = {
    fetchedAt: preparedBoundary - 20 * 60_000,
    temperature: 26.5,
    relativeHumidity: 67,
    dewPoint: 25.8,
    windSpeedMs: 16 / 3.6,
    stale: false,
    error: ''
  };
  const preparedDecision = smartMode.prepareSmartWeatherDecision({
    boundaryAt: preparedBoundary,
    preparedAt: preparedBoundary - 10 * 60_000,
    sensitivity: 5,
    weather: preparedWeather
  });
  const consumedPreparedDecision = smartMode.consumeSmartWeatherDecision(
    preparedDecision,
    { boundaryAt: preparedBoundary, sensitivity: 5 }
  );
  assertPass(preparedDecision?.schemaVersion === 1
      && preparedDecision.boundaryAt === preparedBoundary
      && preparedDecision.preparedAt === preparedBoundary - 10 * 60_000
      && preparedDecision.fetchedAt === preparedWeather.fetchedAt
      && preparedDecision.sensitivity === 5
      && preparedDecision.weather.temperature === preparedWeather.temperature
      && !('rainMm' in preparedDecision.weather)
      && !('rainFactor' in preparedDecision)
      && consumedPreparedDecision?.valid === true
      && consumedPreparedDecision.onMinutes === preparedDecision.onMinutes
      && consumedPreparedDecision.offMinutes === preparedDecision.offMinutes
      && consumedPreparedDecision.usedPreparedSensitivity === true,
    'smart-plan: :25 预取生成目标 :30 快照，并在同一边界按原灵敏度直接消费');

  // :25/:55 槽位只给边界留 5 分钟：这 5 分钟的方案必须仍可生成、可消费。
  const tightLeadWeather = {
    ...preparedWeather,
    fetchedAt: preparedBoundary - 5 * 60_000,
    observedAt: preparedBoundary - 8 * 60_000
  };
  const tightLeadPlan = smartMode.prepareSmartWeatherDecision({
    boundaryAt: preparedBoundary,
    preparedAt: preparedBoundary - 5 * 60_000 + 1000,
    sensitivity: 5,
    weather: tightLeadWeather
  });
  assertPass(tightLeadPlan?.schemaVersion === 1
      && tightLeadPlan.weather.observedAt === tightLeadWeather.observedAt
      && smartMode.consumeSmartWeatherDecision(tightLeadPlan, {
        boundaryAt: preparedBoundary,
        sensitivity: 5
      })?.valid === true,
    'smart-plan: 离边界 5 分钟预取（:25/:55）的方案仍可生成与消费，并带着源观测时刻');

  const legacyRainPlanDecision = smartMode.consumeSmartWeatherDecision({
    ...preparedDecision,
    rainFactor: 0.5,
    rainfall: 999,
    precipitation: 999,
    weather: {
      ...preparedDecision.weather,
      rainMm: 999,
      rainfall: 999,
      precipitation: 999
    }
  }, { boundaryAt: preparedBoundary, sensitivity: 5 });
  assertPass(legacyRainPlanDecision?.valid === true
      && legacyRainPlanDecision.onMinutes === consumedPreparedDecision.onMinutes
      && legacyRainPlanDecision.offMinutes === consumedPreparedDecision.offMinutes
      && !('rainFactor' in legacyRainPlanDecision),
    'smart-plan: 旧 plan 的 rainMm/rainFactor 多余字段被忽略，不改变边界消费');

  const sensitivityChangedDecision = smartMode.consumeSmartWeatherDecision(
    preparedDecision,
    { boundaryAt: preparedBoundary, sensitivity: 10 }
  );
  assertPass(sensitivityChangedDecision?.valid === true
      && sensitivityChangedDecision.preparedSensitivity === 5
      && sensitivityChangedDecision.usedPreparedSensitivity === false
      && sensitivityChangedDecision.onMinutes !== preparedDecision.onMinutes,
    'smart-plan: 快照保存原始天气，边界消费可按当前灵敏度纯本地重算');

  const consumeStoredWeather = typeof smartMode.consumeStoredSmartWeatherDecision === 'function'
    ? smartMode.consumeStoredSmartWeatherDecision
    : null;
  const cachedWeatherDecision = consumeStoredWeather
    ? consumeStoredWeather({
      fetchedAt: preparedBoundary - 10 * 60_000,
      temperature: 37,
      dewPoint: 20,
      windSpeedMs: 0,
      stale: false,
      error: ''
    }, { boundaryAt: preparedBoundary, sensitivity: 10 })
    : null;
  assertPass(consumeStoredWeather !== null
      && cachedWeatherDecision?.valid === true
      && cachedWeatherDecision.runThrough === true
      && cachedWeatherDecision.onMinutes === 30
      && cachedWeatherDecision.offMinutes === 0
      && cachedWeatherDecision.boundaryAt === preparedBoundary,
    'smart-plan: 目标 plan 丢失时可用边界前的新鲜本地天气重算（37°C 单点 → 连轴转 30/0）');

  const cachedLegacyRainDecision = consumeStoredWeather
    ? consumeStoredWeather({
      fetchedAt: preparedBoundary - 10 * 60_000,
      temperature: 37,
      dewPoint: 20,
      windSpeedMs: 0,
      rainMm: 999,
      rainfall: 999,
      precipitation: 999,
      stale: false,
      error: ''
    }, { boundaryAt: preparedBoundary, sensitivity: 10 })
    : null;
  assertPass(cachedLegacyRainDecision?.onMinutes === cachedWeatherDecision?.onMinutes
      && cachedLegacyRainDecision?.offMinutes === cachedWeatherDecision?.offMinutes
      && !('rainFactor' in cachedLegacyRainDecision),
    'smart-plan: 旧天气缓存的 rainMm 多余字段不影响本地回退重算');

  assertPass(consumeStoredWeather !== null
      && consumeStoredWeather({
        ...preparedWeather,
        fetchedAt: preparedBoundary + 1
      }, { boundaryAt: preparedBoundary, sensitivity: 5 }) === null
      && consumeStoredWeather({
        ...preparedWeather,
        fetchedAt: preparedBoundary - smartMode.SMART_MODE.WEATHER_PLAN_MAX_AGE_MS - 1
      }, { boundaryAt: preparedBoundary, sensitivity: 5 }) === null
      && consumeStoredWeather({
        ...preparedWeather,
        stale: true
      }, { boundaryAt: preparedBoundary, sensitivity: 5 }) === null,
    'smart-plan: 本地天气回退拒绝边界后、过期或 stale 观测');

  const stalePreparedWeather = {
    ...preparedWeather,
    fetchedAt: preparedBoundary - smartMode.SMART_MODE.WEATHER_PLAN_MAX_AGE_MS - 1
  };
  assertPass(smartMode.consumeSmartWeatherDecision(null, {
    boundaryAt: preparedBoundary,
    sensitivity: 5
  }) === null
      && smartMode.consumeSmartWeatherDecision(preparedDecision, {
        boundaryAt: preparedBoundary + 30 * 60_000,
        sensitivity: 5
      }) === null
      && smartMode.consumeSmartWeatherDecision({ ...preparedDecision, schemaVersion: 2 }, {
        boundaryAt: preparedBoundary,
        sensitivity: 5
      }) === null
      && smartMode.prepareSmartWeatherDecision({
        boundaryAt: preparedBoundary,
        preparedAt: preparedBoundary - 10 * 60_000,
        sensitivity: 5,
        weather: stalePreparedWeather
      }) === null
      && smartMode.prepareSmartWeatherDecision({
        boundaryAt: preparedBoundary,
        preparedAt: preparedBoundary - 10 * 60_000,
        sensitivity: 5,
        weather: { ...preparedWeather, stale: true }
      }) === null
      && smartMode.prepareSmartWeatherDecision({
        boundaryAt: preparedBoundary,
        preparedAt: preparedBoundary - 10 * 60_000,
        sensitivity: 5,
        weather: { ...preparedWeather, error: 'network failed' }
      }) === null
      && smartMode.prepareSmartWeatherDecision({
        boundaryAt: preparedBoundary,
        preparedAt: preparedBoundary - 10 * 60_000,
        sensitivity: 5,
        weather: { ...preparedWeather, fetchedAt: preparedBoundary - 9 * 60_000 }
      }) === null
      && smartMode.prepareSmartWeatherDecision({
        boundaryAt: preparedBoundary,
        preparedAt: preparedBoundary,
        sensitivity: 5,
        weather: preparedWeather
      }) === null,
    'smart-plan: 缺失、错槽、旧 schema、陈旧/错误天气与未来时间全部拒绝');

  // 等效 on 分钟（τ）：智能模式的稳态占空比标量，与 PWM 同构
  //   可用墙钟 = 余额 × CYCLE / τ，τ = CYCLE × duty
  const tauBoundary = new Date(2026, 8, 11, 10, 30, 0, 0).getTime();
  const tauFirst = smartMode.updateSmartEquivalentOnMinutes({
    armedOnMinutes: 25,
    nowMs: tauBoundary
  });
  assertPass(tauFirst?.value === 25
      && tauFirst?.samples === 1
      && tauFirst?.updatedAtMs === tauBoundary,
    'smart-tau: 冷启动直接采用第一个实装值，不与声明种子平均');

  const tauSecond = smartMode.updateSmartEquivalentOnMinutes({
    previous: tauFirst.value,
    previousAtMs: tauFirst.updatedAtMs,
    samples: tauFirst.samples,
    armedOnMinutes: 15,
    nowMs: tauBoundary + 30 * 60000
  });
  assertPass(Math.abs(tauSecond.value - 20) < 1e-9 && tauSecond.samples === 2,
    'smart-tau: 固定 α=0.5 递归 τ=(25+15)/2=20，样本计数递增');

  const tauDeltaT = smartMode.updateSmartEquivalentOnMinutes({
    previous: 25,
    previousAtMs: tauBoundary,
    samples: 1,
    armedOnMinutes: 10,
    nowMs: tauBoundary + 3 * 60 * 60000,
    timeConstantMs: 3 * 60 * 60000
  });
  assertPass(Math.abs(tauDeltaT.value - (25 + (1 - Math.exp(-1)) * (10 - 25))) < 1e-9,
    'smart-tau: 给出 T 时按 Δt 取权重 1−e^(−Δt/T)，缺轮不会拉长时间常数');

  assertPass(smartMode.updateSmartEquivalentOnMinutes({
    previous: 25,
    previousAtMs: tauBoundary,
    armedOnMinutes: 0,
    nowMs: tauBoundary + 30 * 60000
  }) === null
      && smartMode.updateSmartEquivalentOnMinutes({
        armedOnMinutes: null,
        nowMs: tauBoundary
      }) === null
      && smartMode.updateSmartEquivalentOnMinutes({
        armedOnMinutes: 20,
        nowMs: -1
      }) === null,
    'smart-tau: on=0 与非法入参出局，单个空轮不得把 τ 砍半');

  assertPass(smartMode.updateSmartEquivalentOnMinutes({
    armedOnMinutes: 99,
    nowMs: tauBoundary
  })?.value === smartMode.SMART_MODE.CYCLE_MINUTES,
    'smart-tau: 观测值夹到 [0, CYCLE]');

  const tauMidCycle = smartMode.smartEquivalentCycleForEstimate({ tau: 24 });
  const tauFullCycle = smartMode.smartEquivalentCycleForEstimate({ tau: 30 });
  assertPass(tauMidCycle?.onMinutes === 24
      && tauMidCycle?.offMinutes === 6
      && tauFullCycle?.onMinutes === 30
      && tauFullCycle?.offMinutes === 0
      && smartMode.smartEquivalentCycleForEstimate({ tau: 0 }) === null
      && smartMode.smartEquivalentCycleForEstimate({ tau: null }) === null,
    'smart-tau: τ 折算为 (on, off) 入参，连轴转得到 off=0 交给 duty=1 分支');

  // 连轴转不是特例：τ 只按 (旧 + 新)/2 走，off = CYCLE − τ 自然落在 [0, CYCLE)。
  // 仅当 τ 恰好等于 CYCLE 时 off = 0，由 billing-helpers 的 duty = 1 分支接手。
  const tauRunThroughFirst = smartMode.updateSmartEquivalentOnMinutes({
    armedOnMinutes: 30,
    nowMs: tauBoundary
  });
  const tauRunThroughNext = smartMode.updateSmartEquivalentOnMinutes({
    previous: tauRunThroughFirst.value,
    previousAtMs: tauRunThroughFirst.updatedAtMs,
    samples: tauRunThroughFirst.samples,
    armedOnMinutes: 25,
    nowMs: tauBoundary + 30 * 60000
  });
  assertPass(tauRunThroughFirst?.value === 30
      && tauRunThroughNext?.value === 27.5
      && smartMode.smartEquivalentCycleForEstimate({
        tau: tauRunThroughNext.value
      })?.offMinutes === 2.5,
    'smart-tau: 连轴转只是普通样本，(30+25)/2=27.5 → off=2.5，无需特判');

  // 声明种子必须以 samples=0 传入，否则种子会被当成观测，首个实装值与它平均
  // （10 + 0.5×(25−10) = 17.5），「首个实装值直接替换」的契约就失效了。
  const tauSeededThenObserved = smartMode.updateSmartEquivalentOnMinutes({
    previous: smartMode.SMART_MODE.EQUIVALENT_ON_SEED_MINUTES,
    previousAtMs: 0,
    samples: 0,
    armedOnMinutes: 25,
    nowMs: tauBoundary
  });
  assertPass(tauSeededThenObserved?.value === 25
      && tauSeededThenObserved?.samples === 1,
    'smart-tau: 声明种子(samples=0)后首个实装值直接替换，不与种子平均');
  assertPass(smartMode.updateSmartEquivalentOnMinutes({
    previous: 25,
    previousAtMs: tauBoundary,
    samples: 3,
    armedOnMinutes: 15,
    nowMs: tauBoundary + 30 * 60000
  })?.value === 20,
    'smart-tau: 有观测(samples>0)时正常平滑，samples 递增且取整');
}
