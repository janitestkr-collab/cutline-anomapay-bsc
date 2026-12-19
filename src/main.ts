/**
 * Cutline v2 Stage 3-A minimal compiling bridge (full Ramp Split Boundary Ledger UI is Stage 3-B).
 * Wires isolated comparison workers (network.worker + arm.worker via one-shot MessageChannel),
 * independent receipt inspector worker, and page lifecycle invalidation (pagehide/BFCache/offline).
 */

import {
  applyBuildBatchResult,
  applyCompareError,
  applyCompareReadReady,
  applyInspectorResult,
  applyOfflineTransition,
  applyOnlineTransition,
  applyTimingTick,
  buildPublicSummaryCopyText,
  changeIntent,
  createInitialState,
  deriveCompareView,
  getCommonMonoMs,
  resetStateForPageLifecycle,
  setInspectorInputText,
  startInspectorCheck,
  startRefreshGeneration,
  switchProvider,
  undoLastIntent,
  type CutlineState,
} from './decision/state.ts';
import { DEFAULT_INTENT, type Intent, type ProviderId } from './read/registry.ts';
import { GENERATION_TIMEOUT_MS } from './read/wire.ts';
import type { NetworkWorkerOutMessage } from './read/network.worker.ts';
import type { ArmWorkerOutMessage } from './build/arm.worker.ts';

let state: CutlineState = createInitialState(DEFAULT_INTENT);
let compareNetworkWorker: Worker | null = null;
let armWorker: Worker | null = null;
let inspectorNetworkWorker: Worker | null = null;
let generationTimeoutId: number | null = null;
let tickIntervalId: number | null = null;

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function clearGenerationTimeout(): void {
  if (generationTimeoutId !== null) {
    window.clearTimeout(generationTimeoutId);
    generationTimeoutId = null;
  }
}

function terminateCompareWorkers(): void {
  if (compareNetworkWorker) {
    compareNetworkWorker.terminate();
    compareNetworkWorker = null;
  }
  if (armWorker) {
    armWorker.terminate();
    armWorker = null;
  }
}

function terminateInspectorWorker(): void {
  if (inspectorNetworkWorker) {
    inspectorNetworkWorker.terminate();
    inspectorNetworkWorker = null;
  }
}

function terminateAllWorkers(): void {
  terminateCompareWorkers();
  terminateInspectorWorker();
}

function renderBridge(): void {
  const view = deriveCompareView(state, Date.now(), getCommonMonoMs());
  const verdictEl = document.getElementById('verdict-heading');
  const metaEl = document.getElementById('meta-line');
  const deltaEl = document.getElementById('delta-line');

  if (metaEl) {
    metaEl.textContent = `${state.intent.preset} USDT → ${state.intent.asset} · ${state.intent.preferredProvider}`;
  }
  if (verdictEl) {
    verdictEl.textContent = view.wrapDisplay ?? (state.statusMessage || state.phase);
  }
  if (deltaEl) {
    deltaEl.textContent =
      view.comparison?.headlineReason ?? view.singleProviderTitle ?? view.unavailableReason ?? '\u00a0';
  }
}

function handleCompareNetworkMessage(event: MessageEvent<NetworkWorkerOutMessage>): void {
  const msg = event.data;
  if (msg.type === 'receipt_result') {
    return;
  }
  if (msg.generation !== state.generation) {
    return;
  }

  if (msg.type === 'compare_read_ready') {
    if (compareNetworkWorker) {
      compareNetworkWorker.terminate();
      compareNetworkWorker = null;
    }
    state = applyCompareReadReady(state, msg, Date.now(), getCommonMonoMs());
    if (state.phase !== 'loading' && state.phase !== 'building_locally') {
      clearGenerationTimeout();
      if (armWorker) {
        armWorker.terminate();
        armWorker = null;
      }
    }
    renderBridge();
    return;
  }

  if (msg.type === 'compare_read_error') {
    clearGenerationTimeout();
    terminateCompareWorkers();
    const mappedPhase =
      msg.code === 'paused'
        ? 'paused'
        : msg.code === 'rate_limited'
          ? 'rate_limited'
          : msg.code === 'unsupported'
            ? 'unsupported'
            : 'unavailable';
    state = applyCompareError(state, msg.generation, mappedPhase, msg.detail, {
      ...(msg.bsc ? { bsc: msg.bsc } : {}),
      ...(msg.retryAfterSec !== undefined ? { retryAfterSec: msg.retryAfterSec } : {}),
      cooldowns: msg.cooldowns,
      wallNowMs: Date.now(),
    });
    renderBridge();
  }
}

function handleArmMessage(event: MessageEvent<ArmWorkerOutMessage>): void {
  const msg = event.data;
  if (msg.type === 'warmup_ready' || msg.type === 'warmup_failed') {
    return;
  }
  if (msg.generation !== state.generation) {
    return;
  }

  if (armWorker) {
    armWorker.terminate();
    armWorker = null;
  }

  if (msg.type === 'build_batch_result') {
    state = applyBuildBatchResult(state, msg, Date.now(), getCommonMonoMs());
    if (state.phase !== 'loading' && state.phase !== 'building_locally') {
      clearGenerationTimeout();
    }
    renderBridge();
    return;
  }

  if (msg.type === 'build_error') {
    clearGenerationTimeout();
    state = applyCompareError(state, msg.generation, 'local_preview_unavailable', 'Local preview unavailable');
    renderBridge();
  }
}

