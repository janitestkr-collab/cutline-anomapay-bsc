import {
  applyBscAndQuote,
  applyBuildSuccess,
  applyGenerationFailure,
  applyHistoryResult,
  applyOfflineTransition,
  applyOnlineTransition,
  applyTimingTick,
  beginTargetDrag,
  commitTargetText,
  createInitialState,
  deriveDecisionView,
  editTargetText,
  endTargetDrag,
  formatMetaLine,
  getCommonMonoMs,
  resetStateForPageLifecycle,
  resetTargetToSample,
  setTargetAtomic,
  shouldSkipHistoryFetch,
  startNewGeneration,
  undoTarget,
  type CutlineState,
} from './decision/state.ts';
import type { RouteId } from './read/registry.ts';
import { GENERATION_TIMEOUT_MS } from './read/wire.ts';
import type { NetworkWorkerOutMessage } from './read/network.worker.ts';
import type { ArmWorkerOutMessage } from './build/arm.worker.ts';
import { RulerController } from './ui/ruler.ts';
import { renderTracePanel } from './ui/trace.ts';

const TRANSPORT_MODE: 'direct' | 'relay' =
  import.meta.env['VITE_CUTLINE_TRANSPORT'] === 'relay' ? 'relay' : 'direct';

const stageEl = document.getElementById('app') as HTMLElement;
const metaLineEl = document.getElementById('meta-line') as HTMLParagraphElement;
const verdictEl = document.getElementById('verdict-heading') as HTMLHeadingElement;
const deltaLineEl = document.getElementById('delta-line') as HTMLParagraphElement;
const rulerMountEl = document.getElementById('ruler-mount') as HTMLDivElement;
const targetErrorEl = document.getElementById('target-error') as HTMLParagraphElement;
const primaryCtaEl = document.getElementById('primary-cta') as HTMLButtonElement;
const secondaryActionsEl = document.getElementById('secondary-actions') as HTMLDivElement;
const traceRegionEl = document.getElementById('trace-region') as HTMLElement;
const announcerEl = document.getElementById('live-announcer') as HTMLDivElement;

let state: CutlineState = createInitialState('spyb');
let networkWorker: Worker | null = null;
let armWorker: Worker | null = null;
let liveReadDoneForGen = 0;
let historyDoneForGen = 0;

let lastRenderedVerdictKey = '';
let lastRenderedTraceKey = '';
let lastAnnouncement = '';
let isDraggingTarget = false;
let suppressAnnouncement = false;

let tickIntervalId: number | null = null;
let generationTimeoutId: number | null = null;
let retryUnlockTimeoutId: number | null = null;

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isRefreshPhase(phase: CutlineState['phase']): boolean {
  return (
    phase === 'refresh_required' ||
    phase === 'quote_expired' ||
    phase === 'offline' ||
    phase === 'check_device_time' ||
    phase === 'route_changed' ||
    phase === 'output_mismatch' ||
    phase === 'adapter_paused' ||
    phase === 'no_supported_quote' ||
    phase === 'network_error' ||
    phase === 'rate_limited'
  );
}

function clearGenerationTimeout(): void {
  if (generationTimeoutId !== null) {
    window.clearTimeout(generationTimeoutId);
    generationTimeoutId = null;
  }
}

function clearRetryUnlockTimeout(): void {
  if (retryUnlockTimeoutId !== null) {
    window.clearTimeout(retryUnlockTimeoutId);
    retryUnlockTimeoutId = null;
  }
}

function scheduleRetryUnlock(retryAfterUntilMs: number | null): void {
  clearRetryUnlockTimeout();
  if (retryAfterUntilMs === null) return;
  const delayMs = Math.max(0, retryAfterUntilMs - Date.now()) + 25;
  retryUnlockTimeoutId = window.setTimeout(() => {
    retryUnlockTimeoutId = null;
    const prevRetry = state.snapshot.retryAfterUntilMs;
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    if (prevRetry !== state.snapshot.retryAfterUntilMs) {
      updatePrimaryCtaState();
    }
  }, delayMs);
}

