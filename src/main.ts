/**
 * Cutline v2 main UI controller — Ramp Split Boundary Ledger + Proof Inspector.
 * Preserves strict Stage 3-A worker isolation (one-shot MessageChannel between network.worker & arm.worker),
 * independent receipt lookup worker, safe DOM APIs (textContent only), zero per-second DOM rebuilds,
 * and full page lifecycle invalidation (pagehide / BFCache / visibilitychange / offline).
 */

import './read/zod-jitless.ts';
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
  getSingleProviderUndoLabel,
  hasUndoAction,
  resetStateForPageLifecycle,
  setInspectorInputText,
  startInspectorCheck,
  startRefreshGeneration,
  switchProvider,
  undoLastIntent,
  type CutlineState,
  type DerivedCompareView,
} from './decision/state.ts';
import { mountTradeControls } from './ui/trade.ts';
import { formatTokenDisplay } from './decision/units.ts';
import {
  DEFAULT_INTENT,
  type AssetId,
  type Intent,
  type PresetUsdt,
  type ProviderId,
} from './read/registry.ts';
import { GENERATION_TIMEOUT_MS, INSPECTOR_TIMEOUT_MS } from './read/wire.ts';
import type { NetworkWorkerOutMessage } from './read/network.worker.ts';
import type { ArmWorkerOutMessage } from './build/arm.worker.ts';
import { formatHeroReasonText, SplitLedgerController, tableNotice } from './ui/ledger.ts';
import { ProofInspectorController } from './ui/trace.ts';

let state: CutlineState = createInitialState(DEFAULT_INTENT);
let compareNetworkWorker: Worker | null = null;
let armWorker: Worker | null = null;
let inspectorNetworkWorker: Worker | null = null;
let generationTimeoutId: number | null = null;
let inspectorTimeoutId: number | null = null;
let tickIntervalId: number | null = null;

let ledgerController: SplitLedgerController | null = null;
let inspectorController: ProofInspectorController | null = null;
let trade: ReturnType<typeof mountTradeControls> | undefined;
let lastAnnouncement = '';

interface HeroElements {
  readonly presetInputs: readonly HTMLInputElement[];
  readonly assetInputs: readonly HTMLInputElement[];
  readonly providerEl: HTMLElement;
  readonly pairEl: HTMLElement;
  readonly noticeEl: HTMLElement;
  readonly wrapFigureEl: HTMLElement;
  readonly lastObservedEl: HTMLElement;
  readonly deltaReasonEl: HTMLElement;
  readonly undoBtn: HTMLButtonElement;
  readonly primaryCtaBtn: HTMLButtonElement;
  readonly announcerEl: HTMLElement;
}

let heroEls: HeroElements | null = null;

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function providerName(p: ProviderId): string {
  return p === 'bebop' ? 'Bebop' : 'Fynd';
}

function announcePolite(message: string): void {
  if (!heroEls) return;
  const trimmed = message.trim();
  if (!trimmed || trimmed === lastAnnouncement) return;
  lastAnnouncement = trimmed;
  heroEls.announcerEl.textContent = trimmed;
}

function clearAnnouncer(): void {
  lastAnnouncement = '';
  if (heroEls) {
    heroEls.announcerEl.textContent = '';
  }
}

function clearGenerationTimeout(): void {
  if (generationTimeoutId !== null) {
    window.clearTimeout(generationTimeoutId);
    generationTimeoutId = null;
  }
}

