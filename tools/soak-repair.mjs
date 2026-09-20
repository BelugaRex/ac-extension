// soak 台架自动监管决策引擎（纯函数，无 chrome/DOM/IO——执行胶水在 stability-watch.mjs）。
//
// 设计红线（2026-09-20 作者需求「纯自动 48h + 出 bug 自动修 + 自动喊人」）：
//   1. 扩展自身的看门狗/恢复链路是被测能力的第一道防线——台架修复必须等宽限期
//      （默认 30 分钟）确认自愈失败后出手，否则台架会掩盖产品自愈能力。
//   2. 修复走阶梯升级（sw-wake → rearm-config → page-refresh → extension-reload），
//      同一发现的同一轮连击内逐级尝试；阶梯打满仍不好 → escalate 喊人。
//   3. 冷却 + 小时级熔断防修复风暴；告警去重防刷屏。
//   4. 采集链断流（SW 不可达）本身是最高优先级的合成发现：阶梯直取 extension-reload。
//
// 连击（streak）语义：从最新记录往回扫，样本含该码/修复尝试/采集失败都不断连击，
// 直到首个不含该码的样本为止——保证「坏了又好又坏」时宽限期重新起算。

export const REPAIR_RUNGS = Object.freeze([
  'sw-wake',
  'rearm-config',
  'page-refresh',
  'extension-reload'
]);

// 采集断流合成码：台架失明本身就是事故（看门狗的看门狗）
export const COLLECTOR_CODE = 'collector-error';

const DEFAULT_POLICY = Object.freeze({
  graceMs: 30 * 60 * 1000,        // 宽限期：等扩展自愈
  cooldownMs: 15 * 60 * 1000,     // 同码修复冷却
  maxPerHour: 3,                  // 小时级修复熔断
  ladder: REPAIR_RUNGS
});

// 周期级发现的按码宽限覆盖（2026-09-20 soak 15:30 开机节点被静默顺延驱动）：
// `smart-on-missed-node` 的指纹本身 = 「扩展已放弃本周期开机、把触发锚推到下一边界」，
// 即自愈失败已被证据确证，再等 30 分钟默认宽限只会让整个半点槽位流失（发现会在
// 下一边界自清 → 连击归零 → 永远到不了修复阶梯）。5 分钟只挡评估迟到（现场
// 16:30 边界迟到 3.5 分钟）造成的采样毛刺，其余留给修复阶梯。
const DEFAULT_GRACE_MS_BY_CODE = Object.freeze({
  'smart-on-missed-node': 5 * 60 * 1000
});

function normalizePolicy(policy = {}) {
  return {
    graceMs: Number.isFinite(policy.graceMs) ? policy.graceMs : DEFAULT_POLICY.graceMs,
    cooldownMs: Number.isFinite(policy.cooldownMs) ? policy.cooldownMs : DEFAULT_POLICY.cooldownMs,
    maxPerHour: Number.isFinite(policy.maxPerHour) ? policy.maxPerHour : DEFAULT_POLICY.maxPerHour,
    ladder: Array.isArray(policy.ladder) && policy.ladder.length > 0 ? policy.ladder : DEFAULT_POLICY.ladder,
    graceMsByCode: {
      ...DEFAULT_GRACE_MS_BY_CODE,
      ...(policy.graceMsByCode && typeof policy.graceMsByCode === 'object' ? policy.graceMsByCode : {})
    }
  };
}

const SEVERITY_RANK = { error: 0, warn: 1 };

// 该码当前连击的起点时刻；records 按 at 升序。找不到（理论上不会）返回 null。
export function streakStartForCode(records, code) {
  let start = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (!record || typeof record !== 'object') continue;
    if (record.kind === 'sample') {
      const has = Array.isArray(record.findings) && record.findings.some(item => item && item.code === code);
      if (has) start = record.at;
      else break;                     // 首个不含该码的样本：连击结束
    } else if (record.kind === 'collector-error') {
      if (code !== COLLECTOR_CODE) continue;   // 采集失败不打断样本码连击（状态未知，保守续算）
      start = record.at;              // 合成码自己的连击由失败本身延续
    } else {
      continue;                       // repair/其它行不改变任何连击
    }
  }
  return start;
}

