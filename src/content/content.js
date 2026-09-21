// ============================================================
// Content Script - 注入到 w5.ab.ust.hk/njggt/app/* 页面
// 负责隔离世界状态读取，并把开关目标委派给主世界 page-confirm.js
// ============================================================

// scripting.executeScript 兜底可能与 manifest content_scripts 在同一隔离世界
// 重复执行本文件。IIFE 隔离顶层声明；消息监听器引用保存在 global 上，重注入时
// 先移除旧监听器再登记新监听器。不能只看 loaded 哨兵提前 return：扩展 reload
// 后旧页面可能保留 JS global，却已失去旧 extension runtime 的消息接收端。
(() => {

// i18n — content script 运行在隔离世界，不能 importScripts，用内联 fetch loader
const _i18nCache = {};
let _i18nReady = false;
function normalizeContentLocale(raw) {
  const normalized = String(raw || 'zh_CN').replace('-', '_');
  if (/^en(?:_|$)/i.test(normalized)) return 'en';
  return normalized;
}
async function _i18nLoad() {
  if (_i18nReady) return;
  try {
    const ui = normalizeContentLocale(chrome.i18n?.getUILanguage?.());
    const tryLoad = async (lang) => {
      const res = await fetch(chrome.runtime.getURL(`_locales/${lang}/messages.json`));
      return res.ok ? res.json() : null;
    };
    _i18nCache[ui] = await tryLoad(ui);
    _i18nCache.zh_CN = _i18nCache.zh_CN || await tryLoad('zh_CN');
    _i18nReady = true;
  } catch (_) { /* 翻译加载失败不阻塞核心功能 */ }
}
function _i18nPick() {
  return (_i18nCache[Object.keys(_i18nCache).find(k => k !== 'zh_CN' && _i18nCache[k])]) || _i18nCache.zh_CN || {};
}
const t = (key, ...subs) => {
  const msgs = _i18nPick();
  let msg = msgs[key]?.message || key;
  subs.forEach((s, i) => { msg = msg.split(`$${i+1}`).join(String(s)); });
  return msg;
};

console.log('[AC扩展] Content script 已加载');

const AC_HOME_URL = 'https://w5.ab.ust.hk/njggt/app/home';
function isExactACHomeContext() {
  return window.top === window && window.location.href === AC_HOME_URL;
}

function getAutomaticOnCancellationRevision() {
  const revision = Number(self.__AC_AUTOMATIC_ON_CANCELLATION_REVISION__);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

function cancelAutomaticOnInContentWorld() {
  const revision = getAutomaticOnCancellationRevision() + 1;
  self.__AC_AUTOMATIC_ON_CANCELLATION_REVISION__ = revision;
  window.dispatchEvent(new CustomEvent('__AC_EXTENSION_CANCEL_AUTOMATIC_ON__'));
  return revision;
}

// ----- 监听来自 background 的消息 -----
// 触发 i18n 加载（不阻塞，翻译加载失败不影响核心功能）
_i18nLoad();
const previousContentMessageListener = self.__AC_CONTENT_MESSAGE_LISTENER__;
if (typeof previousContentMessageListener === 'function') {
  try {
    chrome.runtime.onMessage.removeListener(previousContentMessageListener);
  } catch (_) { /* 旧 extension context 已失效时直接登记新监听器 */ }
}

const contentMessageListener = (msg, sender, sendResponse) => {
  const action = msg?.action;
  if (action === 'ping') {
    sendResponse({ success: true });
    return false;
  }

  const isACOperation = action === 'on'
    || action === 'off'
    || action === 'cancelAutomaticOn'
    || action === 'status'
    || action === 'setTimer'
    || action === 'getPageTimer';
  if (isACOperation && !isExactACHomeContext()) {
    sendResponse({ success: false, invalidTarget: true, error: '拒绝在非精确 AC home 页面执行空调操作' });
    return false;
  }
  if (action === 'cancelAutomaticOn') {
    const cancellationRevision = cancelAutomaticOnInContentWorld();
    sendResponse({ success: true, cancelled: true, cancellationRevision });
    return false;
  }
  if (action === 'off') {
    sendResponse({
      success: false,
      error: 'OFF 操作已禁用；自动关机只允许使用 Power-off after'
    });
    return false;
  }
  if (action === 'on') {
    toggleACSwitch(action, msg.notAfterAt).then(result => sendResponse(result));
    return true; // 异步响应
  }
  if (action === 'status') {
    getAuthoritativeACStatus().then(result => sendResponse(result));
    return true;
  }
  if (action === 'setTimer') {
    setPagePowerOffTimer(
      msg.minutes,
      msg.targetAt,
      msg.allowLocalOnly === true,
      msg.budgetMs
    )
      .then(result => sendResponse(result));
    return true;
  }
  if (action === 'getPageTimer') {
    // v0.5.10：读 picker 当前值——跨设备主同步通道（UST 服务器同步给所有会话）
    sendResponse(getPagePowerOffTimer());
    return true;
  }
  return false;
};
chrome.runtime.onMessage.addListener(contentMessageListener);
self.__AC_CONTENT_MESSAGE_LISTENER__ = contentMessageListener;
self.__AC_CONTENT_LOADED__ = true;

// ----- 内容脚本错误回传：把隔离世界未捕获异常上报给 SW 记入诊断日志 -----
if (!self.__AC_CONTENT_ERROR_REPORTED__) {
  self.__AC_CONTENT_ERROR_REPORTED__ = true;

  function reportContentError(source, message) {
    try {
      const request = chrome.runtime.sendMessage({
        type: 'reportContentError',
        source,
        error: String(message)
      });
      if (request && typeof request.catch === 'function') request.catch(() => {});
    } catch (_) { /* SW 未就绪或上下文失效时静默，不阻塞页面 */ }
  }

  window.addEventListener('error', (event) => {
    reportContentError('content-script-error', event?.error?.message || event?.message || '未知错误');
  });
  window.addEventListener('unhandledrejection', (event) => {
    reportContentError('content-script-unhandledrejection', event?.reason?.message || String(event?.reason));
  });
  // 主世界（page-confirm.js）无法直接调用 chrome.runtime，经 CustomEvent 桥接回传。
  window.addEventListener('__AC_EXTENSION_PAGE_ERROR__', (event) => {
    const detail = event.detail || {};
    if (!detail?.message) return;
    reportContentError(detail.source || 'page-confirm-error', detail.message);
  });
}

// ----- 获取当前 AC 状态 -----
function getACStatus() {
  const antSwitch = findAntACSwitch();
  if (antSwitch) {
    const disabled = isAntACSwitchDisabled(antSwitch);
    const checked = antSwitch.getAttribute('aria-checked');
    if (checked === 'true' || checked === 'false') {
      return { isOn: checked === 'true', disabled, source: 'ant-switch' };
    }

    const text = (antSwitch.textContent || '').trim().toUpperCase();
    if (text.includes('ON')) return { isOn: true, disabled, source: 'ant-switch-text' };
    if (text.includes('OFF')) return { isOn: false, disabled, source: 'ant-switch-text' };
  }

  return getLegacyACStatus();
}

// 基于 DOM 的 disabled 状态判定，而非余额数值：free mode 下余额为 0 也不禁用。
function isAntACSwitchDisabled(sw) {
  if (!sw) return false;
  return sw.disabled === true
    || sw.hasAttribute?.('disabled')
    || sw.getAttribute?.('aria-disabled') === 'true'
    || String(sw.className || '').includes('ant-switch-disabled');
}

// 提取（Fowler Extract Function）：旧版页面 Semantic UI toggle 的状态扫描与兜底匹配。
function getLegacyACStatus() {
  // 旧版页面: 通过 DOM 判断 Semantic UI toggle 状态
  const checkboxes = document.querySelectorAll('.ui.toggle.checkbox input[type="checkbox"]');
  for (const cb of checkboxes) {
    // 确认是 AC 开关（附近有 "Air Conditioning" 文本）
    const parent = cb.closest('.row') || cb.closest('[class*="column"]');
    if (parent) {
      const text = parent.textContent || '';
      if (text.includes('Air Conditioning') || text.includes('ON') || text.includes('OFF')) {
        return { isOn: cb.checked };
      }
    }
    // 也检查最近的包含 ON/OFF 文本的元素
    const nearby = cb.parentElement?.parentElement?.parentElement;
    if (nearby) {
      const text = nearby.textContent || '';
      if (text.includes('Air Conditioning')) {
        return { isOn: cb.checked };
      }
    }
  }
  
  // 方法2: 查找所有 toggle checkbox
  if (checkboxes.length > 0) {
    return { isOn: checkboxes[0].checked, note: '最佳匹配' };
  }
  
  return { isOn: null, error: '未找到 AC 开关元素' };
}

async function getAuthoritativeACStatus() {
  const withBalance = (status) => {
    const balance = getACBalanceSnapshot();
    return balance.state === 'available'
      ? { ...status, balanceState: balance.state, balanceMinutes: balance.balanceMinutes }
      : { ...status, balanceState: balance.state };
  };

  // 主世界回等必须 < 背景读通道的 CONTENT_SCRIPT_READ_TIMEOUT_MS（1s）：
  // 背景在 1s 即中止并重注入，content 等再久也送不出去，只会白白丢一次应答。
  const mainWorldStatus = await requestMainWorldStatus(800);
  if (typeof mainWorldStatus?.isOn === 'boolean') {
    return withBalance({ ...mainWorldStatus, via: 'main-world' });
  }

  const isolatedStatus = getACStatus();
  if (typeof isolatedStatus?.isOn === 'boolean') {
    return withBalance(mainWorldStatus?.error
      ? { ...isolatedStatus, fallbackError: mainWorldStatus.error, via: 'isolated-fallback' }
      : isolatedStatus);
  }

  return withBalance(mainWorldStatus?.error
    ? { ...isolatedStatus, fallbackError: mainWorldStatus.error }
    : isolatedStatus);
}

// 页面余额环会同时显示当前剩余分钟数（如 "242 min"）和周期总额。
// 只在 "Air Conditioning Balance" 标题所在区块读取 .ant-progress-text，
// 避免误把下方 "16100 min balance" 的总额当成当前余额。
function hasChargeModeLabel(elements) {
  return Array.from(elements || []).some(
    element => (element.textContent || '').trim() === 'Charge Mode'
  );
}

function classifyACBalanceReading(elements, ...values) {
  const labels = Array.from(elements || [])
    .map(element => (element.textContent || '').trim())
    .filter(Boolean);
  const balanceMinutes = parseBalanceMinutes(...values);

  if (hasChargeModeLabel(elements)) {
    return Number.isFinite(balanceMinutes)
      ? { state: 'available', balanceMinutes }
      : { state: 'unavailable', balanceMinutes: null };
  }

  const hasExplicitOtherMode = labels.some(label =>
    label !== 'Charge Mode' && /\S+\s+Mode$/i.test(label)
  );
  return {
    state: hasExplicitOtherMode ? 'not-charge-mode' : 'unavailable',
    balanceMinutes: null
  };
}

function getACBalanceSnapshot() {
  const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  const heading = headings.find(el => (el.textContent || '').trim() === 'Air Conditioning Balance');
  if (!heading) return { state: 'unavailable', balanceMinutes: null };

  let container = heading.parentElement;
  for (let depth = 0; depth < 8 && container; depth++) {
    const value = container.querySelector('.ant-progress-text');
    if (value) {
      return classifyACBalanceReading(
        container.querySelectorAll('small'),
        value.textContent,
        value.getAttribute('title')
      );
    }
    container = container.parentElement;
  }
  return { state: 'unavailable', balanceMinutes: null };
}

// ----- 切换 AC 开关 -----
  async function toggleACSwitch(targetAction, notAfterAt = 0) {
  console.log(`[AC扩展] 准备切换 AC: ${targetAction}`);

  if (targetAction !== 'on') {
    return { success: false, error: 'OFF 操作已禁用；请使用 Power-off after' };
  }

  if (notAfterAt !== 0 && !Number.isSafeInteger(notAfterAt)) {
    return { success: false, error: '自动开启窗口截止时间无效' };
  }

  const cancellationRevision = getAutomaticOnCancellationRevision();

  // 隔离世界只确认页面已渲染，然后把目标状态交给主世界 ensureACState()。
  // 状态预检、单次 click、10 秒等待与递归复查全部由主世界统一负责。
  const switchEl = await waitForSwitch(10000);
  if (cancellationRevision !== getAutomaticOnCancellationRevision()) {
    return { success: false, cancelled: true, error: '请求已被后台取消' };
  }
  if (!switchEl) {
    return { success: false, error: t('contentTimeout') };
  }

  requestMainWorldToggle.cancellationRevision = cancellationRevision;
  let mainWorldResult;
  try {
    // 110s > 主世界最坏 3 轮 ≈90s：超时必须严格大于主世界预算，
    // 否则恰在主世界派发最终结果的瞬间这里先到时，误报 mainWorldResult=null。
    mainWorldResult = await requestMainWorldToggle(targetAction, 110000, notAfterAt);
  } finally {
    if (requestMainWorldToggle.cancellationRevision === cancellationRevision) {
      requestMainWorldToggle.cancellationRevision = null;
    }
  }

  if (cancellationRevision !== getAutomaticOnCancellationRevision()) {
    return { success: false, cancelled: true, error: '请求已被后台取消' };
  }

  if (mainWorldResult?.success) {
    console.log('[AC扩展] 主世界切换成功:', mainWorldResult);
    return mainWorldResult;
  }

  // 主世界失败后不在隔离世界接力点击；下一步只交给后台延迟重试。
  console.warn('[AC扩展] 主世界切换未成功，隔离世界不再接力点击（避免双切噪音）:', mainWorldResult ? JSON.stringify(mainWorldResult) : 'null');
  return {
    success: false,
    action: targetAction,
    verified: false,
    via: 'isolated-delegated-to-main',
    mainWorldResult,
    error: mainWorldResult?.error || t('contentRetryExhausted', targetAction)
  };
}

function requestMainWorldResult({
  requestIdPrefix,
  requestEvent,
  resultEvent,
  payload = {},
  timeoutMs,
  timeoutResult
}) {
  return new Promise((resolve) => {
    const requestId = `${requestIdPrefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let done = false;

    const cleanup = () => {
      window.removeEventListener(resultEvent, onResult);
    };

    const finish = (result) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(result);
    };

    const onResult = (event) => {
      const detail = event.detail || {};
      if (detail.requestId !== requestId) return;
      const { requestId: _requestId, ...result } = detail;
      finish(result);
    };

    window.addEventListener(resultEvent, onResult);
    window.dispatchEvent(new CustomEvent(requestEvent, {
      detail: { requestId, ...payload }
    }));

    setTimeout(() => finish(timeoutResult), timeoutMs);
  });
}

async function requestMainWorldToggle(targetAction, timeoutMs, notAfterAt = 0) {
  const cancellationRevision = Number(requestMainWorldToggle.cancellationRevision);
  return requestMainWorldResult({
    requestIdPrefix: 'ac',
    requestEvent: '__AC_EXTENSION_TOGGLE_AC__',
    resultEvent: '__AC_EXTENSION_TOGGLE_AC_RESULT__',
    payload: {
      action: targetAction,
      ...(notAfterAt !== 0 ? { notAfterAt } : {}),
      ...(Number.isSafeInteger(cancellationRevision) && cancellationRevision >= 0
        ? { cancellationRevision }
        : {})
    },
    timeoutMs,
    timeoutResult: null
  });
}

async function requestMainWorldStatus(timeoutMs) {
  return requestMainWorldResult({
    requestIdPrefix: 'ac-status',
    requestEvent: '__AC_EXTENSION_GET_STATUS__',
    resultEvent: '__AC_EXTENSION_GET_STATUS_RESULT__',
    timeoutMs,
    timeoutResult: { isOn: null, error: '主世界状态读取超时' }
  });
}

// ----- 等待开关元素出现 (带超时) -----
function waitForSwitch(timeoutMs) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    
    function tryFind() {
      const el = findACSwitch();
      if (el) {
        resolve(el);
        return;
      }
      if (Date.now() - startTime > timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(tryFind, 500);
    }
    
    tryFind();
  });
}

const POWER_OFF_TIMER_MAX_TYPING_ATTEMPTS = 3;
const POWER_OFF_TIMER_WHOLE_VALUE_FALLBACK_STAGES = new Set([
  'type-character'
]);
// 总预算：后台探针上限必须留余量，否则脚本仍在重试时后台就报「content script setTimer
// 探测超时」，既丢真实 failureStage，也让后台状态与页面实际写入脱节。
// 缺省值与 background.js 的 PAGE_TIMER_WRITE_BUDGET_MS 一致（verify-fix 断言两者相等）；
// 预算内最坏链路：定位 4s + 3 次输入尝试 ×（5s 稳定 + 3s OK + 3s 确认 + ~0.6s sleep），
// picker 夹具把定时器下限压到 1s（模拟隐藏页节流）后实测三次尝试失败 ≈ 40s。
const POWER_OFF_TIMER_DEFAULT_BUDGET_MS = 70000;
const POWER_OFF_TIMER_MAX_BUDGET_MS = 120000;
// 剩余预算低于该值时不再开启新一轮输入尝试：单轮最坏 ≈11s（5s 稳定 + 3s OK +
// 3s 确认），门槛必须 ≥ 单轮最坏值，否则最后一轮会跨过预算边界，以中途阶段
// （select-ok/confirm-stable）上报而非 budget-exhausted，吃掉后台探针的余量。
const POWER_OFF_TIMER_MIN_ATTEMPT_BUDGET_MS = 12000;
// 等待控件的下限/上限：隐藏写入页刚导航完时 React/AntD 还没渲染出 picker，
// 只等 `status === 'complete'` 就发送写入会在慢页上误报「未找到输入框」。
// 定位阶段改为事件驱动等控件出现，最多等这么多（仍受剩余预算裁剪）。
const POWER_OFF_TIMER_LOCATE_TIMEOUT_MS = 15000;
// React/AntD 应用一次输入事件所需的最短等待；事件驱动复查通常在几毫秒内就命中，
// 这个上限只在「页面完全没有后续 DOM 变化」时兜底（此时本阶段本来也要失败）。
const POWER_OFF_TIMER_SETTLE_TIMEOUT_MS = 400;
// 最终确认要求的连续稳定时长。原先靠「OK 后固定 sleep(300) + 500ms 稳定窗」覆盖
// 提交后 React 回退，改为事件驱动后把绝对覆盖范围直接写进稳定窗，避免固定等待
// 被隐藏页的 1s 定时器下限放大。
const POWER_OFF_TIMER_CONFIRM_STABLE_MS = 800;

// 预算剩余时间（无预算时返回上限，等价于原行为）。
function budgetedTimeoutMs(deadlineAt, maxMs) {
  const cap = Math.max(0, Number(maxMs) || 0);
  if (!(Number(deadlineAt) > 0)) return cap;
  return Math.max(0, Math.min(cap, Number(deadlineAt) - Date.now()));
}

function budgetExhausted(deadlineAt, minimumMs) {
  return Number(deadlineAt) > 0
    && Number(deadlineAt) - Date.now() < Math.max(0, Number(minimumMs) || 0);
}

// MutationObserver 观察器：隐藏写入页被浏览器把 setTimeout 压到 ≥1s（甚至 1/min），
// 轮询式等待会把每次复查放大成秒级；观察者回调是微任务，不受定时器节流影响。
// 拿不到观察器（Node 夹具、旧环境）时返回 null，调用方退回定时轮询，语义不变。
function createDomMutationWatcher(onMutate) {
  const Observer = typeof MutationObserver === 'function' ? MutationObserver : null;
  if (!Observer) return null;
  const target = typeof document !== 'undefined'
    ? (document.documentElement || document.body || null)
    : null;
  if (!target || typeof target.nodeType !== 'number') return null;
  try {
    const observer = new Observer(() => onMutate());
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true
    });
    return observer;
  } catch (_) {
    return null;
  }
}

// 事件驱动等待原语：先立即判定；随后由 DOM 变化触发复查，fallback 定时器只在
// 完全没有变化时补位，timeoutMs 是总超时（不是每轮间隔）。
//   probe() → { ok, signature? }  ok 为真且签名连续稳定 stableWindowMs 即成功；
//   返回最后一次 probe 的完整结果（调用方据此构造既有 failure 对象）。
async function waitForObservedCondition(
  probe,
  { timeoutMs = 3000, stableWindowMs = 0, pollIntervalMs = 50 } = {}
) {
  const totalMs = Math.max(0, Number(timeoutMs) || 0);
  const stableMs = Math.max(0, Number(stableWindowMs) || 0);
  const fallbackMs = Math.max(1, Number(pollIntervalMs) || 1);
  const deadline = Date.now() + totalMs;
  return new Promise((resolve) => {
    let settled = false;
    let observer = null;
    let stableTimer = null;
    let fallbackTimer = null;
    let timeoutTimer = null;
    let lastResult = null;
    let stableSignature = '';
    let stableSince = 0;
    const cleanup = () => {
      if (observer) {
        try { observer.disconnect(); } catch (_) { /* 已断开 */ }
        observer = null;
      }
      if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(lastResult);
    };
    const evaluate = () => {
      if (settled) return;
      if (Date.now() > deadline) {
        finish();
        return;
      }
      let result = null;
      try { result = probe(); } catch (_) { result = null; }
      if (result) lastResult = result;
      const signature = result?.ok === true
        ? String(result.signature === undefined ? 'ok' : result.signature)
        : '';
      if (stableMs <= 0) {
        if (signature) finish();
        return;
      }
      if (!signature) {
        stableSignature = '';
        stableSince = 0;
        if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
        return;
      }
      if (signature !== stableSignature) {
        stableSignature = signature;
        stableSince = Date.now();
        if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
      }
      const elapsed = Date.now() - stableSince;
      if (elapsed >= stableMs) {
        finish();
        return;
      }
      if (!stableTimer) {
        // 稳定窗按 pollIntervalMs 分步复查（不是一个大计时器）：确认后短暂
        // 回退/闪烁（React 重挂载）必须被观察到并重新计时；观察者已覆盖 DOM 变化，
        // 这里的分步复查只在「等满窗口」期间少量发生。
        stableTimer = setTimeout(() => {
          stableTimer = null;
          evaluate();
        }, Math.max(0, Math.min(stableMs - elapsed, fallbackMs)));
      }
    };
    // 先立即判定：真实时钟下省掉一次定时器往返；同步计时器夹具（虚拟时钟）
    // 也不会让「总超时」抢在任何检查之前先触发。
    evaluate();
    if (settled) return;
    observer = createDomMutationWatcher(evaluate);
    // 观察者只对 DOM 变化作出反应，而「连续两次看到同一控件」这类判定需要时间推进；
    // 因此始终补一条 fallback tick 链（观察者存在时是低速复查，不存在时就是原来的轮询）。
    const tick = () => {
      if (settled) return;
      evaluate();
      if (!settled) fallbackTimer = setTimeout(tick, fallbackMs);
    };
    fallbackTimer = setTimeout(tick, fallbackMs);
    if (settled) return;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      finish();
      return;
    }
    timeoutTimer = setTimeout(finish, remainingMs);
  });
}

function normalizePowerOffTimerDiagnosticText(value, maxLength) {
  return String(value ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted]')
    .replace(/\btabId\b(?:\s*[:=]\s*\S+)?/gi, 'tab')
    .slice(0, maxLength);
}

function boundedPowerOffTimerCount(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric)
    ? Math.min(99, Math.max(0, Math.trunc(numeric)))
    : 0;
}

function boundedPowerOffTimerElapsed(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric)
    ? Math.min(120000, Math.max(0, Math.trunc(numeric)))
    : 0;
}

function createPowerOffTimerFailure(error, details = {}) {
  return {
    success: false,
    error: normalizePowerOffTimerDiagnosticText(error, 240) || '页面定时器设置失败',
    failureStage: normalizePowerOffTimerDiagnosticText(details.failureStage, 48) || 'unknown',
    attempt: Math.min(
      POWER_OFF_TIMER_MAX_TYPING_ATTEMPTS,
      boundedPowerOffTimerCount(details.attempt)
    ),
    expectedValue: normalizePowerOffTimerDiagnosticText(details.expectedValue, 16),
    observedValue: normalizePowerOffTimerDiagnosticText(details.observedValue, 16),
    observedTitle: normalizePowerOffTimerDiagnosticText(details.observedTitle, 16),
    inputReplacementCount: boundedPowerOffTimerCount(details.inputReplacementCount),
    controlCount: boundedPowerOffTimerCount(details.controlCount),
    visibleDropdownCount: boundedPowerOffTimerCount(details.visibleDropdownCount),
    elapsedMs: boundedPowerOffTimerElapsed(details.elapsedMs)
  };
}

function getPowerOffTimerObservation(state = findPowerOffTimerControlState()) {
  const input = state.control?.input || null;
  return {
    observedValue: (input?.value || '').trim(),
    observedTitle: (input?.getAttribute?.('title') || '').trim(),
    controlCount: state.controlCount,
    visibleDropdownCount: findVisiblePickerDropdowns().length
  };
}

// 取证：失败瞬间可见下拉层的类名指纹。真实页面的 dropdown 无 id，仅凭
// visibleDropdownCount 一个数字无法判断是哪一层没关掉（本次层 / 上次残留层）。
// 必须传入「失败瞬间观察到的层列表」——传 null 才会现查 DOM，而那时往往已经关掉，
// 取到空串（0.9.55 首轮的取证缺口即此）。
function describePickerDropdowns(dropdowns) {
  const list = Array.isArray(dropdowns) ? dropdowns : findVisiblePickerDropdowns();
  return list
    .map(dropdown => String(dropdown?.className || 'dropdown').trim().replace(/\s+/g, ' '))
    .join(' | ')
    .slice(0, 200);
}

// 可见层中「本轮开始前就已存在」的个数：>0 说明是上次遗留层，=0 说明是本次新开的层。
function countPickerDropdownsInSet(dropdowns, reference) {
  if (!Array.isArray(dropdowns) || !(reference instanceof Set)) return 0;
  return dropdowns.filter(dropdown => reference.has(dropdown)).length;
}

function createPowerOffTimerTypingFailure(failureStage, details = {}) {
  const state = details.state || findPowerOffTimerControlState();
  return {
    success: false,
    retryable: details.retryable !== false,
    failureStage,
    inputReplacementCount: details.inputReplacementCount || 0,
    ...getPowerOffTimerObservation(state),
    ...(details.observedValue === undefined ? {} : { observedValue: details.observedValue }),
    ...(details.observedTitle === undefined ? {} : { observedTitle: details.observedTitle }),
    ...(details.visibleDropdownCount === undefined
      ? {}
      : { visibleDropdownCount: details.visibleDropdownCount }),
    visibleDropdownDetail: details.visibleDropdownDetail === undefined
      ? describePickerDropdowns(null)
      : details.visibleDropdownDetail,
    ...(details.ariaExpanded === undefined ? {} : { ariaExpanded: details.ariaExpanded }),
    ...(details.dropdownPrevCount === undefined ? {} : { dropdownPrevCount: details.dropdownPrevCount }),
    ...(details.dropdownNewCount === undefined ? {} : { dropdownNewCount: details.dropdownNewCount })
  };
}

// 页面重渲染（session 重登录 / AC 状态切换 / billing 刷新）会让「Power-off after」
// picker 短暂消失或重挂载，750ms 骑不过去；延长稳定等待到 5s，
// 避免在页面尚未稳定时以「stabilize-control」过早放弃自动开启。
// 事件驱动：仍然要求「同一个控件连续两次被看到」，但第二次复查由 DOM 变化或
// fallback tick 触发，而不是固定 50ms 轮询。
async function waitForStablePowerOffTimerControl(
  timeoutMs = 5000,
  pollIntervalMs = 50
) {
  let previousControl = null;
  let lastState = findPowerOffTimerControlState();
  const result = await waitForObservedCondition(() => {
    const state = findPowerOffTimerControlState();
    lastState = state;
    if (state.controlCount > 1) {
      return { ok: false, ambiguous: true, state };
    }
    const control = state.control;
    const stable = !!control
      && previousControl?.input === control.input
      && previousControl?.picker === control.picker;
    previousControl = control;
    if (stable) {
      return { ok: true, signature: 'stable-control', state, control };
    }
    return { ok: false, state };
  }, { timeoutMs, pollIntervalMs });
  if (result?.ok === true && result.control) {
    return { success: true, ...result.state };
  }
  if (result?.ambiguous === true) {
    return createPowerOffTimerTypingFailure('locate-control', {
      state: result.state || lastState,
      retryable: false
    });
  }
  return createPowerOffTimerTypingFailure('stabilize-control', {
    state: result?.state || lastState
  });
}

function resolveLivePowerOffTimerControl(
  previousInput,
  expectedPrefix,
  diagnostics,
  failureStage
) {
  const state = findPowerOffTimerControlState();
  if (!state.control) {
    return createPowerOffTimerTypingFailure(failureStage, {
      state,
      inputReplacementCount: diagnostics.inputReplacementCount,
      retryable: state.controlCount <= 1
    });
  }

  if (previousInput && state.control.input !== previousInput) {
    diagnostics.inputReplacementCount += 1;
  }
  const observedValue = String(state.control.input.value || '');
  if (expectedPrefix !== null && observedValue !== expectedPrefix) {
    return createPowerOffTimerTypingFailure(failureStage, {
      state,
      observedValue,
      inputReplacementCount: diagnostics.inputReplacementCount
    });
  }
  return { success: true, ...state };
}

// AntD 确认后 React 可能短暂同时保留旧树与新树。最终值必须由同一个
// 唯一语义 live input 连续承载 500ms，且本次新打开的 dropdown 已关闭。
  // 严格提交的硬信号是 value 与 title 同时等于期望 HH:MM：原生 value setter
  // 只写 value、不写 title。自动开机预布防可显式放宽为本地确认，随后必须由后台
  // 在开机后的新鲜页面读回验证；普通页面定时器写入仍拒绝 title 缺失。
function isPowerOffTimerConfirmationAccepted({
  input,
  rawValue,
  rawTitle,
  expectedValue,
  allowLocalOnly = false,
  ariaExpanded,
  visibleDropdowns,
  visibleBefore,
  openedDropdown
}) {
  const dropdownClosed = ariaExpanded !== 'true'
    && (!openedDropdown || !visibleDropdowns.includes(openedDropdown))
    && visibleDropdowns.every(dropdown => visibleBefore.has(dropdown));
  return !!input
    && rawValue === expectedValue
    && (rawTitle === expectedValue || (allowLocalOnly && rawTitle === ''))
    && dropdownClosed;
}

async function waitForConfirmedPowerOffTimerInput(
  value,
  {
    timeoutMs = 3000,
    pollIntervalMs = 50,
    stableWindowMs = POWER_OFF_TIMER_CONFIRM_STABLE_MS,
    allowLocalOnly = false,
    visibleBefore = new Set(),
    openedDropdown = null,
    inputReplacementCount = 0,
    lastInput = null
  } = {}
) {
  const requiredStableMs = Math.max(0, Number(stableWindowMs) || 0);
  let previousInput = lastInput;
  let replacements = inputReplacementCount;
  let lastState = findPowerOffTimerControlState();
  let lastValue = '';
  let lastTitle = '';
  let lastVisibleDropdownCount = findVisiblePickerDropdowns().length;

  // 事件驱动：签名必须连续稳定 stableWindowMs（由原语的单个稳定窗计时器保证），
  // 复查由 DOM 变化触发，不再按 50ms 轮询。
  const result = await waitForObservedCondition(() => {
    const state = findPowerOffTimerControlState();
    const input = state.control?.input || null;
    if (previousInput && input && previousInput !== input) replacements += 1;
    previousInput = input;
    const rawValue = (input?.value || '').trim();
    const rawTitle = (input?.getAttribute?.('title') || '').trim();
    const visibleDropdowns = findVisiblePickerDropdowns();
    lastState = state;
    lastValue = rawValue;
    lastTitle = rawTitle;
    lastVisibleDropdownCount = visibleDropdowns.length;
    const ariaExpanded = input?.getAttribute?.('aria-expanded') || '';
    const accepted = state.controlCount === 1 && isPowerOffTimerConfirmationAccepted({
      input,
      rawValue,
      rawTitle,
      expectedValue: value,
      allowLocalOnly,
      ariaExpanded: input?.getAttribute?.('aria-expanded'),
      visibleDropdowns,
      visibleBefore,
      openedDropdown
    });
    // 现场（2026-09-21 soak 5 连发）：OK 点击后 value/title 都已正确落页，但下拉层
    // 偶发未关（重开/关闭动画竞态）→ 严格确认等满 800ms 稳定窗超时，把本来成功的
    // 写入误杀成 confirm-stable 失败，白白顺延一个开机槽位（现场单次停机最长 52
    // 分钟）。值已正确而下拉层可见时主动 Escape 收尾；关不上（stayOpen 真故障）仍由
    // 既有超时路径判失败，「OK 未关闭选择器不得伪报成功」契约不变。
    if (!accepted
        && state.controlCount === 1
        && rawValue === value
        && (rawTitle === value || (allowLocalOnly && rawTitle === ''))
        && visibleDropdowns.length > 0) {
      closePowerOffPickerDropdowns(input);
    }
    if (!accepted) return { ok: false, state, input, rawValue, rawTitle, visibleDropdowns };
    return {
      ok: true,
      signature: [
        rawValue,
        rawTitle,
        ariaExpanded,
        visibleDropdowns.length,
        visibleDropdowns.map(dropdown => dropdown?.id || dropdown?.className || 'dropdown').join('|')
      ].join('\u0000'),
      state,
      input,
      rawValue,
      rawTitle,
      visibleDropdowns
    };
  }, { timeoutMs, stableWindowMs: requiredStableMs, pollIntervalMs });
  if (result?.ok === true && result.state) {
    return {
      success: true,
      input: result.input,
      inputReplacementCount: replacements,
      visibleBefore,
      openedDropdown,
      ...getPowerOffTimerObservation(result.state)
    };
  }
  return createPowerOffTimerTypingFailure('confirm-stable', {
    state: result?.state || lastState,
    observedValue: result?.rawValue ?? lastValue,
    observedTitle: result?.rawTitle ?? lastTitle,
    visibleDropdownCount: result?.visibleDropdowns?.length ?? lastVisibleDropdownCount,
    // 取证用「失败瞬间观察到的层列表」，不要事后再查 DOM（那时可能已关，指纹为空）。
    visibleDropdownDetail: describePickerDropdowns(result?.visibleDropdowns),
    ariaExpanded: String((result?.input || (result?.state || lastState)?.control?.input)
      ?.getAttribute?.('aria-expanded') || ''),
    dropdownPrevCount: countPickerDropdownsInSet(result?.visibleDropdowns, visibleBefore),
    dropdownNewCount: (result?.visibleDropdowns?.length ?? 0)
      - countPickerDropdownsInSet(result?.visibleDropdowns, visibleBefore),
    inputReplacementCount: replacements,
    retryable: (result?.state || lastState).controlCount <= 1
  });
}

function setNativeInputValue(input, value) {
  const prototype = Object.getPrototypeOf(input);
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
  if (descriptor?.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
}

async function typeTimeIntoPickerInput(input, value, allowLocalOnly = false, deadlineAt = 0) {
  const initialState = findPowerOffTimerControlState();
  if (!initialState.control || initialState.control.input !== input) {
    return createPowerOffTimerTypingFailure('locate-control', {
      state: initialState,
      retryable: false
    });
  }
  // 受控 AntD picker 单次模拟输入可能被 React 中途回退；有限重试提高可靠性。
  let totalReplacementCount = 0;
  let lastFailure = null;
  if (closePowerOffPickerDropdowns(input) > 0) {
    // 收起残留下拉层后等它真的不可见，而不是固定 sleep(100)。
    await waitForObservedCondition(
      () => ({ ok: findVisiblePickerDropdowns().length === 0, signature: 'dropdowns-closed' }),
      { timeoutMs: POWER_OFF_TIMER_SETTLE_TIMEOUT_MS }
    );
  }
  const visibleDropdownsBefore = new Set(findVisiblePickerDropdowns());

  for (let attempt = 1; attempt <= POWER_OFF_TIMER_MAX_TYPING_ATTEMPTS; attempt++) {
    // 预算只够半轮输入时提前收口：把真实失败阶段（而不是后台探针超时）交给后台。
    if (budgetExhausted(deadlineAt, POWER_OFF_TIMER_MIN_ATTEMPT_BUDGET_MS)) {
      lastFailure = {
        ...createPowerOffTimerTypingFailure('budget-exhausted', {
          retryable: false,
          inputReplacementCount: totalReplacementCount
        }),
        attempt
      };
      console.warn(`[AC扩展] 页面定时器写入预算耗尽，第 ${attempt} 次尝试前收口`);
      break;
    }
    const stableControl = await waitForStablePowerOffTimerControl(
      budgetedTimeoutMs(deadlineAt, 5000)
    );
    if (!stableControl.success) {
      lastFailure = {
        ...stableControl,
        attempt,
        inputReplacementCount: totalReplacementCount
      };
      if (stableControl.retryable === false) break;
      continue;
    }
    try {
      const useWholeValueFallback = attempt === 2
        && POWER_OFF_TIMER_WHOLE_VALUE_FALLBACK_STAGES.has(lastFailure?.failureStage);
      const result = await typeOnceIntoPickerInput(
        stableControl.control.picker,
        stableControl.control.input,
        value,
        visibleDropdownsBefore,
        { wholeValue: useWholeValueFallback, allowLocalOnly, deadlineAt }
      );
      totalReplacementCount += result.inputReplacementCount || 0;
      if (result.success) {
        return {
          ...result,
          attempt,
          inputReplacementCount: totalReplacementCount
        };
      }
      lastFailure = {
        ...result,
        attempt,
        inputReplacementCount: totalReplacementCount
      };
      console.warn(`[AC扩展] 页面定时器输入第 ${attempt} 次未接受 ${value}`);
      if (result.retryable === false) break;
    } catch (e) {
      lastFailure = {
        ...createPowerOffTimerTypingFailure('typing-exception', {
          inputReplacementCount: totalReplacementCount
        }),
        attempt
      };
      console.warn(`[AC扩展] 页面定时器输入第 ${attempt} 次异常:`, e?.message || e);
    }
  }

  return lastFailure || createPowerOffTimerTypingFailure('typing-exhausted', {
    inputReplacementCount: totalReplacementCount
  });
}

// 单次模拟手动输入。每个 input 事件后重新从 Power-off after 语义定位
// 当前 live input；保留已接受前缀的节点替换可继续，回滚或歧义交给外层重试。
async function typeOnceIntoPickerInput(
  picker,
  input,
  value,
  visibleDropdownsBefore,
  { wholeValue = false, allowLocalOnly = false, deadlineAt = 0 } = {}
) {
  const initialState = findPowerOffTimerControlState();
  if (!initialState.control
      || initialState.control.input !== input
      || initialState.control.picker !== picker) {
    return createPowerOffTimerTypingFailure('locate-control', {
      state: initialState,
      retryable: false
    });
  }

  const operationVisibleDropdownsBefore = visibleDropdownsBefore instanceof Set
    ? visibleDropdownsBefore
    : new Set(findVisiblePickerDropdowns());
  const diagnostics = { inputReplacementCount: 0 };
  const readonlyStates = new Map();
  const makeWritable = (liveInput) => {
    if (!readonlyStates.has(liveInput)) {
      readonlyStates.set(liveInput, liveInput.hasAttribute('readonly'));
    }
    liveInput.removeAttribute('readonly');
  };
  let currentControl = initialState.control;
  // 每次派发事件后用「事件驱动复查」代替固定 sleep：先立即判定，React 一旦提交由
  // MutationObserver 触发复查；仅当页面完全没有后续 DOM 变化时才等满上限。
  // 返回最后一次 probe 的结果，调用方继续沿用原有 success/failure 语义。
  // lastSeenInput 防止同一节点替换被多次复查重复计数（诊断字段必须保持有界准确）。
  let lastSeenInput = currentControl.input;
  const settleThen = async (probe, timeoutMs = POWER_OFF_TIMER_SETTLE_TIMEOUT_MS) => {
    let last = null;
    await waitForObservedCondition(() => {
      last = probe(lastSeenInput);
      // 失败结果不带元素引用，这里重新定位一次以便把「已替换过的节点」记下来；
      // 否则同一个替换会被后续每次复查重复计数，诊断字段就不再是有界的真实值。
      const observedInput = last?.control?.input
        || findPowerOffTimerControlState().control?.input
        || null;
      if (observedInput) lastSeenInput = observedInput;
      return { ok: last?.success === true, signature: 'settled' };
    }, { timeoutMs });
    return last;
  };

  try {
    makeWritable(currentControl.input);
    let live = null;
    if (currentControl.input.getAttribute('aria-expanded') !== 'true') {
      // AntD 的下拉层由 mousedown 打开；原生 click() 只触发 click 不触发 mousedown，
      // 对 readonly 输入框打不开下拉层。先派发 mousedown/mouseup 再 focus/click。
      currentControl.input.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true
      }));
      currentControl.input.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true,
        cancelable: true
      }));
      currentControl.input.focus();
      currentControl.input.click();
      live = await settleThen((previousInput) => resolveLivePowerOffTimerControl(
        previousInput,
        null,
        diagnostics,
        'open-picker'
      ));
    } else {
      currentControl.input.focus();
      live = resolveLivePowerOffTimerControl(
        currentControl.input,
        null,
        diagnostics,
        'open-picker'
      );
    }
    if (!live.success) return live;
    currentControl = live.control;
    makeWritable(currentControl.input);
    currentControl.input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true
    }));
    live = resolveLivePowerOffTimerControl(
      currentControl.input,
      null,
      diagnostics,
      'clear-input'
    );
    if (!live.success) return live;
    currentControl = live.control;
    makeWritable(currentControl.input);
    setNativeInputValue(currentControl.input, '');
    currentControl.input.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'deleteContentBackward',
      data: null
    }));
    live = await settleThen((previousInput) => resolveLivePowerOffTimerControl(
      previousInput,
      '',
      diagnostics,
      'clear-input'
    ));
    if (!live.success) return live;
    currentControl = live.control;

    if (wholeValue) {
      live = resolveLivePowerOffTimerControl(
        currentControl.input,
        '',
        diagnostics,
        'type-character'
      );
      if (!live.success) return live;
      currentControl = live.control;
      makeWritable(currentControl.input);
      setNativeInputValue(currentControl.input, value);
      currentControl.input.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: value
      }));
      live = await settleThen((previousInput) => resolveLivePowerOffTimerControl(
        previousInput,
        value,
        diagnostics,
        'type-character'
      ));
      if (!live.success) return live;
      currentControl = live.control;
    } else {
      let acceptedPrefix = '';
      for (const char of value) {
        live = resolveLivePowerOffTimerControl(
          currentControl.input,
          acceptedPrefix,
          diagnostics,
          'type-character'
        );
        if (!live.success) return live;
        currentControl = live.control;
        makeWritable(currentControl.input);
        currentControl.input.dispatchEvent(new KeyboardEvent('keydown', {
          key: char,
          bubbles: true
        }));
        live = resolveLivePowerOffTimerControl(
          currentControl.input,
          acceptedPrefix,
          diagnostics,
          'type-character'
        );
        if (!live.success) return live;
        currentControl = live.control;
        makeWritable(currentControl.input);
        const nextPrefix = acceptedPrefix + char;
        setNativeInputValue(currentControl.input, nextPrefix);
        currentControl.input.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: char
        }));
        live = await settleThen((previousInput) => resolveLivePowerOffTimerControl(
          previousInput,
          nextPrefix,
          diagnostics,
          'type-character'
        ));
        if (!live.success) return live;
        currentControl = live.control;
        currentControl.input.dispatchEvent(new KeyboardEvent('keyup', {
          key: char,
          bubbles: true
        }));
        acceptedPrefix = nextPrefix;
      }
    }

    live = resolveLivePowerOffTimerControl(
      currentControl.input,
      value,
      diagnostics,
      'change'
    );
    if (!live.success) return live;
    currentControl = live.control;
    currentControl.input.dispatchEvent(new Event('change', { bubbles: true }));
    live = await settleThen((previousInput) => resolveLivePowerOffTimerControl(
      previousInput,
      value,
      diagnostics,
      'change'
    ));
    if (!live.success) return live;
    currentControl = live.control;
    // 不再派发 Enter：rc-picker 的 Enter 在「本地输入」阶段就会触发 onOk 提交，
    // 此时 AC 尚未开机，提交会被服务端拒绝并触发整页刷新，导致后续点选单元格/OK
    // 被中断（表现为「输入框未接受时间」）。改为直接点选时刻单元格再点 OK 完成提交。

    // 输入框已经接受目标值时不要再点小时/分钟格：真实 rc-picker 会把格子点击
    // 当成一次新的选择，可能覆盖刚输入的值。只等待唯一且已启用的 OK 提交。
    const okResult = await clickUniquePowerOffPickerOk(
      currentControl,
      operationVisibleDropdownsBefore,
      {
        timeoutMs: budgetedTimeoutMs(deadlineAt, 3000),
        pollIntervalMs: 50
      }
    );
    if (!okResult.accepted) {
      return createPowerOffTimerTypingFailure('select-ok', {
        state: findPowerOffTimerControlState(),
        inputReplacementCount: diagnostics.inputReplacementCount,
        visibleDropdownCount: okResult.visibleDropdownCount,
        retryable: false
      });
    }
    // OK 点击后不再固定 sleep：确认等待本身就是「已接受且稳定 500ms」的判定，
    // 立即判定 + 观察者驱动已足够，固定等待只会被隐藏页放大成秒级。
    return waitForConfirmedPowerOffTimerInput(value, {
      timeoutMs: budgetedTimeoutMs(deadlineAt, 3000),
      pollIntervalMs: 50,
      stableWindowMs: POWER_OFF_TIMER_CONFIRM_STABLE_MS,
      allowLocalOnly,
      visibleBefore: operationVisibleDropdownsBefore,
      openedDropdown: okResult.openedDropdown,
      inputReplacementCount: diagnostics.inputReplacementCount,
      lastInput: currentControl.input
    });
  } finally {
    for (const [changedInput, hadReadonly] of readonlyStates) {
      if (hadReadonly) changedInput.setAttribute('readonly', '');
    }
  }
}

// ----- 查找 AC 开关 DOM 元素 -----
function findACSwitch() {
  const antSwitch = findAntACSwitch();
  if (antSwitch) return antSwitch;

  // 查找包含 "Air Conditioning" 文本的区域，然后找其中的 toggle checkbox
  const allElements = document.querySelectorAll('*');
  for (const el of allElements) {
    if (el.children.length === 0 && el.textContent?.trim() === 'Air Conditioning Status') {
      // 向上找包含 toggle checkbox 的父容器
      let container = el.parentElement;
      for (let i = 0; i < 10 && container; i++) {
        const toggle = container.querySelector('.ui.toggle.checkbox');
        if (toggle) return toggle;
        container = container.parentElement;
      }
    }
  }
  
  // 备用: 直接找页面上唯一的 toggle checkbox
  const toggles = document.querySelectorAll('.ui.toggle.checkbox');
  if (toggles.length === 1) return toggles[0];
  
  // 如果有多个，找包含 ON/OFF 文本的那个
  for (const toggle of toggles) {
    const text = toggle.textContent || '';
    if ((text.includes('ON') || text.includes('OFF')) && toggle.querySelector('input[type="checkbox"]')) {
      return toggle;
    }
  }
  
  return toggles.length > 0 ? toggles[0] : null;
}

function findAntACSwitch() {
  const statusLabels = Array.from(document.querySelectorAll('small'));
  for (const small of statusLabels) {
    const text = (small.textContent || '').trim();
    if (text === 'Air Conditioning Status' || text === 'AirConditioning Status') {
      let container = small.closest('[class*="row"]') || small.closest('div[style*="flex"]') || small.parentElement?.parentElement;
      for (let i = 0; i < 8 && container; i++) {
        const antSwitch = container.querySelector('button.ant-switch[role="switch"]');
        if (antSwitch) return antSwitch;
        container = container.parentElement;
      }
    }
  }

  const antSwitches = document.querySelectorAll('button.ant-switch[role="switch"]');
  if (antSwitches.length === 1) return antSwitches[0];
  if (antSwitches.length > 1) {
    for (const sw of antSwitches) {
      const parentText = (sw.closest('[class*="row"]') || sw.parentElement?.parentElement || sw.parentElement || sw)?.textContent || '';
      if (parentText.includes('Air Conditioning') || parentText.includes('AC')) {
        return sw;
      }
    }
    return antSwitches[0];
  }

  return null;
}

// ----- 设置页面自带的定时关闭（作为保险）-----
// budgetMs：后台下发的总预算（毫秒）。超过预算就主动回话——带上真实 failureStage /
// observedValue / elapsedMs，而不是让后台探针先超时、把失败阶段和页面真实写入结果一起吞掉。
async function setPagePowerOffTimer(
  totalMinutes,
  requestedTargetAt = 0,
  allowLocalOnly = false,
  budgetMs = 0
) {
  console.log(`[AC扩展] 尝试设置页面定时器: ${totalMinutes} 分钟`);

  const startedAt = Date.now();
  const requestedBudgetMs = Number(budgetMs);
  // 下限取「一轮输入尝试」的预算：低于它就没有任何尝试值得开始，直接以
  // budget-exhausted 收口，而不是先跑一轮再报同一失败。
  const budget = Number.isFinite(requestedBudgetMs) && requestedBudgetMs > 0
    ? Math.min(
      POWER_OFF_TIMER_MAX_BUDGET_MS,
      Math.max(POWER_OFF_TIMER_MIN_ATTEMPT_BUDGET_MS, Math.floor(requestedBudgetMs))
    )
    : POWER_OFF_TIMER_DEFAULT_BUDGET_MS;
  const deadlineAt = startedAt + budget;
  let expectedValue = '';
  try {
    const {
      requestedMinutes,
      actualDelayMinutes,
      targetAt,
      crossesMidnight,
      hours,
      minutes: mins,
      value
    } = computePageTimerTarget(totalMinutes, Date.now(), requestedTargetAt);
    expectedValue = value;

    // 页面可能正处于重渲染（session 重登录 / AC 状态切换），此时「Power-off after」
    // 区块会短暂消失（附近只剩 Power Consumption）。刚导航完的隐藏写入页更要等
    // React/AntD 把控件渲染出来：只等 `status === 'complete'` 会在慢页上误报
    // 「未找到输入框」。这里事件驱动等控件出现，上限受剩余预算裁剪。
    let initialState = findPowerOffTimerControlState();
    if (!initialState.control && initialState.controlCount === 0) {
      const located = await waitForObservedCondition(() => {
        const state = findPowerOffTimerControlState();
        if (state.control || state.controlCount > 1) {
          return { ok: true, signature: 'control-visible', state };
        }
        return { ok: false, state };
      }, {
        timeoutMs: budgetedTimeoutMs(deadlineAt, POWER_OFF_TIMER_LOCATE_TIMEOUT_MS)
      });
      if (located?.state) initialState = located.state;
    }
    if (!initialState.control) {
      const labelHints = collectPowerOffTimerLabelHints();
      return createPowerOffTimerFailure(
        initialState.controlCount > 1
          ? 'Power-off after 控件无法唯一关联'
          : `${t('contentNoInput')}${labelHints ? `；附近标签: ${labelHints}` : ''}`,
        {
          failureStage: 'locate-control',
          expectedValue,
          ...getPowerOffTimerObservation(initialState),
          elapsedMs: Date.now() - startedAt
        }
      );
    }

    console.log(`[AC扩展] 模拟手动输入页面关机时间: ${value} (${requestedMinutes} 分钟后${crossesMidnight ? '，跨午夜' : ''})`);

    const typed = await typeTimeIntoPickerInput(
      initialState.control.input,
      value,
      allowLocalOnly,
      deadlineAt
    );
    if (!typed.success) {
      return createPowerOffTimerFailure(
        typed.failureStage === 'budget-exhausted'
          ? '页面定时器写入超出后台预算（隐藏页定时器节流）'
          : t('contentInputRejected', String(value)),
        {
          ...typed,
          expectedValue,
          elapsedMs: Date.now() - startedAt
        }
      );
    }

    const finalState = findPowerOffTimerControlState();
    if (!finalState.control || finalState.control.input !== typed.input) {
      return createPowerOffTimerFailure(
        'Power-off after 控件在最终确认后不再唯一',
        {
          failureStage: 'final-control',
          attempt: typed.attempt,
          expectedValue,
          inputReplacementCount: typed.inputReplacementCount,
          ...getPowerOffTimerObservation(finalState),
          elapsedMs: Date.now() - startedAt
        }
      );
    }
    const confirmedInput = finalState.control.input;
    const confirmedRawValue = (confirmedInput.value || '').trim();
    const confirmedTitle = (confirmedInput.getAttribute('title') || '').trim();
    const finalVisibleDropdowns = findVisiblePickerDropdowns();
    if (!isPowerOffTimerConfirmationAccepted({
      input: confirmedInput,
      rawValue: confirmedRawValue,
      rawTitle: confirmedTitle,
      expectedValue,
      allowLocalOnly,
      ariaExpanded: confirmedInput.getAttribute('aria-expanded'),
      visibleDropdowns: finalVisibleDropdowns,
      visibleBefore: typed.visibleBefore instanceof Set ? typed.visibleBefore : new Set(),
      openedDropdown: typed.openedDropdown || null
    })) {
      return createPowerOffTimerFailure('页面定时器最终确认失效', {
        failureStage: 'final-confirmation',
        attempt: typed.attempt,
        expectedValue,
        observedValue: confirmedRawValue,
        observedTitle: confirmedTitle,
        inputReplacementCount: typed.inputReplacementCount,
        controlCount: finalState.controlCount,
        visibleDropdownCount: finalVisibleDropdowns.length,
        elapsedMs: Date.now() - startedAt
      });
    }
    const confirmedValue = confirmedRawValue || confirmedTitle;
    return {
      success: true,
      hours,
      minutes: mins,
      requestedMinutes,
      actualDelayMinutes,
      targetAt,
      crossesMidnight,
      value: confirmedValue,
      title: confirmedTitle,
      locallyAccepted: allowLocalOnly && confirmedTitle !== expectedValue
    };
  } catch (e) {
    return createPowerOffTimerFailure(expectedValue ? '页面定时器设置异常' : String(e), {
      failureStage: expectedValue ? 'exception' : 'compute-target',
      expectedValue,
      ...getPowerOffTimerObservation(),
      elapsedMs: Date.now() - startedAt
    });
  }
}

// 提取（Fowler Extract Function）：页面关机定时器目标时刻的纯计算（分钟数 → HH:MM 与跨午夜判断）。
function computePageTimerTarget(totalMinutes, nowMs = Date.now(), requestedTargetAt = 0) {
  const numericMinutes = Number(totalMinutes);
  const requestedMinutes = Number.isFinite(numericMinutes) && numericMinutes > 0
    ? numericMinutes
    : 1;
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const absoluteTargetAt = requestedTargetAt;
  const hasExplicitAbsoluteTarget = requestedTargetAt !== 0;
  const hasValidAbsoluteTarget = Number.isSafeInteger(absoluteTargetAt)
    && absoluteTargetAt > safeNowMs
    && absoluteTargetAt % 60000 === 0;
  if (hasExplicitAbsoluteTarget && !hasValidAbsoluteTarget) {
    throw new Error('显式绝对目标时间无效、已过期或未对齐整分钟');
  }
  const targetAt = hasValidAbsoluteTarget
    ? absoluteTargetAt
    : Math.ceil((safeNowMs + requestedMinutes * 60000) / 60000) * 60000;
  const now = new Date(safeNowMs);
  const target = new Date(targetAt);
  const crossesMidnight = target.toDateString() !== now.toDateString();
  const hours = target.getHours();
  const mins = target.getMinutes();
  const value = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  return {
    requestedMinutes,
    actualDelayMinutes: (targetAt - safeNowMs) / 60000,
    targetAt,
    crossesMidnight,
    hours,
    minutes: mins,
    value
  };
}

// 找到 "Power-off after" 旁的定时器输入框
function findPowerOffTimerInput() {
  return findPowerOffTimerControlState().control?.input || null;
}

function isPowerOffAfterLabel(text) {
  return /^power[\s-]*off\s+after\b/i.test(String(text || '').trim());
}

// 诊断辅助：定位失败时，回传页面实际存在、且与关机定时器语义相关的短标签文本，
// 用于识别 UST 页面改版后的真实标签文案（有界 + 只保留 off/after/power/time 等关键词）。
function collectPowerOffTimerLabelHints(maxCount = 6) {
  return Array.from(document.querySelectorAll(
    'small, label, p, h1, h2, h3, h4, h5, h6, div, span'
  ))
    .filter(el => el.children.length === 0)
    .map(el => String(el.textContent || '').trim())
    .filter(text => text.length > 0 && text.length <= 60
      && /off|after|power|time|select|shut|turn|schedule/i.test(text))
    .slice(0, maxCount)
    .join(' | ');
}

function hasExplicitPowerOffTimerAssociation(label, picker, input) {
  const labelId = String(label.id || label.getAttribute?.('id') || '');
  const inputId = String(input.id || input.getAttribute?.('id') || '');
  const labelFor = String(label.getAttribute?.('for') || '');
  if (inputId && labelFor === inputId) return true;
  if (!labelId) return false;
  return [picker, input].some(element => (
    ['aria-labelledby', 'aria-describedby'].some(attribute => (
      String(element.getAttribute?.(attribute) || '').split(/\s+/).includes(labelId)
    ))
  ));
}

// 兜底定位：UST 页面改版后 "Power-off after" 标签文案可能变化，
// 但输入框 placeholder="Select time" 长期稳定，据此唯一关联输入框。
function findPowerOffTimerInputByPlaceholder() {
  const inputs = Array.from(document.querySelectorAll('.ant-picker input'))
    .filter(input => String(input.type || '').toLowerCase() !== 'hidden')
    .filter(input => input.isConnected !== false)
    .filter(input => /^select\s+time$/i.test(
      String(input.getAttribute?.('placeholder') || '').trim()
    ));
  return inputs.length === 1 ? inputs[0] : null;
}

function findPowerOffTimerControlState() {
  const MAX_IMPLICIT_ASSOCIATION_DEPTH = 4;
  const labels = Array.from(document.querySelectorAll('small, label, div, span'))
    .filter(label => label.children.length === 0 && isPowerOffAfterLabel(label.textContent));
  const controls = new Map();

  for (const label of labels) {
    let container = label.parentElement;
    for (let depth = 0; depth < 8 && container; depth++) {
      const pickers = Array.from(container.querySelectorAll('.ant-picker'));
      if (pickers.length === 0) {
        container = container.parentElement;
        continue;
      }
      const candidates = pickers
        .map((picker) => {
          const inputs = Array.from(picker.querySelectorAll('input'))
            .filter(input => String(input.type || '').toLowerCase() !== 'hidden')
            .filter(input => input.isConnected !== false);
          const input = inputs.length === 1 ? inputs[0] : null;
          const associated = input && (
            depth <= MAX_IMPLICIT_ASSOCIATION_DEPTH
            || hasExplicitPowerOffTimerAssociation(label, picker, input)
          );
          return associated
            ? { label, container, picker, input: inputs[0] }
            : null;
        })
        .filter(Boolean);
      for (const candidate of candidates) controls.set(candidate.input, candidate);
      break;
    }
  }

  // 兜底：标签语义匹配失败时，回退到 placeholder="Select time" 的输入框。
  if (controls.size === 0) {
    const fallbackInput = findPowerOffTimerInputByPlaceholder();
    if (fallbackInput) {
      const picker = typeof fallbackInput.closest === 'function'
        ? fallbackInput.closest('.ant-picker')
        : null;
      controls.set(fallbackInput, {
        label: null,
        container: picker?.parentElement || null,
        picker,
        input: fallbackInput
      });
    }
  }

  return {
    control: controls.size === 1 ? controls.values().next().value : null,
    controlCount: controls.size
  };
}

// 现场（2026-09-22 01:31 PWM 预布防 dropdowns=1 第 4 次复发）：在真实 UST 页面直接
// 实测取证——rc-picker 关闭下拉层时只挂进入/离开动画类，**永不**回落到
// `ant-picker-dropdown-hidden`。Escape 关闭后 2.2s 的 className 仍停在
// `ant-slide-up-leave ant-slide-up-leave-active ant-slide-up`（该页 motion 的动画结束
// 回调不触发，-hidden 永远不会被加上；同页初始（未经开关）态确实带 -hidden）。
// 因此只认 `-hidden` 会把「已请求关闭、正在离开」的层永久判为可见：写入前清理关不掉、
// 确认稳定窗必然超时，本来已成功落页的写入被误杀成 confirm-stable 失败，白顺延一个
// 开机槽位（现场单次停机最长 52 分钟）。
// 判据修正：带 `-leave`/`-leave-start`/`-leave-active` 的层属于「正在关闭」，不计入可见；
// 但 `-enter*`（正在进入）优先——React 复用同一节点重开时可能残留 leave 类。
const PICKER_DROPDOWN_ENTERING_CLASS_RE =
  /(?:^|\s)ant-[\w-]*-enter(?:-prepare|-start|-active)?(?=\s|$)/;
const PICKER_DROPDOWN_LEAVING_CLASS_RE =
  /(?:^|\s)ant-[\w-]*-leave(?:-start|-active)?(?=\s|$)/;

function findVisiblePickerDropdowns() {
  return Array.from(document.querySelectorAll('.ant-picker-dropdown')).filter((dropdown) => {
    const cls = String(dropdown.className || '');
    const style = String(dropdown.getAttribute?.('style') || '');
    const entering = PICKER_DROPDOWN_ENTERING_CLASS_RE.test(cls);
    return !dropdown.hidden
      && dropdown.getAttribute?.('aria-hidden') !== 'true'
      && !cls.includes('ant-picker-dropdown-hidden')
      && (entering || !PICKER_DROPDOWN_LEAVING_CLASS_RE.test(cls))
      && !/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
  });
}

// 关闭遗留/未收起的下拉层（rc-picker 通过 Escape 关闭），
// 避免遗留 dropdown 与本次新打开的下拉层叠加，被误判为「多个可见 OK」而 select-ok 失败。
// 现场（2026-09-21 22:00 PWM 预布防仍以 dropdowns=1 收尾失败）：真实页面的 dropdown 没有 id、
// input 也没有 aria-controls/aria-owns 关联（无 id 下拉层），因此「本次打开的层」与「上次遗留的层」
// 在 DOM 上无从分辨；只把 Escape 打在 input 上，只能请求关闭与 input 绑定的那一层，关不掉残留层。
// 故对 input 与每个可见 dropdown（含其 panel 容器）各发一次 Escape：本次层由 input 收到，残留层由
// 它自己收到，二者在同一次调用里都被请求关闭；真正关不掉的仍由既有超时路径判失败（契约不变）。
function closePowerOffPickerDropdowns(input) {
  const visible = findVisiblePickerDropdowns();
  if (visible.length === 0) return 0;
  const sendEscape = (target) => {
    if (!target || typeof target.dispatchEvent !== 'function') return;
    try {
      target.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true
      }));
    } catch (_) {
      // 派发失败不抛给调用方，交给既有超时路径判失败。
    }
  };
  sendEscape(input);
  for (const dropdown of visible) {
    sendEscape(dropdown.querySelector?.('.ant-picker-panel-container') || dropdown);
    sendEscape(dropdown);
  }
  return visible.length;
}

function resolvePowerOffPickerDropdown(control, visibleBefore) {
  const visible = findVisiblePickerDropdowns();
  const newlyVisible = visible.filter(dropdown => !visibleBefore.has(dropdown));
  if (newlyVisible.length > 1) {
    return { dropdown: null, openedDropdown: null, ambiguous: true, visible };
  }

  const relationIds = new Set();
  for (const element of [control.input, control.picker]) {
    for (const attribute of ['aria-controls', 'aria-owns']) {
      String(element.getAttribute?.(attribute) || '').split(/\s+/).filter(Boolean)
        .forEach(id => relationIds.add(id));
    }
  }
  const linked = Array.from(relationIds)
    .map(id => document.getElementById?.(id))
    .filter(element => element?.matches?.('.ant-picker-dropdown'))
    .filter(element => visible.includes(element));
  if (linked.length > 1
      || (linked.length === 1
        && newlyVisible.length === 1
        && linked[0] !== newlyVisible[0])) {
    return { dropdown: null, openedDropdown: null, ambiguous: true, visible };
  }

  let dropdown = linked[0] || newlyVisible[0] || null;
  const visibleExistingDropdownIsRelated = relationIds.size === 0
    || relationIds.has(String(visible[0]?.id || ''));
  if (!dropdown
      && visible.length === 1
      && visibleBefore.has(visible[0])
      && visibleExistingDropdownIsRelated) {
    // 真实页面可能在扩展接管前就已打开 picker，且 dropdown 没有 id/aria 关联。
    // 只有唯一且确认是既有层时复用；多个层仍保持失败关闭。
    dropdown = visible[0];
  }
  if (!dropdown && visible.length > 0) {
    return { dropdown: null, openedDropdown: null, ambiguous: true, visible };
  }
  return {
    dropdown,
    openedDropdown: dropdown && !visibleBefore.has(dropdown) ? dropdown : null,
    ambiguous: false,
    visible
  };
}

async function clickUniquePowerOffPickerOk(
  control,
  visibleBefore,
  { timeoutMs = 3000, pollIntervalMs = 50 } = {}
) {
  // 事件驱动：下拉层一出现（DOM 变化）就立即复查并提交，不再按 50ms 轮询；
  // 隐藏页的 1s 定时器下限因此不再放大等待。稳定的 ok 结果返回后原语立即收口，
  // 所以点击只会在唯一 enabled OK 出现的那一次复查里发生。
  let lastResolved = resolvePowerOffPickerDropdown(control, visibleBefore);
  const settled = await waitForObservedCondition(() => {
    lastResolved = resolvePowerOffPickerDropdown(control, visibleBefore);
    if (!lastResolved.ambiguous && lastResolved.dropdown) {
      const visibleEnabledButtons = lastResolved.visible.flatMap(dropdown => Array.from(
        dropdown.querySelectorAll('.ant-picker-ok button:not([disabled])')
      ).filter(button => button.disabled !== true));
      const buttons = Array.from(
        lastResolved.dropdown.querySelectorAll('.ant-picker-ok button:not([disabled])')
      ).filter(button => button.disabled !== true);
      if (visibleEnabledButtons.length === 1 && buttons.length === 1) {
        buttons[0].click();
        return {
          ok: true,
          signature: 'unique-ok',
          accepted: true,
          clicked: true,
          openedDropdown: lastResolved.openedDropdown,
          visibleDropdownCount: lastResolved.visible.length
        };
      }
      if (visibleEnabledButtons.length > 1 || buttons.length > 1) {
        console.warn('[AC扩展] Power-off after 下拉层有多个 enabled OK，拒绝猜测');
        return {
          ok: true,
          signature: 'ambiguous-ok',
          accepted: false,
          clicked: false,
          openedDropdown: lastResolved.openedDropdown,
          visibleDropdownCount: lastResolved.visible.length
        };
      }
      return { ok: false };
    }
    if (!lastResolved.ambiguous && !lastResolved.dropdown) {
      return {
        ok: true,
        signature: 'no-dropdown',
        accepted: true,
        clicked: false,
        openedDropdown: null,
        visibleDropdownCount: lastResolved.visible.length
      };
    }
    return { ok: false };
  }, { timeoutMs, pollIntervalMs });
  if (settled?.ok === true) {
    return {
      accepted: settled.accepted === true,
      clicked: settled.clicked === true,
      openedDropdown: settled.openedDropdown ?? null,
      visibleDropdownCount: settled.visibleDropdownCount ?? lastResolved.visible.length
    };
  }
  console.warn('[AC扩展] Power-off after 下拉层在等待窗口内无法唯一提交 OK');
  return {
    accepted: false,
    clicked: false,
    openedDropdown: lastResolved.openedDropdown,
    visibleDropdownCount: lastResolved.visible.length
  };
}

// ----- v0.5.10: 读取页面已设置的 "Power-off after" 定时器值（跨设备主同步通道） -----
// 与 setPagePowerOffTimer（写）互补——读 picker 当前的 HH:MM 值，
// 供 background.js 跨设备 phase 校验（见 sync-helpers.js computePageTimerAdoption）。
// 只读 DOM，不计算时戳——纯函数 parsePageTimerValue 在 sync-helpers.js 负责解析。
function getPagePowerOffTimer() {
  const pickerInput = findPowerOffTimerInput();
  if (!pickerInput) {
    return { found: false, value: null };
  }
  // 实测页面在已设定时会同时把 HH:MM 写到 value 和 title；关机后两者为空。
  // value 为主，title 仅作刷新后读取时的兼容回退，避免 AntD 属性更新时序误判。
  const value = (pickerInput.value || '').trim();
  const title = (pickerInput.getAttribute('title') || '').trim();
  const effectiveValue = value || title;
  if (!/^\d{2}:\d{2}$/.test(effectiveValue)) {
    // picker 有 DOM 但值空/格式不认——可能是空选或未设
    return { found: true, value: effectiveValue || null, title: title || null };
  }
  return { found: true, value: effectiveValue, title: title || null };
}

})(); // end 幂等守卫 IIFE