function ensureWatchdog(): void {
  if (tickIntervalId !== null) return;
  // Expiry & cooldown watchdog (never announces countdown every second; only updates on threshold)
  tickIntervalId = window.setInterval(() => {
    if (isNavigatorOffline()) {
      const next = applyOfflineTransition(state);
      if (next !== state) {
        clearGenerationTimeout();
        terminateWorkers();
        state = next;
        render();
      }
      return;
    }
    const prevPhase = state.phase;
    const prevStatus = state.statusMessage;
    const prevExpiryReason = state.expiryReason;
    const prevRetry = state.snapshot.retryAfterUntilMs;
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    if (
      state.phase !== prevPhase ||
      state.statusMessage !== prevStatus ||
      state.expiryReason !== prevExpiryReason
    ) {
      render();
    } else if (prevRetry !== state.snapshot.retryAfterUntilMs) {
      updatePrimaryCtaState();
    }
  }, 1000);
}

function stopWatchdog(): void {
  if (tickIntervalId !== null) {
    window.clearInterval(tickIntervalId);
    tickIntervalId = null;
  }
}

function terminateArmWorker(): void {
  if (armWorker) {
    armWorker.terminate();
    armWorker = null;
  }
}

function terminateNetworkWorker(): void {
  if (networkWorker) {
    networkWorker.terminate();
    networkWorker = null;
  }
}

function terminateWorkers(): void {
  terminateNetworkWorker();
  terminateArmWorker();
}

function maybeTerminateCompletedNetworkWorker(generation: number): void {
  if (liveReadDoneForGen === generation && historyDoneForGen === generation) {
    terminateNetworkWorker();
  }
}

function spawnGenerationWorkers(): void {
  terminateWorkers();

  networkWorker = new Worker(new URL('./read/network.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-network',
  });
  networkWorker.addEventListener('message', handleNetworkMessage);
  networkWorker.addEventListener('error', () => {
    clearGenerationTimeout();
    terminateWorkers();
    state = applyGenerationFailure(state, state.generation, 'network_error', 'Could not read BNB Chain');
    render();
  });

  armWorker = new Worker(new URL('./build/arm.worker.ts', import.meta.url), {
    type: 'module',
    name: 'cutline-arm',
  });
  armWorker.addEventListener('message', handleArmMessage);
  armWorker.addEventListener('error', () => {
    clearGenerationTimeout();
    terminateArmWorker();
    state = applyGenerationFailure(
      state,
      state.generation,
      'local_build_unavailable',
      'Local build unavailable',
    );
    render();
  });
  armWorker.postMessage({ type: 'warmup' });
}

function beginGeneration(
  route: RouteId = state.route,
  options?: { readonly resetWasmRetry?: boolean },
): void {
  ensureWatchdog();

  if (isNavigatorOffline()) {
    clearGenerationTimeout();
    terminateWorkers();
    state = applyOfflineTransition(state);
    render();
    return;
  }

  const nowMs = Date.now();
  state = applyTimingTick(state, nowMs, getCommonMonoMs());
  if (state.snapshot.retryAfterUntilMs && nowMs < state.snapshot.retryAfterUntilMs) {
    scheduleRetryUnlock(state.snapshot.retryAfterUntilMs);
    render();
    return;
  }

  // If focus was inside an open trace region, return focus cleanly before collapsing trace (P2-2)
  const focusWasInTrace =
    document.activeElement instanceof Node && traceRegionEl.contains(document.activeElement);

  clearGenerationTimeout();
  state = startNewGeneration(state, route, { ...options, wallNowMs: nowMs });
  const skipHistory = shouldSkipHistoryFetch(state, nowMs);
  lastRenderedTraceKey = '';
  liveReadDoneForGen = 0;
  historyDoneForGen = skipHistory ? state.generation : 0;

  spawnGenerationWorkers();
  render();

  if (focusWasInTrace) {
    primaryCtaEl.focus();
  }

  const activeGen = state.generation;
  generationTimeoutId = window.setTimeout(() => {
    generationTimeoutId = null;
    if (state.generation !== activeGen) return;
    if (state.phase !== 'reading_chain' && state.phase !== 'building_browser') return;
    terminateWorkers();
    const timedOutInBuild = state.phase === 'building_browser';
    state = applyGenerationFailure(
      state,
      activeGen,
      timedOutInBuild ? 'local_build_unavailable' : 'network_error',
      timedOutInBuild ? 'Local build timed out' : 'Could not read BNB Chain',
    );
    render();
  }, GENERATION_TIMEOUT_MS);

  const channel = new MessageChannel();
  armWorker!.postMessage(
    {
      type: 'attach_channel',
      generation: activeGen,
    },
    [channel.port2],
  );
  networkWorker!.postMessage(
    {
      type: 'start',
      generation: activeGen,
      route: state.route,
      transportMode: TRANSPORT_MODE,
      skipHistory,
    },
    [channel.port1],
  );
}

