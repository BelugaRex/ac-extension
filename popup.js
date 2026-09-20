// ============================================================
// Popup 脚本 - 设置界面逻辑 + 实时倒计时
// ============================================================

// 普通 HTTP 预览没有 chrome.runtime.id；使用独立演示状态，方便调整开启态界面。
// 真实扩展环境仍只读取 chrome.storage / background 的权威数据。
const IS_STATIC_PREVIEW = !globalThis.chrome?.runtime?.id;
const staticPreviewSchedule = {
  enabled: true,
  mode: 'pwm',
  clockMode: false,
  onMinutes: 15,
  offMinutes: 45,
  activeHours: { enabled: true, start: '08:00', end: '23:00' },
  smartMode: { enabled: false, sensitivity: 5 },
  pwmState: 'off',
  actualStatus: { isOn: true },
  balanceMinutes: 60,
  nextTriggerAt: Date.now() + 30 * 60 * 1000
};

if (IS_STATIC_PREVIEW) {
  document.documentElement.classList.add('static-preview');
}

const appShell = document.getElementById('appShell');

function fitStaticPreviewToViewport() {
  if (!IS_STATIC_PREVIEW || !appShell) return;
  const currentScale = Number(document.documentElement.dataset.previewScale) || 1;
  const renderedRect = appShell.getBoundingClientRect();
  const naturalWidth = renderedRect.width / currentScale;
  const naturalHeight = renderedRect.height / currentScale;
  const availableWidth = document.documentElement.clientWidth || window.innerWidth;
  if (!naturalWidth || !availableWidth) return;

  const scale = Math.min(1, availableWidth / naturalWidth);
  appShell.style.transform = `scale(${scale})`;
  document.body.style.width = `${naturalWidth * scale}px`;
  document.body.style.height = `${naturalHeight * scale}px`;
  document.documentElement.dataset.previewScale = String(scale);
}

function setupStaticPreviewFit() {
  if (!IS_STATIC_PREVIEW || !appShell) return;
  fitStaticPreviewToViewport();
  new ResizeObserver(fitStaticPreviewToViewport).observe(appShell);
  window.addEventListener('resize', fitStaticPreviewToViewport);
}

// i18n 辅助函数 — 委托给 I18n 模块（fetch-based，绕过 chrome.i18n 不可靠性）
const t = (key, ...subs) => I18n.t(key, ...subs);

const onMinutesInput = document.getElementById('onMinutes');
const offMinutesInput = document.getElementById('offMinutes');
const automationToggle = document.getElementById('automationToggle');
const activeHoursToggle = document.getElementById('activeHoursToggle');
const activeHoursStart = document.getElementById('activeHoursStart');
const activeHoursEnd = document.getElementById('activeHoursEnd');
const timerToggle = document.getElementById('timerToggle');
const timerToggleState = document.getElementById('timerToggleState');
const statusDiv = document.getElementById('status');
const statusAnnouncement = document.getElementById('statusAnnouncement');
const acDot = document.getElementById('acDot');
const acStateText = document.getElementById('acStateText');
const countdownDisplay = document.getElementById('countdownDisplay');
const idleDisplay = document.getElementById('idleDisplay');
const countdownNumber = document.getElementById('countdownNumber');
const countdownText = document.getElementById('countdownText');
const safetynetWarning = document.getElementById('safetynetWarning');
const balanceEstimate = document.getElementById('balanceEstimate');
const smartModeToggle = document.getElementById('smartModeToggle');
const smartModeToggleState = document.getElementById('smartModeToggleState');
const smartSensitivity = document.getElementById('smartSensitivity');
const smartSensitivityValue = document.getElementById('smartSensitivityValue');
const timerBody = document.getElementById('timerBody');
const smartBody = document.getElementById('smartBody');
const activeHoursSection = document.getElementById('activeHoursSection');
const activeHoursBody = document.getElementById('activeHoursBody')
  || document.querySelector('#activeHoursSection .field-grid');
const smartSuggested = document.getElementById('smartSuggested');
const smartTeq = document.getElementById('smartTeq');
const smartUpdated = document.getElementById('smartUpdated');

if (activeHoursSection?.parentElement === timerBody) {
  timerBody.before(activeHoursSection);
}

// popup 打开期间保持与 Service Worker 的长连接。
// 这样用户盯着弹窗时，后台不会只靠一次性 sendMessage 存活。
let keepalivePort = null;
try {
  keepalivePort = chrome.runtime.connect({ name: 'popup-keepalive' });
  keepalivePort.onDisconnect.addListener(() => {
    keepalivePort = null;
  });
} catch (_) {
  // 忽略：不影响 alarm 兜底逻辑
}

// ----- 加载已保存的设置 -----
let currentScheduleEnabled = false;
let currentActiveHours = { enabled: false, start: '08:00', end: '23:00' };
let currentSmartMode = { enabled: false, sensitivity: 5 };
let lastAnnouncedState = '';
let modeSwitchInFlight = false; // 模式切换期间防止重复点击/切换

function updateSmartSensitivityBubble() {
  const value = Number(smartSensitivity.value);
  const min = Number(smartSensitivity.min) || 0;
  const max = Number(smartSensitivity.max) || 10;
  smartSensitivityValue.textContent = String(value);
  const thumbSize = 24;  // 与 CSS thumb 尺寸一致
  const width = smartSensitivity.clientWidth;
  if (width > thumbSize && max > min) {
    const percent = (value - min) / (max - min);
    smartSensitivityValue.style.left = `${percent * (width - thumbSize) + thumbSize / 2}px`;
  }
}

async function loadSettings() {
  const schedule = IS_STATIC_PREVIEW
    ? staticPreviewSchedule
    : (await chrome.storage.local.get('ac_schedule')).ac_schedule || {};
  currentScheduleEnabled = !!schedule.enabled;
  onMinutesInput.value = schedule.onMinutes ?? 60;
  offMinutesInput.value = schedule.offMinutes ?? 60;
  // activeHours
  const ah = schedule.activeHours || {};
  currentActiveHours = {
    enabled: !!ah.enabled,
    start: typeof ah.start === 'string' ? ah.start : '08:00',
    end: typeof ah.end === 'string' ? ah.end : '23:00'
  };
  syncActiveHoursUI();
  // smartMode
  const sm = schedule.smartMode || {};
  currentSmartMode = {
    enabled: !!sm.enabled,
    sensitivity: normalizeSmartSensitivity(sm.sensitivity ?? 5)
  };
  syncModeUI();
}

function syncActiveHoursUI() {
  activeHoursToggle.checked = currentActiveHours.enabled;
  activeHoursStart.value = currentActiveHours.start;
  activeHoursEnd.value = currentActiveHours.end;
  activeHoursBody.hidden = !currentActiveHours.enabled;
  activeHoursStart.disabled = !currentActiveHours.enabled;
  activeHoursEnd.disabled = !currentActiveHours.enabled;
}

function syncModeUI() {
  const smartSelected = currentSmartMode.enabled;
  const timerSelected = !smartSelected;
  automationToggle.checked = currentScheduleEnabled;

  timerToggle.setAttribute('aria-pressed', String(timerSelected));
  timerToggleState.textContent = timerSelected ? t('modeSelected') : t('modeNotSelected');

  smartModeToggle.setAttribute('aria-pressed', String(smartSelected));
  smartModeToggleState.textContent = smartSelected ? t('modeSelected') : t('modeNotSelected');

  // 灵敏度滑块始终可调，便于在开启智能控制前预设偏好
  smartSensitivity.value = String(currentSmartMode.sensitivity);
  requestAnimationFrame(updateSmartSensitivityBubble);

  // 分段控件始终保留一个模式；总开关关闭时仍可预设参数。
  timerBody.hidden = !timerSelected;
  smartBody.hidden = !smartSelected;
}

function commitActiveHours() {
  // 读取 UI 值并提交到 background
  const startVal = activeHoursStart.value || '08:00';
  const endVal = activeHoursEnd.value || '23:00';
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const invalidRange = activeHoursToggle.checked
    && (!timePattern.test(startVal) || !timePattern.test(endVal) || startVal >= endVal);
  const validationMessage = invalidRange ? t('activeHoursInvalid') : '';
  activeHoursStart.setCustomValidity(validationMessage);
  activeHoursEnd.setCustomValidity(validationMessage);
  if (invalidRange) {
    activeHoursEnd.reportValidity();
    return;
  }
  currentActiveHours = {
    enabled: activeHoursToggle.checked,
    start: startVal,
    end: endVal
  };
  syncActiveHoursUI();
  updateSchedule(currentScheduleEnabled, true);
}

activeHoursToggle.addEventListener('change', commitActiveHours);
activeHoursStart.addEventListener('change', commitActiveHours);
activeHoursEnd.addEventListener('change', commitActiveHours);

automationToggle.addEventListener('change', async () => {
  if (modeSwitchInFlight) return;
  const previousEnabled = currentScheduleEnabled;
  const enabled = automationToggle.checked;
  currentScheduleEnabled = enabled;
  syncModeUI();
  const pendingMessage = t(enabled ? 'timerEnabling' : 'timerDisabling');
  setModeSwitchBusy(true, pendingMessage);
  try {
    const result = await updateSchedule(enabled, true);
    if (!result?.success) currentScheduleEnabled = previousEnabled;
  } finally {
    syncModeUI();
    setModeSwitchBusy(false);
  }
});

// ----- 智能模式：开关 + 灵敏度滑块 + 实时读数 -----
function renderSmartReadout(suggested, weather) {
  const hasData = !!(suggested && suggested.valid);
  // 建议开启分钟数（相对 30 分钟周期，如 17/30）
  if (hasData) {
    smartSuggested.textContent = `${suggested.onMinutes}/${SMART_MODE.CYCLE_MINUTES}`;
    smartSuggested.classList.remove('is-empty');
  } else {
    smartSuggested.textContent = '--';
    smartSuggested.classList.add('is-empty');
  }
  // 预估体感温度（EWMA + Steadman 湿度/风修正）——与决策公式同源
  if (hasData) {
    smartTeq.textContent = `${suggested.atIn.toFixed(1)} °C`;
    smartTeq.classList.remove('is-empty');
  } else {
    smartTeq.textContent = '--';
    smartTeq.classList.add('is-empty');
  }
  // 天气数据更新时间 = **我们这次拉取（触发更新）的时刻**。
  // 刻意显示源数据的观测时刻会让用户困惑（天文台按 10 分钟一档发布且滞后十来分钟，
  // 两个时刻能差半小时）：观测时刻只存进 storage 供诊断/取证，不上 UI。
  const fetchedAt = Number(weather?.fetchedAt) || 0;
  if (fetchedAt > 0) {
    const d = new Date(fetchedAt);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    let text = `${hh}:${mm}`;
    if (weather?.stale) text += ` (${t('smartModeWeatherStale')})`;
    smartUpdated.textContent = text;
    smartUpdated.classList.remove('is-empty');
  } else {
    smartUpdated.textContent = weather?.error ? t('smartModeWeatherUnavailable') : '--';
    smartUpdated.classList.add('is-empty');
  }
}

