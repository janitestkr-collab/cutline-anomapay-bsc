import {
  compareTarget,
  computeRulerScale,
  formatUnitsExact,
  formatUnitsPadded,
  parseTargetInput,
  type RulerScale,
  type TargetComparison,
} from './units.ts';
import type { RouteId } from '../read/registry.ts';
import type { HistoricalExampleRecord } from '../read/history.ts';

export type AppPhase =
  | 'reading_chain'
  | 'building_browser'
  | 'comparable'
  | 'refresh_required'
  | 'quote_expired'
  | 'offline'
  | 'no_supported_quote'
  | 'adapter_paused'
  | 'check_device_time'
  | 'route_changed'
  | 'output_mismatch'
  | 'local_build_unavailable'
  | 'rate_limited'
  | 'network_error';

/**
 * Ephemeral per-generation binding linking network.worker quote verification
 * and arm.worker local WASM build (§2.2 step 2). Never rendered in UI.
 */
export interface QuoteBuildBinding {
  readonly generation: number;
  readonly chainId: 56;
  readonly route: RouteId;
  readonly sellAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly expirySec: number;
  readonly bindingToken: string;
}

export interface PublicQuoteSummary {
  readonly route: RouteId;
  readonly pairLabel: string;
  readonly sellSymbol: 'USDT';
  readonly buySymbol: 'SPYB' | 'WBNB';
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly provider: 'bebop';
  readonly receivedAtSec: number;
  readonly expirySec: number;
  readonly receivedWallMs: number;
  readonly receivedMonoMs: number;
  readonly transportMode: 'direct' | 'relay';
  readonly hooksCount: number;
  readonly binding: QuoteBuildBinding;
  readonly fyndReference: {
    readonly buyAmount: bigint;
    readonly minBuyAmount: bigint;
  } | null;
}

export interface PublicBscSummary {
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly blockTimestampSec: number;
  readonly commitmentCount: bigint;
  readonly latestCommitmentTreeRoot: string;
  readonly paused: boolean;
  readonly codeSizes: {
    readonly protocolAdapter: number;
    readonly forwarder: number;
    readonly genericCallForwarder: number;
  };
  readonly observedAtSec: number;
  readonly observedWallMs: number;
  readonly observedMonoMs: number;
}

export interface PublicBuildSummary {
  readonly outputM: bigint;
  readonly consumedCount: number;
  readonly createdCount: number;
  readonly ownedPersistentBCount: number;
  readonly callCount: number;
  readonly checksPassed: boolean;
  readonly binding: QuoteBuildBinding;
  readonly feesExcluded: true;
  readonly sampleOnly: true;
  readonly noOrderSent: true;
  readonly steps: readonly [
    { readonly id: 'CU1'; readonly title: 'Unwrap'; readonly detail: string },
    { readonly id: 'CU2'; readonly title: 'Public trade'; readonly detail: string },
    { readonly id: 'CU3'; readonly title: 'Wrap'; readonly detail: string },
  ];
}

export interface GenerationSnapshot {
  readonly generation: number;
  readonly route: RouteId;
  readonly quote: PublicQuoteSummary | null;
  readonly bsc: PublicBscSummary | null;
  readonly build: PublicBuildSummary | null;
  readonly retryAfterUntilMs: number | null;
}

export interface TargetMemoryState {
  readonly route: RouteId;
  readonly targetAtomic: bigint | null;
  readonly previousValidTarget: bigint | null;
  readonly isSampleTarget: boolean;
  readonly inputText: string;
  readonly inputStatus: 'sample' | 'valid' | 'editing' | 'invalid';
  readonly inputError: string | null;
  readonly dragAnchorTarget: bigint | null;
}

export interface CutlineState {
  readonly generation: number;
  readonly route: RouteId;
  readonly phase: AppPhase;
  readonly statusMessage: string;
  readonly snapshot: GenerationSnapshot;
  readonly target: TargetMemoryState;
  readonly history: HistoricalExampleRecord | null;
  readonly traceOpen: boolean;
  readonly wasmRetryUsed: boolean;
}

