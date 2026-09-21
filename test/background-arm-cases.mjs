import fs from 'node:fs';
import assert from 'node:assert/strict';
import smartMode from '../src/shared/smart-mode.js';
import syncHelpers from '../src/background/scheduling/sync-helpers.js';

export async function runBackgroundArmCases(assertPass) {
  const source = fs.readFileSync(new URL('../src/background/background.js', import.meta.url), 'utf8');
  const section = (start, end) => {
    const first = source.indexOf(start);
    const last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first, `missing source: ${start}`);
    return source.slice(first, last);
  };
  const armSource = section('async function armPowerOffTimerEnsuringOn(', '// ----- 闹钟触发时执行 -----');
  // arm 内部经统一原子 scheduleHiddenTabCleanup 挂回收闹钟，切片须拼入其真源码；
  // 0.9.51 起 finally 还调用 closeHiddenHomeTabNow 立即回收，切片末端扩到
  // createHiddenHomeTab 之前，把三个原子一起拼入。
  const hiddenTabCleanupSource = section('function scheduleHiddenTabCleanup(tabId', 'async function createHiddenHomeTab(');
  const fixedTargetAt = Math.ceil((Date.now() + 600000) / 60000) * 60000;
  const makeHarness = ({ supplement = false, failOn = false, throwOn = false, missingId = false,
    recoversAfterFailure = false } = {}) => {
    const calls = [];
    const logs = [];
    let on = false;
    // 假时钟：arm 内 sleep(ms) 推进 fakeNow，Date.now() 读 fakeNow——兜底轮询等真实
    // 45s 的路径在测试里瞬时走完，不拖慢套件。
    let fakeNow = Date.now();
    const proof = { success: true, value: '12:10', acIsOn: true };
    const toggle = async (action, options) => {
      calls.push(['on', action, options]);
      assert.equal(options.controlTabId, 42);
      assert.equal(options.notAfterAt, fixedTargetAt);
      assert.equal(calls.some(c => c[0] === 'cleanup'), false, 'must retain tab while ON is pending');
      if (throwOn) throw new Error('transport failed');
      // recoversAfterFailure：回执丢失（BFCache/慢服务器）但点击已落页——
      // toggle 应答失败，而后续状态读取已是 ON。
      on = !failOn || recoversAfterFailure;
      return { success: !failOn, error: !failOn ? '' : 'Execution succeeded not observed' };
    };
    const arm = new Function('setPageTimer', 'getCurrentACStatus', 'toggleAC',
      'verifyPageTimerPersistence', 'sleep', 'chrome', 'appendDiagnosticLog', 'Date',
      `${hiddenTabCleanupSource}; ${armSource}; return armPowerOffTimerEnsuringOn;`
    )(
      async (minutes, options) => {
        calls.push(['write', options]);
        if (!options.deferVerification) {
          assert.equal(options.targetAt, fixedTargetAt, 'supplement must not recompute default target');
          return { success: true, value: '12:10', targetAt: fixedTargetAt, verification: proof };
        }
        return { success: true, value: '12:10', targetAt: fixedTargetAt,
          ...(missingId ? {} : { controlTabId: 42 }) };
      },
      async tabId => { assert.equal(tabId, 42); calls.push(['status', tabId]); return { isOn: on }; },
      toggle,
      async (_value, options) => {
        assert.equal(options.notAfterAt, fixedTargetAt);
        assert.equal(calls.some(c => c[0] === 'cleanup'), false, 'must retain tab during verification');
        calls.push(['verify']);
        return supplement ? { success: false, acIsOn: true } : proof;
      },
      async ms => { fakeNow += ms; },
      {
        alarms: {
          create: async (name, options) => { calls.push(['cleanup', name, options]); },
          clear: async name => { calls.push(['clear', name]); }
        },
        // 0.9.51 终态即关：closeHiddenHomeTabNow 走 tabs.remove，须可记录。
        tabs: { remove: async tabId => { calls.push(['remove', tabId]); } }
      },
      (level, event) => { logs.push([level, event]); },
      { now: () => fakeNow }
    );
    return { arm, calls, toggle, proof, logs };
  };

  // 0.9.51 终态即关：finally 先保 1 分钟兜底登记（cleanup create），再立即
  // tabs.remove + alarms.clear——隐藏页不再多挂一分钟。
  const terminalClosed = (calls, tabId = 42) => {
    const cleanup = calls.findLastIndex(c => c[0] === 'cleanup');
    const remove = calls.findLastIndex(c => c[0] === 'remove' && c[1] === tabId);
    const clear = calls.findLastIndex(c => c[0] === 'clear' && c[1] === `ac-close-tab-${tabId}`);
    return cleanup >= 0 && remove > cleanup && clear > remove
      && calls[cleanup][1] === `ac-close-tab-${tabId}`
      && calls[cleanup][2].delayInMinutes === 1;
  };

  for (const useHook of [false, true]) {
    const h = makeHarness();
    const result = await h.arm(10, useHook ? {
      ensureOn: (notAfterAt, controlTabId) => h.toggle('on', { notAfterAt, controlTabId })
    } : {});
    assertPass(result.success && terminalClosed(h.calls),
    `background arm: ${useHook ? 'PWM hook' : 'Smart'} uses owned tab until verification completes, then closes it now`);
  }
  const supplemented = makeHarness({ supplement: true });
  const supplementedResult = await supplemented.arm(10);
  assertPass(supplementedResult.success && supplementedResult.supplemented
    && supplementedResult.targetAt === fixedTargetAt
    && supplementedResult.verification === supplemented.proof,
  'background arm: default target remains fixed across supplement and returns the successful proof');

  const failed = makeHarness({ failOn: true });
  const failedResult = await failed.arm(10);
  assertPass(!failedResult.success && failedResult.failureStage === 'ensure-on'
    && failed.calls.filter(c => c[0] === 'on').length === 1
    && !failed.calls.some(c => c[0] === 'verify') && terminalClosed(failed.calls),
  'background arm: unconfirmed ON does not verify, retry a click, or leak its tab');

  // 9C-5（0.9.37）：确认链报败（BFCache/慢服务器）但点击已落页——判死前的状态优先
  // 兜底轮询确认 ON 后续走验证/补设，全程仍只点击一次（不重复点击），并记 ⚠️
  // toggle-state-first 观察事件；状态始终未达标时仍按原 ensure-on 失败 defer。
  const stateFirst = makeHarness({ failOn: true, recoversAfterFailure: true });
  const stateFirstResult = await stateFirst.arm(10);
  assertPass(stateFirstResult.success && stateFirstResult.acIsOn && stateFirstResult.toggledOn
    && stateFirst.calls.filter(c => c[0] === 'on').length === 1
    && stateFirst.calls.some(c => c[0] === 'verify')
    && stateFirst.logs.some(l => l[0] === 'warn' && l[1] === 'toggle-state-first')
    && terminalClosed(stateFirst.calls),
  'background arm: ack lost but click landed (BFCache) → state-first poll confirms ON and completes the round with a single click');

  const thrown = makeHarness({ throwOn: true });
  await assert.rejects(() => thrown.arm(10), /transport failed/);
  assertPass(terminalClosed(thrown.calls),
    'background arm: exception still releases owned tab (closed now, not a minute later)');
  const missing = makeHarness({ missingId: true });
  const missingResult = await missing.arm(10);
  assertPass(!missingResult.success && missing.calls.length === 1,
    'background arm: missing control tab cannot fall back to a user tab');

  const toggleSource = section('async function toggleACOnce(', 'async function _toggleOnExistingTab(');
  for (const tab of [null, { id: 42, discarded: true }, { id: 42, discarded: false }]) {
    let dispatched = null;
    const toggleOnce = new Function('getExactACHomeTab', 'waitUntil', '_toggleOnExistingTab',
      `${toggleSource}; return toggleACOnce;`)(
      async id => { assert.equal(id, 42); return tab; }, p => p,
      async target => { dispatched = target.id; return { success: true }; }
    );
    const result = await toggleOnce('on', { controlTabId: 42 });
    assertPass(result.success === !!(tab && !tab.discarded)
      && dispatched === (result.success ? 42 : null),
    `background arm: owned tab ${tab ? (tab.discarded ? 'discarded' : 'ready') : 'closed/drifted'} never queries or creates a replacement`);
  }

  const statusSource = section('async function getCurrentACStatus(', 'async function getCurrentPageTimer(');
  const home = 'https://w5.ab.ust.hk/njggt/app/home';
  for (const tab of [null, { id: 42, url: home, discarded: true }, { id: 42, url: home }]) {
    const reads = [];
    const status = new Function('getExactACHomeTab', 'isACHomePageTab', 'sendReadMessageToExactACHome',
      `${statusSource}; return getCurrentACStatus;`)(
      async id => { assert.equal(id, 42); return tab; }, candidate => candidate?.url === home,
      async id => { reads.push(id); return { isOn: true }; }
    );
    const result = await status(42);
    assertPass(reads.length === (tab && !tab.discarded ? 1 : 0)
      && result.isOn === (reads.length ? true : null),
    'background arm: owned status reads only its valid page, never a stale user page');
  }

  // ===== 连转判定谓词（runSmartStep 内联）类型卫生 =====
  // 切片自 background.js 真源码：onMinutes 必须与 offMinutes 同构 Number 化，否则
  // 旧版落盘的字符串 "30" 会被严格相等误判为「实装非连转」，连转延展白白走
  // 「停机 5min 再补开」（2026-09-13 08:22 现场）。
  const runThroughPredicateSource = section(
    'const runThroughCycle = Number(schedule.onMinutes)',
    'const fuseTargetAt'
  );
  const runThroughCycleOf = new Function(
    'schedule',
    'SMART_MODE',
    `${runThroughPredicateSource}; return runThroughCycle;`
  );
  const fakeSmartConstants = { CYCLE_MINUTES: 30 };
  assertPass(
    runThroughCycleOf({ onMinutes: '30', offMinutes: 0 }, fakeSmartConstants) === true
      && runThroughCycleOf({ onMinutes: 30, offMinutes: 0 }, fakeSmartConstants) === true
      && runThroughCycleOf({ onMinutes: 30, offMinutes: '0' }, fakeSmartConstants) === true
      && runThroughCycleOf({ onMinutes: 23, offMinutes: 7 }, fakeSmartConstants) === false
      && runThroughCycleOf({ onMinutes: 30, offMinutes: 30 }, fakeSmartConstants) === false,
    'background arm: run-through classifier coerces legacy string durations, rejects non-run-through pairs'
  );

  // ===== 稳态等效 on 分钟（smartEquivalentOn）播种/观测胶水 =====
  // 切片来自 background.js 真源码；纯递推与状态契约用真模块，钉死集成口径：
  // 种子 samples=0、首个实装值直接替换（不与种子平均）、on<=0 样本出局不重置。
  const glueSource = section('function seedSmartEquivalentOn(', 'function applySmartDurationDecision(');
  const makeGlue = (state) => {
    const schedule = { smartEquivalentOn: state ?? null };
    const glue = new Function(
      'schedule',
      'SMART_MODE',
      'normalizeSmartEquivalentOnState',
      'updateSmartEquivalentOnMinutes',
      `${glueSource}; return { seed: seedSmartEquivalentOn, record: recordSmartEquivalentOn };`
    )(
      schedule,
      smartMode.SMART_MODE,
      syncHelpers.normalizeSmartEquivalentOnState,
      smartMode.updateSmartEquivalentOnMinutes
    );
    return { schedule, ...glue };
  };

  // 播种：模型可用 → 建议值当种子（samples=0）；已有状态不被覆盖；哨兵不播。
  const seededGlue = makeGlue(null);
  seededGlue.seed({ valid: true, onMinutes: 18 });
  assertPass(seededGlue.schedule.smartEquivalentOn?.value === 18
    && seededGlue.schedule.smartEquivalentOn?.samples === 0,
  'background glue: valid decision seeds equivalent-on with the suggested value (samples=0)');
  seededGlue.seed({ valid: true, onMinutes: 24 });
  assertPass(seededGlue.schedule.smartEquivalentOn?.value === 18,
  'background glue: seeding is idempotent and never overwrites an existing state');
  seededGlue.seed({ valid: true, onMinutes: 0 });
  assertPass(seededGlue.schedule.smartEquivalentOn?.value === 18,
  'background glue: the 30/30 no-run sentinel never seeds the estimate');
  const runThroughSeed = makeGlue(null);
  runThroughSeed.seed({ valid: true, runThrough: true, onMinutes: 30 });
  assertPass(runThroughSeed.schedule.smartEquivalentOn?.value === smartMode.SMART_MODE.CYCLE_MINUTES,
  'background glue: a run-through decision seeds the full cycle');

  // 观测：种子（samples=0）被首个实装值直接替换；后续样本按 α 递推；on<=0 出局。
  const observedGlue = makeGlue(null);
  observedGlue.seed({ valid: true, onMinutes: 18 });
  observedGlue.record(24);
  assertPass(observedGlue.schedule.smartEquivalentOn?.value === 24
    && observedGlue.schedule.smartEquivalentOn?.samples === 1,
  'background glue: first armed on replaces the declared seed instead of averaging');
  observedGlue.record(12);
  assertPass(Math.abs(observedGlue.schedule.smartEquivalentOn?.value - 18) < 1e-9
    && observedGlue.schedule.smartEquivalentOn?.samples === 2,
  'background glue: subsequent armed ons recurse with the default alpha');
  observedGlue.record(0);
  assertPass(Math.abs(observedGlue.schedule.smartEquivalentOn?.value - 18) < 1e-9
    && observedGlue.schedule.smartEquivalentOn?.samples === 2,
  'background glue: an on<=0 sample is rejected whole and keeps the previous state');
  const dirtyGlue = makeGlue({ value: 'broken', updatedAtMs: -5, samples: 'x' });
  dirtyGlue.record(20);
  assertPass(dirtyGlue.schedule.smartEquivalentOn?.value === 20
    && dirtyGlue.schedule.smartEquivalentOn?.samples === 1,
  'background glue: a corrupted stored state is dropped and re-seeded by the next observation');
}