async function updateSmartReadout() {
  if (!currentSmartMode.enabled) {
    renderSmartReadout(null, null);
    return;
  }

  if (IS_STATIC_PREVIEW) {
    renderSmartReadout(computeSmartOnMinutes({
      sensitivity: currentSmartMode.sensitivity,
      temperature: 30,
      observations: [{ t: Date.now(), c: 30 }],
      nowMs: Date.now()
    }), { fetchedAt: Date.now(), stale: false });
    return;
  }

  try {
    const stored = await chrome.storage.local.get('ac_smart_weather');
    const weather = stored.ac_smart_weather;

    // 天气只由后台 :25/:55 one-shot 预取，popup 仅读缓存展示。
    if (!weather || !Number.isFinite(Number(weather.temperature))) {
      renderSmartReadout(null, weather || null);
      return;
    }
    const suggested = computeSmartOnMinutes({
      sensitivity: currentSmartMode.sensitivity,
      temperature: weather.temperature,
      observations: Array.isArray(weather.history) ? weather.history : [],
      nowMs: Date.now(),
      dewPointC: weather.dewPoint,
      windSpeedMs: weather.windSpeedMs
    });
    renderSmartReadout(suggested, weather);
  } catch (e) {
    renderSmartReadout(null, null);
  }
}

smartModeToggle.addEventListener('click', async () => {
  if (modeSwitchInFlight) return;
  if (currentSmartMode.enabled) return;
  currentSmartMode.enabled = true;
  syncModeUI();
  const pendingMessage = t('modeChanging');
  smartModeToggleState.textContent = pendingMessage;
  setModeSwitchBusy(true, pendingMessage);
  try {
    const result = await updateSchedule(currentScheduleEnabled, true);
    if (result?.success) {
      showStatus(t('statusModeSaved'), 'success');
      await updateSmartReadout();
    } else {
      currentSmartMode.enabled = false;
    }
  } finally {
    syncModeUI();
    setModeSwitchBusy(false);
  }
});

smartSensitivity.addEventListener('input', () => {
  // 平滑预览：滑动过程中即时更新建议分钟数，不触发后台写入
  currentSmartMode.sensitivity = normalizeSmartSensitivity(smartSensitivity.value);
  updateSmartSensitivityBubble();
  void updateSmartReadout();
});

smartSensitivity.addEventListener('change', async () => {
  // 释放滑块：先持久化灵敏度，再通知后台立即重设当前 ON 相位的 Power-off after。
  currentSmartMode.sensitivity = normalizeSmartSensitivity(smartSensitivity.value);
  syncModeUI();
  await updateSchedule(currentScheduleEnabled, false);
  if (!IS_STATIC_PREVIEW && currentSmartMode.enabled && currentScheduleEnabled) {
    chrome.runtime.sendMessage({ type: 'reapplySmartNow' }).catch(() => {});
  }
});

// ----- 从后台拉取当前状态 + 直接读真实 PWM 闹钟 -----
// 性能优化：每 10 次轮询用 1 次完整 getSchedule（含 AC 真实状态），
// 其余 9 次用 getScheduleLite（省去 tabs.query + sendMessage，降低 ~90% I/O）
let pollCount = 0;
let cachedActualStatus = null;

function mergeActualStatusCache(cachedStatus, incomingStatus) {
  const cached = cachedStatus && typeof cachedStatus === 'object'
    ? cachedStatus
    : null;
  if (!incomingStatus || typeof incomingStatus !== 'object') {
    return cached ? { ...cached } : null;
  }

  const merged = { ...incomingStatus };
  if (merged.balanceState === 'not-charge-mode') {
    delete merged.balanceMinutes;
    return merged;
  }

  const hasIncomingBalance = typeof merged.balanceMinutes === 'number'
    && Number.isFinite(merged.balanceMinutes);
  if (!hasIncomingBalance
      && typeof cached?.balanceMinutes === 'number'
      && Number.isFinite(cached.balanceMinutes)) {
    merged.balanceMinutes = cached.balanceMinutes;
  }
  return merged;
}

function attachCachedActualStatus(schedule) {
  if (!schedule || typeof schedule !== 'object') return schedule;
  cachedActualStatus = mergeActualStatusCache(cachedActualStatus, schedule.actualStatus);
  if (cachedActualStatus) schedule.actualStatus = cachedActualStatus;
  return schedule;
}

function isSmartSchedule(schedule) {
  return schedule?.smartMode?.enabled === true;
}

function getPopupAutomationAlarmName(schedule) {
  return isSmartSchedule(schedule) ? 'ac-smart' : 'ac-pwm';
}

function getPopupModeState(schedule) {
  return isSmartSchedule(schedule) ? schedule?.smartState : schedule?.pwmState;
}

function getPopupModeNextTriggerAt(schedule) {
  const value = isSmartSchedule(schedule)
    ? schedule?.smartNextTriggerAt
    : schedule?.nextTriggerAt;
  return Number(value) || 0;
}

function getPopupModeNextBoundaryAt(schedule) {
  const boundaryAt = Number(schedule?._nextBoundary) || 0;
  return boundaryAt > 0 ? boundaryAt : getPopupModeNextTriggerAt(schedule);
}

function getPopupModeNextAction(schedule) {
  if (typeof schedule?.actualStatus?.isOn === 'boolean') {
    return schedule.actualStatus.isOn ? 'off' : 'on';
  }
  if (schedule?._nextAction === 'on' || schedule?._nextAction === 'off') {
    return schedule._nextAction;
  }

  const modeState = isSmartSchedule(schedule)
    ? schedule.smartState
    : (schedule?._effectivePwmState
      || (typeof schedule?.actualStatus?.isOn === 'boolean'
        ? (schedule.actualStatus.isOn ? 'off' : 'on')
        : schedule.pwmState));
  if (modeState === 'on' || modeState === 'off') return modeState;
  return 'on';
}

// 同日白名单解析（与 background.js parseHHMM / isWithinActiveHours 同口径：格式 HH:mm
// 且 start < end）。返回 null = 非法配置——后台按安全暂停处理，**不是**「全天运行」。
// 病历要报限时运行的「设置情况」，判定口径必须与后台 gating 一致，否则会把锁死
// 状态误报成正常。
function parseActiveHoursWindow(activeHours) {
  const start = String(activeHours?.start || '').match(/^(\d{2}):(\d{2})$/);
  const end = String(activeHours?.end || '').match(/^(\d{2}):(\d{2})$/);
  if (!start || !end) return null;
  const startMinutes = Number(start[1]) * 60 + Number(start[2]);
  const endMinutes = Number(end[1]) * 60 + Number(end[2]);
  if (startMinutes >= endMinutes || endMinutes > 24 * 60 - 1) return null;
  return { startMinutes, endMinutes };
}

function isAutomationPausedByActiveHours(schedule, now = new Date()) {
  if (!schedule?.enabled || schedule.activeHours?.enabled !== true) return false;
  const window = parseActiveHoursWindow(schedule.activeHours);
  if (!window) return true;
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  return currentMinutes < window.startMinutes || currentMinutes >= window.endMinutes;
}

let refreshStatusInFlight = false;
async function refreshStatus() {
  if (IS_STATIC_PREVIEW) {
    updateCountdownDisplay(staticPreviewSchedule, {
      scheduledTime: getPopupModeNextTriggerAt(staticPreviewSchedule)
    });
    void updateSmartReadout();
    return;
  }

  // 单飞 + 切换门：上轮未返回不重入（SW 冷启动 >1s 时新旧快照会乱序覆盖）；
  // 模式切换进行中不拉新快照，避免切拍间的旧状态与切换目标打架。
  if (refreshStatusInFlight || modeSwitchInFlight) return;
  refreshStatusInFlight = true;
  try {
    try {
      const useLite = pollCount++ % 10 !== 0;
      const msgType = useLite ? 'getScheduleLite' : 'getSchedule';

      const [response, controlAudit] = await Promise.all([
        chrome.runtime.sendMessage({ type: msgType }),
        typeof readCurrentBuildControlAudit === 'function'
          ? readCurrentBuildControlAudit()
          : null
      ]);

      // getSchedule 正常返回 snapshot；异常时后台可能返回 { success:false, schedule }。
      const schedule = response?.success === false && response?.schedule
        ? response.schedule
        : response;
      if (!schedule || typeof schedule !== 'object') {
        throw new Error('后台未返回有效 schedule');
      }

      // full、lite 都走同一合并规则：暂不可读沿用最近有效余额，明确非
      // Charge Mode 才清除。这样 SW 重启或单次消息异常不会让 Est 闪退。
      attachCachedActualStatus(schedule);

      const alarm = await chrome.alarms.get(getPopupAutomationAlarmName(schedule));
      updateCountdownDisplay(schedule, alarm, controlAudit);
    } catch (e) {
      const stored = await chrome.storage.local.get("ac_schedule");
      if (stored.ac_schedule) {
        const [controlAudit] = await Promise.all([
          typeof readCurrentBuildControlAudit === 'function'
            ? readCurrentBuildControlAudit()
            : null
        ]);
        const fallbackSchedule = attachCachedActualStatus({ ...stored.ac_schedule });
        const pausedByActiveHours = isAutomationPausedByActiveHours(fallbackSchedule);
        fallbackSchedule._insideActiveHours = !pausedByActiveHours;
        fallbackSchedule._automationPausedByActiveHours = pausedByActiveHours;
        const alarm = await chrome.alarms.get(getPopupAutomationAlarmName(fallbackSchedule));
        updateCountdownDisplay(fallbackSchedule, alarm, controlAudit);
      }
    }
  } finally {
    refreshStatusInFlight = false;
  }

  void updateSmartReadout();
}

function announceState(message) {
  if (!message || message === lastAnnouncedState) return;
  lastAnnouncedState = message;
  statusAnnouncement.textContent = message;
}

function updateSafetynetWarning(message) {
  const changed = safetynetWarning.textContent !== message;
  safetynetWarning.style.display = message ? 'block' : 'none';
  safetynetWarning.textContent = message;
  if (changed && message) announceState(message);
}