export const CLOCK_DRIFT_LIMIT_SEC = 15;
export const BLOCK_STALENESS_LIMIT_MS = 60_000;
export const INITIAL_DISPLAY_MIN_REMAINING_MS = 15_000;
export const MAX_INITIAL_REMAINING_MS = 120_000;
export const REFRESH_THRESHOLD_MS = 5_000;

/**
 * Common monotonic clock across Window and DedicatedWorker contexts
 * (timeOrigin + performance.now()) so worker timestamps are never subtracted
 * against an unaligned document performance.now() origin.
 */
export function getCommonMonoMs(): number {
  return performance.timeOrigin + performance.now();
}

export function createInitialState(route: RouteId = 'spyb'): CutlineState {
  return {
    generation: 0,
    route,
    phase: 'reading_chain',
    statusMessage: 'Reading BNB Chain',
    snapshot: {
      generation: 0,
      route,
      quote: null,
      bsc: null,
      build: null,
      retryAfterUntilMs: null,
    },
    target: {
      route,
      targetAtomic: null,
      previousValidTarget: null,
      isSampleTarget: true,
      inputText: '',
      inputStatus: 'sample',
      inputError: null,
      dragAnchorTarget: null,
    },
    history: null,
    traceOpen: false,
    wasmRetryUsed: false,
  };
}

export function startNewGeneration(
  state: CutlineState,
  nextRoute: RouteId = state.route,
  options?: { readonly resetWasmRetry?: boolean },
): CutlineState {
  const nextGen = state.generation + 1;
  const routeChanged = nextRoute !== state.route;

  // Preserve direct user target T on same pair; clear completely when switching pairs (T06, T57)
  const nextTarget: TargetMemoryState = routeChanged
    ? {
        route: nextRoute,
        targetAtomic: null,
        previousValidTarget: null,
        isSampleTarget: true,
        inputText: '',
        inputStatus: 'sample',
        inputError: null,
        dragAnchorTarget: null,
      }
    : {
        ...state.target,
        dragAnchorTarget: null,
      };

  return {
    ...state,
    generation: nextGen,
    route: nextRoute,
    phase: 'reading_chain',
    statusMessage: 'Reading BNB Chain',
    snapshot: {
      generation: nextGen,
      route: nextRoute,
      quote: null,
      bsc: null,
      build: null,
      retryAfterUntilMs: state.snapshot.retryAfterUntilMs,
    },
    target: nextTarget,
    history: null,
    traceOpen: false,
    wasmRetryUsed: options?.resetWasmRetry ? false : state.wasmRetryUsed,
  };
}

export function evaluateClockAndExpiry(
  snapshot: GenerationSnapshot,
  wallNowMs: number,
  monoNowMs: number,
  options?: { readonly initialDisplay?: boolean },
):
  | { readonly status: 'ok'; readonly remainingMs: number }
  | { readonly status: 'check_device_time' }
  | { readonly status: 'refresh_required'; readonly remainingMs: number }
  | { readonly status: 'quote_expired'; readonly remainingMs: 0 } {
  if (snapshot.bsc) {
    const blockObservedWallSec = Math.floor(snapshot.bsc.observedWallMs / 1000);
    if (Math.abs(snapshot.bsc.blockTimestampSec - blockObservedWallSec) > CLOCK_DRIFT_LIMIT_SEC) {
      return { status: 'check_device_time' };
    }
    const bscWallElapsed = wallNowMs - snapshot.bsc.observedWallMs;
    const bscMonoElapsed = monoNowMs - snapshot.bsc.observedMonoMs;
    const bscElapsedMs = Math.max(0, bscWallElapsed, bscMonoElapsed);
    if (bscElapsedMs > BLOCK_STALENESS_LIMIT_MS) {
      return { status: 'quote_expired', remainingMs: 0 };
    }
  }

  if (!snapshot.quote) {
    return { status: 'ok', remainingMs: 0 };
  }

  // Use the MORE conservative of wall-clock and monotonic elapsed time so backward clock jumps never extend expiry (T31)
  const wallElapsed = wallNowMs - snapshot.quote.receivedWallMs;
  const monoElapsed = monoNowMs - snapshot.quote.receivedMonoMs;
  const conservativeElapsedMs = Math.max(0, wallElapsed, monoElapsed);

  const initialRemainingMs = snapshot.quote.expirySec * 1000 - snapshot.quote.receivedWallMs;
  const effectiveRemainingMs = initialRemainingMs - conservativeElapsedMs;

  if (effectiveRemainingMs <= 0) {
    return { status: 'quote_expired', remainingMs: 0 };
  }
  if (options?.initialDisplay) {
    if (initialRemainingMs > MAX_INITIAL_REMAINING_MS) {
      return { status: 'quote_expired', remainingMs: 0 };
    }
    if (effectiveRemainingMs < INITIAL_DISPLAY_MIN_REMAINING_MS) {
      return { status: 'refresh_required', remainingMs: effectiveRemainingMs };
    }
    return { status: 'ok', remainingMs: effectiveRemainingMs };
  }
  if (effectiveRemainingMs <= REFRESH_THRESHOLD_MS) {
    return { status: 'refresh_required', remainingMs: effectiveRemainingMs };
  }
  return { status: 'ok', remainingMs: effectiveRemainingMs };
}