function clearInspectorTimeout(): void {
  if (inspectorTimeoutId !== null) {
    window.clearTimeout(inspectorTimeoutId);
    inspectorTimeoutId = null;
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
  clearInspectorTimeout();
  if (inspectorNetworkWorker) {
    inspectorNetworkWorker.terminate();
    inspectorNetworkWorker = null;
  }
}

function terminateAllWorkers(): void {
  trade?.close();
  terminateCompareWorkers();
  terminateInspectorWorker();
}

function buildInactiveHeadline(currentState: CutlineState): string {
  switch (currentState.phase) {
    case 'loading':
      return 'Reading BNB Chain';
    case 'building_locally':
      return 'Building locally in browser';
    case 'refresh_required':
      return 'Refresh required';
    case 'expired':
      return currentState.expiryReason === 'permit2_expired'
        ? 'Local deadline expired'
        : 'Quote expired';
    case 'stale':
      return 'Block state stale';
    case 'check_device_time':
      return 'Check device time';
    case 'offline':
      return 'Offline';
    case 'paused':
      return 'Paused on BNB Chain';
    case 'rate_limited':
      return 'Rate limited';
    case 'local_preview_unavailable':
      return 'Local preview unavailable';
    case 'unsupported':
      return 'Unsupported configuration';
    default:
      return 'Quotes unavailable';
  }
}

function renderUI(options?: {
  readonly animateSwitch?: boolean;
  readonly announce?: string;
  readonly nowMs?: { readonly wallNowMs: number; readonly monoNowMs: number };
}): void {
  const wallNowMs = options?.nowMs?.wallNowMs ?? Date.now();
  const monoNowMs = options?.nowMs?.monoNowMs ?? getCommonMonoMs();
  const view = deriveCompareView(state, wallNowMs, monoNowMs);

  if (heroEls) {
    trade?.sync(state.intent);
    // 1. Native radio groups
    for (const input of heroEls.presetInputs) {
      const val = Number(input.value);
      const selected = val === state.intent.preset;
      input.checked = selected;
      input.closest('.radio-opt')?.classList.toggle('is-checked', selected);
    }
    for (const input of heroEls.assetInputs) {
      const selected = input.value === state.intent.asset;
      input.checked = selected;
      input.closest('.radio-opt')?.classList.toggle('is-checked', selected);
    }

    // 2. Route meta
    const displayProvider = view.activeProvider ?? state.intent.preferredProvider;
    heroEls.providerEl.textContent = providerName(displayProvider);
    heroEls.pairEl.textContent = `${state.intent.preset} USDT to ${state.intent.asset}`;

    const notice = state.undoNotice || tableNotice(state, view);
    if (notice) {
      heroEls.noticeEl.textContent = notice;
      heroEls.noticeEl.hidden = false;
    } else if (
      state.pendingUndoRefreshNotice &&
      (state.phase === 'loading' || state.phase === 'building_locally')
    ) {
      heroEls.noticeEl.textContent = 'Refreshing restored pair\u2026';
      heroEls.noticeEl.hidden = false;
    } else {
      heroEls.noticeEl.textContent = '';
      heroEls.noticeEl.hidden = true;
    }

    // 3. Wrap figure & Last observed
    if (view.mode !== 'inactive' && view.wrapDisplay) {
      heroEls.wrapFigureEl.textContent = view.wrapDisplay;
      heroEls.wrapFigureEl.dataset['state'] = view.mode;
      heroEls.lastObservedEl.textContent = '';
      heroEls.lastObservedEl.hidden = true;
    } else {
      heroEls.wrapFigureEl.textContent = buildInactiveHeadline(state);
      heroEls.wrapFigureEl.dataset['state'] =
        state.phase === 'loading' || state.phase === 'building_locally' ? 'loading' : 'inactive';

      if (
        state.lastObserved &&
        state.lastObserved.asset === state.intent.asset &&
        state.lastObserved.preset === state.intent.preset &&
        state.phase !== 'loading' &&
        state.phase !== 'building_locally'
      ) {
        const lastWrap = formatTokenDisplay(state.lastObserved.minBuyAmount, state.lastObserved.asset, { decimals: state.intent.token?.decimals ?? 18 });
        heroEls.lastObservedEl.textContent = `Last observed (${providerName(state.lastObserved.selectedProvider)}): ${lastWrap}`;
        heroEls.lastObservedEl.hidden = false;
      } else {
        heroEls.lastObservedEl.textContent = '';
        heroEls.lastObservedEl.hidden = true;
      }
    }

    // 4. Live delta reason
    heroEls.deltaReasonEl.textContent = formatHeroReasonText(state, view, wallNowMs);

    // 5. Single primary lime CTA (strictly route flips / recovery) & Undo button (neutral secondary on 1-provider)
    const cta = heroEls.primaryCtaBtn;
    const undoBtn = heroEls.undoBtn;
    const hasUndo = hasUndoAction(state, view);

    if (view.mode === 'dual' && view.otherProvider) {
      cta.hidden = false;
      cta.textContent = `Preview ${providerName(view.otherProvider)}`;
      cta.dataset['action'] = 'switch';
      cta.dataset['targetProvider'] = view.otherProvider;
      cta.disabled = view.switchLocked;
      undoBtn.textContent = 'Undo';
      delete undoBtn.dataset['variant'];
      undoBtn.hidden = !hasUndo;
    } else if (view.mode === 'single' && state.undoHistory !== null) {
      cta.hidden = true;
      cta.dataset['action'] = 'none';
      delete cta.dataset['targetProvider'];
      cta.disabled = true;
      undoBtn.textContent = getSingleProviderUndoLabel(state.intent, state.undoHistory.previousIntent);
      undoBtn.dataset['variant'] = 'secondary';
      undoBtn.hidden = false;
    } else if (state.phase === 'local_preview_unavailable' && !state.wasmRetryUsed) {
      cta.hidden = false;
      cta.textContent = 'Retry local build';
      cta.dataset['action'] = 'retry_wasm';
      delete cta.dataset['targetProvider'];
      cta.disabled = isNavigatorOffline();
      undoBtn.textContent = 'Undo';
      delete undoBtn.dataset['variant'];
      undoBtn.hidden = !hasUndo;
    } else if (state.phase === 'loading' || state.phase === 'building_locally') {
      cta.hidden = false;
      cta.textContent = state.phase === 'building_locally' ? 'Building locally\u2026' : 'Reading BNB Chain\u2026';
      cta.dataset['action'] = 'none';
      delete cta.dataset['targetProvider'];
      cta.disabled = true;
      undoBtn.textContent = 'Undo';
      delete undoBtn.dataset['variant'];
      undoBtn.hidden = !hasUndo;
    } else {
      const rateLimitActive =
        state.phase === 'rate_limited' &&
        state.retryAfterUntilMs !== null &&
        state.retryAfterUntilMs > wallNowMs;
      cta.hidden = false;
      cta.textContent = rateLimitActive
        ? `Wait ${Math.max(1, Math.ceil((state.retryAfterUntilMs! - wallNowMs) / 1000))}s`
        : 'Refresh quotes';
      cta.dataset['action'] = 'refresh';
      delete cta.dataset['targetProvider'];
      cta.disabled = state.phase === 'offline' || rateLimitActive;
      undoBtn.textContent = 'Undo';
      delete undoBtn.dataset['variant'];
      undoBtn.hidden = !hasUndo;
    }
  }

  // 6. Split Boundary Ledger
  if (ledgerController) {
    const flashTargets: HTMLElement[] = [];
    if (options?.animateSwitch && heroEls) {
      flashTargets.push(heroEls.wrapFigureEl, heroEls.deltaReasonEl);
    }
    ledgerController.render(state, view, wallNowMs, monoNowMs, {
      animateSwitch: Boolean(options?.animateSwitch),
      flashTargets,
    });
  }

  // 7. Proof Inspector
  if (inspectorController) {
    inspectorController.render(state, view, wallNowMs, monoNowMs);
  }

  if (options?.announce) {
    announcePolite(options.announce);
  }
}

export function isCurrentWorkerEvent<T>(
  spawnGeneration: number,
  currentGeneration: number,
  workerInstance: T,
  activeWorker: T | null,
): boolean {
  return spawnGeneration === currentGeneration && activeWorker === workerInstance;
}

function handleCompareNetworkMessage(
  event: MessageEvent<NetworkWorkerOutMessage>,
  spawnGeneration: number,
  workerInstance: Worker,
): void {
  if (!isCurrentWorkerEvent(spawnGeneration, state.generation, workerInstance, compareNetworkWorker)) {
    return;
  }
  const msg = event.data;
  if (msg.type === 'receipt_result') {
    return;
  }
  if (msg.generation !== spawnGeneration || msg.generation !== state.generation) {
    return;
  }

  if (msg.type === 'catalog') {
    trade?.catalog(msg.assets);
    return;
  }
  if (msg.type === 'compare_read_ready') {
    if (compareNetworkWorker === workerInstance) {
      compareNetworkWorker.terminate();
      compareNetworkWorker = null;
    }
    const wallNowMs = Date.now();
    const monoNowMs = getCommonMonoMs();
    const prevPhase = state.phase;
    state = applyCompareReadReady(state, msg, wallNowMs, monoNowMs);
    if (state.phase !== 'loading' && state.phase !== 'building_locally') {
      clearGenerationTimeout();
      if (armWorker) {
        armWorker.terminate();
        armWorker = null;
      }
    }
    const ann = buildPhaseAnnouncement(prevPhase, state, wallNowMs, monoNowMs);
    renderUI({ ...(ann ? { announce: ann } : {}), nowMs: { wallNowMs, monoNowMs } });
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
    state = applyCompareError(state, spawnGeneration, mappedPhase, msg.detail, {
      ...(msg.bsc ? { bsc: msg.bsc } : {}),
      ...(msg.retryAfterSec !== undefined ? { retryAfterSec: msg.retryAfterSec } : {}),
      cooldowns: msg.cooldowns,
      wallNowMs: Date.now(),
    });
    renderUI({ announce: msg.detail });
  }
}

function handleArmMessage(
  event: MessageEvent<ArmWorkerOutMessage>,
  spawnGeneration: number,
  workerInstance: Worker,
): void {
  if (!isCurrentWorkerEvent(spawnGeneration, state.generation, workerInstance, armWorker)) {
    return;
  }
  const msg = event.data;
  if (msg.type === 'warmup_ready' || msg.type === 'warmup_failed') {
    return;
  }
  if (msg.generation !== spawnGeneration || msg.generation !== state.generation) {
    return;
  }

  if (armWorker === workerInstance) {
    armWorker.terminate();
    armWorker = null;
  }

  if (msg.type === 'build_batch_result') {
    const wallNowMs = Date.now();
    const monoNowMs = getCommonMonoMs();
    const prevPhase = state.phase;
    state = applyBuildBatchResult(state, msg, wallNowMs, monoNowMs);
    if (state.phase !== 'loading' && state.phase !== 'building_locally') {
      clearGenerationTimeout();
    }
    const ann = buildPhaseAnnouncement(prevPhase, state, wallNowMs, monoNowMs);
    renderUI({ ...(ann ? { announce: ann } : {}), nowMs: { wallNowMs, monoNowMs } });
    return;
  }

  if (msg.type === 'build_error') {
    clearGenerationTimeout();
    state = applyCompareError(state, spawnGeneration, 'local_preview_unavailable', 'Local preview unavailable');
    renderUI({ announce: 'Local preview unavailable.' });
  }
}

function buildPhaseAnnouncement(
  prevPhase: CutlineState['phase'],
  nextState: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): string | null {
  if (nextState.phase === prevPhase) return null;
  const view = deriveCompareView(nextState, wallNowMs, monoNowMs);
  if (nextState.phase === 'ready' && view.wrapDisplay && view.activeProvider) {
    return `${providerName(view.activeProvider)} ready: ${view.wrapDisplay}.`;
  }
  if (nextState.phase === 'single_provider' && view.wrapDisplay && view.singleProviderTitle) {
    return `${view.singleProviderTitle}: ${view.wrapDisplay}.`;
  }
  if (nextState.phase === 'expired' || nextState.phase === 'stale' || nextState.phase === 'refresh_required') {
    return buildInactiveHeadline(nextState);
  }
  if (nextState.phase === 'paused' || nextState.phase === 'offline' || nextState.phase === 'check_device_time') {
    return buildInactiveHeadline(nextState);
  }
  return null;
}

function dispatchCompareWorkers(): void {
  if (isNavigatorOffline()) {
    clearGenerationTimeout();
    terminateCompareWorkers();
    state = applyOfflineTransition(state);
    renderUI({ announce: 'Offline.' });
    return;
  }

  clearGenerationTimeout();
  terminateCompareWorkers();

  const activeGen = state.generation;

  const netWorker = new Worker(new URL('./read/network.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-network-compare',
  });
  compareNetworkWorker = netWorker;
  netWorker.addEventListener('message', (event: MessageEvent<NetworkWorkerOutMessage>) => {
    handleCompareNetworkMessage(event, activeGen, netWorker);
  });
  netWorker.addEventListener('error', () => {
    if (!isCurrentWorkerEvent(activeGen, state.generation, netWorker, compareNetworkWorker)) {
      return;
    }
    clearGenerationTimeout();
    terminateCompareWorkers();
    state = applyCompareError(state, activeGen, 'unavailable', 'Could not read BNB Chain.');
    renderUI({ announce: 'Could not read BNB Chain.' });
  });

  const buildWorker = new Worker(new URL('./build/arm.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-arm',
  });
  armWorker = buildWorker;
  buildWorker.addEventListener('message', (event: MessageEvent<ArmWorkerOutMessage>) => {
    handleArmMessage(event, activeGen, buildWorker);
  });
  buildWorker.addEventListener('error', () => {
    if (!isCurrentWorkerEvent(activeGen, state.generation, buildWorker, armWorker)) {
      return;
    }
    clearGenerationTimeout();
    if (armWorker === buildWorker) {
      armWorker.terminate();
      armWorker = null;
    }
    state = applyCompareError(state, activeGen, 'local_preview_unavailable', 'Local preview unavailable');
    renderUI({ announce: 'Local preview unavailable.' });
  });
  buildWorker.postMessage({ type: 'warmup' });

  generationTimeoutId = window.setTimeout(() => {
    generationTimeoutId = null;
    if (state.generation !== activeGen) return;
    if (state.phase !== 'loading' && state.phase !== 'building_locally') return;
    terminateCompareWorkers();
    const isBuild = state.phase === 'building_locally';
    state = applyCompareError(
      state,
      activeGen,
      isBuild ? 'local_preview_unavailable' : 'unavailable',
      isBuild ? 'Local preview unavailable' : 'Timed out reading BNB Chain.',
    );
    renderUI({ announce: isBuild ? 'Local preview unavailable.' : 'Timed out reading BNB Chain.' });
  }, GENERATION_TIMEOUT_MS);

  const channel = new MessageChannel();
  buildWorker.postMessage({ type: 'attach_channel', generation: activeGen }, [channel.port2]);
  netWorker.postMessage(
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
  renderUI();
  dispatchCompareWorkers();
}

export function runRetryLocalBuild(): void {
  if (state.wasmRetryUsed) {
    runRefresh({ resetWasmRetry: true });
    return;
  }
  state = {
    ...startRefreshGeneration(state, Date.now(), { resetWasmRetry: false }),
    wasmRetryUsed: true,
  };
  renderUI();
  dispatchCompareWorkers();
}

export function runSwitchProvider(nextProvider: ProviderId): void {
  const wallNowMs = Date.now();
  const monoNowMs = getCommonMonoMs();
  const prevProvider = state.intent.preferredProvider;
  state = switchProvider(state, nextProvider, wallNowMs, monoNowMs);
  const changed = state.intent.preferredProvider !== prevProvider;
  const view = deriveCompareView(state, wallNowMs, monoNowMs);
  const ann =
    changed && view.wrapDisplay
      ? `Switched to ${providerName(nextProvider)}: ${view.wrapDisplay}.`
      : undefined;
  renderUI({ animateSwitch: changed, ...(ann ? { announce: ann } : {}), nowMs: { wallNowMs, monoNowMs } });
}

export function runChangeIntent(nextIntent: Intent, tableFloor?: bigint): void {
  const wallNowMs = Date.now();
  const monoNowMs = getCommonMonoMs();
  const res = changeIntent(state, nextIntent, wallNowMs, monoNowMs, tableFloor);
  if (!res.ok) return;
  const prevProvider = state.intent.preferredProvider;
  state = res.state;
  const switchedLocally = !res.needsFetch && state.intent.preferredProvider !== prevProvider;
  renderUI({ animateSwitch: switchedLocally, nowMs: { wallNowMs, monoNowMs } });
  if (res.needsFetch) {
    dispatchCompareWorkers();
  }
}

export function runUndo(): void {
  const wallNowMs = Date.now();
  const monoNowMs = getCommonMonoMs();
  const prevGeneration = state.generation;
  const res = undoLastIntent(state, wallNowMs, monoNowMs);
  state = res.state;
  if (state.generation !== prevGeneration) {
    clearGenerationTimeout();
    terminateCompareWorkers();
  }
  const view = deriveCompareView(state, wallNowMs, monoNowMs);
  const ann = res.needsRefresh
    ? `Restored ${state.intent.preset} USDT to ${state.intent.asset}. Refreshing quotes.`
    : view.wrapDisplay
      ? `Restored ${providerName(state.intent.preferredProvider)}: ${view.wrapDisplay}.`
      : undefined;
  renderUI({ animateSwitch: !res.needsRefresh, ...(ann ? { announce: ann } : {}), nowMs: { wallNowMs, monoNowMs } });
  if (res.needsRefresh) {
    dispatchCompareWorkers();
  }
}

export function runInspectReceipt(txHashText: string): void {
  state = setInspectorInputText(state, txHashText);
  if (isNavigatorOffline()) {
    terminateInspectorWorker();
    const nextReqId = state.inspector.requestId + 1;
    state = {
      ...state,
      inspector: {
        ...state.inspector,
        requestId: nextReqId,
        phase: 'done',
        record: {
          status: 'rpc_unavailable',
          label: 'Offline — reconnect to check receipt.',
          receipt: null,
          galileoHealth: null,
          matchedNullifiers: 0,
          totalNullifiers: 0,
          observedAtSec: Math.floor(Date.now() / 1000),
          rpcEndpoint: null,
          reason: 'offline',
        },
        validationError: null,
      },
    };
    renderUI({ announce: 'Offline. Reconnect to check receipt.' });
    return;
  }

  const started = startInspectorCheck(state);
  state = started.state;
  renderUI();
  if (!started.shouldFetch) {
    return;
  }

  terminateInspectorWorker();
  const recWorker = new Worker(new URL('./read/network.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-network-inspector',
  });
  inspectorNetworkWorker = recWorker;
  const reqId = started.requestId;
  recWorker.addEventListener('message', (event: MessageEvent<NetworkWorkerOutMessage>) => {
    if (!isCurrentWorkerEvent(reqId, state.inspector.requestId, recWorker, inspectorNetworkWorker)) {
      return;
    }
    const msg = event.data;
    if (msg.type !== 'receipt_result' || msg.requestId !== reqId) return;
    terminateInspectorWorker();
    state = applyInspectorResult(state, msg.requestId, msg.record, msg.cooldowns, Date.now());
    renderUI({ announce: `Receipt check: ${msg.record.label}.` });
  });
  recWorker.addEventListener('error', () => {
    if (!isCurrentWorkerEvent(reqId, state.inspector.requestId, recWorker, inspectorNetworkWorker)) {
      return;
    }
    terminateInspectorWorker();
    state = applyInspectorResult(
      state,
      reqId,
      {
        status: 'rpc_unavailable',
        label: 'Could not reach BSC RPC for receipt lookup.',
        receipt: null,
        galileoHealth: null,
        matchedNullifiers: 0,
        totalNullifiers: 0,
        observedAtSec: Math.floor(Date.now() / 1000),
        rpcEndpoint: null,
      },
      undefined,
      Date.now(),
    );
    renderUI({ announce: 'Receipt check failed.' });
  });

  inspectorTimeoutId = window.setTimeout(() => {
    inspectorTimeoutId = null;
    if (!isCurrentWorkerEvent(reqId, state.inspector.requestId, recWorker, inspectorNetworkWorker)) return;
    if (state.inspector.phase !== 'checking') return;
    terminateInspectorWorker();
    state = applyInspectorResult(
      state,
      reqId,
      {
        status: 'rpc_unavailable',
        label: 'Receipt lookup timed out.',
        receipt: null,
        galileoHealth: null,
        matchedNullifiers: 0,
        totalNullifiers: 0,
        observedAtSec: Math.floor(Date.now() / 1000),
        rpcEndpoint: null,
      },
      undefined,
      Date.now(),
    );
    renderUI({ announce: 'Receipt lookup timed out.' });
  }, INSPECTOR_TIMEOUT_MS);

  recWorker.postMessage({
    type: 'inspect_receipt',
    requestId: reqId,
    txHash: started.txHash,
    cooldowns: state.cooldowns,
  });
}

export function getPublicSummaryText(): string {
  return buildPublicSummaryCopyText(state, Date.now(), getCommonMonoMs());
}

function wireNativeRadioGroup(
  inputs: readonly HTMLInputElement[],
  onPick: (input: HTMLInputElement) => void,
): void {
  for (const input of inputs) {
    input.addEventListener('change', () => {
      if (input.checked) {
        onPick(input);
      }
    });
  }
}

function mountDom(): boolean {
  const providerEl = document.getElementById('hero-provider');
  const pairEl = document.getElementById('hero-pair');
  const noticeEl = document.getElementById('hero-notice');
  const wrapFigureEl = document.getElementById('wrap-figure');
  const lastObservedEl = document.getElementById('last-observed-line');
  const deltaReasonEl = document.getElementById('delta-reason');
  const undoBtn = document.getElementById('undo-btn') as HTMLButtonElement | null;
  const primaryCtaBtn = document.getElementById('primary-cta') as HTMLButtonElement | null;
  const announcerEl = document.getElementById('live-announcer');

  const sellDesktop = document.getElementById('ledger-sell-desktop');
  const sellMobile = document.getElementById('ledger-sell-mobile');
  const inputNote = document.getElementById('ledger-input-note');
  const routerDesktop = document.getElementById('ledger-router-desktop');
  const routerMobile = document.getElementById('ledger-router-mobile');
  const ownerNote = document.getElementById('ledger-owner-note');
  const amountRow = document.getElementById('ledger-amount-row');
  const approvalNum = document.getElementById('ledger-approval-num');
  const approvalUnit = document.getElementById('ledger-approval-unit');
  const wrapNum = document.getElementById('ledger-wrap-num');
  const wrapUnit = document.getElementById('ledger-wrap-unit');
  const sameLabel = document.getElementById('ledger-same-label');
  const takeawayLine = document.getElementById('takeaway-line');
  const offchainQuoteLine = document.getElementById('offchain-quote-line');
  const offchainExpiryText = document.getElementById('offchain-expiry-text');

  const toggleBtn = document.getElementById('inspector-toggle') as HTMLButtonElement | null;
  const panel = document.getElementById('inspector-panel');
  const tabBundle = document.getElementById('tab-bundle') as HTMLButtonElement | null;
  const tabReceipt = document.getElementById('tab-receipt') as HTMLButtonElement | null;
  const panelBundle = document.getElementById('panel-bundle');
  const panelReceipt = document.getElementById('panel-receipt');

  if (
    !providerEl || !pairEl || !noticeEl || !wrapFigureEl || !lastObservedEl ||
    !deltaReasonEl || !undoBtn || !primaryCtaBtn || !announcerEl ||
    !sellDesktop || !sellMobile || !inputNote || !routerDesktop || !routerMobile ||
    !ownerNote || !amountRow || !approvalNum || !approvalUnit || !wrapNum ||
    !wrapUnit || !sameLabel || !takeawayLine || !offchainQuoteLine || !offchainExpiryText ||
    !toggleBtn || !panel || !tabBundle || !tabReceipt || !panelBundle || !panelReceipt
  ) {
    return false;
  }

  const presetInputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('#preset-group input[name="preset"]'),
  );
  const assetInputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('#asset-group input[name="asset"]'),
  );

  heroEls = {
    presetInputs,
    assetInputs,
    providerEl,
    pairEl,
    noticeEl,
    wrapFigureEl,
    lastObservedEl,
    deltaReasonEl,
    undoBtn,
    primaryCtaBtn,
    announcerEl,
  };

  trade = mountTradeControls(() => state, runChangeIntent, () => runRefresh(), (cooldowns) => {
    state = { ...state, cooldowns: { ...state.cooldowns, ...cooldowns } };
  });

  wireNativeRadioGroup(presetInputs, (input) => {
    const preset = Number(input.value) as PresetUsdt;
    if (preset === state.intent.preset) return;
    runChangeIntent({ ...state.intent, preset });
  });

  wireNativeRadioGroup(assetInputs, (input) => {
    const asset = input.value as AssetId;
    if (asset === state.intent.asset) return;
    runChangeIntent({ asset, preset: state.intent.preset, preferredProvider: state.intent.preferredProvider });
  });

  primaryCtaBtn.addEventListener('click', () => {
    const action = primaryCtaBtn.dataset['action'];
    if (action === 'switch') {
      const target = primaryCtaBtn.dataset['targetProvider'] as ProviderId | undefined;
      if (target) {
        runSwitchProvider(target);
      }
    } else if (action === 'undo') {
      runUndo();
    } else if (action === 'retry_wasm') {
      runRetryLocalBuild();
    } else if (action === 'refresh') {
      runRefresh({ resetWasmRetry: true });
    }
  });

  undoBtn.addEventListener('click', () => {
    runUndo();
  });

  ledgerController = new SplitLedgerController({
    sellDesktop,
    sellMobile,
    inputNote,
    routerDesktop,
    routerMobile,
    ownerNote,
    amountRow,
    approvalNum,
    approvalUnit,
    wrapNum,
    wrapUnit,
    sameLabel,
    takeawayLine,
    offchainQuoteLine,
    offchainExpiryText,
  });

  inspectorController = new ProofInspectorController(
    {
      toggleBtn,
      panel,
      tabBundle,
      tabReceipt,
      panelBundle,
      panelReceipt,
    },
    {
      onToggle: (open) => {
        state = { ...state, inspectorOpen: open };
        renderUI();
      },
      onSelectTab: (tab) => {
        state = { ...state, inspectorTab: tab };
        renderUI();
      },
      onCopySummary: async () => {
        try {
          const text = getPublicSummaryText();
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            announcePolite('Public summary copied.');
            return true;
          }
          return false;
        } catch {
          return false;
        }
      },
      onRefreshQuotes: () => {
        runRefresh({ resetWasmRetry: true });
      },
      onReceiptInput: (value) => {
        const prevReqId = state.inspector.requestId;
        state = setInspectorInputText(state, value);
        if (state.inspector.requestId !== prevReqId) {
          terminateInspectorWorker();
        }
        renderUI();
      },
      onUseExample: (exampleHash) => {
        // Fill ONLY — zero external requests (§2.3 #1, T54)
        const prevReqId = state.inspector.requestId;
        state = setInspectorInputText(state, exampleHash);
        if (state.inspector.requestId !== prevReqId) {
          terminateInspectorWorker();
        }
        renderUI();
      },
      onCheckReceipt: (value) => {
        runInspectReceipt(value);
      },
    },
  );

  return true;
}