function dispatchCompareWorkers(): void {
  if (isNavigatorOffline()) {
    clearGenerationTimeout();
    terminateCompareWorkers();
    state = applyOfflineTransition(state);
    renderBridge();
    return;
  }

  clearGenerationTimeout();
  terminateCompareWorkers();

  compareNetworkWorker = new Worker(new URL('./read/network.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-network-compare',
  });
  compareNetworkWorker.addEventListener('message', handleCompareNetworkMessage);
  compareNetworkWorker.addEventListener('error', () => {
    clearGenerationTimeout();
    terminateCompareWorkers();
    state = applyCompareError(state, state.generation, 'unavailable', 'Could not read BNB Chain.');
    renderBridge();
  });

  armWorker = new Worker(new URL('./build/arm.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-arm',
  });
  armWorker.addEventListener('message', handleArmMessage);
  armWorker.addEventListener('error', () => {
    clearGenerationTimeout();
    if (armWorker) {
      armWorker.terminate();
      armWorker = null;
    }
    state = applyCompareError(state, state.generation, 'local_preview_unavailable', 'Local preview unavailable');
    renderBridge();
  });
  armWorker.postMessage({ type: 'warmup' });

  const activeGen = state.generation;
  generationTimeoutId = window.setTimeout(() => {
    generationTimeoutId = null;
    if (state.generation !== activeGen) return;
    if (state.phase !== 'loading' && state.phase !== 'building_locally') return;
    terminateCompareWorkers();
    state = applyCompareError(
      state,
      activeGen,
      state.phase === 'building_locally' ? 'local_preview_unavailable' : 'unavailable',
      state.phase === 'building_locally' ? 'Local preview unavailable' : 'Timed out reading BNB Chain.',
    );
    renderBridge();
  }, GENERATION_TIMEOUT_MS);

  const channel = new MessageChannel();
  armWorker.postMessage({ type: 'attach_channel', generation: activeGen }, [channel.port2]);
  compareNetworkWorker.postMessage(
    {
      type: 'start_compare',
      generation: activeGen,
      intent: state.intent,
      cooldowns: state.cooldowns,
    },
    [channel.port1],
  );
}

export function runRefresh(options?: { readonly resetWasmRetry?: boolean }): void {
  state = startRefreshGeneration(state, Date.now(), options);
  renderBridge();
  dispatchCompareWorkers();
}

export function runSwitchProvider(nextProvider: ProviderId): void {
  state = switchProvider(state, nextProvider, Date.now(), getCommonMonoMs());
  renderBridge();
}

export function runChangeIntent(nextIntent: Intent): void {
  const res = changeIntent(state, nextIntent, Date.now(), getCommonMonoMs());
  if (!res.ok) return;
  state = res.state;
  renderBridge();
  if (res.needsFetch) {
    dispatchCompareWorkers();
  }
}

export function runUndo(): void {
  const res = undoLastIntent(state, Date.now(), getCommonMonoMs());
  state = res.state;
  renderBridge();
  if (res.needsRefresh) {
    dispatchCompareWorkers();
  }
}

export function runInspectReceipt(txHashText: string): void {
  state = setInspectorInputText(state, txHashText);
  const started = startInspectorCheck(state);
  state = started.state;
  if (!started.shouldFetch) {
    return;
  }

  terminateInspectorWorker();
  inspectorNetworkWorker = new Worker(new URL('./read/network.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-network-inspector',
  });
  inspectorNetworkWorker.addEventListener('message', (event: MessageEvent<NetworkWorkerOutMessage>) => {
    const msg = event.data;
    if (msg.type !== 'receipt_result') return;
    terminateInspectorWorker();
    state = applyInspectorResult(state, msg.requestId, msg.record, msg.cooldowns, Date.now());
  });
  inspectorNetworkWorker.postMessage({
    type: 'inspect_receipt',
    requestId: started.requestId,
    txHash: started.txHash,
    cooldowns: state.cooldowns,
  });
}

export function getPublicSummaryText(): string {
  return buildPublicSummaryCopyText(state, Date.now(), getCommonMonoMs());
}

function ensureWatchdog(): void {
  if (tickIntervalId !== null) return;
  tickIntervalId = window.setInterval(() => {
    if (isNavigatorOffline()) {
      const next = applyOfflineTransition(state);
      if (next !== state) {
        clearGenerationTimeout();
        terminateCompareWorkers();
        state = next;
        renderBridge();
      }
      return;
    }
    const prevPhase = state.phase;
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    if (state.phase !== prevPhase) {
      renderBridge();
    }
  }, 1000);
}

function stopWatchdog(): void {
  if (tickIntervalId !== null) {
    window.clearInterval(tickIntervalId);
    tickIntervalId = null;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      ensureWatchdog();
      if (isNavigatorOffline()) {
        clearGenerationTimeout();
        terminateCompareWorkers();
        state = applyOfflineTransition(state);
        renderBridge();
        return;
      }
      const prevPhase = state.phase;
      state = applyTimingTick(state, Date.now(), getCommonMonoMs());
      if (state.phase !== prevPhase) {
        renderBridge();
      }
    }
  });

  window.addEventListener('offline', () => {
    clearGenerationTimeout();
    terminateCompareWorkers();
    state = applyOfflineTransition(state);
    renderBridge();
  });

  window.addEventListener('online', () => {
    ensureWatchdog();
    state = applyOnlineTransition(state);
    renderBridge();
  });

  window.addEventListener('pagehide', () => {
    stopWatchdog();
    clearGenerationTimeout();
    terminateAllWorkers();
    state = resetStateForPageLifecycle(state, Date.now(), DEFAULT_INTENT);
    renderBridge();
  });

  window.addEventListener('pageshow', (event: PageTransitionEvent) => {
    ensureWatchdog();
    if (event.persisted) {
      state = resetStateForPageLifecycle(state, Date.now(), DEFAULT_INTENT);
      runRefresh({ resetWasmRetry: true });
    }
  });

  ensureWatchdog();
  runRefresh({ resetWasmRetry: true });
}