function bindingsMatch(
  quote: PublicQuoteSummary,
  build: PublicBuildSummary,
  generation: number,
  route: RouteId,
): boolean {
  const qb = quote.binding;
  const bb = build.binding;
  return (
    qb.generation === generation &&
    bb.generation === generation &&
    qb.chainId === 56 &&
    bb.chainId === 56 &&
    quote.route === route &&
    qb.route === route &&
    bb.route === route &&
    qb.sellAmount === quote.sellAmount &&
    bb.sellAmount === quote.sellAmount &&
    qb.minBuyAmount === quote.minBuyAmount &&
    bb.minBuyAmount === quote.minBuyAmount &&
    qb.expirySec === quote.expirySec &&
    bb.expirySec === quote.expirySec &&
    qb.bindingToken.length > 0 &&
    qb.bindingToken === bb.bindingToken
  );
}

function tryFinalizeGeneration(
  state: CutlineState,
  nextSnapshot: GenerationSnapshot,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  const { bsc, quote, build } = nextSnapshot;
  if (!bsc || !quote || !build) {
    return {
      ...state,
      snapshot: nextSnapshot,
    };
  }
  if (bsc.paused) {
    return {
      ...state,
      phase: 'adapter_paused',
      statusMessage: 'Adapter paused',
      snapshot: { ...nextSnapshot, build: null },
    };
  }
  if (
    !build.checksPassed ||
    build.outputM !== quote.minBuyAmount ||
    !bindingsMatch(quote, build, state.generation, state.route)
  ) {
    return {
      ...state,
      phase: 'output_mismatch',
      statusMessage: 'Output mismatch',
      snapshot: { ...nextSnapshot, build: null },
    };
  }

  // Enforce 15-second initial display policy (as well as 120s cap & H 60s staleness, §2.9)
  const timing = evaluateClockAndExpiry(nextSnapshot, wallNowMs, monoNowMs, { initialDisplay: true });
  if (timing.status === 'check_device_time') {
    return {
      ...state,
      phase: 'check_device_time',
      statusMessage: 'Check device time',
      snapshot: nextSnapshot,
    };
  }
  if (timing.status === 'quote_expired') {
    return {
      ...state,
      phase: 'quote_expired',
      statusMessage: 'Quote expired',
      snapshot: nextSnapshot,
    };
  }
  if (timing.status === 'refresh_required') {
    return {
      ...state,
      phase: 'refresh_required',
      statusMessage: 'Refresh quote',
      snapshot: nextSnapshot,
    };
  }

  const scale = computeRulerScale(build.outputM);
  let nextTarget = state.target;

  // Populate initial sample target T = C + Q only when empty or still on sample target
  if (state.target.targetAtomic === null || state.target.isSampleTarget) {
    const sample = scale.defaultSampleTarget;
    nextTarget = {
      route: state.route,
      targetAtomic: sample,
      previousValidTarget: sample,
      isSampleTarget: true,
      inputText: formatUnitsPadded(sample, 18, scale.tickFracDigits),
      inputStatus: 'sample',
      inputError: null,
      dragAnchorTarget: null,
    };
  }

  return {
    ...state,
    phase: 'comparable',
    statusMessage: '',
    snapshot: nextSnapshot,
    target: nextTarget,
    wasmRetryUsed: false,
  };
}