// 主决策：输入最新一轮采样形态 + 账本窗口，输出 wait / repair / escalate。
// findings 传最新样本的 findings 数组；latestKind 区分采样成功与采集断流。
export function decideRepair({ latestKind, findings, records, now, policy = {} }) {
  const cfg = normalizePolicy(policy);
  const at = Number.isFinite(now) ? now : Date.now();
  const list = Array.isArray(records) ? records.filter(record => record && typeof record === 'object') : [];

  // 1) 开放发现集合
  const severityByCode = new Map();
  if (latestKind === 'collector-error') {
    severityByCode.set(COLLECTOR_CODE, 'error');
  } else {
    for (const item of Array.isArray(findings) ? findings : []) {
      if (!item || (item.severity !== 'error' && item.severity !== 'warn')) continue;
      const prev = severityByCode.get(item.code);
      if (!prev || (SEVERITY_RANK[item.severity] ?? 9) < (SEVERITY_RANK[prev] ?? 9)) {
        severityByCode.set(item.code, item.severity);
      }
    }
  }
  if (severityByCode.size === 0) {
    return { action: 'wait', reason: '无开放发现' };
  }

  // 2) 逐码：宽限 → 冷却 → 阶梯进度
  const candidates = [];
  for (const [code, severity] of severityByCode.entries()) {
    const streakStart = streakStartForCode(list, code) ?? at;
    const age = at - streakStart;
    // 宽限期：等扩展自愈；周期级发现按码覆盖（见 DEFAULT_GRACE_MS_BY_CODE）。
    const graceMs = cfg.graceMsByCode[code] ?? cfg.graceMs;
    if (code !== COLLECTOR_CODE && age < graceMs) continue;

    const repairsForCode = list.filter(record =>
      record.kind === 'repair' && record.code === code && Number(record.at) >= streakStart);
    const lastRepairAt = repairsForCode.reduce((max, record) => Math.max(max, Number(record.at)), 0);
    if (lastRepairAt && at - lastRepairAt < cfg.cooldownMs) continue;   // 冷却中

    const ladderIndex = repairsForCode.filter(record => record.action === 'repair').length;
    if (ladderIndex >= cfg.ladder.length) {
      candidates.push({ action: 'escalate', code, severity, streakStart, reason: `修复阶梯已打满（${cfg.ladder.join('→')}）仍存在` });
      continue;
    }
    candidates.push({
      action: 'repair',
      code,
      severity,
      streakStart,
      rung: cfg.ladder[ladderIndex],
      reason: `连击 ${Math.round(age / 60000)} 分钟未自愈，第 ${ladderIndex + 1}/${cfg.ladder.length} 级`
    });
  }

  if (candidates.length === 0) {
    return { action: 'wait', reason: '全部开放发现在宽限期或冷却中' };
  }

  // 3) 择优：escalate > repair；error > warn；连击最久优先
  candidates.sort((a, b) => {
    if (a.action !== b.action) return a.action === 'escalate' ? -1 : 1;
    const rankDelta = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (rankDelta !== 0) return rankDelta;
    return a.streakStart - b.streakStart;
  });
  const chosen = candidates[0];

  // 4) 小时级熔断只拦真正的修复动作；escalate 是安全阀，不被熔断拦截
  if (chosen.action === 'repair') {
    const repairsInWindow = list.filter(record =>
      record.kind === 'repair' && record.action === 'repair' && at - Number(record.at) <= 3600 * 1000);
    if (repairsInWindow.length >= cfg.maxPerHour) {
      return { action: 'wait', reason: `修复熔断：近 1 小时已修复 ${repairsInWindow.length} 次（上限 ${cfg.maxPerHour}）` };
    }
  }

  // 合成码（采集断流）跳过唤醒/重布两级——SW 都不在了，前两级必然失败
  if (chosen.code === COLLECTOR_CODE && chosen.action === 'repair') {
    chosen.rung = 'extension-reload';
    chosen.reason += '（采集断流：直接重载扩展）';
  }
  return chosen;
}

// 告警决策（与修复决策解耦）：error 首现立即喊人（不等现象宽限），修复与升级随动作喊。
// 去重：同键 minIntervalMs 内不重发；采集断流特例默认 24h 一次（防失明刷屏）。
export function decideAlert({ decision, findings, latestKind, recentAlerts, now, policy = {} }) {
  const minIntervalMs = Number.isFinite(policy.minIntervalMs) ? policy.minIntervalMs : 30 * 60 * 1000;
  const collectorIntervalMs = Number.isFinite(policy.collectorAlertIntervalMs)
    ? policy.collectorAlertIntervalMs
    : 24 * 3600000;
  const at = Number.isFinite(now) ? now : Date.now();
  const history = Array.isArray(recentAlerts) ? recentAlerts : [];

  const lastAlertAt = key => history
    .filter(item => item && item.key === key)
    .reduce((max, item) => Math.max(max, Number(item.at)), 0);

  const wants = [];   // {key, level, code, text}
  if (latestKind === 'collector-error') {
    wants.push({
      key: `${COLLECTOR_CODE}#sighted`,
      level: 'bug',
      code: COLLECTOR_CODE,
      intervalMs: collectorIntervalMs,
      text: '采集链断流：台架连不上扩展 SW（浏览器关了？调试端口没了？）'
    });
  } else {
    for (const item of Array.isArray(findings) ? findings : []) {
      if (!item || item.severity !== 'error') continue;   // warn 不主动喊（样本台账可见）
      wants.push({
        key: `${item.code}#sighted`,
        level: 'bug',
        code: item.code,
        intervalMs: minIntervalMs,
        text: `error 级发现：${item.code} — ${item.detail || ''}`.trim()
      });
    }
  }
  if (decision?.action === 'repair') {
    wants.push({
      key: `${decision.code}#${decision.rung}`,
      level: 'repair',
      code: decision.code,
      intervalMs: minIntervalMs,
      text: `台架修复启动：${decision.code} → ${decision.rung}（${decision.reason}）`
    });
  }
  if (decision?.action === 'escalate') {
    wants.push({
      key: `${decision.code}#escalate`,
      level: 'escalate',
      code: decision.code,
      intervalMs: minIntervalMs,
      text: `修复失败升级：${decision.code} 阶梯打满仍存在，需要人介入`
    });
  }

  const fired = wants.filter(item => at - lastAlertAt(item.key) >= item.intervalMs);
  if (fired.length === 0) return { send: false, items: [] };
  return { send: true, items: fired };
}

// 单条告警文案（执行面渲染用，保持纯函数便于夹具）
export function renderAlertText(items, { now }) {
  const d = new Date(Number.isFinite(now) ? now : Date.now());
  const pad = n => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `AC-UST soak ${time} — ${items.map(item => item.text).join('；')}`;
}