function handleTick(): void {
  const wallNowMs = Date.now();
  const monoNowMs = getCommonMonoMs();

  if (isNavigatorOffline()) {
    const next = applyOfflineTransition(state);
    if (next !== state) {
      clearGenerationTimeout();
      terminateAllWorkers();
      state = next;
      renderUI({ announce: 'Offline.' });
    }
    return;
  }

  const prevPhase = state.phase;
  const prevRetry = state.retryAfterUntilMs;
  state = applyTimingTick(state, wallNowMs, monoNowMs);

  if (state.phase !== prevPhase || state.retryAfterUntilMs !== prevRetry) {
    const ann = buildPhaseAnnouncement(prevPhase, state, wallNowMs, monoNowMs);
    renderUI({ ...(ann ? { announce: ann } : {}), nowMs: { wallNowMs, monoNowMs } });
    return;
  }

  // Per-second tick updates ONLY textContent of expiry counters — ZERO DOM rebuilds & ZERO aria-live announcements!
  if (ledgerController) {
    ledgerController.updateExpiryTick(state, wallNowMs, monoNowMs);
  }
  if (inspectorController) {
    inspectorController.updateExpiryTick(state, wallNowMs, monoNowMs);
  }
  if (state.phase === 'rate_limited' && heroEls && state.retryAfterUntilMs !== null) {
    const waitSec = Math.max(1, Math.ceil((state.retryAfterUntilMs - wallNowMs) / 1000));
    heroEls.primaryCtaBtn.textContent = `Wait ${waitSec}s`;
    heroEls.deltaReasonEl.textContent = `Upstream rate limit active. Try again in ${waitSec}s.`;
  }
}