export function applyBscAndQuote(
  state: CutlineState,
  generation: number,
  bsc: PublicBscSummary,
  quote: PublicQuoteSummary,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  if (generation !== state.generation) {
    return state;
  }
  if (state.phase !== 'reading_chain' && state.phase !== 'building_browser') {
    return state;
  }
  if (quote.route !== state.route || quote.binding.generation !== generation || quote.binding.route !== state.route) {
    return {
      ...state,
      phase: 'output_mismatch',
      statusMessage: 'Output mismatch',
      snapshot: { ...state.snapshot, bsc, quote: null, build: null },
    };
  }

  const nextSnapshot: GenerationSnapshot = {
    ...state.snapshot,
    bsc,
    quote,
  };

  if (bsc.paused) {
    return {
      ...state,
      phase: 'adapter_paused',
      statusMessage: 'Adapter paused',
      snapshot: { ...nextSnapshot, build: null },
    };
  }

  // If build_ok arrived before read_ready within the same generation, finalize now (order-independent)
  if (nextSnapshot.build) {
    return tryFinalizeGeneration(state, nextSnapshot, wallNowMs, monoNowMs);
  }

  const timing = evaluateClockAndExpiry(nextSnapshot, wallNowMs, monoNowMs, { initialDisplay: true });
  if (timing.status === 'check_device_time') {
    return {
      ...state,
      phase: 'check_device_time',
      statusMessage: 'Check device time',
      snapshot: nextSnapshot,
    };
  }
  if (timing.status === 'quote_expired') {
    return {
      ...state,
      phase: 'quote_expired',
      statusMessage: 'Quote expired',
      snapshot: nextSnapshot,
    };
  }
  if (timing.status === 'refresh_required') {
    return {
      ...state,
      phase: 'refresh_required',
      statusMessage: 'Refresh quote',
      snapshot: nextSnapshot,
    };
  }

  return {
    ...state,
    phase: 'building_browser',
    statusMessage: 'Building in this browser',
    snapshot: nextSnapshot,
  };
}

export function applyBuildSuccess(
  state: CutlineState,
  generation: number,
  build: PublicBuildSummary,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  if (generation !== state.generation) {
    return state;
  }
  if (state.phase !== 'reading_chain' && state.phase !== 'building_browser') {
    return state;
  }

  const nextSnapshot: GenerationSnapshot = {
    ...state.snapshot,
    build,
  };

  // Buffer build if read_ready hasn't arrived yet in the same generation
  if (!nextSnapshot.quote || !nextSnapshot.bsc) {
    return {
      ...state,
      snapshot: nextSnapshot,
    };
  }

  return tryFinalizeGeneration(state, nextSnapshot, wallNowMs, monoNowMs);
}

export function applyGenerationFailure(
  state: CutlineState,
  generation: number,
  phase: Exclude<AppPhase, 'reading_chain' | 'building_browser' | 'comparable'>,
  statusMessage: string,
  extra?: { readonly quote?: PublicQuoteSummary | null; readonly bsc?: PublicBscSummary | null; readonly retryAfterUntilMs?: number | null },
): CutlineState {
  if (generation !== state.generation) {
    return state;
  }
  return {
    ...state,
    phase,
    statusMessage,
    snapshot: {
      ...state.snapshot,
      ...(extra?.quote !== undefined ? { quote: extra.quote } : {}),
      ...(extra?.bsc !== undefined ? { bsc: extra.bsc } : {}),
      ...(extra?.retryAfterUntilMs !== undefined ? { retryAfterUntilMs: extra.retryAfterUntilMs } : {}),
      build: null,
    },
  };
}

export function applyOfflineTransition(state: CutlineState): CutlineState {
  if (state.phase === 'offline' && state.snapshot.build === null) {
    return state;
  }
  return {
    ...state,
    phase: 'offline',
    statusMessage: 'Offline — reconnect to refresh',
    snapshot: {
      ...state.snapshot,
      build: null,
    },
  };
}

