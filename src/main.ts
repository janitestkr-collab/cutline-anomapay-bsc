import {
  applyBscAndQuote,
  applyBuildSuccess,
  applyGenerationFailure,
  applyTimingTick,
  beginTargetDrag,
  commitTargetText,
  createInitialState,
  deriveDecisionView,
  editTargetText,
  endTargetDrag,
  formatUtcTime,
  resetTargetToSample,
  setTargetAtomic,
  startNewGeneration,
  undoTarget,
  type CutlineState,
} from './decision/state.ts';
import type { RouteId } from './read/registry.ts';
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
let lastRenderedVerdictKey = '';
let lastAnnouncement = '';
let tickIntervalId: number | null = null;

function ensureWorkers(): void {
  if (!networkWorker) {
    networkWorker = new Worker(new URL('./read/network.worker.ts', import.meta.url), {
      type: 'module',
      name: 'cutline-network',
    });
    networkWorker.addEventListener('message', handleNetworkMessage);
    networkWorker.addEventListener('error', () => {
      state = applyGenerationFailure(state, state.generation, 'network_error', 'Could not read BNB Chain');
      render();
    });
  }

  if (!armWorker) {
    armWorker = new Worker(new URL('./build/arm.worker.ts', import.meta.url), {
      type: 'module',
      name: 'cutline-arm',
    });
    armWorker.addEventListener('message', handleArmMessage);
    armWorker.addEventListener('error', () => {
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
}

function terminateWorkers(): void {
  if (networkWorker) {
    networkWorker.terminate();
    networkWorker = null;
  }
  if (armWorker) {
    armWorker.terminate();
    armWorker = null;
  }
}

function beginGeneration(route: RouteId = state.route): void {
  if (state.snapshot.retryAfterUntilMs && Date.now() < state.snapshot.retryAfterUntilMs) {
    render();
    return;
  }
  ensureWorkers();
  state = startNewGeneration(state, route);
  render();

  const channel = new MessageChannel();
  armWorker!.postMessage(
    {
      type: 'attach_channel',
      generation: state.generation,
    },
    [channel.port2],
  );
  networkWorker!.postMessage(
    {
      type: 'start',
      generation: state.generation,
      route: state.route,
      transportMode: TRANSPORT_MODE,
    },
    [channel.port1],
  );
}

function handleNetworkMessage(event: MessageEvent<NetworkWorkerOutMessage>): void {
  const msg = event.data;
  if (msg.type === 'history_ready') {
    if (msg.generation === state.generation) {
      state = { ...state, history: msg.history };
      if (state.traceOpen) {
        renderTrace();
      }
    }
    return;
  }

  if (msg.generation !== state.generation) {
    return;
  }

  if (msg.type === 'read_ready') {
    state = applyBscAndQuote(state, msg.generation, msg.bsc, msg.quote, Date.now(), performance.now());
    render();
    return;
  }

  if (msg.type === 'read_error') {
    const retryAfterUntilMs =
      msg.retryAfterSec !== undefined ? Date.now() + msg.retryAfterSec * 1000 : null;
    const phaseMap: Record<string, Exclude<CutlineState['phase'], 'reading_chain' | 'building_browser' | 'comparable'>> = {
      no_supported_quote: 'no_supported_quote',
      adapter_paused: 'adapter_paused',
      route_changed: 'route_changed',
      quote_expired: 'quote_expired',
      rate_limited: 'rate_limited',
    };
    const nextPhase = phaseMap[msg.code] ?? 'network_error';
    const headlineMap: Record<typeof nextPhase, string> = {
      no_supported_quote: `No supported ${state.route.toUpperCase()} quote`,
      adapter_paused: 'Adapter paused',
      route_changed: 'Route changed',
      quote_expired: 'Quote expired',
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
    state = applyBuildSuccess(state, msg.generation, msg.summary, Date.now(), performance.now());
    render();
    return;
  }

  if (msg.type === 'build_error') {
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
  if (!text || text === lastAnnouncement) return;
  lastAnnouncement = text;
  announcerEl.textContent = text;
}

const ruler = new RulerController(rulerMountEl, {
  onInputEdit(raw: string) {
    // Pure local RAM edit — 0 network, 0 worker calls
    state = applyTimingTick(state, Date.now(), performance.now());
    state = editTargetText(state, raw);
    render();
  },
  onInputCommit() {
    state = applyTimingTick(state, Date.now(), performance.now());
    state = commitTargetText(state);
    render();
    if (state.target.inputStatus === 'invalid') {
      ruler.focusInput();
    }
  },
  onDragStart() {
    state = applyTimingTick(state, Date.now(), performance.now());
    state = beginTargetDrag(state);
  },
  onDragMove(nextAtomic: bigint) {
    state = applyTimingTick(state, Date.now(), performance.now());
    const view = deriveDecisionView(state);
    state = setTargetAtomic(state, nextAtomic, {
      duringDrag: true,
      ...(view.scale ? { tickFracDigits: view.scale.tickFracDigits } : {}),
    });
    render();
  },
  onDragEnd() {
    state = endTargetDrag(state);
    render();
  },
  onStep(nextAtomic: bigint) {
    state = applyTimingTick(state, Date.now(), performance.now());
    const view = deriveDecisionView(state);
    state = setTargetAtomic(state, nextAtomic, {
      duringDrag: false,
      ...(view.scale ? { tickFracDigits: view.scale.tickFracDigits } : {}),
    });
    render();
  },
  onUndo() {
    state = undoTarget(state);
    render();
  },
  onReset() {
    state = resetTargetToSample(state);
    render();
  },
});

function renderTrace(): void {
  renderTracePanel(traceRegionEl, state, () => {
    state = { ...state, traceOpen: false };
    render();
    primaryCtaEl.focus();
  });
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
      terminateWorkers();
      beginGeneration(state.route);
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

  // Meta line
  if (quote) {
    metaLineEl.textContent = `${quote.pairLabel} · Bebop · ${formatUtcTime(quote.receivedAtSec)} · Expires ${formatUtcTime(quote.expirySec)}`;
  } else {
    metaLineEl.textContent = `10 USDT → ${buySymbol} · ${state.statusMessage}`;
  }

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
  if (state.target.inputStatus === 'invalid' && state.target.inputError) {
    targetErrorEl.textContent = state.target.inputError;
    targetErrorEl.hidden = false;
  } else {
    targetErrorEl.textContent = '';
    targetErrorEl.hidden = true;
  }

  // Ruler
  ruler.render({
    buySymbol,
    outputM: build?.outputM ?? null,
    targetAtomic: state.target.targetAtomic,
    inputText: state.target.inputText,
    isSampleTarget: state.target.isSampleTarget,
    inputInvalid: state.target.inputStatus === 'invalid',
    comparable: view.comparable,
    verdict: view.comparison?.verdict ?? null,
    scale: view.scale,
    interactive: state.phase === 'comparable',
  });

  // Single primary CTA (never competes with a second colored button)
  const needsRefresh =
    state.phase === 'refresh_required' ||
    state.phase === 'quote_expired' ||
    state.phase === 'check_device_time' ||
    state.phase === 'route_changed' ||
    state.phase === 'output_mismatch' ||
    state.phase === 'adapter_paused' ||
    state.phase === 'no_supported_quote' ||
    state.phase === 'network_error' ||
    state.phase === 'rate_limited';

  const rateLimitedActive =
    state.snapshot.retryAfterUntilMs !== null && Date.now() < state.snapshot.retryAfterUntilMs;

  if (needsRefresh) {
    primaryCtaEl.textContent = 'Refresh quote';
    primaryCtaEl.disabled = rateLimitedActive;
    primaryCtaEl.setAttribute('aria-expanded', 'false');
  } else {
    primaryCtaEl.textContent = state.traceOpen ? 'Hide trace' : 'Trace this preview';
    primaryCtaEl.disabled = state.phase === 'reading_chain';
    primaryCtaEl.setAttribute('aria-expanded', state.traceOpen ? 'true' : 'false');
  }

  renderSecondaryActions();

  // Trace disclosure
  stageEl.classList.toggle('trace-open', state.traceOpen);
  const wasHidden = traceRegionEl.hidden;
  traceRegionEl.hidden = !state.traceOpen;
  if (state.traceOpen) {
    renderTrace();
    if (wasHidden) {
      traceRegionEl.classList.remove('trace-reveal');
      void traceRegionEl.offsetWidth;
      traceRegionEl.classList.add('trace-reveal');
    }
  }
}

primaryCtaEl.addEventListener('click', () => {
  const needsRefresh =
    state.phase === 'refresh_required' ||
    state.phase === 'quote_expired' ||
    state.phase === 'check_device_time' ||
    state.phase === 'route_changed' ||
    state.phase === 'output_mismatch' ||
    state.phase === 'adapter_paused' ||
    state.phase === 'no_supported_quote' ||
    state.phase === 'network_error' ||
    state.phase === 'rate_limited';

  if (needsRefresh) {
    beginGeneration(state.route);
    return;
  }

  state = applyTimingTick(state, Date.now(), performance.now());
  state = { ...state, traceOpen: !state.traceOpen };
  render();
});

// Expiry watchdog (never announces countdown every second; only transitions phase on threshold)
tickIntervalId = window.setInterval(() => {
  const prevPhase = state.phase;
  state = applyTimingTick(state, Date.now(), performance.now());
  if (state.phase !== prevPhase) {
    render();
  }
}, 1000);

// Visibility return: keep target T, immediately re-verify expiry (§2.9, T31)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    const prevPhase = state.phase;
    state = applyTimingTick(state, Date.now(), performance.now());
    if (state.phase !== prevPhase) {
      render();
    }
  }
});

// Pagehide: wipe target memory & terminate workers (§2.9)
window.addEventListener('pagehide', () => {
  if (tickIntervalId !== null) {
    clearInterval(tickIntervalId);
    tickIntervalId = null;
  }
  state = createInitialState(state.route);
  terminateWorkers();
});

// Bfcache restore: start a brand-new generation (§2.9)
window.addEventListener('pageshow', (event: PageTransitionEvent) => {
  if (event.persisted) {
    beginGeneration('spyb');
  }
});

// Start initial live read & browser ARM build
beginGeneration('spyb');