function handleNetworkMessage(event: MessageEvent<NetworkWorkerOutMessage>): void {
  const msg = event.data;
  if (msg.type === 'history_ready') {
    if (msg.generation === state.generation) {
      historyDoneForGen = msg.generation;
      state = applyHistoryResult(state, msg.generation, msg.history, Date.now());
      if (state.traceOpen) {
        renderTraceIfChanged();
      }
      maybeTerminateCompletedNetworkWorker(msg.generation);
    }
    return;
  }

  if (msg.generation !== state.generation) {
    return;
  }

  if (msg.type === 'read_ready') {
    liveReadDoneForGen = msg.generation;
    state = applyBscAndQuote(state, msg.generation, msg.bsc, msg.quote, Date.now(), getCommonMonoMs());
    if (state.phase !== 'reading_chain' && state.phase !== 'building_browser') {
      clearGenerationTimeout();
      terminateArmWorker();
    }
    maybeTerminateCompletedNetworkWorker(msg.generation);
    render();
    return;
  }

  if (msg.type === 'read_error') {
    liveReadDoneForGen = msg.generation;
    clearGenerationTimeout();
    terminateArmWorker();
    const retryAfterUntilMs =
      msg.retryAfterSec !== undefined ? Date.now() + msg.retryAfterSec * 1000 : null;
    const phaseMap: Record<string, Exclude<CutlineState['phase'], 'reading_chain' | 'building_browser' | 'comparable'>> = {
      no_supported_quote: 'no_supported_quote',
      adapter_paused: 'adapter_paused',
      route_changed: 'route_changed',
      quote_expired: 'quote_expired',
      rate_limited: 'rate_limited',
      timeout: 'network_error',
    };
    const nextPhase = phaseMap[msg.code] ?? 'network_error';
    const headlineMap: Record<typeof nextPhase, string> = {
      no_supported_quote: `No supported ${state.route.toUpperCase()} quote`,
      adapter_paused: 'Adapter paused',
      route_changed: 'Route changed',
      quote_expired: 'Quote expired',
      offline: 'Offline — reconnect to refresh',
      rate_limited: 'Rate limited — try again shortly',
      network_error: 'Could not read BNB Chain',
      refresh_required: 'Refresh quote',
      check_device_time: 'Check device time',
      output_mismatch: 'Output mismatch',
      local_build_unavailable: 'Local build unavailable',
    };
    state = applyGenerationFailure(state, msg.generation, nextPhase, headlineMap[nextPhase], {
      ...(msg.bsc ? { bsc: msg.bsc } : {}),
      retryAfterUntilMs,
    });
    if (retryAfterUntilMs !== null) {
      scheduleRetryUnlock(retryAfterUntilMs);
    }
    maybeTerminateCompletedNetworkWorker(msg.generation);
    render();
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

  if (msg.type === 'build_ok') {
    // Terminate ARM worker immediately after receiving verified summary so ephemeral keys/witness are dropped (§2.5 step 7)
    terminateArmWorker();
    state = applyBuildSuccess(state, msg.generation, msg.summary, Date.now(), getCommonMonoMs());
    if (state.phase !== 'reading_chain' && state.phase !== 'building_browser') {
      clearGenerationTimeout();
    }
    render();
    return;
  }

  if (msg.type === 'build_error') {
    clearGenerationTimeout();
    terminateArmWorker();
    const isOutputMismatch = msg.code === 'output_mismatch';
    state = applyGenerationFailure(
      state,
      msg.generation,
      isOutputMismatch ? 'output_mismatch' : 'local_build_unavailable',
      isOutputMismatch ? 'Output mismatch' : 'Local build unavailable',
    );
    render();
  }
}

function announcePolitely(text: string): void {
  if (suppressAnnouncement || isDraggingTarget) return;
  if (!text || text === lastAnnouncement) return;
  lastAnnouncement = text;
  announcerEl.textContent = text;
}

const ruler = new RulerController(rulerMountEl, {
  onInputEdit(raw: string) {
    // Pure local RAM edit — 0 network, 0 worker calls
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    state = editTargetText(state, raw);
    suppressAnnouncement = true;
    try {
      render();
    } finally {
      suppressAnnouncement = false;
    }
  },
  onInputCommit() {
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    state = commitTargetText(state);
    render();
    if (state.target.inputStatus === 'invalid') {
      ruler.focusInput();
    }
  },
  onDragStart() {
    isDraggingTarget = true;
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    state = beginTargetDrag(state);
  },
  onDragMove(nextAtomic: bigint) {
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    const view = deriveDecisionView(state);
    state = setTargetAtomic(state, nextAtomic, {
      duringDrag: true,
      ...(view.scale ? { tickFracDigits: view.scale.tickFracDigits } : {}),
    });
    render();
  },
  onDragEnd() {
    isDraggingTarget = false;
    state = endTargetDrag(state);
    render();
  },
  onStep(nextAtomic: bigint) {
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    const view = deriveDecisionView(state);
    state = setTargetAtomic(state, nextAtomic, {
      duringDrag: false,
      ...(view.scale ? { tickFracDigits: view.scale.tickFracDigits } : {}),
    });
    render();
  },
  onUndo() {
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    state = undoTarget(state);
    render();
  },
  onReset() {
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    state = resetTargetToSample(state);
    render();
  },
});

function computeTraceRenderKey(st: CutlineState): string {
  const q = st.snapshot.quote;
  const b = st.snapshot.build;
  const bsc = st.snapshot.bsc;
  const h = st.history;
  return [
    st.generation,
    st.phase,
    st.statusMessage,
    q ? `${q.route}:${q.receivedAtSec}:${q.expirySec}:${q.minBuyAmount.toString()}` : 'no-q',
    b ? `${b.outputM.toString()}:${b.checksPassed}` : 'no-b',
    bsc ? `${bsc.blockNumber}:${bsc.observedAtSec}:${bsc.paused}` : 'no-bsc',
    h
      ? `${h.status}:${h.observedAtSec}:${h.galileoMatched}:${h.reason ?? ''}:${st.historyRetryAfterUntilMs ?? ''}`
      : `no-h:${st.historyRetryAfterUntilMs ?? ''}`,
  ].join('|');
}

function renderTraceIfChanged(): void {
  const nextKey = computeTraceRenderKey(state);
  if (nextKey === lastRenderedTraceKey) {
    return;
  }
  lastRenderedTraceKey = nextKey;
  renderTracePanel(traceRegionEl, state, () => {
    state = { ...state, traceOpen: false };
    render();
    primaryCtaEl.focus();
  });
}

function updatePrimaryCtaState(): void {
  const needsRefresh = isRefreshPhase(state.phase);
  const rateLimitedActive =
    state.snapshot.retryAfterUntilMs !== null && Date.now() < state.snapshot.retryAfterUntilMs;
  const offlineLocked = state.phase === 'offline' && isNavigatorOffline();

  if (needsRefresh) {
    primaryCtaEl.textContent = 'Refresh quote';
    primaryCtaEl.disabled = rateLimitedActive || offlineLocked;
    primaryCtaEl.setAttribute('aria-expanded', 'false');
  } else {
    primaryCtaEl.textContent = state.traceOpen ? 'Hide trace' : 'Trace this preview';
    primaryCtaEl.disabled = state.phase === 'reading_chain';
    primaryCtaEl.setAttribute('aria-expanded', state.traceOpen ? 'true' : 'false');
  }
}

function renderSecondaryActions(): void {
  secondaryActionsEl.textContent = '';
  const buttons: HTMLButtonElement[] = [];

  if (state.phase === 'no_supported_quote' && state.route === 'spyb') {
    const wbnbBtn = document.createElement('button');
    wbnbBtn.type = 'button';
    wbnbBtn.className = 'text-action-btn';
    wbnbBtn.textContent = 'Try WBNB';
    wbnbBtn.addEventListener('click', () => beginGeneration('wbnb'));
    buttons.push(wbnbBtn);
  }

  if (state.route === 'wbnb') {
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'text-action-btn';
    backBtn.textContent = 'Back to SPYB';
    backBtn.addEventListener('click', () => beginGeneration('spyb'));
    buttons.push(backBtn);
  }

  if (state.phase === 'local_build_unavailable' && !state.wasmRetryUsed) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'text-action-btn';
    retryBtn.textContent = 'Retry local build once';
    retryBtn.addEventListener('click', () => {
      state = { ...state, wasmRetryUsed: true };
      beginGeneration(state.route, { resetWasmRetry: false });
    });
    buttons.push(retryBtn);
  }

  if (state.phase === 'comparable') {
    const refreshLink = document.createElement('button');
    refreshLink.type = 'button';
    refreshLink.className = 'text-action-btn';
    refreshLink.textContent = 'Refresh quote';
    refreshLink.addEventListener('click', () => beginGeneration(state.route));
    buttons.push(refreshLink);
  }

  if (buttons.length > 0) {
    secondaryActionsEl.append(...buttons);
    secondaryActionsEl.hidden = false;
  } else {
    secondaryActionsEl.hidden = true;
  }
}