export function applyOnlineTransition(state: CutlineState): CutlineState {
  if (state.phase !== 'offline') {
    return state;
  }
  // Never resurrect a stale verdict on reconnect; require a fresh quote fetch (L8)
  return {
    ...state,
    phase: 'refresh_required',
    statusMessage: 'Back online — refresh quote',
    snapshot: {
      ...state.snapshot,
      build: null,
    },
  };
}

export function applyTimingTick(
  state: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  let nextState = state;
  if (
    nextState.snapshot.retryAfterUntilMs !== null &&
    wallNowMs >= nextState.snapshot.retryAfterUntilMs
  ) {
    nextState = {
      ...nextState,
      snapshot: {
        ...nextState.snapshot,
        retryAfterUntilMs: null,
      },
    };
  }

  if (
    nextState.phase !== 'comparable' &&
    nextState.phase !== 'refresh_required' &&
    nextState.phase !== 'building_browser'
  ) {
    return nextState;
  }
  if (!nextState.snapshot.quote && !nextState.snapshot.bsc) {
    return nextState;
  }
  const timing = evaluateClockAndExpiry(nextState.snapshot, wallNowMs, monoNowMs, {
    initialDisplay: nextState.phase === 'building_browser',
  });
  if (timing.status === 'check_device_time') {
    return { ...nextState, phase: 'check_device_time', statusMessage: 'Check device time' };
  }
  if (timing.status === 'quote_expired') {
    return { ...nextState, phase: 'quote_expired', statusMessage: 'Quote expired' };
  }
  if (timing.status === 'refresh_required') {
    return { ...nextState, phase: 'refresh_required', statusMessage: 'Refresh quote' };
  }
  return nextState;
}

/**
 * Pure local target input edit (0 network, 0 worker calls).
 */
export function editTargetText(state: CutlineState, rawText: string): CutlineState {
  const parsed = parseTargetInput(rawText);
  if (parsed.kind === 'editing') {
    return {
      ...state,
      target: {
        ...state.target,
        inputText: rawText,
        inputStatus: 'editing',
        inputError: null,
        isSampleTarget: false,
      },
    };
  }
  if (parsed.kind === 'invalid') {
    return {
      ...state,
      target: {
        ...state.target,
        inputText: rawText,
        inputStatus: 'invalid',
        inputError: parsed.message,
        isSampleTarget: false,
      },
    };
  }
  const prev =
    state.target.targetAtomic !== null && state.target.targetAtomic !== parsed.value
      ? state.target.targetAtomic
      : state.target.previousValidTarget;
  return {
    ...state,
    target: {
      ...state.target,
      targetAtomic: parsed.value,
      previousValidTarget: prev,
      isSampleTarget: false,
      inputText: rawText,
      inputStatus: 'valid',
      inputError: null,
    },
  };
}

/**
 * Commit target text on blur/Enter: empty or trailing dot becomes explicit validation guidance.
 */
export function commitTargetText(state: CutlineState): CutlineState {
  if (state.target.inputStatus === 'editing') {
    return {
      ...state,
      target: {
        ...state.target,
        inputStatus: 'invalid',
        inputError: 'Enter a positive amount with up to 18 decimals.',
      },
    };
  }
  return state;
}

/**
 * Begin a pointer drag: capture anchor so the entire drag counts as 1 undo step (T11).
 */
export function beginTargetDrag(state: CutlineState): CutlineState {
  return {
    ...state,
    target: {
      ...state.target,
      dragAnchorTarget: state.target.targetAtomic,
    },
  };
}

/**
 * Update target directly from ruler drag or keyboard nudge (0 network, 0 worker calls).
 */