function renderBalanceEstimate(schedule) {
  const rawBalance = schedule?.balanceMinutes ?? schedule?.actualStatus?.balanceMinutes;
  const balance = rawBalance === null || rawBalance === '' ? NaN : Number(rawBalance);
  // 智能模式的 on/off 每半点被天气决策重写，直接喂会把「单轮建议」当稳态外推；
  // 改喂稳态等效 on 分钟（smartEquivalentOn）折算的等效周期，与 PWM 共用
  // estimateBalanceExhaustion 的同一公式。τ 无状态时折算返回 null → 自然隐藏，
  // 不设显示门、不显示「数据积累中」类标识。
  const isSmartMode = schedule?.smartMode?.enabled === true;
  const cycle = isSmartMode
    ? smartEquivalentCycleForEstimate({ tau: schedule?.smartEquivalentOn?.value })
    : { onMinutes: schedule?.onMinutes, offMinutes: schedule?.offMinutes };
  // 0.9.47 两段式：智能模式首段按本轮实装 on 扣减（已发生的物理事实），
  // 余量才用稳态 τ 闭式续算；PWM 占空比每周期恒定，无需拆段。
  const estimate = estimateBalanceExhaustion({
    balanceMinutes: balance,
    onMinutes: cycle?.onMinutes,
    offMinutes: cycle?.offMinutes,
    firstOnMinutes: isSmartMode ? schedule?.onMinutes : null
  });
  const displayAt = Number(estimate?.displayAt);
  if (!schedule?.enabled || !Number.isFinite(balance) || balance < 0
      || !Number.isFinite(displayAt)) {
    hideBalanceEstimate();
    return;
  }

  const locale = I18n.getLang().replace('_', '-');
  const { shortAt, fullAt } = formatBalanceExhaustionAt(displayAt, locale);
  const urgent = isBalanceEstimateUrgent(estimate?.usableWallMinutes);

  showBalanceEstimate(shortAt, fullAt, urgent);
}

// 提取（Fowler Extract Function）：余额预计 DOM 应用——前缀/时刻两段内容、警示态与无障碍标签。
function showBalanceEstimate(shortAt, fullAt, urgent) {
  const estimateTitle = t(urgent ? 'balanceEstimateUrgentTitle' : 'balanceEstimateTitle', fullAt);
  const estimatePrefix = document.createElement('span');
  estimatePrefix.className = 'balance-estimate-prefix';
  estimatePrefix.textContent = t('balanceEstimatePrefix');
  const estimateTime = document.createElement('span');
  estimateTime.className = 'balance-estimate-time';
  estimateTime.textContent = shortAt;
  balanceEstimate.replaceChildren(estimatePrefix, estimateTime);
  balanceEstimate.classList.toggle('is-urgent', urgent);
  balanceEstimate.title = estimateTitle;
  if (urgent) {
    balanceEstimate.setAttribute('aria-label', estimateTitle);
  } else {
    balanceEstimate.removeAttribute('aria-label');
  }
  balanceEstimate.hidden = false;
}

// 提取（Fowler Extract Function）：余额预计隐藏路径——不可用时清警示态与无障碍标签。
function hideBalanceEstimate() {
  balanceEstimate.classList.remove('is-urgent');
  balanceEstimate.removeAttribute('aria-label');
  balanceEstimate.hidden = true;
}