function render(): void {
  const view = deriveDecisionView(state);
  const { quote, build } = state.snapshot;
  const buySymbol = state.route === 'spyb' ? 'SPYB' : 'WBNB';

  // Meta line (P2-1: show Expired ONLY when quote remaining time is actually <= 0)
  metaLineEl.textContent = formatMetaLine(state, Date.now(), getCommonMonoMs());

  // Verdict & delta
  if (view.comparable && view.comparison) {
    const cmp = view.comparison;
    verdictEl.dataset['state'] = 'comparable';
    if (verdictEl.textContent !== cmp.headline) {
      verdictEl.textContent = cmp.headline;
      if (lastRenderedVerdictKey !== cmp.verdict) {
        verdictEl.classList.remove('verdict-fade');
        void verdictEl.offsetWidth;
        verdictEl.classList.add('verdict-fade');
        lastRenderedVerdictKey = cmp.verdict;
      }
    }

    deltaLineEl.dataset['verdict'] = cmp.verdict;
    if (cmp.verdict === 'below') {
      deltaLineEl.textContent = `${cmp.exactDeltaText} ${buySymbol} short`;
    } else if (cmp.verdict === 'above') {
      deltaLineEl.textContent = `${cmp.exactDeltaText} ${buySymbol} to spare`;
    } else {
      deltaLineEl.textContent = `0 ${buySymbol} difference`;
    }

    announcePolitely(`${cmp.headline}. ${deltaLineEl.textContent}.`);
  } else if (state.phase === 'comparable' && state.target.inputStatus === 'editing') {
    verdictEl.dataset['state'] = 'inactive';
    verdictEl.textContent = 'Enter target';
    deltaLineEl.dataset['verdict'] = 'none';
    deltaLineEl.textContent = '\u00a0';
    lastRenderedVerdictKey = '';
  } else if (state.phase === 'comparable' && state.target.inputStatus === 'invalid') {
    verdictEl.dataset['state'] = 'inactive';
    verdictEl.textContent = 'Invalid target';
    deltaLineEl.dataset['verdict'] = 'none';
    deltaLineEl.textContent = '\u00a0';
    lastRenderedVerdictKey = '';
  } else {
    verdictEl.dataset['state'] =
      state.phase === 'reading_chain' || state.phase === 'building_browser' ? 'loading' : 'inactive';
    verdictEl.textContent = state.statusMessage;
    deltaLineEl.dataset['verdict'] = 'none';
    if (state.phase === 'local_build_unavailable' && quote) {
      deltaLineEl.textContent = 'Quote only — local ARM build required for comparison';
    } else {
      deltaLineEl.textContent = '\u00a0';
    }
    lastRenderedVerdictKey = '';
    if (state.phase !== 'reading_chain' && state.phase !== 'building_browser') {
      announcePolitely(state.statusMessage);
    }
  }

  // Validation error line
  if (state.phase === 'comparable' && state.target.inputStatus === 'invalid' && state.target.inputError) {
    targetErrorEl.textContent = state.target.inputError;
    targetErrorEl.hidden = false;
  } else {
    targetErrorEl.textContent = '';
    targetErrorEl.hidden = true;
  }

  // Ruler: hide active output M whenever phase is no longer comparable (no stale "Would wrap" after expiry/offline, P2-2)
  const activeOutputM = state.phase === 'comparable' ? (build?.outputM ?? null) : null;
  ruler.render({
    buySymbol,
    outputM: activeOutputM,
    targetAtomic: state.target.targetAtomic,
    inputText: state.target.inputText,
    isSampleTarget: state.target.isSampleTarget,
    inputInvalid: state.phase === 'comparable' && state.target.inputStatus === 'invalid',
    comparable: view.comparable,
    verdict: view.comparison?.verdict ?? null,
    scale: state.phase === 'comparable' ? view.scale : null,
    interactive: state.phase === 'comparable',
  });

  updatePrimaryCtaState();
  renderSecondaryActions();

  // Trace disclosure (do NOT rebuild open trace DOM during target edits/drags, P2-2)
  stageEl.classList.toggle('trace-open', state.traceOpen);
  const wasHidden = traceRegionEl.hidden;
  traceRegionEl.hidden = !state.traceOpen;
  if (state.traceOpen) {
    renderTraceIfChanged();
    if (wasHidden) {
      traceRegionEl.classList.remove('trace-reveal');
      void traceRegionEl.offsetWidth;
      traceRegionEl.classList.add('trace-reveal');
    }
  }
}