export function setTargetAtomic(
  state: CutlineState,
  value: bigint,
  options?: { readonly duringDrag?: boolean; readonly tickFracDigits?: number },
): CutlineState {
  const prev = options?.duringDrag
    ? state.target.dragAnchorTarget ?? state.target.previousValidTarget
    : state.target.targetAtomic !== null && state.target.targetAtomic !== value
      ? state.target.targetAtomic
      : state.target.previousValidTarget;

  const formatted =
    options?.tickFracDigits !== undefined
      ? formatUnitsPadded(value, 18, options.tickFracDigits)
      : formatUnitsExact(value, 18);

  return {
    ...state,
    target: {
      ...state.target,
      targetAtomic: value,
      previousValidTarget: prev,
      isSampleTarget: false,
      inputText: formatted,
      inputStatus: 'valid',
      inputError: null,
    },
  };
}

export function endTargetDrag(state: CutlineState): CutlineState {
  return {
    ...state,
    target: {
      ...state.target,
      dragAnchorTarget: null,
    },
  };
}

/**
 * Undo / Escape: restore previous valid target locally (0 network, 0 worker calls).
 */
export function undoTarget(state: CutlineState): CutlineState {
  const outputM = state.snapshot.build?.outputM;

  // If currently in an uncommitted editing or invalid text state, Escape cancels back to the active valid target first
  if (
    (state.target.inputStatus === 'editing' || state.target.inputStatus === 'invalid') &&
    state.target.targetAtomic !== null
  ) {
    const active = state.target.targetAtomic;
    const scale = outputM ? computeRulerScale(outputM, active) : null;
    const formatted = scale ? formatUnitsPadded(active, 18, scale.tickFracDigits) : formatUnitsExact(active, 18);
    return {
      ...state,
      target: {
        ...state.target,
        targetAtomic: active,
        inputText: formatted,
        inputStatus: state.target.isSampleTarget ? 'sample' : 'valid',
        inputError: null,
        dragAnchorTarget: null,
      },
    };
  }

  const fallback = state.target.previousValidTarget;
  if (fallback === null) {
    return resetTargetToSample(state);
  }
  const scale = outputM ? computeRulerScale(outputM, fallback) : null;
  const formatted = scale ? formatUnitsPadded(fallback, 18, scale.tickFracDigits) : formatUnitsExact(fallback, 18);
  const current = state.target.targetAtomic;
  return {
    ...state,
    target: {
      ...state.target,
      targetAtomic: fallback,
      previousValidTarget: current ?? fallback,
      inputText: formatted,
      inputStatus: state.target.isSampleTarget ? 'sample' : 'valid',
      inputError: null,
      dragAnchorTarget: null,
    },
  };
}

/**
 * Reset to initial sample target C + Q locally (0 network, 0 worker calls).
 */
export function resetTargetToSample(state: CutlineState): CutlineState {
  const outputM = state.snapshot.build?.outputM;
  if (!outputM) {
    return state;
  }
  const scale = computeRulerScale(outputM);
  const sample = scale.defaultSampleTarget;
  return {
    ...state,
    target: {
      route: state.route,
      targetAtomic: sample,
      previousValidTarget: state.target.targetAtomic ?? sample,
      isSampleTarget: true,
      inputText: formatUnitsPadded(sample, 18, scale.tickFracDigits),
      inputStatus: 'sample',
      inputError: null,
      dragAnchorTarget: null,
    },
  };
}

export interface DerivedDecisionView {
  readonly comparable: boolean;
  readonly comparison: TargetComparison | null;
  readonly scale: RulerScale | null;
}

export function deriveDecisionView(state: CutlineState): DerivedDecisionView {
  const build = state.snapshot.build;
  if (!build) {
    return { comparable: false, comparison: null, scale: null };
  }
  const targetForScale =
    state.target.inputStatus === 'valid' || state.target.inputStatus === 'sample'
      ? state.target.targetAtomic
      : null;
  const scale = computeRulerScale(build.outputM, targetForScale);

  if (
    state.phase !== 'comparable' ||
    state.target.targetAtomic === null ||
    state.target.inputStatus === 'editing' ||
    state.target.inputStatus === 'invalid'
  ) {
    return { comparable: false, comparison: null, scale };
  }

  return {
    comparable: true,
    comparison: compareTarget(build.outputM, state.target.targetAtomic),
    scale,
  };
}

export function formatUtcTime(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} UTC`;
}