// 提取（Fowler Extract Function）：余额耗尽时刻的本地化格式化（同日/次日/具体日期 + 时:分）。
function formatBalanceExhaustionAt(displayAt, locale) {
  const target = new Date(displayAt);
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const sameDay = target.toDateString() === today.toDateString();
  const nextDay = target.toDateString() === tomorrow.toDateString();
  const clockAt = `${String(target.getHours()).padStart(2, '0')}:${String(target.getMinutes()).padStart(2, '0')}`;
  const monthDay = `${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  const shortDate = sameDay
    ? t('balanceEstimateToday')
    : nextDay
      ? t('balanceEstimateTomorrow')
      : monthDay;
  return {
    shortAt: `${shortDate} ${clockAt}`,
    fullAt: new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      hourCycle: 'h23'
    }).format(target)
  };
}

function updateCountdownDisplay(schedule, alarm, controlAudit = null) {
  renderBalanceEstimate(schedule);
  idleDisplay.textContent = t('acIdle');
  // 同步智能模式启用状态（跨设备 sync / 后台变更后保持 UI 一致；不覆盖灵敏度，避免拖动滑块时跳回）。
  // 模式切换进行中不写回：已在途的旧快照会把切换目标状态覆盖回去（闪烁/回跳），
  // 切换完成的 finally 会用最终状态重渲 UI。
  const modeSwitchSettled = !modeSwitchInFlight;
  if (modeSwitchSettled && schedule && typeof schedule.smartMode === 'object') {
    currentSmartMode.enabled = !!schedule.smartMode.enabled;
  }
  const pausedByActiveHours = schedule?._automationPausedByActiveHours === true;
  if (!schedule || (!schedule.enabled && !pausedByActiveHours)) {
    if (modeSwitchSettled) {
      currentScheduleEnabled = false;
      syncModeUI();
    }
    // 定时未启用
    acDot.className = 'ac-dot off';
    acStateText.textContent = t('acOff');
    countdownDisplay.style.display = 'none';
    idleDisplay.style.display = 'flex';
    updateSafetynetWarning('');
    announceState(t('acOff'));
    return;
  }

  if (modeSwitchSettled) {
    currentScheduleEnabled = true;
    syncModeUI();
  }
  idleDisplay.style.display = pausedByActiveHours ? 'flex' : 'none';
  countdownDisplay.style.display = pausedByActiveHours ? 'none' : 'flex';
  if (pausedByActiveHours) {
    idleDisplay.textContent = t('activeHoursOutside');
  }

  // 优先级：后台返回的当前模式 _nextAction > 当前模式 phase state > 页面真实状态反推。
  // fallback 加 cached 反推是为了
  // ON 路径 setPageTimer 失败的故障态：background.js 故意保持 pwmState='on' 让
  // 1 分钟后整轮幂等 ON + 重试 setPageTimer（见 background.js runPwmStep 顶部
  // "PWM ON 失败重试" 注释），此时 pwmState='on' 既不代表"AC 当前 OFF"也不代表
  // "用户应看到分钟后自动开启"。状态行已通过 refreshStatus() 合并的 cached
  // actualStatus 显示"冷气运行中"，hero caption 必须同源取 cached actualStatus
  // 反推，否则会出现"运行中、分钟后自动开启"这种自相矛盾文案。
  const nextAction = getPopupModeNextAction(schedule);
  const inferredACOn = nextAction !== 'on';
  const currentACOn = typeof schedule.actualStatus?.isOn === 'boolean'
    ? schedule.actualStatus.isOn
    : inferredACOn;

  // 更新 AC 状态指示灯
  if (currentACOn) {
    acDot.className = 'ac-dot on';
    acStateText.textContent = t('acRunning');
    announceState(t('acRunning'));
    if (schedule.pageTimerError) {
      const warning = schedule.pageTimerMinutes
        ? t('safetynetError', schedule.pageTimerError)
        : t('safetynetNotSet', schedule.pageTimerError);
      updateSafetynetWarning(warning);
    } else {
      updateSafetynetWarning('');
    }
  } else {
    acDot.className = 'ac-dot off';
    acStateText.textContent = t('acStopped');
    updateSafetynetWarning('');
    announceState(t('acStopped'));
  }

  if (pausedByActiveHours) {
    updateSafetynetWarning('');
    announceState(t('activeHoursOutside'));
    return;
  }

  // 智能模式下页面保险丝仍在未来：下一次真实变化就是它触发的停机（自动关机只走这条
  // 通道），而后台可能已在保险丝前一个写入预算就把 state 翻成「等待下一次开启」。
  // 若只看 state，就会出现「冷气运行中、N 分钟后自动开启」这类自相矛盾的倒计时。
  const armedFuseAt = Number(schedule.pageTimerTargetAt) || 0;
  const fuseIsAhead = armedFuseAt > Date.now();
  const countdownAction = fuseIsAhead ? 'off' : nextAction;
  const countdownAlarm = fuseIsAhead
    ? { ...(alarm && typeof alarm === 'object' ? alarm : {}), scheduledTime: armedFuseAt }
    : alarm;

  // 计算并渲染 hero 倒计时（提取自 updateCountdownDisplay，Fowler Extract Function）
  renderCountdown(
    schedule,
    countdownAlarm,
    countdownAction,
    controlAudit,
    fuseIsAhead ? armedFuseAt : 0
  );
}

// 提取（Fowler Extract Function）：倒计时来源链（_nextBoundary → live alarm → alarmCreatedAt 推算）与 hero 渲染。
function renderCountdown(schedule, alarm, nextAction, controlAudit = null, overrideRemainingMs = 0) {
  if (isAutomaticOnUnconfirmed(controlAudit)) {
    countdownNumber.style.display = 'none';
    countdownText.textContent = t('automaticOnUnconfirmed');
    return;
  }

  // 计算倒计时（v0.5.x 起只保留间隔模式）
  let remainingMs = 0;
  const fuseOverrideMs = Number(overrideRemainingMs) || 0;
  const modeNextBoundaryAt = getPopupModeNextBoundaryAt(schedule);
  if (fuseOverrideMs > 0) {
    // 保险丝仍在未来时它才是下一次真实状态变化（自动关机只走这条通道）；半点前的
    // 连转评估闹钟不改 AC 状态，不能被头栏标成「自动关闭」指向评估时刻
    // （2026-09-16 20:28 现场：fuse 20:35 却显示 1 分钟后自动关闭）。
    remainingMs = fuseOverrideMs - Date.now();
  } else if (modeNextBoundaryAt > 0) {
    remainingMs = modeNextBoundaryAt - Date.now();
  } else if (alarm?.scheduledTime) {
    remainingMs = alarm.scheduledTime - Date.now();
  } else if (!isSmartSchedule(schedule)
      && schedule.alarmCreatedAt && schedule.alarmDelayMinutes) {
    remainingMs = schedule.alarmCreatedAt + schedule.alarmDelayMinutes * 60000 - Date.now();
  }

  if (remainingMs > 0) {
    const minutes = Math.ceil(remainingMs / 60000);
    // hero 结构：大数字独立元素，下方 caption 说明动作；文本节点写入不带 HTML
    countdownNumber.textContent = String(minutes);
    countdownNumber.style.display = '';
    countdownText.textContent = t('countdownCaption', t(nextAction === 'on' ? 'actionOn' : 'actionOff'));
  } else {
    countdownNumber.style.display = 'none';
    countdownText.textContent = t('countdownSoon', t(nextAction === 'on' ? 'actionOn' : 'actionOff'));
  }
}

function readPositiveMinutes(input, fallback) {
  const value = Number.parseInt(input.value, 10);
  return Number.isFinite(value) && value >= 1 ? value : fallback;
}

// ----- 更新定时设置 -----
async function updateSchedule(enabled, restart = false) {
  const data = {
    enabled,
    mode: 'pwm',
    clockMode: false,  // v0.5.x 起固定间隔模式
    onMinutes: readPositiveMinutes(onMinutesInput, 30),
    offMinutes: readPositiveMinutes(offMinutesInput, 30),
    activeHours: { ...currentActiveHours },  // 两种自动控制共用的运行时段
    smartMode: { ...currentSmartMode },      // v0.8.0: 智能模式（灵敏度 + 开关）
    restart
  };

  onMinutesInput.value = data.onMinutes;
  offMinutesInput.value = data.offMinutes;

  if (IS_STATIC_PREVIEW) {
    const previewNextTriggerAt = enabled
      ? Date.now() + data.onMinutes * 60 * 1000
      : 0;
    const previewSmartEnabled = data.smartMode.enabled;
    const previewClockPlannedAt = previewNextTriggerAt > 0 ? Date.now() : 0;
    Object.assign(staticPreviewSchedule, data, {
      actualStatus: { isOn: enabled },
      pwmState: previewSmartEnabled ? 'on' : (enabled ? 'off' : 'on'),
      nextTriggerAt: previewSmartEnabled ? 0 : previewNextTriggerAt,
      pwmClockPlannedAt: previewSmartEnabled ? 0 : previewClockPlannedAt,
      smartState: previewSmartEnabled ? (enabled ? 'off' : 'on') : 'on',
      smartNextTriggerAt: previewSmartEnabled ? previewNextTriggerAt : 0,
      smartClockPlannedAt: previewSmartEnabled ? previewClockPlannedAt : 0
    });
    currentScheduleEnabled = enabled;
    updateCountdownDisplay(staticPreviewSchedule, {
      scheduledTime: getPopupModeNextTriggerAt(staticPreviewSchedule)
    });
    showStatus(enabled ? t('statusOnOK') : t('statusClosedOK'), 'success');
    return { success: true, schedule: { ...staticPreviewSchedule } };
  }

  // 提取（Fowler Extract Function）：后台 updateSchedule 响应的本地应用——状态文案与倒计时刷新。
  async function applyScheduleUpdateResponse(response) {
    if (!response?.success) {
      showStatus(t('statusError'), 'error');
      return;
    }

    currentScheduleEnabled = data.enabled;

    // 手动开关冷气（定时已关时会自动关机）
    if (!data.enabled) {
      // B1: background 的 updateSchedule handler 已经负责关机，
      // popup 不再发第二次 toggleNow（避免双击噪音）
      showStatus(t('statusClosedOK'), 'success');
    } else {
      showStatus(t(data.smartMode.enabled ? 'statusSmartOnOK' : 'statusOnOK'), 'success');
    }

    const alarm = await chrome.alarms.get(getPopupAutomationAlarmName(response.schedule));
    updateCountdownDisplay(attachCachedActualStatus(response.schedule), alarm);
    return response;
  }

  const response = await chrome.runtime.sendMessage({
    type: 'updateSchedule',
    data: data
  });
  return applyScheduleUpdateResponse(response);
}

// ----- 定时拨动开关（双向同步 toggle） -----
function setModeSwitchBusy(busy, message = '') {
  modeSwitchInFlight = busy;
  for (const toggle of [automationToggle, timerToggle, smartModeToggle]) {
    toggle.disabled = busy;
    if (busy) toggle.setAttribute('aria-busy', 'true');
    else toggle.removeAttribute('aria-busy');
  }
  if (busy) {
    statusDiv.setAttribute('aria-busy', 'true');
    showStatus(message, '');
  } else {
    statusDiv.removeAttribute('aria-busy');
  }
}

// ----- 自动模式分段选择（循环定时与智能控制互斥） -----
timerToggle.addEventListener('click', async () => {
  if (modeSwitchInFlight) return;
  if (!currentSmartMode.enabled) return;
  currentSmartMode.enabled = false;
  syncModeUI();
  const pendingMessage = t('modeChanging');
  timerToggleState.textContent = pendingMessage;
  setModeSwitchBusy(true, pendingMessage);
  try {
    const result = await updateSchedule(currentScheduleEnabled, true);
    if (result?.success) showStatus(t('statusModeSaved'), 'success');
    else currentSmartMode.enabled = true;
  } finally {
    syncModeUI();
    setModeSwitchBusy(false);
  }
});

// ----- 已启用时修改分钟数自动重启 -----
for (const input of [onMinutesInput, offMinutesInput]) {
  input.addEventListener('change', () => {
    if (currentScheduleEnabled) updateSchedule(true, true);
  });
}

// ----- 状态显示 -----
function showStatus(msg, type) {
  statusDiv.textContent = msg;
  statusDiv.className = 'status ' + type;
}

async function startup() {
  // 先加载 i18n 翻译，再填充 DOM 静态文本，最后拉取状态
  await I18n.load();
  I18n.applyToDOM();
  document.documentElement.lang = I18n.getLang().replace('_', '-');
  await loadSettings();
  await refreshStatus();
}

startup().then(setupStaticPreviewFit);
setInterval(refreshStatus, 1000);

// 从 manifest 读取版本号（硬编码兜底：硬编码须与 manifest.json 版本同步，build.sh 会在 dist/ 中再次核对并注入）
const APP_VERSION = '0.8.9';
// BUILD_TIME 由 build.sh 注入,用于诊断扩展实际加载的是哪次 build
// (同名版本号 0.4.28 可能对应多次代码改动,构建时间戳可区分)
const BUILD_TIME = 'dev';
const BUILD_TIME_EPOCH_MS = 0;
const BUILD_SOURCE_SHA256 = 'dev';

function formatBuildTimeShort(buildTime) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):\d{2}$/.exec(buildTime);
  if (!match) return buildTime;
  const [, , month, day, hour, minute] = match;
  return `${month}/${day} ${hour}:${minute}`;
}

const versionInfo = document.getElementById('versionInfo');
if (versionInfo) {
  let displayVersion;
  try {
    const manifest = chrome.runtime.getManifest();
    displayVersion = manifest.version;
    // 交叉校验：硬编码与 manifest 不同步时提示作者 (manifest 是指北明令的单一版本真相源,此处胜出,硬编码仅作 chrome.runtime 不可用时的兜底)
    if (displayVersion !== APP_VERSION) {
      console.warn(t('versionMismatch', displayVersion, APP_VERSION));
    }
  } catch (_) {
    displayVersion = APP_VERSION;
  }
  // 同一版本可能有多次构建：头栏显示分钟级短时间，tooltip 保留完整秒级时间。
  const buildInfo = `AC-UST v${displayVersion} · ${BUILD_TIME}`;
  versionInfo.textContent = `v${displayVersion} · ${formatBuildTimeShort(BUILD_TIME)}`;
  versionInfo.title = buildInfo;
  versionInfo.setAttribute('aria-label', buildInfo);
  document.title = `AC-UST v${displayVersion}`;
}

// ----- 自诊断：检查 PWM 链路各环节状态 -----
const btnDiagnose = document.getElementById('btnDiagnose');
const diagnoseResult = document.getElementById('diagnoseResult');
const btnCopyDiag = document.getElementById('btnCopyDiag');
const DIAGNOSTIC_MESSAGE_TIMEOUT_MS = 10000;
const DIAGNOSTIC_TRIGGER_TOLERANCE_MS = 1500;
let lastDiagLines = [];

function getTimestampAgeMs(timestamp, nowMs = Date.now()) {
  const value = Number(timestamp);
  const now = Number(nowMs);
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(now)) return null;
  const ageMs = now - value;
  return ageMs >= 0 ? ageMs : null;
}

function areDiagnosticTriggersAligned(...triggerTimes) {
  const times = triggerTimes.map(Number);
  if (times.length < 2 || times.some(time => !Number.isFinite(time) || time <= 0)) {
    return false;
  }
  return Math.max(...times) - Math.min(...times) < DIAGNOSTIC_TRIGGER_TOLERANCE_MS;
}

// 连转覆写的评估窗口（写 → 新鲜页验证 → 可能的补写重试）可长达数分钟；闹钟触发
// 到新时钟提交之间，live 闹钟短暂缺失是预期瞬态，不是失步（2026-09-14 00:58 现场：
// 评估第 28s 被诊断扫到，live=∅ 被误报 ❌）。
const DIAGNOSTIC_EVAL_IN_FLIGHT_MS = 180000;

function isDiagnosticEvaluationInFlight(triggerAt, now = Date.now()) {
  const ageMs = now - Number(triggerAt);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= DIAGNOSTIC_EVAL_IN_FLIGHT_MS;
}

function getDiagnosticPageTimerExpectation(schedule, fallbackAt = 0) {
  if (schedule?.smartMode?.enabled !== true) {
    return { targetAt: Number(fallbackAt) || 0, source: 'local-trigger' };
  }
  if (schedule.smartState !== 'off') {
    return { targetAt: 0, source: 'not-on-phase' };
  }
  const storedBoundaryAt = Number(schedule.smartOnBoundaryAt);
  let boundaryAt = storedBoundaryAt;
  if (!Number.isSafeInteger(boundaryAt) || boundaryAt <= 0) {
    // smartOnBoundaryAt 陈旧（0/非法）时退回当前半点边界，避免把正常状态误报成「应设 ∅」。
    const nowDate = new Date();
    nowDate.setMinutes(nowDate.getMinutes() >= 30 ? 30 : 0, 0, 0);
    boundaryAt = nowDate.getTime();
  }
  const boundary = new Date(boundaryAt);
  if ((boundary.getMinutes() !== 0 && boundary.getMinutes() !== 30)
      || boundary.getSeconds() !== 0
      || boundary.getMilliseconds() !== 0) {
    return { targetAt: 0, source: 'smart-plan-unavailable' };
  }
  // ON 相位的页面定时器在写入后固定：天气刷新只更新 onMinutes（下一轮建议），
  // 不会重写本轮目标（避免反复改时间）。所以期望优先用已写入的绝对目标，
  // 否则 boundary + 漂移后的 onMinutes 会把正常状态误报成不匹配。
  const proofTargetAt = Number(schedule.pageTimerTargetAt);
  if (Number.isSafeInteger(proofTargetAt)
      && proofTargetAt >= boundaryAt
      && proofTargetAt <= boundaryAt + SMART_MODE.ON_MAX * 60000) {
    return { targetAt: proofTargetAt, source: 'page-timer-proof' };
  }
  const onMinutes = Number(schedule.onMinutes);
  if (!Number.isSafeInteger(onMinutes) || onMinutes <= 0 || onMinutes > SMART_MODE.ON_MAX) {
    return { targetAt: 0, source: 'smart-plan-unavailable' };
  }
  return {
    targetAt: boundaryAt + onMinutes * 60000,
    source: 'smart-plan'
  };
}

function formatDiagnosticPageTimerValue(timestamp) {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function classifyDiagnosticRetryChannels(schedule, automationAlarm, pageTimerRetryAlarm) {
  const smartMode = schedule?.smartMode?.enabled === true;
  const automationAlarmName = smartMode ? 'ac-smart' : 'ac-pwm';
  const markerKind = String(
    (smartMode ? schedule?.smartRetryKind : schedule?.pwmRetryKind) || ''
  );
  const markerScheduledAt = Number(
    (smartMode ? schedule?.smartRetryScheduledAt : schedule?.pwmRetryScheduledAt) || 0
  ) || 0;
  const nextTriggerAt = Number(
    (smartMode ? schedule?.smartNextTriggerAt : schedule?.nextTriggerAt) || 0
  ) || 0;
  const liveAutomationAt = Number(automationAlarm?.scheduledTime) || 0;
  const liveAlarmName = String(automationAlarm?.name || '');
  const hasExpectedLiveAlarm = liveAutomationAt > 0
    && (!liveAlarmName || liveAlarmName === automationAlarmName)
    && (!smartMode || liveAlarmName === '' || liveAlarmName === 'ac-smart');
  const retryKindMatchesMode = smartMode
    ? markerKind === 'smart-on-safety-timer'
    : markerKind !== '';
  const modeState = smartMode ? schedule?.smartState : schedule?.pwmState;
  let smartOnSafety;
  if (!retryKindMatchesMode) {
    smartOnSafety = { ok: true, status: 'inactive' };
  } else if (!hasExpectedLiveAlarm) {
    smartOnSafety = {
      ok: false,
      status: 'missing-alarm',
      markerScheduledAt,
      nextTriggerAt,
      liveAlarmAt: 0
    };
  } else {
    const active = schedule?.enabled === true
      && modeState === 'on'
      && areDiagnosticTriggersAligned(markerScheduledAt, nextTriggerAt, liveAutomationAt);
    smartOnSafety = {
      ok: active,
      status: active ? 'active' : 'mismatch',
      markerScheduledAt,
      nextTriggerAt,
      liveAlarmAt: liveAutomationAt
    };
  }

  const targetMinutes = Number(schedule?.pageTimerRetryMinutes) || 0;
  const storedRetryAt = Number(schedule?.pageTimerRetryAt) || 0;
  const livePageTimerRetryAt = Number(pageTimerRetryAlarm?.scheduledTime) || 0;
  const hasStoredOffRetry = targetMinutes > 0 || storedRetryAt > 0;
  let offPageTimer;
  if (!hasStoredOffRetry && !livePageTimerRetryAt) {
    offPageTimer = { ok: true, status: 'inactive', targetMinutes: 0 };
  } else if (hasStoredOffRetry && !livePageTimerRetryAt) {
    offPageTimer = {
      ok: false,
      status: 'missing-alarm',
      targetMinutes,
      storedRetryAt,
      liveAlarmAt: 0
    };
  } else {
    const active = targetMinutes > 0
      && storedRetryAt > 0
      && areDiagnosticTriggersAligned(storedRetryAt, livePageTimerRetryAt);
    offPageTimer = {
      ok: active,
      status: active ? 'active' : 'mismatch',
      targetMinutes,
      storedRetryAt,
      liveAlarmAt: livePageTimerRetryAt
    };
  }

  return { smartOnSafety, offPageTimer };
}

async function sendDiagnosticRuntimeMessage(message) {
  let timeoutId;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`${message?.type || 'unknown'} timeout`));
        }, DIAGNOSTIC_MESSAGE_TIMEOUT_MS);
      })
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

// 弹窗快照：复制病历前，把用户当下看到的弹窗状态序列化成纯文本行——
// 版本（并入标题）、AC 状态与倒计时、当前模式的面板明细、限时运行时段值、余额预计、顶部警示。
// 取值全部读已渲染的 DOM 与开关状态（所见即所得），不重新请求后台；
// 与检查结果逐字重复的总开关/模式行不重复收录（作者 0.9.22 现场反馈「有点啰嗦」）。
function buildPopupSnapshotLines() {
  const lines = [];
  const textOf = (el, fallback = '') => (el?.textContent || '').trim() || fallback;
  // 开始/结束时段是 <input>，没有 textContent，必须读 .value（现场 0.9.22 首贴曾回退成 "?–?"）。
  const valueOf = (el, fallback = '') => (el?.value || '').trim() || fallback;
  const visible = (el) => !!el && el.style.display !== 'none' && !el.hidden;

  lines.push(t('snapshotHeader', `AC-UST ${textOf(versionInfo, '—')}`));

  const stateParts = [textOf(acStateText, '—')];
  if (visible(countdownDisplay)) {
    stateParts.push(`${textOf(countdownNumber)}${textOf(countdownText)}`);
  } else if (visible(idleDisplay) && textOf(idleDisplay)) {
    stateParts.push(textOf(idleDisplay));
  }
  lines.push(t('snapshotAcState', stateParts.join(' · ')));

  // 总开关与模式在检查结果（schedule.enabled / mode）各有一行，快照不重复；
  // 只补检查结果没有的面板明细（循环定时分钟数 / 智能读数 / 时段值）。
  if (automationToggle?.checked === true) {
    const timerSelected = timerToggle?.getAttribute('aria-pressed') === 'true';
    const smartSelected = smartModeToggle?.getAttribute('aria-pressed') === 'true';
    if (timerSelected) {
      lines.push(t('snapshotPwmDetail', textOf(onMinutesInput, '?'), textOf(offMinutesInput, '?')));
    }
    if (smartSelected) {
      // 读数带标签（与屏显同源 i18n），避免粘贴出去后 "30/30 · 33.2 °C · 23:55" 不自描述。
      const readouts = [
        [t('smartModeSuggested'), textOf(smartSuggested)],
        [t('smartModeTeq'), textOf(smartTeq)],
        [t('smartModeUpdated'), textOf(smartUpdated)]
      ]
        .filter(([, value]) => value && value !== '--')
        .map(([label, value]) => `${label}${value}`);
      lines.push(t('snapshotSmartDetail',
        textOf(smartSensitivityValue, '?'),
        readouts.join(' · ') || '—'));
    }
    lines.push(t(
      'snapshotActiveHours',
      t(activeHoursToggle?.checked === true ? 'timerEnabled' : 'timerDisabled'),
      valueOf(activeHoursStart, '?'),
      valueOf(activeHoursEnd, '?')
    ));
  }
  if (visible(balanceEstimate) && textOf(balanceEstimate)) {
    lines.push(t('snapshotBalance', textOf(balanceEstimate)));
  }
  const warningText = visible(safetynetWarning) ? textOf(safetynetWarning) : '';
  if (warningText) {
    lines.push(t('snapshotWarning', warningText));
  }
  return lines;
}

// 复制诊断结果到剪贴板：Markdown 代码块格式，方便用户一键粘贴进 GitHub issue。
// v0.9.22 起先拼弹窗快照（用户所见状态），再拼医生检查结果——一次复制即是完整病历，
// 用户不必再手动截取弹窗文字。
// 兼容回退 execCommand，万一 clipboard API 在某些环境不可用（MV3 popup 在 secure context 通常正常）。
if (btnCopyDiag) {
  btnCopyDiag.addEventListener('click', async () => {
    if (!lastDiagLines.length) {
      showStatus(t('copyDiagEmpty'), 'error');
      return;
    }
    const NL = String.fromCharCode(10);
    const text = '```' + NL + [...buildPopupSnapshotLines(), ...lastDiagLines].join(NL) + NL + '```';
    let ok;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'absolute';
      ta.style.left = '-9999px';
      document.body.append(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    }
    showStatus(ok ? t('copyDiagDone') : t('copyFailed'), ok ? 'success' : 'error');
  });
}

function renderDiagnoseResult(lines) {
  const fragment = document.createDocumentFragment();
  lines.forEach((line, index) => {
    if (index > 0) fragment.append(document.createElement('br'));
    fragment.append(document.createTextNode(line));
  });
  document.getElementById('diagContent').replaceChildren(fragment);
}

function sanitizeControlAuditToken(value, maxLength = 220) {
  if (typeof value !== 'string') return '';
  if (/<[^>]{1,200}>/.test(value)
      || /(?:https?|chrome-extension|file):\/\/\S+/i.test(value)
      || /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value)) {
    return '';
  }
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeControlAuditInteger(value, { positive = false } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < (positive ? 1 : 0)) return 0;
  return number;
}

function selectCurrentBuildControlAudit(envelope, currentBuild, nowMs = Date.now()) {
  const build = sanitizeControlAuditToken(currentBuild);
  const now = sanitizeControlAuditInteger(nowMs);
  if (!build
      || !now
      || !envelope
      || typeof envelope !== 'object'
      || envelope.schemaVersion !== 1
      || envelope.build !== build
      || !envelope.active
      || typeof envelope.active !== 'object') {
    return null;
  }

  const controlId = sanitizeControlAuditToken(envelope.active.controlId);
  const action = sanitizeControlAuditToken(envelope.active.action, 16);
  const attempt = sanitizeControlAuditInteger(
    envelope.active.attempt,
    { positive: true }
  );
  if (!controlId || action !== 'on' || !attempt) return null;

  const active = {
    controlId,
    action,
    attempt,
    scheduledAt: sanitizeControlAuditInteger(envelope.active.scheduledAt),
    originBoundaryAt: sanitizeControlAuditInteger(envelope.active.originBoundaryAt),
    targetAt: sanitizeControlAuditInteger(envelope.active.targetAt),
    retryAt: sanitizeControlAuditInteger(envelope.active.retryAt),
    deliveryAt: sanitizeControlAuditInteger(envelope.active.deliveryAt),
    confirmedAt: sanitizeControlAuditInteger(envelope.active.confirmedAt),
    awaitingRetry: envelope.active.awaitingRetry === true,
    attention: envelope.active.attention === true,
    lastStage: sanitizeControlAuditToken(envelope.active.lastStage, 80)
  };

  const events = Array.isArray(envelope.events)
    ? envelope.events
      .filter(event => event
        && typeof event === 'object'
        && event.build === build
        && event.controlId === controlId)
      .map(event => ({
        seq: sanitizeControlAuditInteger(event.seq, { positive: true }),
        at: sanitizeControlAuditInteger(event.at),
        controlId: sanitizeControlAuditToken(event.controlId),
        attempt: sanitizeControlAuditInteger(event.attempt, { positive: true }),
        stage: sanitizeControlAuditToken(event.stage, 80),
        result: sanitizeControlAuditToken(event.result, 80),
        code: sanitizeControlAuditToken(event.code, 80),
        action: sanitizeControlAuditToken(event.action, 16),
        scheduledAt: sanitizeControlAuditInteger(event.scheduledAt),
        originBoundaryAt: sanitizeControlAuditInteger(event.originBoundaryAt),
        targetAt: sanitizeControlAuditInteger(event.targetAt),
        retryAt: sanitizeControlAuditInteger(event.retryAt),
        build: sanitizeControlAuditToken(event.build)
      }))
      .filter(event => event.seq
        && event.at
        && event.at <= now
        && event.controlId === controlId
        && event.attempt
        && event.stage
        && event.result
        && event.action === 'on'
        && event.build === build)
      .sort((left, right) => left.seq - right.seq || left.at - right.at)
    : [];

  return {
    schemaVersion: 1,
    build,
    controlId,
    active,
    events,
    capturedAt: now
  };
}

function isAutomaticOnUnconfirmed(controlAudit, nowMs = Date.now()) {
  const now = sanitizeControlAuditInteger(nowMs);
  const active = controlAudit?.active;
  if (!now
      || !controlAudit?.build
      || !active
      || active.action !== 'on'
      || !Number.isSafeInteger(active.scheduledAt)
      || active.scheduledAt <= 0
      || active.scheduledAt > now
      || Number(active.confirmedAt) > 0) {
    return false;
  }
  return !controlAudit.events?.some(event => (
    event.stage === 'terminal'
    && (event.result === 'confirmed' || event.result === 'disabled')
  ));
}

function appendControlAuditDiagnosticLines(lines, controlAudit, nowMs = Date.now()) {
  if (!Array.isArray(lines)) return;
  if (!controlAudit) {
    lines.push(`ℹ️ ${t('diagnoseControlAuditEmpty')}`);
    return;
  }

  if (isAutomaticOnUnconfirmed(controlAudit, nowMs)) {
    lines.push(
      `❌ [AC-START-MISSED] ${t(
        'diagnoseStartMissed',
        new Date(controlAudit.active.scheduledAt).toLocaleString()
      )}`
    );
  }
  lines.push(`ℹ️ ${t('diagnoseControlAuditCurrent', controlAudit.controlId)}`);
  controlAudit.events.forEach((event) => {
    lines.push(
      `ℹ️ [AC-START-LIFECYCLE] seq=${event.seq}`
      + ` attempt=${event.attempt}`
      + ` stage=${event.stage}`
      + ` result=${event.result}`
      + `${event.code ? ` code=${event.code}` : ''}`
      + ` at=${new Date(event.at).toLocaleString()}`
    );
  });
}

function getCurrentPopupControlAuditBuild() {
  const epoch = Number(BUILD_TIME_EPOCH_MS);
  const buildTime = String(BUILD_TIME || '');
  const sha256 = String(BUILD_SOURCE_SHA256 || '').toLowerCase();
  let version = '';
  try {
    version = String(chrome.runtime.getManifest().version || '');
  } catch (_) {
    return '';
  }
  if (!Number.isSafeInteger(epoch)
      || epoch <= 0
      || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(buildTime)
      || !/^[a-f0-9]{64}$/.test(sha256)
      || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,3}$/.test(version)) {
    return '';
  }
  return `${version}|${buildTime}|${epoch}|${sha256}`;
}

async function readCurrentBuildControlAudit() {
  const build = getCurrentPopupControlAuditBuild();
  if (!build) return null;
  try {
    const stored = await chrome.storage.local.get('ac_dist_control_audit_v1');
    return selectCurrentBuildControlAudit(
      stored?.ac_dist_control_audit_v1,
      build,
      Date.now()
    );
  } catch (_) {
    return null;
  }
}

function selectRecentDiagnosticEntries(entries, nowMs = Date.now()) {
  const now = Number(nowMs);
  const buildEpoch = Number(BUILD_TIME_EPOCH_MS);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(buildEpoch) || buildEpoch < 0) {
    return { total: 0, entries: [] };
  }

  const eligible = Array.isArray(entries)
    ? entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry
        && typeof entry === 'object'
        && Number.isSafeInteger(entry.timestamp)
        && entry.timestamp >= buildEpoch
        && entry.timestamp <= now)
      .sort((left, right) => (
        right.entry.timestamp - left.entry.timestamp || right.index - left.index
      ))
    : [];

  return {
    total: eligible.length,
    entries: eligible.slice(0, 5).map(({ entry }) => entry)
  };
}

function appendRecentDiagnosticLogLines(lines, entries, nowMs = Date.now()) {
  const selection = selectRecentDiagnosticEntries(entries, nowMs);
  if (!selection.total) {
    lines.push('✅ ' + t('diagnoseRecentErrorsEmpty'));
    return;
  }

  lines.push(t('diagnoseRecentErrors', selection.total, selection.entries.length));
  lines.push(t('diagnoseRecentEventsHint'));
  selection.entries.forEach((entry) => {
    const time = new Date(entry.timestamp).toLocaleString();
    const level = entry.level === 'warn' ? 'WARN' : 'ERROR';
    const source = String(entry.source || 'unknown').slice(0, 80);
    const message = String(entry.message || '').slice(0, 300);
    // 自愈成功（如 heartbeat-alarm-repaired）是正常运维取证，不是故障：🔧 的含义由图例行解释，
    // 行内不再重复「自动修复」级别词——🔧+级别词双标注被作者指为冗余（0.9.22 现场反馈）。
    const isSelfRepair = entry.source === 'heartbeat-alarm-repaired'
      || entry.source === 'smart-on-fuse-healed';
    const marker = isSelfRepair ? '🔧' : level === 'ERROR' ? '❌' : '⚠️';
    const tag = isSelfRepair ? `[${source}]` : `[${level}/${source}]`;
    lines.push(`${marker} ${time} ${tag} ${message}`);
  });
}

// 标记主诊断脚本已就绪：兜底脚本在按钮点击时据此让路，不再重复采集。
globalThis.__AC_POPUP_DIAGNOSTICS_READY__ = true;

btnDiagnose.addEventListener('click', async () => {
  diagnoseResult.style.display = 'block';
  document.getElementById('diagContent').textContent = t('diagnoseInProgress');
  if (btnCopyDiag) btnCopyDiag.hidden = true;
  lastDiagLines = [];
  showStatus(t('diagnoseInProgress'), '');
  btnDiagnose.disabled = true;
  
  const lines = [];
  function add(ok, msg) { lines.push((ok ? '✅' : '❌') + ' ' + msg); }
  // fmt 提升到顶层:此前 4.5 段局部 const fmt (if 块作用域) + 5 段 const fmt2 typo (调用写 fmt) 双声明
  // 引致 SW success 分支 ReferenceError。手里 mock 没跑该分支,潜伏至 v0.6.7 实测。
  const fmt = (t) => t ? new Date(t).toLocaleTimeString() : '∅';

  // B3: 浏览器版本信息 — 方便跨浏览器排障
  const ua = navigator.userAgent;
  const isEdge = /Edg\//i.test(ua);
  const isChrome = /Chrome\//i.test(ua) && !isEdge;
  const browserName = isEdge ? 'Edge' : isChrome ? 'Chrome' : 'Unknown';
  const browserVer = ua.match(isEdge ? /Edg\/([\d.]+)/ : /Chrome\/([\d.]+)/)?.[1] || '?';
  lines.push(t('diagnoseTime') + new Date().toLocaleString());
  lines.push(t('diagnoseBrowser') + browserName + ' ' + browserVer);
  
  try {
    const controlAudit = await readCurrentBuildControlAudit();
    appendControlAuditDiagnosticLines(lines, controlAudit);
    const ensured = await sendDiagnosticRuntimeMessage({ type: 'ensureDiagnostics' });
    const bg = await sendDiagnosticRuntimeMessage({ type: 'getSchedule' });

    // 1. 检查 storage / 后台权威快照
    const stored = await chrome.storage.local.get('ac_schedule');
    const storedSchedule = stored.ac_schedule || {};
    const bgSchedule = bg?.success === false && bg?.schedule
      ? bg.schedule
      : (bg || {});
    const s = { ...storedSchedule, ...(ensured?.schedule || {}), ...bgSchedule };
    const smartMode = isSmartSchedule(s);
    const automationAlarmName = getPopupAutomationAlarmName(s);
    const modeState = getPopupModeState(s);
    const automationPausedByActiveHours = s._automationPausedByActiveHours === true
      || isAutomationPausedByActiveHours(s);
    // 限时运行时段的「设置情况」：合法性（start ≥ end / 格式非法 → 后台安全暂停锁死）。
    // 必须与「时段外暂停」区分开——两者都会让运行闹钟缺席，但根因与处置完全不同。
    const activeHoursWindowInvalid = s.activeHours?.enabled === true
      && parseActiveHoursWindow(s.activeHours) === null;
    const effectiveNextTriggerAt = getPopupModeNextBoundaryAt(s);
    const storedModeNextTriggerAt = smartMode
      ? Number(storedSchedule.smartNextTriggerAt) || 0
      : Number(storedSchedule.nextTriggerAt) || 0;
    const diagnosticRepairs = Array.isArray(ensured?.repairs)
      ? ensured.repairs
      : [];
    const backgroundClockRepaired = diagnosticRepairs.some(repair => (
      repair === 'pwm-trigger'
      || repair === 'pwm-alarm'
      || repair === 'smart-on-clock'
      || repair === 'smart-clock'
      || repair === 'smart-alarm'
    ));
    const automationModeLabel = smartMode ? 'Smart' : 'PWM';
    const formatAutomationAlarmDiagnostic = key => t(key)
      .replace(/ac-pwm/g, automationAlarmName)
      .replace(/\bPWM\b/gi, automationModeLabel);
    const formatAutomationRetryDiagnostic = message => smartMode
      ? message
      : String(message).replace(/Smart/gi, 'PWM').replace(/智能/gu, 'PWM');

    add(!!storedSchedule, t('diagnoseStorageRW'));
    add(s.enabled === true, t('diagnoseEnabledPrefix') + s.enabled + ' (' + (s.enabled ? t('diagnoseOn') : t('diagnoseOff')) + ')');
    add(!!s.mode, t('diagnoseMode') + (smartMode ? 'smart' : (s.mode || '?')));
    add(s.clockMode !== undefined, t('diagnoseClockMode') + (s.clockMode ? t('diagnoseClock') : t('diagnoseInterval')));
    // 1.1 逐功能「设置情况」：循环定时分钟数。病历原先只报「当前生效的那一项」，智能
    // 模式下 PWM 的 19/11 这类配置在任何一行都看不到（作者现场反馈「没有覆盖所有功能」）。
    add(Number(s.onMinutes) > 0 && Number(s.offMinutes) > 0,
      t('diagnosePwmConfig', Number(s.onMinutes) || 0, Number(s.offMinutes) || 0));
    if (s.clockMode === false && s.enabled
      && !automationPausedByActiveHours && !effectiveNextTriggerAt) {
      add(false, t('diagnoseMissingTrigger'));
    } else if (effectiveNextTriggerAt) {
      const repairedLabel = backgroundClockRepaired
        ? t('diagnoseBgWriteback')
        : (storedModeNextTriggerAt === effectiveNextTriggerAt ? '' : t('diagnoseBgWriteback'));
      add(true, t('diagnoseTriggerTime') + new Date(effectiveNextTriggerAt).toLocaleTimeString() + repairedLabel);
    }

    // 2. 检查闹钟 — 运行闹钟只允许后台自愈，确保创建前后都复核运行时段门禁。
    let alarms = await chrome.alarms.getAll();
    const selectedEnsuredAlarm = smartMode
      ? ensured?.alarms?.smart
      : ensured?.alarms?.pwm;
    const selectedEnsuredAlarmName = String(selectedEnsuredAlarm?.name || '');
    const automationAlarm = selectedEnsuredAlarm
      && (!selectedEnsuredAlarmName || selectedEnsuredAlarmName === automationAlarmName)
      ? selectedEnsuredAlarm
      : alarms.find(a => a.name === automationAlarmName);
    if (automationPausedByActiveHours) {
      // 暂停根因分两种：时段外（正常，透明绿）与时段非法（配置锁死，需用户改设置）。
      const pausedMessage = activeHoursWindowInvalid
        ? t('diagnoseAutomationPausedInvalidWindow')
        : t('diagnoseAutomationPaused');
      add(!activeHoursWindowInvalid, pausedMessage);
    } else {
      if (!automationAlarm && isDiagnosticEvaluationInFlight(effectiveNextTriggerAt)) {
        // 闹钟刚引爆、评估（写 + 新鲜页验证）尚在途：live 缺失是预期瞬态。
        add(true, t('diagnoseEvalInFlight', fmt(effectiveNextTriggerAt)));
      } else {
        add(!!automationAlarm, formatAutomationAlarmDiagnostic('diagnosePwmExists') + (automationAlarm ? t('diagnosePwmTrigger') + new Date(automationAlarm.scheduledTime).toLocaleTimeString() + ')' : ''));
      }
      if (automationAlarm && s.clockMode === false && !effectiveNextTriggerAt) {
        add(false, formatAutomationAlarmDiagnostic('diagnosePwmSync'));
      } else if (automationAlarm && effectiveNextTriggerAt) {
        add(areDiagnosticTriggersAligned(automationAlarm.scheduledTime, effectiveNextTriggerAt), formatAutomationAlarmDiagnostic('diagnosePwmSync') + (backgroundClockRepaired ? t('diagnoseBgWriteback') : ''));
      }

      const badgeAlarm = ensured?.alarms?.badge
        || alarms.find(a => a.name === 'ac-badge-tick');
      add(!!badgeAlarm, t('diagnoseBadgeAlarm') + (badgeAlarm ? t('diagnoseBadgeRebuilt') + new Date(badgeAlarm.scheduledTime).toLocaleTimeString() + ')' : ''));

      const watchdogAlarm = ensured?.alarms?.watchdog
        || alarms.find(a => a.name === 'ac-watchdog');
      add(!!watchdogAlarm, t('diagnoseWatchdog') + (watchdogAlarm ? t('diagnoseBadgeRebuilt') + new Date(watchdogAlarm.scheduledTime).toLocaleTimeString() + ')' : ''));
    }

    // 2.0c 智能模式天气预取链路：ac-smart-weather one-shot 闹钟 + ac_smart_weather 缓存新鲜度。
    // v0.8.0 智能模式新增，此前诊断漏检——闹钟丢失后天气冻结、等效温度/建议分钟数不再更新却无红灯。
    // 后台 ensureDiagnostics 已在上方补建；此处仅展示状态与缓存新鲜度，不重复补建。
    const smartOnDiag = !!s.smartMode?.enabled;
    if (!smartOnDiag) {
      add(true, t('diagnoseSmartModeOff'));
    } else {
      add(true, t('diagnoseSmartModeOn'));
      // 智能模式的「设置情况」：灵敏度档位（0 最弱 ~ 10 最强）。原先只有弹窗快照的
      // 当前模式面板会印它，检查段不报，粘贴出去的病历看不出灵敏度设了多少。
      add(Number.isFinite(Number(s.smartMode?.sensitivity)),
        t('diagnoseSmartSensitivity', Number(s.smartMode?.sensitivity)));
      const smartWeatherAlarm = ensured?.alarms?.smartWeather || alarms.find(a => a.name === 'ac-smart-weather');
      add(!!smartWeatherAlarm, t('diagnoseSmartWeatherAlarm') + (smartWeatherAlarm
        ? t('diagnoseBadgeRebuilt') + new Date(smartWeatherAlarm.scheduledTime).toLocaleTimeString() + ')'
        : ' ' + t('diagnoseSmartWeatherAlarmMissing')));

      const weatherRes = await chrome.storage.local.get('ac_smart_weather');
      const weatherCache = weatherRes.ac_smart_weather;
      const fetchedAt = Number(weatherCache?.fetchedAt) || 0;
      const ageMs = getTimestampAgeMs(fetchedAt);
      if (ageMs !== null) {
        const ageMin = Math.round(ageMs / 60000);
        if (ageMs <= 60 * 60000) {
          add(true, t('diagnoseSmartWeatherFresh', ageMin));
        } else {
          add(false, t('diagnoseSmartWeatherStale', ageMin));
        }
      } else {
        add(false, t('diagnoseSmartWeatherNoCache'));
      }
    }

    // 2.1 全局运行时段(同日 white-list)与 ac-active-boundary 闹钟(指北固定 5 闹钟之一)。
    // activeHours.enabled=false 表示全天运行,无边界闹钟是预期,显示透明绿。
    // 0.9.53 补「设置情况」三件套：时段值 / 合法性（start ≥ end 非法 → 后台安全暂停
    // 锁死，不是全天）/ 当前是否落在时段内（后台同口径半开区间 [start, end)）。
    if (s.activeHours?.enabled === true) {
      const startText = s.activeHours.start || '?';
      const endText = s.activeHours.end || '?';
      add(!activeHoursWindowInvalid, t('diagnoseActiveHoursOn', startText, endText)
        + (activeHoursWindowInvalid ? t('diagnoseActiveHoursWindowInvalid') : ''));
      if (!activeHoursWindowInvalid && !automationPausedByActiveHours) {
        add(true, t('diagnoseActiveHoursInsideNow', startText, endText));
      }
      const boundaryAlarm = alarms.find(a => a.name === 'ac-active-boundary') || await chrome.alarms.get('ac-active-boundary');
      add(!!boundaryAlarm, t('diagnoseActiveBoundary') + (boundaryAlarm ? t('diagnoseBadgeRebuilt') + new Date(boundaryAlarm.scheduledTime).toLocaleTimeString() + ')' : ' ' + t('diagnoseActiveBoundaryMissing')));
    } else {
      add(true, t('diagnoseActiveHoursOff'));
    }

    // 2.2 heartbeat: storage __heartbeat 每 20s 写一次(background.js runHeartbeat)。
    // 用真实新鲜度取代之前的硬绿。阈值 60s = 给 30s 周期 2x 宽容;
    // -1 表示从未写入(SW 跑旧代码或刚装定未触发 first pulse),按 stale 红处理。
    {
      const hbRes = await chrome.storage.local.get('__heartbeat');
      const hbAt = hbRes?.__heartbeat || 0;
      const hbAgeMs = getTimestampAgeMs(hbAt);
      const hbAge = hbAgeMs === null ? -1 : Math.round(hbAgeMs / 1000);
      if (hbAgeMs !== null && hbAgeMs < 60 * 1000) {
        add(true, t('diagnoseHeartbeat', hbAge));
      } else {
        add(false, t('diagnoseHeartbeatStale', hbAge));
      }
    }

    if (!smartMode && automationAlarm && s.alarmCreatedAt && s.alarmDelayMinutes) {
      const dueAt = s.alarmCreatedAt + s.alarmDelayMinutes * 60000;
      const overdue = dueAt <= Date.now();
      add(!overdue, t('diagnoseAlarmNotExpired') + new Date(dueAt).toLocaleTimeString() + ')');
    }

    // 3. 检查 AC 页面
    const tabs = await chrome.tabs.query({ url: 'https://w5.ab.ust.hk/njggt/app/*' });
    const exactHomeTabs = tabs.filter(tab => tab.url === 'https://w5.ab.ust.hk/njggt/app/home');
    const exactHomeTab = exactHomeTabs.find(tab => !tab.discarded) || null;
    add(exactHomeTabs.length > 0, t('diagnoseTabOpen') + exactHomeTabs.length + t('diagnoseTabCount'));
    if (exactHomeTab) {
      add(true, t('diagnoseTabNotDiscarded'));
      try {
        const status = bgSchedule.actualStatus;
        const statusAccepted = !!status && status.success !== false && status.invalidTarget !== true;
        add(statusAccepted, t('diagnoseContentOK'));
        add(statusAccepted && typeof status.isOn === 'boolean', t('diagnoseAcReadable') + (status?.isOn ? 'ON' : 'OFF'));
        if (statusAccepted && status?.disabled) {
          add(false, t('diagnoseAcDisabled'));
        }
      } catch (e) {
        add(false, t('diagnoseContentNoResponse') + (e.message||'').slice(0,60));
      }
    }

    // 4. 后台状态
    try {
      add(!!bg, t('diagnoseSWOK'));
      add(bg.clockMode !== undefined, t('diagnoseClockSync') + (bg.clockMode ? t('diagnoseClock') : t('diagnoseInterval')));
      // 安全定时器失败提示：Smart/PWM 都可能写入共享 pageTimerError，文案不能误归属为 PWM。
      if (s.pageTimerError) {
        add(false, t('diagnosePwmError') + String(s.pageTimerError).slice(0, 120));
      } else {
        add(true, t('diagnosePwmErrorEmpty'));
      }
    } catch (e) {
      add(false, t('diagnoseSWNoResponse'));
    }

    // 4.5. v0.5.10 page timer 跨设备主同步通道诊断
    // page timer 两相位都对齐；诊断只展示当前模式状态，不把 Smart 误称为 PWM。
    if (exactHomeTab && s.enabled) {
      try {
        const pt = await sendDiagnosticRuntimeMessage({ type: 'getPageTimer' });
        if (pt && pt.success !== false && pt.invalidTarget !== true && pt.found && pt.value) {
            const expectation = getDiagnosticPageTimerExpectation(s, effectiveNextTriggerAt);
            const expectedAt = expectation.targetAt;
            // 0.9.50 消歧：旧版一个文案混三态（匹配绿 / 期望算不出绿 / 不一致红），
            // 读者看到 ❌ 第一反应是「扩展坏了」。实际不一致多为良性瞬态（天气刷新
            // 重算目标、跨设备写入时差、补设在途），保险丝通道由看门狗 ≤5 分钟自愈、
            // 下一边界自动校正。分流三个文案把后果说清；判定逻辑不动。
            if (expectedAt <= 0) {
              // 无法计算期望（如 state=on 但实际 AC 已运行、定时器已设）时，定时器
              // 已设即为正常；绿的理由与「真匹配」分开陈述。
              add(true, t('diagnosePageTimerSetNoExpect', pt.value, modeState));
            } else if (formatDiagnosticPageTimerValue(expectedAt) === String(pt.value).trim()) {
              add(true, t('diagnosePageTimerExpr', pt.value, fmt(expectedAt), modeState));
            } else {
              add(false, t('diagnosePageTimerMismatch', pt.value, fmt(expectedAt), modeState));
            }
        } else if (pt?.success === false || pt?.invalidTarget === true) {
          add(false, t('diagnosePageTimerFail') + String(pt.error || '').slice(0,60));
        } else {
          add(s.actualStatus?.isOn === true, t('diagnosePageTimerEmpty'));
        }
      } catch (e) {
        add(false, t('diagnosePageTimerFail') + (e.message||'').slice(0,60));
      }
    } else if (s.enabled) {
      add(true, t('diagnosePageTimerPending'));
    }

    // 4.55 智能 ON 相位的计划三要素：onMinutes 是"当前建议"，页面定时器写入后固定；
    // 天气刷新后两者可能不同，这里直接打出三个值，便于定位偏差来源。
    if (s.smartMode?.enabled === true && s.smartState === 'off') {
      add(true, t('diagnoseSmartPlan',
        String(Number(s.onMinutes) || 0),
        fmt(Number(s.smartOnBoundaryAt) || 0),
        fmt(Number(s.pageTimerTargetAt) || 0)));
    }

    // 4.6 当前模式的自动重试与独立 OFF 页面关机重试分别诊断。
    // Smart 使用 ac-smart/smartRetry*；PWM 使用 ac-pwm/pwmRetry*。
    const pageTimerRetryAlarm = alarms.find(a => a.name === 'ac-page-timer-retry')
      || await chrome.alarms.get('ac-page-timer-retry');
    const retryChannels = classifyDiagnosticRetryChannels(
      s,
      automationAlarm,
      pageTimerRetryAlarm
    );
    const smartOnSafetyRetry = retryChannels.smartOnSafety;
    if (smartOnSafetyRetry.status === 'active') {
      add(true, formatAutomationRetryDiagnostic(t(
        'diagnoseSmartOnSafetyRetryActive',
        fmt(smartOnSafetyRetry.liveAlarmAt)
      )));
    } else if (smartOnSafetyRetry.status === 'missing-alarm') {
      add(false, formatAutomationRetryDiagnostic(t(
        'diagnoseSmartOnSafetyRetryMissingAlarm',
        fmt(smartOnSafetyRetry.markerScheduledAt)
      )));
    } else if (smartOnSafetyRetry.status === 'mismatch') {
      add(false, formatAutomationRetryDiagnostic(t(
        'diagnoseSmartOnSafetyRetryMismatch',
        fmt(smartOnSafetyRetry.markerScheduledAt),
        fmt(smartOnSafetyRetry.nextTriggerAt),
        fmt(smartOnSafetyRetry.liveAlarmAt)
      )));
    } else {
      add(true, formatAutomationRetryDiagnostic(t('diagnoseSmartOnSafetyRetryInactive')));
    }

    const offPageTimerRetry = retryChannels.offPageTimer;
    if (offPageTimerRetry.status === 'active') {
      add(true, t(
        'diagnoseOffPageTimerRetryActive',
        fmt(offPageTimerRetry.liveAlarmAt),
        offPageTimerRetry.targetMinutes
      ));
    } else if (offPageTimerRetry.status === 'missing-alarm') {
      add(false, t(
        'diagnoseOffPageTimerRetryMissingAlarm',
        fmt(offPageTimerRetry.storedRetryAt),
        offPageTimerRetry.targetMinutes
      ));
    } else if (offPageTimerRetry.status === 'mismatch') {
      add(false, t(
        'diagnoseOffPageTimerRetryMismatch',
        fmt(offPageTimerRetry.storedRetryAt),
        fmt(offPageTimerRetry.liveAlarmAt),
        offPageTimerRetry.targetMinutes
      ));
    } else {
      add(true, t('diagnoseOffPageTimerRetryInactive'));
    }

    // 5. SW 状态可观测性:启动时间 / init 完成时间 / 内存 schedule 与 storage 是否一致
    // 注意:getSwStatus 失败、未响应、或 SW 跑旧代码时 sw 可能为 undefined/success:false,
    // 必须在所有分支都显示信息,避免静默盲区。
    // 评判原则:getSwStatus 只是辅助诊断,不是核心功能。如果 popup 已自愈 storage 接管,
    // 即使 SW 没响应,功能上也是 OK 的,显示绿灯而非红灯。
    let sw = null;
    try {
      sw = await sendDiagnosticRuntimeMessage({ type: 'getSwStatus' });
    } catch (e) {
      // sendResponse 异常,记录但不直接红灯
      console.warn('getSwStatus sendMessage 异常:', e?.message);
    }
    if (sw && sw.success === true) {
      // SW 响应成功:显示三方一致校验
      const swAgeSec = Math.round((sw.swAgeMs || 0) / 1000);
      const initAgeSec = sw.initAgeMs >= 0 ? Math.round(sw.initAgeMs / 1000) : -1;
      add(sw.initCompleted, t('diagnoseSWInitDone', swAgeSec, initAgeSec));
      // L2 offscreen 长连接保活页(阶段58):每分钟 badge-tick 顺带 ensureOffscreen 重建。
      // 三态兼容:v0.6.7+ SW 返回 offscreenAlive 真值(true/false);旧 SW 不返回该字段(undefined),
      // 视为 SW 跑旧代码,不打红灯避免误导用户以为 offscreen 失效。
      add(sw.offscreenAlive !== false, sw.offscreenAlive === true
        ? t('diagnoseOffscreenPresent')
        : (sw.offscreenAlive === false ? t('diagnoseOffscreenMissing') : t('diagnoseOffscreenUnknown')));
      const memoryModeIsSmart = isSmartSchedule(sw.memorySchedule);
      const memNext = smartMode
        ? (memoryModeIsSmart ? Number(sw.memorySchedule?.smartNextTriggerAt) || 0 : 0)
        : (memoryModeIsSmart ? 0 : Number(sw.memorySchedule?.nextTriggerAt) || 0);
      const storedNext = smartMode
        ? Number(storedSchedule.smartNextTriggerAt) || 0
        : Number(storedSchedule.nextTriggerAt) || 0;
      const swLiveAlarmName = String(sw.liveAlarmName || '');
      const swLiveAlarmMatches = smartMode
        ? swLiveAlarmName === automationAlarmName
        : !swLiveAlarmName || swLiveAlarmName === automationAlarmName;
      const memLive = swLiveAlarmMatches
        ? Number(sw.liveAlarmScheduledTime) || 0
        : 0;
      if (automationPausedByActiveHours) {
        // 暂停态预期没有 PWM 时钟，不把三方全空误报为失步。
      } else if (areDiagnosticTriggersAligned(memLive, memNext, storedNext)) {
        add(true, t('diagnoseTriMatch', automationAlarmName, fmt(memLive)));
      } else if (memLive === 0 && memNext > 0 && memNext === storedNext
                 && isDiagnosticEvaluationInFlight(memNext)) {
        // 闹钟已引爆、评估在途：内存/storage 仍持旧触发时刻，属预期瞬态。
        add(true, t('diagnoseEvalInFlight', fmt(memNext)));
      } else {
        add(false, t('diagnoseTriMismatch', automationAlarmName, fmt(memLive), fmt(memNext), fmt(storedNext)));
      }
    } else if (ensured?.success === true) {
      // ensureDiagnostics 已由后台成功处理；getSwStatus 只是附加可观测性接口。
      add(true, t('diagnoseBgRepairSw'));
    } else if (sw && sw.success === false) {
      add(false, t('diagnoseGetSwFailed') + (sw.error||'?').slice(0,80));
    } else if (sw) {
      add(false, t('diagnoseGetSwAbnormal') + JSON.stringify(sw).slice(0,80));
    } else {
      // SW 完全无响应且 popup 未自愈 — 这是真问题
      add(false, t('diagnoseGetSwNone'));
    }

    // 6. 构建时间戳:让用户/诊断能直接判断扩展实际加载的是哪次 build
    //    (同名版本号 0.4.28 可能对应多次代码改动,构建时间戳可区分)
    //    [v0.6.9] 治本:诊断末行优先读 manifest 真实版本号,APP_VERSION 仅在
    //    chrome.runtime 不可用时兜底 — 彻底消除阶段 60/61/62 反复出现的"硬编码
    //    APP_VERSION 过期 → 诊断末行误显示旧版本号"暴露面。即便作者手动同步
    //    popup.js 第 436 行 APP_VERSION 失手漏一次,诊断仍永远显示真实版本。
    let diagVersion;
    try { diagVersion = chrome.runtime.getManifest().version; } catch (_) { diagVersion = APP_VERSION; }
    add(true, t('diagnoseVersion', diagVersion, BUILD_TIME));

    // 7. i18n 系统状态诊断 — 显示 I18n 模块实际加载的语言和翻译测试结果
    const i18nLang = I18n.getLang();
    const testMsg = I18n.t('pwmSettings');
    if (testMsg && !testMsg.startsWith('pwmSettings')) {
      add(true, t('diagnoseI18nOK', i18nLang, testMsg.slice(0,20)));
    } else {
      add(false, t('diagnoseI18nNoTrans', i18nLang, testMsg));
    }

    // 8. 最近后台异常：只读本机有界环形日志，并入现有复制诊断报告。
    // 日志会脱敏 URL 与邮箱，不记录原始 DOM、余额或账号信息，也不会进入 chrome.storage.sync。
    try {
      const diagnosticStorage = await chrome.storage.local.get('ac_diagnostic_log');
      appendRecentDiagnosticLogLines(lines, diagnosticStorage?.ac_diagnostic_log);
    } catch (e) {
      add(false, t('diagnoseRecentErrorsReadFailed') + (e.message || '').slice(0, 80));
    }
  } catch (e) {
    lines.push('❌ ' + t('diagnoseException') + (e.message||'').slice(0,80));
  } finally {
    renderDiagnoseResult(lines);
    lastDiagLines = lines.slice();
    if (btnCopyDiag) btnCopyDiag.hidden = false;
    btnDiagnose.disabled = false;
    showStatus(t('diagnoseComplete'), 'success');
  }
});