primaryCtaEl.addEventListener('click', () => {
  if (isRefreshPhase(state.phase)) {
    beginGeneration(state.route);
    return;
  }

  state = applyTimingTick(state, Date.now(), getCommonMonoMs());
  state = { ...state, traceOpen: !state.traceOpen };
  render();
});

// Visibility return: keep target T, immediately re-verify expiry & connectivity (§2.9, T31)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    ensureWatchdog();
    if (isNavigatorOffline()) {
      clearGenerationTimeout();
      terminateWorkers();
      state = applyOfflineTransition(state);
      render();
      return;
    }
    const prevPhase = state.phase;
    const prevStatus = state.statusMessage;
    const prevExpiryReason = state.expiryReason;
    const prevRetry = state.snapshot.retryAfterUntilMs;
    state = applyTimingTick(state, Date.now(), getCommonMonoMs());
    if (
      state.phase !== prevPhase ||
      state.statusMessage !== prevStatus ||
      state.expiryReason !== prevExpiryReason
    ) {
      render();
    } else if (prevRetry !== state.snapshot.retryAfterUntilMs) {
      updatePrimaryCtaState();
    }
  }
});

// Offline / Online lifecycle: immediately drop active verdict offline, require fresh fetch after reconnect (P0-2, L8)
window.addEventListener('offline', () => {
  clearGenerationTimeout();
  terminateWorkers();
  state = applyOfflineTransition(state);
  render();
});