function ensureWatchdog(): void {
  if (tickIntervalId !== null) return;
  tickIntervalId = window.setInterval(handleTick, 1000);
}

function stopWatchdog(): void {
  if (tickIntervalId !== null) {
    window.clearInterval(tickIntervalId);
    tickIntervalId = null;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (mountDom()) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        ensureWatchdog();
        handleTick();
      }
    });

    window.addEventListener('offline', () => {
      clearGenerationTimeout();
      terminateAllWorkers();
      state = applyOfflineTransition(state);
      renderUI({ announce: 'Offline.' });
    });

    window.addEventListener('online', () => {
      ensureWatchdog();
      state = applyOnlineTransition(state);
      renderUI({ announce: 'Back online. Refresh quotes to inspect current routes.' });
    });

    window.addEventListener('pagehide', () => {
      stopWatchdog();
      clearGenerationTimeout();
      terminateAllWorkers();
      trade?.reset();
      ledgerController?.dispose();
      clearAnnouncer();
      state = resetStateForPageLifecycle(state, Date.now(), DEFAULT_INTENT);
      renderUI();
    });

    window.addEventListener('pageshow', (event: PageTransitionEvent) => {
      ensureWatchdog();
      if (event.persisted) {
        clearAnnouncer();
        state = resetStateForPageLifecycle(state, Date.now(), DEFAULT_INTENT);
        runRefresh({ resetWasmRetry: true });
      }
    });

    ensureWatchdog();
    runRefresh({ resetWasmRetry: true });
  }
}
