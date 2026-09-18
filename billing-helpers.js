// Pure helpers for reading AC balance minutes and estimating when they run out.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    Object.assign(root, api);
  }
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  function parseBalanceMinutes(...values) {
    for (const value of values) {
      const match = String(value ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*min(?:ute)?s?$/i);
      if (!match) continue;
      const minutes = Number(match[1]);
      if (Number.isFinite(minutes) && minutes >= 0) return minutes;
    }
    return null;
  }

  // 严格分钟转换：null / undefined / '' / 布尔一律非法，避免 `Number(null) === 0`
// 把「字段缺失」静默当成「0 分钟」。注意与 smart-mode.js 的 finiteNumber 不同：
// 那边接受布尔（Number(true)=1），这里刻意拒绝——缺失字段绝不能被当成它。
  // 这个区别是实质的：off=0 现在表示「连轴转、duty=1」，缺字段绝不能被当成它。
  function finiteMinutes(value) {
    if (value === null || value === undefined || value === ''
        || typeof value === 'boolean') {
      return null;
    }
    const minutes = Number(value);
    return Number.isFinite(minutes) ? minutes : null;
  }

  // 0.9.47 起支持两段式（作者 2026-09-19 拍板）：智能模式传 firstOnMinutes
  //（本轮实装 on）时，首段先按实装扣减——它是已发生的物理事实——余量才
  // 用稳态 τ 闭式续算：
  //   balance ≤ firstOn：本轮 on 窗内即烧穿，可用墙钟 = 余额本身；
  //   balance >  firstOn：先走完本周期（墙钟 CYCLE），余量 (balance − firstOn)
  //   从下一周期 on 窗起点按闭式续算。firstOn = on 时两段式代数上恒等于
  //   单段闭式（余量的 ⌈·⌉ 恰好多折叠一个周期），PWM 路径不传参零漂移。
  function estimateBalanceExhaustion({ balanceMinutes, onMinutes, offMinutes, firstOnMinutes = null, now = Date.now() } = {}) {
    const balance = finiteMinutes(balanceMinutes);
    const on = finiteMinutes(onMinutes);
    const off = finiteMinutes(offMinutes);
    const firstOnRaw = finiteMinutes(firstOnMinutes);
    const nowMs = finiteMinutes(now);

    if (balance === null || balance < 0
        || on === null || on <= 0
        || off === null || off < 0
        || nowMs === null || nowMs < 0) {
      return null;
    }

    // off === 0 是合法工况：智能模式满负荷时整周期连转（30/0，见
    // smart-mode.js 的 runThrough）。此时 duty = 1，可用的墙钟时间就等于余额
    // 本身——不需要特判，公式自然给出。旧守卫用 off <= 0 返回 null，恰好让
    // 余额烧得最快的轮次隐藏「预计可用至」。
    //
    // 智能模式传的是等效 on 分钟 τ（τ = CYCLE × duty），与 PWM 同构：
    //   estimateBalanceExhaustion({ onMinutes: τ, offMinutes: CYCLE − τ })
    //
    // 0.9.46 起为离散周期精确解（作者 2026-09-19 提出的「先扣本轮周期所需，
    // 不够按余额烧穿，够则扣完本轮、下一轮继续」递推的闭式）：
    //   exhaust = balance + (m − 1) · off，m = ⌈balance / on⌉
    //   - balance ≤ on（m = 1）：本轮即烧穿，可用墙钟 = 余额本身（开机时段
    //     1 余额分钟 / 1 墙钟分钟）。
    //   - off = 0：退化为可用墙钟 = 余额（duty = 1），与连转语义自然相接。
    //   - 旧连续外推 balance · CYCLE / on 恒偏晚 off · (balance mod on) / on
    //     ≤ off 分钟（模拟探针 tools/probe-estimate-sim.mjs 稳态 2.18min
    //     工件的来源），精确解下稳态误差为 0。
    // 单段闭式：从某个 on 窗起点起，烧完 bal 余额的墙钟分钟。
    const closedFormWall = (bal) => {
      const quotient = Math.floor(bal / on);
      const remainder = bal - quotient * on;
      // m − 1：整倍数时最后一轮的 off 时段不被消耗，少算一个关机窗。
      const completedRuns = remainder > 1e-9 ? quotient : quotient - 1;
      return bal + completedRuns * off;
    };

    const dutyCycle = on / (on + off);
    let usableWallMinutes;
    if (balance === 0) {
      usableWallMinutes = 0;
    } else if (firstOnRaw === null) {
      // 单段（PWM 与既有调用方）：每周期占空比恒定，一条闭式到底。
      usableWallMinutes = closedFormWall(balance);
    } else {
      // 两段（0.9.47）：首段扣本轮实装，余量按稳态 τ 闭式续算。
      const firstOn = Math.min(Math.max(firstOnRaw, 0), on + off);
      if (balance <= firstOn) {
        usableWallMinutes = balance;
      } else {
        usableWallMinutes = (on + off) + closedFormWall(balance - firstOn);
      }
    }
    const estimatedAt = nowMs + usableWallMinutes * 60000;
    const displayDate = new Date(estimatedAt);
    displayDate.setSeconds(0, 0);

    return {
      estimated: true,
      dutyCycle,
      usableWallMinutes,
      estimatedAt,
      displayAt: displayDate.getTime()
    };
  }

  function isBalanceEstimateUrgent(usableWallMinutes) {
    const minutes = Number(usableWallMinutes);
    return Number.isFinite(minutes) && minutes >= 0 && minutes <= 24 * 60;
  }

  return { parseBalanceMinutes, estimateBalanceExhaustion, isBalanceEstimateUrgent };
});