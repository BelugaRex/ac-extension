// ============================================================
// smart-mode.js — 智能模式纯决策（无 chrome.* / DOM / 隐式浏览器状态）
// ============================================================
//
// 依据 HKUST 宿舍定频空调智能控制算法（0.9.0 室内估计版）：
//   1) 灵敏度系数 K = K_MIN + (档位 / 10) * (K_MAX - K_MIN)
//      → 档位 0 对应 K=0.50，档位 10 对应 K=1.50（共 11 档线性映射）
//   2) 室内温度估计 T_in = EWMA_τ(T_out 序列)，τ = 3h
//      （建筑热惯性滤波；0.9.41 移除太阳项——宿舍可拉窗帘，直射得热可忽略）
//   3) 体感温度 AT_in = T_in + 0.33e − 0.7w − 4（Steadman 湿度/风修正）
//   4) 原始开启分钟数 t_raw = K · 2 min/°C · (AT_in − 25°C)
//   5) 需求四舍五入后 > 27（t_raw ≥ 27.5）→ 整周期连转（30/0），下一半点边界重新评估
//   6) 限幅到 [0, 25] 并四舍五入取整（30 分钟周期至少保留 5 分钟关闭窗口）
//   7) 压缩机保护：结果落在 1~4 分钟时强制设为 0（避免频繁启停）
//
// 所有中间计算均使用浮点数，仅在最终输出时取整。
// 关键参数定义为常量，方便日后调整。
//
// 本文件只放无副作用的决策逻辑，方便在 Node 单元测试里直接 import 验证；
// 天气取数与 chrome.storage 读写由 background.js 负责。加载方式与
// billing-helpers.js 相同（SW importScripts / popup <script> / Node require 三兼容）。

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    Object.assign(root, api);
  }
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  'use strict';

  // ---- 可调常量（后续可在此集中调整） ----
  const SMART_MODE = Object.freeze({
    K_MIN: 0.50,                 // 灵敏度档位 0 对应的 K
    K_MAX: 1.50,                 // 灵敏度档位 10 对应的 K
    CYCLE_MINUTES: 30,           // 控制周期 30 分钟（比 60 分钟切换更频繁，减小过冷/过热摆幅）
    ON_MIN: 0,                   // 开启分钟数下限
    ON_MAX: 25,                  // 开启分钟数上限（30 分钟周期至少关闭 5 分钟）
    RUNTHROUGH_OVER_MIN: 27,     // 连转触发线：需求折算四舍五入后 > 27（t_raw ≥ 27.5）才整周期连转（0.9.45 从 26 上调，作者 2026-09-19；0.9.29 曾从 25 上调到 26）
    WEATHER_PLAN_MAX_AGE_MS: 60 * 60 * 1000,
    COMPRESSOR_DEADBAND_MIN: 1,  // 压缩机保护死区下界
    COMPRESSOR_DEADBAND_MAX: 4,  // 压缩机保护死区上界
    // 室内体感估计（0.9.3 恢复 Steadman 湿度/风修正）：
    //   T_in = EWMA_τ(T_out 观测序列)
    //   AT_in = T_in + 0.33·e − 0.70·w − 4（当前露点/风，缺露点回退 24°C）
    //   on = clamp(K · LOAD_GAIN_MIN_PER_C · (AT_in − T_COMFORT_C), 0, ON_MAX)
    // 需求折算超过 27 分钟时整周期连转（30/0，见 computeSmartOnMinutes 的 runThrough）；
    // 零点 25 + 连转线 27（0.9.45 从 26 上调，作者 2026-09-19 拍板）后的连转门槛：
    // 满档（K=1.5）需体感 34.17°C（露点 24 时折合室内 ≈28.3°C），档位 5（K=1.0）需体感
    // 38.75°C（室内 ≈32.9°C）——常规热夜以比例占空比运行为主，整周期连转极少触发。
    EWMA_TAU_MS: 3 * 60 * 60 * 1000,      // 建筑热惯性时间常数 τ = 3h
    EWMA_MAX_AGE_MS: 12 * 60 * 60 * 1000, // 超龄观测直接出局
    LOAD_GAIN_MIN_PER_C: 2,               // 负载增益：每 °C 体感温差对应的开启分钟数（0.9.30 回调 1→2：0.9.28 一天实验偏弱，作者 2026-09-14）
    T_COMFORT_C: 25,                      // 体感零点：体感 25°C 需求为 0（0.9.44 回调 23→25：作者 2026-09-18 拍板再验证）
    VAPOR_COEF: 0.33,                     // Steadman 水汽压系数（e 为 hPa）
    WIND_COEF: 0.7,                       // Steadman 风速系数（w 为 m/s）
    TEQ_OFFSET: -4,                       // Steadman 常数项
    DEW_POINT_FALLBACK_C: 24,             // 露点缺失时的夏季典型回退值（fail-open）
    // 等效 on 分钟（τ）：智能模式每轮 on 都在变，但「预计可用至」需要的是一个
    // 稳态占空比。τ 定义为「等效每周期开启分钟数」，与 PWM 完全同构：
    //   τ = CYCLE_MINUTES × duty
    //   可用墙钟 = 余额 × CYCLE_MINUTES / τ    （与 PWM 的 (on+off)/on 同形）
    // 故 billing-helpers.js 无需新增数学，只需把 τ 折算成 on/off 两个入参。
    EQUIVALENT_ON_SEED_MINUTES: 10,       // 从未取到天气时的兜底（=「开15关30」之比）
    EQUIVALENT_ON_ALPHA: 0.5              // 递归系数：τ ← τ + α·(实装 on − τ)
  });

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  // 严格数字转换：null / undefined / '' 视为非法，避免 Number(null)=0 把缺失温度当 0°C。
  function finiteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  // 设置兼容归一化：当前使用 0~10 整数档；旧版 0~100 值按 /10 迁移。
  function normalizeSmartSensitivity(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 5;
    const normalized = n > 10 ? n / 10 : n;
    return Math.round(clamp(normalized, 0, 10));
  }

  // 灵敏度档位 (0~10，共 11 档) → 灵敏度系数 K (0.50~1.50)。
  function sensitivityToK(sensitivity) {
    const s = Number(sensitivity);
    if (!Number.isFinite(s)) return SMART_MODE.K_MIN;
    const normalized = clamp(s, 0, 10);
    return SMART_MODE.K_MIN + (normalized / 10) * (SMART_MODE.K_MAX - SMART_MODE.K_MIN);
  }

  // Magnus 公式：由露点温度 Td (°C) 计算水汽压 e (hPa)。
  // 返回 null 表示输入非法。
  function vaporPressureFromDewPoint(dewPointC) {
    const td = finiteNumber(dewPointC);
    if (td === null) return null;
    return 6.112 * Math.exp((17.67 * td) / (td + 243.5));
  }

  // Magnus 逆推：由气温 T (°C) + 相对湿度 RH (%) 推导露点 Td (°C)。
  // 天文台开放数据（rhrread）不直接提供露点，故用气温 + 湿度按 Magnus 公式推导，
  // 再交回 forward Magnus（vaporPressureFromDewPoint）计算水汽压，保证算法结构不变。
  function deriveDewPoint(temperatureC, relativeHumidityPercent) {
    const t = finiteNumber(temperatureC);
    const rhRaw = finiteNumber(relativeHumidityPercent);
    if (t === null || rhRaw === null || rhRaw <= 0) return null;
    const rh = clamp(rhRaw, 0, 100);
    const es = 6.112 * Math.exp((17.67 * t) / (t + 243.5));  // 饱和水汽压
    const e = es * rh / 100;                                  // 实际水汽压
    const ln = Math.log(e / 6.112);
    return (243.5 * ln) / (17.67 - ln);
  }

  // 室内温度估计：室外观测序列的指数衰减加权平均（τ = EWMA_TAU_MS）。
  // observations: [{t: ms, c: °C}]；非法或超龄（> EWMA_MAX_AGE_MS）观测出局，
  // 无有效观测则 valid=false（调用方退化为当前单点）。
  function estimateIndoorTemperature(observations, nowMs) {
    const now = Number(nowMs);
    if (!Number.isFinite(now)) {
      return { valid: false, tIn: null };
    }
    const list = Array.isArray(observations) ? observations : [];
    let weightSum = 0;
    let weightedSum = 0;
    for (const obs of list) {
      const t = Number(obs?.t);
      const c = Number(obs?.c);
      if (!Number.isFinite(t) || !Number.isFinite(c) || t > now
          || now - t > SMART_MODE.EWMA_MAX_AGE_MS) {
        continue;
      }
      const weight = Math.exp(-(now - t) / SMART_MODE.EWMA_TAU_MS);
      weightSum += weight;
      weightedSum += weight * c;
    }
    if (weightSum <= 0) {
      return { valid: false, tIn: null };
    }
    // 0.9.41 移除太阳项后 tIn 与 tOutEwma 恒等，不再输出冗余的 tOutEwma 字段。
    return { valid: true, tIn: weightedSum / weightSum };
  }

  // 限幅到 [0, 25] → 四舍五入 → 压缩机保护（1~4 → 0）。
  function clampAndRoundOnMinutes(tRaw) {
    if (!Number.isFinite(tRaw)) return SMART_MODE.ON_MIN;
    const clamped = clamp(Number(tRaw), SMART_MODE.ON_MIN, SMART_MODE.ON_MAX);
    let rounded = Math.round(clamped);
    if (rounded >= SMART_MODE.COMPRESSOR_DEADBAND_MIN
        && rounded <= SMART_MODE.COMPRESSOR_DEADBAND_MAX) {
      rounded = 0;
    }
    return rounded;
  }

  // ---- HKO regional-weather 实时数据源解析 ----
  // 香港天文台分别提供气温、相对湿度与 10 分钟平均风。
  // 0.9.48 起温湿改取 Clear Water Bay（作者 2026-09-19 拍板）：该站与 UST 同处
  // 清水湾、低密度临海暴露，实测白天比将军澳市镇凉 2.4°C / 湿 14 个 RH 点
  // （15:20 31.1°C@54% vs 28.7°C@68%），而 TKO 作为 50 万人口新市镇的热岛会
  // 让档 5 白天 on 系统性偏高 3~4min（连转误判风险）。风保留 TKO：CWB 无风速
  // 仪（风源 30 站结构性缺席），缺风 fail-open 实测全天多开 15.2% 且凭空多
  // 11 次连转（白天不连转一半靠 3m/s 海风压住），跨站沿用优于假装没风。
  // 两站同时刻发布（HKO 三源协调生成，实测 Date time 一致），混站无时基错位。
  // 注意：换站不改请求数——每份 CSV 一次返回全站（39/26/30 行，共 3.3KB），
  // 三源并发实测 66ms，此处只改挑行站名。
  const HKO_SMART_STATION_TEMP_RH = 'Clear Water Bay';
  const HKO_SMART_STATION_WIND = 'Tseung Kwan O';

  function parseSimpleCsv(csvText) {
    if (typeof csvText !== 'string') return [];
    return csvText
      .replace(/^\uFEFF/, '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => line.split(',').map((cell) => {
        const trimmed = cell.trim();
        return trimmed.startsWith('"') && trimmed.endsWith('"')
          ? trimmed.slice(1, -1).replace(/""/g, '"')
          : trimmed;
      }));
  }

  function findStationCsvRow(csvText, station) {
    return parseSimpleCsv(csvText)
      .slice(1)
      .find(row => row[1] === station) || null;
  }

  // 返回 { temperature, relativeHumidity, dewPoint, windSpeedMs, observedAt }；
  // 气温或同站湿度缺失时返回 null，调用方沿用旧缓存或退化为手动时长。
  // observedAt = 源数据自己的观测时刻（CSV 首列 YYYYMMDDHHMM，香港时间），
  // 用来度量真实数据延迟；不能用我们的拉取时刻代替（天文台按 10 分钟一档发布且有滞后）。
  function parseCsvObservedAt(row) {
    const raw = String(row?.[0] ?? '').trim();
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(raw);
    if (!match) return 0;
    const [, year, month, day, hour, minute] = match.map(Number);
    // HKT = UTC+8，固定换算，不依赖浏览器本地时区。
    return Date.UTC(year, month - 1, day, hour, minute) - 8 * 60 * 60 * 1000;
  }

  function parseTseungKwanOWeather({
    temperatureCsv,
    humidityCsv,
    windCsv
  } = {}) {
    // 温湿取 CWB（贴 UST 暴露），风取 TKO（CWB 无风速仪）——0.9.48 混站，
    // 依据见上方 HKO_SMART_STATION_* 常量注释。函数名保留历史名（架构门禁钉名）。
    const temperatureRow = findStationCsvRow(temperatureCsv, HKO_SMART_STATION_TEMP_RH);
    const humidityRow = findStationCsvRow(humidityCsv, HKO_SMART_STATION_TEMP_RH);
    const temperature = finiteNumber(temperatureRow?.[2]);
    const relativeHumidity = finiteNumber(humidityRow?.[2]);
    if (temperature === null || relativeHumidity === null) return null;

    const windRow = findStationCsvRow(windCsv, HKO_SMART_STATION_WIND);
    const windSpeedKmh = finiteNumber(windRow?.[3]);
    const dewPoint = deriveDewPoint(temperature, relativeHumidity);
    if (dewPoint === null) return null;

    return {
      temperature,
      relativeHumidity,
      dewPoint,
      observedAt: parseCsvObservedAt(temperatureRow),
      windSpeedMs: windSpeedKmh === null ? 0 : windSpeedKmh / 3.6,
      // 0.9.49：风缺 TKO 行或值非法时 fail-open 静风（w=0），但「真没风」与
      // 「风源缺行」在控制上同形、现场无法区分。此标记仅供后台记
      // smart-wind-missing 诊断事件取证，不参与任何控制计算。
      windFallback: windSpeedKmh === null
    };
  }

  // 主入口：由室内体感估计 + 灵敏度系数计算建议开启分钟数。
  // observations: [{t: ms, c: °C}] 室外观测历史（顺序不限，按衰减权重处理）。
  // nowMs: 衰减基准时刻；缺省时不做时间衰减（等效全部新鲜）。
  // dewPointC/windSpeedMs: 当前时刻湿度与风的 Steadman 修正输入；露点缺失
  // 回退 DEW_POINT_FALLBACK_C，风缺失按静风处理（fail-open）。
  // 无有效历史时退化为当前单点气温估计（冷启动可用）。
  // 返回 { valid, k, tIn, atIn, tRaw, runThrough?, onMinutes, offMinutes, reason }。
  //   valid=false 表示天气数据非法，调用方应退化为手动时长。
  function computeSmartOnMinutes({
    sensitivity,
    temperature,
    observations,
    nowMs,
    dewPointC,
    windSpeedMs
  } = {}) {
    const k = sensitivityToK(sensitivity);
    const estimate = estimateIndoorTemperature(observations, nowMs);
    let tIn;
    if (estimate.valid) {
      tIn = estimate.tIn;
    } else {
      // 冷启动/历史缺失：退化为当前观测单点。
      const t = finiteNumber(temperature);
      if (t === null) {
        return {
          valid: false,
          reason: 'invalid-weather',
          k,
          onMinutes: 0,
          offMinutes: SMART_MODE.CYCLE_MINUTES
        };
      }
      tIn = t;
    }
    // Steadman 体感修正：湿度（水汽压）抬升、风折减，直接作用在室内估计上；
    // 湿热夜自动多开、干热夜按比例少开，热夜不再需要专门下限。
    const dew = finiteNumber(dewPointC);
    const dewSafe = dew === null ? SMART_MODE.DEW_POINT_FALLBACK_C : dew;
    // dewSafe 恒为有限数（缺露点回退 24°C），vaporPressureFromDewPoint 不可能返回 null，
    // 故无需 fail-open 到纯温度的分支。
    const vaporPressure = vaporPressureFromDewPoint(dewSafe);
    const wind = finiteNumber(windSpeedMs);
    const atIn = tIn
      + SMART_MODE.VAPOR_COEF * vaporPressure
      - SMART_MODE.WIND_COEF * (wind === null ? 0 : wind)
      + SMART_MODE.TEQ_OFFSET;
    const tRaw = k
      * SMART_MODE.LOAD_GAIN_MIN_PER_C
      * (atIn - SMART_MODE.T_COMFORT_C);
    const rounded = Math.round(tRaw);
    if (rounded > SMART_MODE.RUNTHROUGH_OVER_MIN) {
      // 连轴转：需求折算超过 27 分钟时整周期开启（30/0），下一半点边界再重新评估。
      // 退出连转时的关闭窗 = 30 − on* ≥ 5 分钟，天然满足压缩机最短停机时间；
      // 频繁启停（short cycling）才是压缩机磨损主因，连续运转无需强制休息。
      return {
        valid: true,
        k,
        tIn,
        atIn,
        tRaw,
        runThrough: true,
        onMinutes: SMART_MODE.CYCLE_MINUTES,
        offMinutes: 0
      };
    }
    const onMinutes = clampAndRoundOnMinutes(tRaw);
    return {
      valid: true,
      k,
      tIn,
      atIn,
      tRaw,
      onMinutes,
      offMinutes: SMART_MODE.CYCLE_MINUTES - onMinutes
    };
  }

  function isExactHalfHourBoundary(timestamp) {
    const value = Number(timestamp);
    if (!Number.isSafeInteger(value)) return false;
    const date = new Date(value);
    return (date.getMinutes() === 0 || date.getMinutes() === 30)
      && date.getSeconds() === 0
      && date.getMilliseconds() === 0;
  }

  function prepareSmartWeatherDecision({
    boundaryAt,
    preparedAt = Date.now(),
    sensitivity,
    weather
  } = {}) {
    const boundary = Number(boundaryAt);
    const prepared = Number(preparedAt);
    const fetchedAt = Number(weather?.fetchedAt);
    if (!isExactHalfHourBoundary(boundary)
        || !Number.isSafeInteger(prepared)
        || !Number.isSafeInteger(fetchedAt)
        || fetchedAt <= 0
        || fetchedAt > prepared
        || prepared >= boundary
        || boundary - fetchedAt > SMART_MODE.WEATHER_PLAN_MAX_AGE_MS
        || weather?.stale === true
        || !!weather?.error) {
      return null;
    }

    const normalizedSensitivity = normalizeSmartSensitivity(sensitivity);
    const observation = {
      temperature: finiteNumber(weather?.temperature),
      relativeHumidity: finiteNumber(weather?.relativeHumidity),
      dewPoint: finiteNumber(weather?.dewPoint),
      observedAt: Number.isSafeInteger(Number(weather?.observedAt))
        ? Number(weather.observedAt)
        : 0,
      windSpeedMs: finiteNumber(weather?.windSpeedMs)
    };
    const observations = Array.isArray(weather?.history) ? weather.history : [];
    const decision = computeSmartOnMinutes({
      sensitivity: normalizedSensitivity,
      temperature: observation.temperature,
      observations,
      nowMs: boundary,
      dewPointC: observation.dewPoint,
      windSpeedMs: observation.windSpeedMs
    });
    if (!decision.valid) return null;

    return {
      schemaVersion: 1,
      boundaryAt: boundary,
      preparedAt: prepared,
      fetchedAt,
      sensitivity: normalizedSensitivity,
      weather: observation,
      observations,
      onMinutes: decision.onMinutes,
      offMinutes: decision.offMinutes,
      k: decision.k,
      tIn: decision.tIn,
      atIn: decision.atIn,
      tRaw: decision.tRaw,
      runThrough: decision.runThrough === true
    };
  }

  function consumeSmartWeatherDecision(plan, { boundaryAt, sensitivity } = {}) {
    const boundary = Number(boundaryAt);
    const preparedAt = Number(plan?.preparedAt);
    const fetchedAt = Number(plan?.fetchedAt);
    if (plan?.schemaVersion !== 1
        || !isExactHalfHourBoundary(boundary)
        || Number(plan?.boundaryAt) !== boundary
        || !Number.isSafeInteger(preparedAt)
        || !Number.isSafeInteger(fetchedAt)
        || fetchedAt <= 0
        || fetchedAt > preparedAt
        || preparedAt >= boundary
        || boundary - fetchedAt > SMART_MODE.WEATHER_PLAN_MAX_AGE_MS
        || !plan.weather
        || typeof plan.weather !== 'object') {
      return null;
    }

    const normalizedSensitivity = normalizeSmartSensitivity(sensitivity);
    const decision = computeSmartOnMinutes({
      sensitivity: normalizedSensitivity,
      temperature: plan.weather.temperature,
      observations: Array.isArray(plan.observations) ? plan.observations : [],
      nowMs: boundaryAt,
      dewPointC: plan.weather.dewPoint,
      windSpeedMs: plan.weather.windSpeedMs
    });
    if (!decision.valid) return null;
    return {
      ...decision,
      boundaryAt: boundary,
      preparedAt,
      fetchedAt,
      preparedSensitivity: normalizeSmartSensitivity(plan.sensitivity),
      usedPreparedSensitivity: normalizedSensitivity
        === normalizeSmartSensitivity(plan.sensitivity)
    };
  }

  // 目标绑定的预计算快照可能因 SW 重启或 storage 写入竞态而缺失。边界执行仍可
  // 使用边界前、未过期的同一份本地天气纯计算；绝不在 :00/:30 临界路径联网。
  function consumeStoredSmartWeatherDecision(weather, { boundaryAt, sensitivity } = {}) {
    const boundary = Number(boundaryAt);
    const fetchedAt = Number(weather?.fetchedAt);
    if (!isExactHalfHourBoundary(boundary)
        || !Number.isSafeInteger(fetchedAt)
        || fetchedAt <= 0
        || fetchedAt > boundary
        || boundary - fetchedAt > SMART_MODE.WEATHER_PLAN_MAX_AGE_MS
        || weather?.stale === true
        || !!weather?.error) {
      return null;
    }

    const decision = computeSmartOnMinutes({
      sensitivity: normalizeSmartSensitivity(sensitivity),
      temperature: weather.temperature,
      observations: Array.isArray(weather.history) ? weather.history : [],
      nowMs: boundaryAt,
      dewPointC: weather.dewPoint,
      windSpeedMs: weather.windSpeedMs
    });
    if (!decision.valid) return null;
    return {
      ...decision,
      boundaryAt: boundary,
      fetchedAt,
      source: 'stored-weather'
    };
  }

  // ===== 等效 on 分钟（τ）：智能模式的稳态占空比标量 =====
  //
  // 智能模式每轮 on 都在变，而「预计可用至」需要的是一个稳态占空比。τ 定义为
  // 「等效每周期开启分钟数」，与 PWM 完全同构（见 SMART_MODE.EQUIVALENT_*）。
  //
  // 递归：τ ← τ + a·(实装 on − τ)
  //   - a 缺省为固定 α（0.5）；给了 timeConstantMs 则按 Δt 取 a = 1 − e^(−Δt/T)，
  //     缺轮 / SW 睡死 / 时段外暂停都不会把时间常数悄悄拉长。
  //   - O(1) 状态：{ value, updatedAtMs, samples }，无需保留历史序列。
  //
  // 种子规则（调用方决定）：
  //   - 模型可用（decision.valid）→ 用 computeSmartOnMinutes 的当前输出当种子，
  //     它与 τ 的稳态定义自洽，暂态≈0；且与标定是否已修正无关。
  //   - 仅当从未取到天气（reason: 'invalid-weather'）→ 回退
  //     SMART_MODE.EQUIVALENT_ON_SEED_MINUTES。
  //   - 首个实装值到达时**直接替换**，不与种子平均：种子是声明值，不是观测值。
  //
  // 纯函数：不读写 storage、不碰 chrome.*；持久化与展示由调用方负责。
  function updateSmartEquivalentOnMinutes({
    previous = null,
    previousAtMs = 0,
    samples = 0,
    armedOnMinutes = null,
    nowMs = Date.now(),
    alpha = SMART_MODE.EQUIVALENT_ON_ALPHA,
    timeConstantMs = 0,
    cycleMinutes = SMART_MODE.CYCLE_MINUTES
  } = {}) {
    const cycle = finiteNumber(cycleMinutes);
    const on = finiteNumber(armedOnMinutes);
    const now = finiteNumber(nowMs);
    if (cycle === null || cycle <= 0 || now === null || now < 0) return null;
    // on === 0 表示「本轮不需要制冷」，是缺口而不是「需求为 0 分钟」：喂进去
    // 会让单个空轮把 τ 砍半（α=0.5），故整条样本出局，等下一轮。
    if (on === null || on <= 0) return null;

    const observed = clamp(on, 0, cycle);
    const previousSamples = finiteNumber(samples);
    const previousValue = finiteNumber(previous);

    // 冷启动：直接采用第一个实装值。
    // `samples === 0` 表示「这是声明种子，还没观测过」——必须显式判它，不能只
    // 看值：种子（EQUIVALENT_ON_SEED_MINUTES）也是正数，按值判断会把种子误认成
    // 观测，于是首个实装值与种子平均，违反「首个实装值直接替换」的契约。
    // 未提供 samples 时保持旧行为（按值判断），不给既有调用方引入新的坑。
    const seedOnly = previousSamples === 0;
    const hasObservation = !seedOnly
      && previousValue !== null
      && previousValue > 0;
    if (!hasObservation) {
      return { value: observed, updatedAtMs: now, samples: 1 };
    }

    const weight = resolveEquivalentOnWeight({
      alpha, timeConstantMs, previousAtMs, nowMs: now
    });
    return {
      value: previousValue + weight * (observed - previousValue),
      updatedAtMs: now,
      samples: Math.floor(previousSamples === null ? 0 : Math.max(0, previousSamples)) + 1
    };
  }

  // 递归权重：给了 T 就按 Δt 做指数衰减，否则用固定 α（并夹到 [0,1]）。
  // 参数命名 timeConstantMs：这是等效 on 分钟递归自己的时间常数，与建筑热惯性的
  // EWMA_TAU_MS 是两个量，不得复用 τ 符号（见指北命名纪律）。
  function resolveEquivalentOnWeight({ alpha, timeConstantMs, previousAtMs, nowMs } = {}) {
    const tau = finiteNumber(timeConstantMs);
    const previousAt = finiteNumber(previousAtMs);
    const now = finiteNumber(nowMs);
    if (tau !== null && tau > 0
        && previousAt !== null && previousAt > 0
        && now !== null && now > previousAt) {
      return 1 - Math.exp(-(now - previousAt) / tau);
    }
    const fixed = finiteNumber(alpha);
    return fixed === null ? SMART_MODE.EQUIVALENT_ON_ALPHA : clamp(fixed, 0, 1);
  }

  // 把 τ 折算成 estimateBalanceExhaustion 的两个入参，保证智能与 PWM 同源：
  //   (τ + (CYCLE − τ)) / τ = CYCLE / τ = 1 / duty
  // τ >= CYCLE（连轴转）时 off = 0，由 billing-helpers 的 duty = 1 分支接手。
  function smartEquivalentCycleForEstimate({
    tau,
    cycleMinutes = SMART_MODE.CYCLE_MINUTES
  } = {}) {
    const cycle = finiteNumber(cycleMinutes);
    const value = finiteNumber(tau);
    if (cycle === null || cycle <= 0 || value === null || value <= 0) return null;
    const onMinutes = clamp(value, 0, cycle);
    return { onMinutes, offMinutes: cycle - onMinutes };
  }

  return {
    SMART_MODE,
    isExactHalfHourBoundary,
    normalizeSmartSensitivity,
    sensitivityToK,
    vaporPressureFromDewPoint,
    deriveDewPoint,
    estimateIndoorTemperature,
    clampAndRoundOnMinutes,
    computeSmartOnMinutes,
    updateSmartEquivalentOnMinutes,
    smartEquivalentCycleForEstimate,
    prepareSmartWeatherDecision,
    consumeSmartWeatherDecision,
    consumeStoredSmartWeatherDecision,
    parseTseungKwanOWeather
  };
});