window.addEventListener('online', () => {
  ensureWatchdog();
  state = applyOnlineTransition(state);
  render();
});

// Pagehide: wipe target memory, DOM, announcer, trace, timers & terminate workers (§2.9, P0-2)
// Preserve unexpired 429 cooldown timestamps in document RAM only (R3 P1-1)
window.addEventListener('pagehide', () => {
  stopWatchdog();
  clearGenerationTimeout();
  clearRetryUnlockTimeout();
  terminateWorkers();
  liveReadDoneForGen = 0;
  historyDoneForGen = 0;
  isDraggingTarget = false;
  lastRenderedVerdictKey = '';
  lastRenderedTraceKey = '';
  lastAnnouncement = '';
  announcerEl.textContent = '';
  traceRegionEl.textContent = '';
  traceRegionEl.hidden = true;
  state = resetStateForPageLifecycle(state, Date.now(), 'spyb');
  ruler.resetDom();
  suppressAnnouncement = true;
  try {
    render();
  } finally {
    suppressAnnouncement = false;
  }
});

// Bfcache restore: restart watchdog/unlock timer and start a brand-new generation unless primary 429 cooldown is active (§2.9, P0-2, R3 P1-1)
window.addEventListener('pageshow', (event: PageTransitionEvent) => {
  ensureWatchdog();
  if (event.persisted) {
    state = resetStateForPageLifecycle(state, Date.now(), 'spyb');
    beginGeneration('spyb', { resetWasmRetry: true });
  }
});

// Start watchdog and initial live read + browser ARM build
ensureWatchdog();
beginGeneration('spyb', { resetWasmRetry: true });
