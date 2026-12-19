import type { Hex } from 'viem';
import {
  DEFAULT_INTENT,
  MAX_INITIAL_REMAINING_SEC,
  MIN_INITIAL_REMAINING_SEC,
  validateIntent,
  type AssetId,
  type Intent,
  type PresetUsdt,
  type ProviderId,
  type VerifiedTokenPrice,
} from '../read/registry.ts';
import {
  parseReceiptTxHashInput,
  type ReceiptInspectionRecord,
} from '../read/history.ts';
import {
  computeRouteComparison,
  formatDeltaVsBaseline,
  formatTokenDisplay,
  formatUnitsExact,
  formatUsdEquivalent,
  type RouteComparisonMetrics,
} from './units.ts';

export type AppPhase =
  | 'loading'
  | 'building_locally'
  | 'ready'
  | 'single_provider'
  | 'refresh_required'
  | 'expired'
  | 'stale'
  | 'check_device_time'
  | 'offline'
  | 'unsupported'
  | 'paused'
  | 'rate_limited'
  | 'unavailable'
  | 'local_preview_unavailable';

export type ExpiryReason = 'quote_expired' | 'permit2_expired' | 'block_stale';

/**
 * Ephemeral per-provider binding linking network.worker quote verification
 * and arm.worker local WASM build (§2.2, T43–T44). Never exposed in UI copy.
 */
export interface QuoteBuildBinding {
  readonly generation: number;
  readonly chainId: 56;
  readonly asset: AssetId;
  readonly provider: ProviderId;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly expirySec: number;
  readonly router: `0x${string}`;
  readonly selector: Hex;
  readonly callDigest: Hex;
  readonly bindingToken: string;
}

export interface PublicProviderQuoteSummary {
  readonly provider: ProviderId;
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly pairLabel: string;
  readonly sellSymbol: 'USDT';
  readonly buySymbol: AssetId;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly router: `0x${string}`;
  readonly selector: Hex;
  readonly hooksCount?: number;
  readonly verificationScope:
    | 'Bebop order fields checked'
    | 'Fynd router checked · call contents opaque';
  readonly receivedAtSec: number;
  readonly expirySec: number;
  readonly receivedWallMs: number;
  readonly receivedMonoMs: number;
  readonly binding: QuoteBuildBinding;
}

export interface PublicBscSummary {
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly blockTimestampSec: number;
  readonly commitmentCount: bigint;
  readonly commitmentTreeDepth: number | null;
  readonly latestCommitmentTreeRoot: string;
  readonly paused: boolean;
  readonly riscZeroVerifierPaused: boolean;
  readonly codeSizes: {
    readonly protocolAdapter: number;
    readonly forwarder: number;
    readonly genericCallForwarder: number;
  };
  readonly observedAtSec: number;
  readonly observedWallMs: number;
  readonly observedMonoMs: number;
  readonly rpcEndpoint: string;
}

export interface PublicCallSummary {
  readonly index: 0 | 1 | 2;
  readonly label: string;
  readonly target: `0x${string}`;
  readonly selector: Hex;
  readonly amountAtomic?: bigint;
  readonly verificationNote: string;
}

export interface PublicBuildSummary {
  readonly provider: ProviderId;
  readonly asset: AssetId;
  readonly outputM: bigint;
  readonly permit2DeadlineSec: number;
  readonly builtWallMs: number;
  readonly builtMonoMs: number;
  readonly consumedCount: number;
  readonly createdCount: number;
  readonly ownedPersistentBCount: number;
  readonly callCount: number;
  readonly checksPassed: boolean;
  readonly binding: QuoteBuildBinding;
  readonly feesExcluded: true;
  readonly sampleOnly: true;
  readonly noOrderSent: true;
  readonly callsSummary: readonly [PublicCallSummary, PublicCallSummary, PublicCallSummary];
  readonly steps: readonly [
    { readonly id: 'CU1'; readonly title: 'Unwrap'; readonly detail: string },
    { readonly id: 'CU2'; readonly title: 'Public trade'; readonly detail: string },
    { readonly id: 'CU3'; readonly title: 'Wrap'; readonly detail: string },
  ];
}

export type ProviderAvailabilitySummary =
  | { readonly status: 'verified' }
  | { readonly status: 'unsupported_by_config'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly code: string; readonly detail: string }
  | { readonly status: 'rejected'; readonly code: string; readonly detail: string; readonly selector?: string }
  | { readonly status: 'build_failed'; readonly code: string; readonly detail: string };

export interface CompareSnapshot {
  readonly generation: number;
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly bsc: PublicBscSummary | null;
  readonly price: VerifiedTokenPrice | null;
  readonly supportedProviders: readonly ProviderId[];
  readonly providerStatuses: Readonly<Record<ProviderId, ProviderAvailabilitySummary>>;
  readonly unknownProviders: readonly string[];
  readonly quotes: Partial<Readonly<Record<ProviderId, PublicProviderQuoteSummary>>>;
  readonly builds: Partial<Readonly<Record<ProviderId, PublicBuildSummary>>>;
  readonly readReceived: boolean;
  readonly buildReceived: boolean;
}

export interface LastObservedSummary {
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly selectedProvider: ProviderId;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly observedAtSec: number;
  readonly expirySec: number;
}

export interface UndoEntry {
  readonly previousIntent: Intent;
  readonly savedSnapshot: CompareSnapshot | null;
  readonly baselineProvider: ProviderId | null;
}

export interface ReceiptInspectorState {
  readonly requestId: number;
  readonly inputText: string;
  readonly phase: 'idle' | 'checking' | 'done' | 'invalid';
  readonly record: ReceiptInspectionRecord | null;
  readonly validationError: string | null;
}

export interface CutlineState {
  readonly tableFloor?: bigint | undefined;
  readonly generation: number;
  readonly intent: Intent;
  readonly phase: AppPhase;
  readonly expiryReason: ExpiryReason | null;
  readonly statusMessage: string;
  readonly snapshot: CompareSnapshot;
  readonly lastObserved: LastObservedSummary | null;
  readonly baselineProvider: ProviderId | null;
  readonly undoHistory: UndoEntry | null;
  readonly undoNotice: string | null;
  readonly pendingUndoRefreshNotice: boolean;
  readonly cooldowns: Readonly<Record<string, number>>;
  readonly retryAfterUntilMs: number | null;
  readonly wasmRetryUsed: boolean;
  readonly inspectorOpen: boolean;
  readonly inspectorTab: 'bundle' | 'receipt';
  readonly inspector: ReceiptInspectorState;
}

export const CLOCK_DRIFT_LIMIT_SEC = 15;
export const BLOCK_STALENESS_LIMIT_MS = 60_000;
export const INITIAL_DISPLAY_MIN_REMAINING_MS = MIN_INITIAL_REMAINING_SEC * 1000;
export const LOCK_THRESHOLD_MS = 5_000;

/**
 * Common monotonic clock across Window and DedicatedWorker contexts
 * (`timeOrigin + performance.now()`).
 */
export function getCommonMonoMs(): number {
  return performance.timeOrigin + performance.now();
}

export function createEmptySnapshot(
  generation: number,
  asset: AssetId,
  preset: PresetUsdt,
): CompareSnapshot {
  return {
    generation,
    asset,
    preset,
    bsc: null,
    price: null,
    supportedProviders: [],
    providerStatuses: {
      fynd: { status: 'unavailable', code: 'pending', detail: 'Loading' },
      bebop: { status: 'unavailable', code: 'pending', detail: 'Loading' },
    },
    unknownProviders: [],
    quotes: {},
    builds: {},
    readReceived: false,
    buildReceived: false,
  };
}

export function createInitialInspectorState(): ReceiptInspectorState {
  return {
    requestId: 0,
    inputText: '',
    phase: 'idle',
    record: null,
    validationError: null,
  };
}

export function createInitialState(intent: Intent = DEFAULT_INTENT): CutlineState {
  return {
    generation: 0,
    intent,
    phase: 'loading',
    expiryReason: null,
    statusMessage: 'Reading BNB Chain',
    snapshot: createEmptySnapshot(0, intent.asset, intent.preset),
    lastObserved: null,
    baselineProvider: null,
    undoHistory: null,
    undoNotice: null,
    pendingUndoRefreshNotice: false,
    cooldowns: {},
    retryAfterUntilMs: null,
    wasmRetryUsed: false,
    inspectorOpen: false,
    inspectorTab: 'bundle',
    inspector: createInitialInspectorState(),
  };
}

export function pruneCooldowns(
  cooldowns: Readonly<Record<string, number>>,
  wallNowMs: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, until] of Object.entries(cooldowns)) {
    if (typeof until === 'number' && Number.isFinite(until) && until > wallNowMs) {
      out[key] = until;
    }
  }
  return out;
}

export function mergeCooldowns(
  existing: Readonly<Record<string, number>>,
  incoming: Readonly<Record<string, number>> | undefined,
  wallNowMs: number,
): Record<string, number> {
  const merged = pruneCooldowns(existing, wallNowMs);
  if (incoming) {
    for (const [key, until] of Object.entries(incoming)) {
      if (typeof until === 'number' && Number.isFinite(until) && until > wallNowMs) {
        merged[key] = Math.max(merged[key] ?? 0, until);
      }
    }
  }
  return merged;
}

/**
 * Wipe snapshot, undo history, inspector input/results, and WASM retry on pagehide / BFCache restore (§2.4, T51).
 * Preserves ONLY unexpired 429 cooldown timestamps in document RAM (never web storage).
 */
export function resetStateForPageLifecycle(
  state: CutlineState,
  wallNowMs: number,
  intent: Intent = DEFAULT_INTENT,
): CutlineState {
  const fresh = createInitialState(intent);
  const activeCooldowns = pruneCooldowns(state.cooldowns, wallNowMs);
  const activeRetry =
    state.retryAfterUntilMs !== null && wallNowMs < state.retryAfterUntilMs
      ? state.retryAfterUntilMs
      : null;

  return {
    ...fresh,
    cooldowns: activeCooldowns,
    retryAfterUntilMs: activeRetry,
    ...(activeRetry !== null
      ? {
          phase: 'rate_limited' as const,
          statusMessage: 'Rate limited — try again shortly',
        }
      : {}),
  };
}

/**
 * Strict 11-field binding check between network.worker quote and arm.worker build (§2.2, T44).
 */
export function bindingsMatch(
  quote: PublicProviderQuoteSummary,
  build: PublicBuildSummary,
  generation: number,
  asset: AssetId,
  provider: ProviderId,
): boolean {
  const qb = quote.binding;
  const bb = build.binding;
  return (
    build.checksPassed === true &&
    build.outputM === quote.minBuyAmount &&
    quote.provider === provider &&
    build.provider === provider &&
    quote.asset === asset &&
    build.asset === asset &&
    qb.generation === generation &&
    bb.generation === generation &&
    qb.chainId === 56 &&
    bb.chainId === 56 &&
    qb.asset === asset &&
    bb.asset === asset &&
    qb.provider === provider &&
    bb.provider === provider &&
    qb.sellAmount === quote.sellAmount &&
    bb.sellAmount === quote.sellAmount &&
    qb.buyAmount === quote.buyAmount &&
    bb.buyAmount === quote.buyAmount &&
    qb.minBuyAmount === quote.minBuyAmount &&
    bb.minBuyAmount === quote.minBuyAmount &&
    qb.expirySec === quote.expirySec &&
    bb.expirySec === quote.expirySec &&
    qb.router.toLowerCase() === quote.router.toLowerCase() &&
    bb.router.toLowerCase() === quote.router.toLowerCase() &&
    qb.selector.toLowerCase() === quote.selector.toLowerCase() &&
    bb.selector.toLowerCase() === quote.selector.toLowerCase() &&
    qb.callDigest.toLowerCase() === bb.callDigest.toLowerCase() &&
    qb.callDigest.length === 66 &&
    qb.bindingToken.length >= 16 &&
    qb.bindingToken === bb.bindingToken
  );
}

export function getVerifiedJoinedProviders(snapshot: CompareSnapshot): ProviderId[] {
  const out: ProviderId[] = [];
  for (const p of ['fynd', 'bebop'] as const) {
    const q = snapshot.quotes[p];
    const b = snapshot.builds[p];
    if (q && b && bindingsMatch(q, b, snapshot.generation, snapshot.asset, p)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Effective per-provider availability status after strict quote/build join verification (§2.2, T44).
 * Ensures any route failing binding verification (outputM, bindingToken, callDigest, generation)
 * reports an explicit exclusion reason rather than a stale quote-phase "verified" status.
 */
export function getEffectiveProviderStatus(
  snapshot: CompareSnapshot,
  provider: ProviderId,
): ProviderAvailabilitySummary {
  const status = snapshot.providerStatuses[provider];
  const q = snapshot.quotes[provider];
  const b = snapshot.builds[provider];
  if (q && b && !bindingsMatch(q, b, snapshot.generation, snapshot.asset, provider)) {
    return {
      status: 'rejected',
      code: 'binding_mismatch',
      detail: 'Local build verification mismatch',
    };
  }
  if (status.status === 'verified' && (!q || !b)) {
    return {
      status: 'unavailable',
      code: snapshot.buildReceived ? 'local_preview_unavailable' : 'building_locally',
      detail: snapshot.buildReceived ? 'Local preview unavailable' : 'Building locally in browser',
    };
  }
  return status;
}

export interface ProviderTimingDetail {
  readonly quoteRemainingMs: number;
  readonly permit2RemainingMs: number | null;
  readonly effectiveRemainingMs: number;
}

export type CompareTimingResult =
  | {
      readonly status: 'ok';
      readonly remainingMs: number;
      readonly perProvider: Partial<Readonly<Record<ProviderId, ProviderTimingDetail>>>;
    }
  | {
      readonly status: 'refresh_required';
      readonly remainingMs: number;
      readonly perProvider: Partial<Readonly<Record<ProviderId, ProviderTimingDetail>>>;
    }
  | {
      readonly status: 'expired';
      readonly reason: 'quote_expired' | 'permit2_expired';
      readonly remainingMs: 0;
      readonly perProvider: Partial<Readonly<Record<ProviderId, ProviderTimingDetail>>>;
    }
  | {
      readonly status: 'stale';
      readonly reason: 'block_stale';
      readonly remainingMs: 0;
      readonly perProvider: Partial<Readonly<Record<ProviderId, ProviderTimingDetail>>>;
    }
  | {
      readonly status: 'check_device_time';
      readonly perProvider: Partial<Readonly<Record<ProviderId, ProviderTimingDetail>>>;
    };

export function getProviderQuoteRemainingMs(
  quote: PublicProviderQuoteSummary,
  wallNowMs: number,
  monoNowMs: number,
): number {
  const wallElapsed = wallNowMs - quote.receivedWallMs;
  const monoElapsed = monoNowMs - quote.receivedMonoMs;
  const conservativeElapsedMs = Math.max(0, wallElapsed, monoElapsed);
  const initialRemainingMs = quote.expirySec * 1000 - quote.receivedWallMs;
  return initialRemainingMs - conservativeElapsedMs;
}

export function getBuildPermit2RemainingMs(
  build: PublicBuildSummary,
  wallNowMs: number,
  monoNowMs: number,
): number {
  const wallElapsed = wallNowMs - build.builtWallMs;
  const monoElapsed = monoNowMs - build.builtMonoMs;
  const conservativeElapsedMs = Math.max(0, wallElapsed, monoElapsed);
  const initialPermit2Ms = build.permit2DeadlineSec * 1000 - build.builtWallMs;
  return initialPermit2Ms - conservativeElapsedMs;
}

/**
 * Evaluate comparison lifetime across:
 * 1. Device clock skew vs BSC block timestamp (>15s -> check_device_time, T50)
 * 2. Block staleness (>=60s -> stale, T50)
 * 3. Per-provider quote TTL (min 15s, max Bebop 120s / Fynd 360s, conservative max(0, wall, mono), T48–T50)
 * 4. Per-provider local Permit2 deadline (Fynd's longer TTL NEVER extends local Permit2 deadline, T49)
 * 5. Lock threshold (<=5s -> refresh_required, <=0 -> expired, T49)
 */
export function evaluateCompareTiming(
  snapshot: CompareSnapshot,
  wallNowMs: number,
  monoNowMs: number,
  options?: { readonly initialDisplay?: boolean },
): CompareTimingResult {
  const perProvider: Partial<Record<ProviderId, ProviderTimingDetail>> = {};

  let isBscStale = false;
  let bscRemainingMs = Number.POSITIVE_INFINITY;
  if (snapshot.bsc) {
    const blockObservedWallSec = Math.floor(snapshot.bsc.observedWallMs / 1000);
    if (Math.abs(snapshot.bsc.blockTimestampSec - blockObservedWallSec) > CLOCK_DRIFT_LIMIT_SEC) {
      return { status: 'check_device_time', perProvider };
    }
    const bscWallElapsed = wallNowMs - snapshot.bsc.observedWallMs;
    const bscMonoElapsed = monoNowMs - snapshot.bsc.observedMonoMs;
    const bscElapsedMs = Math.max(0, bscWallElapsed, bscMonoElapsed);
    if (bscElapsedMs >= BLOCK_STALENESS_LIMIT_MS) {
      isBscStale = true;
      bscRemainingMs = 0;
    } else {
      bscRemainingMs = BLOCK_STALENESS_LIMIT_MS - bscElapsedMs;
    }
  }

  const activeProviders: ProviderId[] = [];
  for (const p of ['fynd', 'bebop'] as const) {
    const q = snapshot.quotes[p];
    if (!q) continue;
    const b = snapshot.builds[p];
    // Include quotes that are either awaiting build or successfully joined
    if (b && !bindingsMatch(q, b, snapshot.generation, snapshot.asset, p)) {
      continue;
    }
    activeProviders.push(p);

    const initialQuoteMs = q.expirySec * 1000 - q.receivedWallMs;
    const quoteRem = getProviderQuoteRemainingMs(q, wallNowMs, monoNowMs);
    const permit2Rem = b ? getBuildPermit2RemainingMs(b, wallNowMs, monoNowMs) : null;
    const eff = permit2Rem !== null ? Math.min(quoteRem, permit2Rem) : quoteRem;
    perProvider[p] = {
      quoteRemainingMs: quoteRem,
      permit2RemainingMs: permit2Rem,
      effectiveRemainingMs: eff,
    };

    const maxInitialMs = MAX_INITIAL_REMAINING_SEC[p] * 1000;
    if (options?.initialDisplay && initialQuoteMs > maxInitialMs) {
      return { status: 'expired', reason: 'quote_expired', remainingMs: 0, perProvider };
    }
  }

  if (activeProviders.length === 0) {
    if (isBscStale) {
      return { status: 'stale', reason: 'block_stale', remainingMs: 0, perProvider };
    }
    return { status: 'ok', remainingMs: Number.isFinite(bscRemainingMs) ? bscRemainingMs : 0, perProvider };
  }

  let anyQuoteExpired = false;
  let anyPermit2Expired = false;
  let minEffectiveMs = bscRemainingMs;

  for (const p of activeProviders) {
    const t = perProvider[p]!;
    if (t.quoteRemainingMs <= 0) {
      anyQuoteExpired = true;
    } else if (t.permit2RemainingMs !== null && t.permit2RemainingMs <= 0) {
      anyPermit2Expired = true;
    }
    if (t.effectiveRemainingMs < minEffectiveMs) {
      minEffectiveMs = t.effectiveRemainingMs;
    }
  }

  if (anyQuoteExpired) {
    return { status: 'expired', reason: 'quote_expired', remainingMs: 0, perProvider };
  }
  if (anyPermit2Expired) {
    return { status: 'expired', reason: 'permit2_expired', remainingMs: 0, perProvider };
  }
  if (isBscStale) {
    return { status: 'stale', reason: 'block_stale', remainingMs: 0, perProvider };
  }

  if (options?.initialDisplay && minEffectiveMs < INITIAL_DISPLAY_MIN_REMAINING_MS) {
    return { status: 'refresh_required', remainingMs: minEffectiveMs, perProvider };
  }
  if (minEffectiveMs <= LOCK_THRESHOLD_MS) {
    return { status: 'refresh_required', remainingMs: minEffectiveMs, perProvider };
  }

  return { status: 'ok', remainingMs: minEffectiveMs, perProvider };
}

function captureLastObserved(state: CutlineState): LastObservedSummary | null {
  const joined = getVerifiedJoinedProviders(state.snapshot);
  const chosen = joined.includes(state.intent.preferredProvider)
    ? state.intent.preferredProvider
    : joined[0];
  if (!chosen) return state.lastObserved;
  const q = state.snapshot.quotes[chosen];
  if (!q) return state.lastObserved;
  return {
    asset: state.snapshot.asset,
    preset: state.snapshot.preset,
    selectedProvider: chosen,
    buyAmount: q.buyAmount,
    minBuyAmount: q.minBuyAmount,
    observedAtSec: q.receivedAtSec,
    expirySec: q.expirySec,
  };
}

function formatZeroQuoteStatusMessage(snapshot: CompareSnapshot): string {
  const details: string[] = [];
  for (const p of ['fynd', 'bebop'] as const) {
    const st = snapshot.providerStatuses[p];
    const name = p === 'bebop' ? 'Bebop' : 'Fynd';
    if (st.status === 'rejected') {
      const suffix = st.selector && !st.detail.includes(st.selector) ? ` (${st.selector})` : '';
      details.push(`${name} returned ${st.detail}${suffix}`);
    } else if (
      st.status === 'unavailable' &&
      st.code !== 'pending' &&
      st.code !== 'quote_missing' &&
      st.detail.trim().length > 0
    ) {
      details.push(`${name}: ${st.detail}`);
    } else if (st.status === 'build_failed') {
      details.push(`${name}: ${st.detail}`);
    }
  }
  if (details.length > 0) {
    const joined = details.join('; ').replace(/\.+$/, '');
    return `${snapshot.asset} unavailable: ${joined}.`;
  }
  return `No verified quote available for ${snapshot.asset}.`;
}

function tryFinalizeCompare(
  state: CutlineState,
  nextSnapshot: CompareSnapshot,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  const { bsc } = nextSnapshot;
  if (bsc && (bsc.paused || bsc.riscZeroVerifierPaused)) {
    const reason = bsc.paused
      ? 'ProtocolAdapter is paused on BNB Chain.'
      : 'RISC Zero verifier is paused on BNB Chain.';
    return {
      ...state,
      phase: 'paused',
      expiryReason: null,
      statusMessage: reason,
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
    };
  }

  // Wait until BOTH read and build have settled for this generation (order-independent, T44)
  if (!nextSnapshot.readReceived) {
    return {
      ...state,
      snapshot: nextSnapshot,
    };
  }

  const quoteCount = Object.keys(nextSnapshot.quotes).length;
  if (quoteCount === 0) {
    return {
      ...state,
      phase: 'unavailable',
      expiryReason: null,
      statusMessage: formatZeroQuoteStatusMessage(nextSnapshot),
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
    };
  }

  if (!nextSnapshot.buildReceived) {
    const timing = evaluateCompareTiming(nextSnapshot, wallNowMs, monoNowMs, { initialDisplay: true });
    if (timing.status === 'check_device_time') {
      return {
        ...state,
        phase: 'check_device_time',
        expiryReason: null,
        statusMessage: 'Check device time',
        snapshot: nextSnapshot,
        undoNotice: null,
        pendingUndoRefreshNotice: false,
      };
    }
    if (timing.status === 'expired') {
      return {
        ...state,
        phase: 'expired',
        expiryReason: timing.reason,
        statusMessage: timing.reason === 'permit2_expired' ? 'Local preview deadline expired' : 'Quote expired',
        snapshot: nextSnapshot,
        undoNotice: null,
        pendingUndoRefreshNotice: false,
      };
    }
    if (timing.status === 'stale') {
      return {
        ...state,
        phase: 'stale',
        expiryReason: 'block_stale',
        statusMessage: 'Block state stale',
        snapshot: nextSnapshot,
        undoNotice: null,
        pendingUndoRefreshNotice: false,
      };
    }
    return {
      ...state,
      phase: 'building_locally',
      expiryReason: null,
      statusMessage: 'Building locally in browser',
      snapshot: nextSnapshot,
    };
  }

  // Both read and build arrived: join strictly by all binding fields (T44)
  const joined = getVerifiedJoinedProviders(nextSnapshot);
  if (joined.length === 0) {
    return {
      ...state,
      phase: 'local_preview_unavailable',
      expiryReason: null,
      statusMessage: 'Local preview unavailable',
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
    };
  }

  const timing = evaluateCompareTiming(nextSnapshot, wallNowMs, monoNowMs, { initialDisplay: true });
  if (timing.status === 'check_device_time') {
    return {
      ...state,
      phase: 'check_device_time',
      expiryReason: null,
      statusMessage: 'Check device time',
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
    };
  }
  if (timing.status === 'expired') {
    return {
      ...state,
      phase: 'expired',
      expiryReason: timing.reason,
      statusMessage: timing.reason === 'permit2_expired' ? 'Local preview deadline expired' : 'Quote expired',
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
      lastObserved: captureLastObserved({ ...state, snapshot: nextSnapshot }),
    };
  }
  if (timing.status === 'stale') {
    return {
      ...state,
      phase: 'stale',
      expiryReason: 'block_stale',
      statusMessage: 'Block state stale',
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
      lastObserved: captureLastObserved({ ...state, snapshot: nextSnapshot }),
    };
  }
  if (timing.status === 'refresh_required') {
    return {
      ...state,
      phase: 'refresh_required',
      expiryReason: null,
      statusMessage: 'Refresh required',
      snapshot: nextSnapshot,
      undoNotice: null,
      pendingUndoRefreshNotice: false,
      lastObserved: captureLastObserved({ ...state, snapshot: nextSnapshot }),
    };
  }

  const nextPhase: AppPhase = joined.length === 2 ? 'ready' : 'single_provider';
  const activeProvider = joined.includes(state.intent.preferredProvider)
    ? state.intent.preferredProvider
    : joined[0]!;
  const q = nextSnapshot.quotes[activeProvider]!;

  return {
    ...state,
    phase: nextPhase,
    expiryReason: null,
    statusMessage: '',
    snapshot: nextSnapshot,
    undoNotice: state.pendingUndoRefreshNotice ? 'Quotes refreshed' : state.undoNotice,
    pendingUndoRefreshNotice: false,
    lastObserved: {
      asset: nextSnapshot.asset,
      preset: nextSnapshot.preset,
      selectedProvider: activeProvider,
      buyAmount: q.buyAmount,
      minBuyAmount: q.minBuyAmount,
      observedAtSec: q.receivedAtSec,
      expirySec: q.expirySec,
    },
    wasmRetryUsed: false,
  };
}

export interface CompareReadReadyInput {
  readonly generation: number;
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly bsc: PublicBscSummary;
  readonly price: VerifiedTokenPrice | null;
  readonly supportedProviders: readonly ProviderId[];
  readonly providerStatuses: Readonly<Record<ProviderId, ProviderAvailabilitySummary>>;
  readonly unknownProviders: readonly string[];
  readonly quotes: Partial<Readonly<Record<ProviderId, PublicProviderQuoteSummary>>>;
  readonly cooldowns?: Readonly<Record<string, number>>;
}

export function applyCompareReadReady(
  state: CutlineState,
  input: CompareReadReadyInput,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  const nextCooldowns = mergeCooldowns(state.cooldowns, input.cooldowns, wallNowMs);
  if (input.generation !== state.generation) {
    return { ...state, cooldowns: nextCooldowns };
  }
  if (state.phase !== 'loading' && state.phase !== 'building_locally') {
    return { ...state, cooldowns: nextCooldowns };
  }
  if (input.asset !== state.intent.asset || input.preset !== state.intent.preset) {
    return { ...state, cooldowns: nextCooldowns };
  }

  const nextSnapshot: CompareSnapshot = {
    ...state.snapshot,
    generation: input.generation,
    asset: input.asset,
    preset: input.preset,
    bsc: input.bsc,
    price: input.price,
    supportedProviders: input.supportedProviders,
    providerStatuses: input.providerStatuses,
    unknownProviders: input.unknownProviders,
    quotes: input.quotes,
    readReceived: true,
  };

  return tryFinalizeCompare({ ...state, cooldowns: nextCooldowns }, nextSnapshot, wallNowMs, monoNowMs);
}

export type BuildProviderOutcome =
  | { readonly ok: true; readonly summary: PublicBuildSummary }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface BuildBatchResultInput {
  readonly generation: number;
  readonly results: Partial<Readonly<Record<ProviderId, BuildProviderOutcome>>>;
}

export function applyBuildBatchResult(
  state: CutlineState,
  input: BuildBatchResultInput,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  if (input.generation !== state.generation) {
    return state;
  }
  if (state.phase !== 'loading' && state.phase !== 'building_locally') {
    return state;
  }

  const nextBuilds: Partial<Record<ProviderId, PublicBuildSummary>> = { ...state.snapshot.builds };
  const nextStatuses: Record<ProviderId, ProviderAvailabilitySummary> = {
    fynd: state.snapshot.providerStatuses.fynd,
    bebop: state.snapshot.providerStatuses.bebop,
  };

  for (const p of ['fynd', 'bebop'] as const) {
    const res = input.results[p];
    if (!res) continue;
    if (res.ok) {
      nextBuilds[p] = res.summary;
    } else {
      nextStatuses[p] = { status: 'build_failed', code: res.code, detail: res.detail };
    }
  }

  const nextSnapshot: CompareSnapshot = {
    ...state.snapshot,
    builds: nextBuilds,
    providerStatuses: nextStatuses,
    buildReceived: true,
  };

  return tryFinalizeCompare(state, nextSnapshot, wallNowMs, monoNowMs);
}

export function applyCompareError(
  state: CutlineState,
  generation: number,
  phase: Exclude<AppPhase, 'loading' | 'building_locally' | 'ready' | 'single_provider'>,
  statusMessage: string,
  extra?: {
    readonly bsc?: PublicBscSummary;
    readonly retryAfterSec?: number;
    readonly cooldowns?: Readonly<Record<string, number>>;
    readonly wallNowMs?: number;
  },
): CutlineState {
  const wallNowMs = extra?.wallNowMs ?? Date.now();
  const nextCooldowns = mergeCooldowns(state.cooldowns, extra?.cooldowns, wallNowMs);
  if (generation !== state.generation) {
    return { ...state, cooldowns: nextCooldowns };
  }
  const retryUntil =
    extra?.retryAfterSec !== undefined && extra.retryAfterSec > 0
      ? wallNowMs + extra.retryAfterSec * 1000
      : state.retryAfterUntilMs;

  return {
    ...state,
    phase,
    expiryReason: phase === 'expired' ? 'quote_expired' : phase === 'stale' ? 'block_stale' : null,
    statusMessage,
    snapshot: {
      ...state.snapshot,
      ...(extra?.bsc ? { bsc: extra.bsc } : {}),
    },
    undoNotice: null,
    pendingUndoRefreshNotice: false,
    cooldowns: nextCooldowns,
    retryAfterUntilMs: retryUntil,
  };
}

/**
 * Start a manual refresh for the current intent without overwriting Undo history (§4).
 */
export function startRefreshGeneration(
  state: CutlineState,
  wallNowMs: number,
  options?: { readonly resetWasmRetry?: boolean },
): CutlineState {
  const nextGen = state.generation + 1;
  const activeCooldowns = pruneCooldowns(state.cooldowns, wallNowMs);
  const activeRetry =
    state.retryAfterUntilMs !== null && wallNowMs < state.retryAfterUntilMs
      ? state.retryAfterUntilMs
      : null;

  return {
    ...state,
    generation: nextGen,
    phase: 'loading',
    tableFloor: undefined,
    expiryReason: null,
    statusMessage: 'Reading BNB Chain',
    snapshot: createEmptySnapshot(nextGen, state.intent.asset, state.intent.preset),
    undoNotice: null,
    pendingUndoRefreshNotice: false,
    cooldowns: activeCooldowns,
    retryAfterUntilMs: activeRetry,
    wasmRetryUsed: options?.resetWasmRetry ? false : state.wasmRetryUsed,
  };
}

/**
 * Switch active preview provider with ZERO network requests when both providers are built & live (T45, T49).
 * Locks switching if remaining lifetime <= 5s, expired, stale, or offline.
 */
export function switchProvider(
  state: CutlineState,
  nextProvider: ProviderId,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  const ticked = applyTimingTick(state, wallNowMs, monoNowMs);
  if (ticked.phase !== 'ready') {
    return ticked;
  }

  const joined = getVerifiedJoinedProviders(ticked.snapshot);
  if (!joined.includes(nextProvider)) {
    return ticked;
  }

  const currentProvider = ticked.intent.preferredProvider;
  if (currentProvider === nextProvider) {
    return ticked;
  }

  const nextIntent: Intent = {
    ...ticked.intent,
    preferredProvider: nextProvider,
  };

  const q = ticked.snapshot.quotes[nextProvider]!;

  return {
    ...ticked,
    intent: nextIntent,
    tableFloor: undefined,
    baselineProvider: currentProvider,
    undoHistory: {
      previousIntent: ticked.intent,
      savedSnapshot: ticked.snapshot,
      baselineProvider: ticked.baselineProvider,
    },
    undoNotice: null,
    pendingUndoRefreshNotice: false,
    lastObserved: {
      asset: ticked.snapshot.asset,
      preset: ticked.snapshot.preset,
      selectedProvider: nextProvider,
      buyAmount: q.buyAmount,
      minBuyAmount: q.minBuyAmount,
      observedAtSec: q.receivedAtSec,
      expirySec: q.expirySec,
    },
  };
}

/**
 * Change asset or preset: validates strictly BEFORE mutating state or bumping generation (T03).
 * Saves a single-step Undo entry with the current snapshot only if live & valid (T46–T47).
 */
export function changeIntent(
  state: CutlineState,
  rawNext: unknown,
  wallNowMs: number,
  monoNowMs: number,
  tableFloor?: bigint,
): { readonly ok: true; readonly state: CutlineState; readonly needsFetch: boolean } | { readonly ok: false; readonly code: string; readonly detail: string } {
  const checked = validateIntent(rawNext);
  if (!checked.ok) {
    return checked;
  }
  const nextIntent = checked.intent;

  // A table pick always requires a fresh quote and build, even at the current size.
  if (tableFloor === undefined && nextIntent.asset === state.intent.asset && nextIntent.preset === state.intent.preset) {
    return {
      ok: true,
      state: switchProvider(state, nextIntent.preferredProvider, wallNowMs, monoNowMs),
      needsFetch: false,
    };
  }

  const timing =
    state.phase === 'ready' || state.phase === 'single_provider'
      ? evaluateCompareTiming(state.snapshot, wallNowMs, monoNowMs)
      : null;

  const canSaveSnapshot =
    (state.phase === 'ready' || state.phase === 'single_provider') &&
    timing !== null &&
    timing.status === 'ok';

  const nextGen = state.generation + 1;
  const activeCooldowns = pruneCooldowns(state.cooldowns, wallNowMs);

  return {
    ok: true,
    needsFetch: true,
    state: {
      ...state,
      generation: nextGen,
      intent: nextIntent,
      tableFloor,
      phase: 'loading',
      expiryReason: null,
      statusMessage: 'Reading BNB Chain',
      snapshot: createEmptySnapshot(nextGen, nextIntent.asset, nextIntent.preset),
      baselineProvider: null,
      undoHistory: {
        previousIntent: state.intent,
        savedSnapshot: canSaveSnapshot ? state.snapshot : null,
        baselineProvider: state.baselineProvider,
      },
      undoNotice: null,
      pendingUndoRefreshNotice: false,
      cooldowns: activeCooldowns,
      wasmRetryUsed: false,
    },
  };
}

/**
 * Single-step Undo (§4, T46–T47):
 * - Invalidates any in-flight request by advancing generation (late responses are dropped cleanly).
 * - Restores previous intent and snapshot immediately if snapshot is still live & valid (0 network).
 * - If snapshot expired/stale/missing, restores ONLY the intent and requests a fresh quote ("Quotes refreshed").
 */
export function undoLastIntent(
  state: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): { readonly state: CutlineState; readonly needsRefresh: boolean } {
  if (!state.undoHistory) {
    if (
      state.baselineProvider &&
      state.baselineProvider !== state.intent.preferredProvider &&
      state.phase === 'ready'
    ) {
      const timing = evaluateCompareTiming(state.snapshot, wallNowMs, monoNowMs);
      const joined = getVerifiedJoinedProviders(state.snapshot);
      if (timing.status === 'ok' && joined.includes(state.baselineProvider)) {
        const targetProvider = state.baselineProvider;
        const q = state.snapshot.quotes[targetProvider]!;
        return {
          needsRefresh: false,
          state: {
            ...state,
            intent: { ...state.intent, preferredProvider: targetProvider },
            baselineProvider: null,
            undoHistory: null,
            undoNotice: null,
            pendingUndoRefreshNotice: false,
            lastObserved: {
              asset: state.snapshot.asset,
              preset: state.snapshot.preset,
              selectedProvider: targetProvider,
              buyAmount: q.buyAmount,
              minBuyAmount: q.minBuyAmount,
              observedAtSec: q.receivedAtSec,
              expirySec: q.expirySec,
            },
          },
        };
      }
    }
    return { state, needsRefresh: false };
  }

  const { previousIntent, savedSnapshot, baselineProvider } = state.undoHistory;
  const nextGen = state.generation + 1;

  if (savedSnapshot) {
    const timing = evaluateCompareTiming(savedSnapshot, wallNowMs, monoNowMs);
    const joined = getVerifiedJoinedProviders(savedSnapshot);
    if (timing.status === 'ok' && joined.length > 0) {
      const nextPhase: AppPhase = joined.length === 2 ? 'ready' : 'single_provider';
      const activeProvider = joined.includes(previousIntent.preferredProvider)
        ? previousIntent.preferredProvider
        : joined[0]!;
      const q = savedSnapshot.quotes[activeProvider]!;

      return {
        needsRefresh: false,
        state: {
          ...state,
          generation: nextGen,
          intent: previousIntent,
          tableFloor: undefined,
          phase: nextPhase,
          expiryReason: null,
          statusMessage: '',
          snapshot: savedSnapshot,
          baselineProvider,
          undoHistory: null,
          undoNotice: null,
          pendingUndoRefreshNotice: false,
          lastObserved: {
            asset: savedSnapshot.asset,
            preset: savedSnapshot.preset,
            selectedProvider: activeProvider,
            buyAmount: q.buyAmount,
            minBuyAmount: q.minBuyAmount,
            observedAtSec: q.receivedAtSec,
            expirySec: q.expirySec,
          },
        },
      };
    }
  }

  // Snapshot absent or expired/stale/locked -> restore selection ONLY and request fresh quote (T47, U-P1-1)
  return {
    needsRefresh: true,
    state: {
      ...state,
      generation: nextGen,
      intent: previousIntent,
      tableFloor: undefined,
      phase: 'loading',
      expiryReason: null,
      statusMessage: 'Refreshing restored pair\u2026',
      snapshot: createEmptySnapshot(nextGen, previousIntent.asset, previousIntent.preset),
      baselineProvider: null,
      undoHistory: null,
      undoNotice: null,
      pendingUndoRefreshNotice: true,
      wasmRetryUsed: false,
    },
  };
}

export function hasUndoAction(state: CutlineState, view: DerivedCompareView): boolean {
  if (state.undoHistory !== null) {
    return true;
  }
  return (
    view.mode === 'dual' &&
    !view.switchLocked &&
    state.baselineProvider !== null &&
    state.baselineProvider !== view.activeProvider
  );
}

export function getSingleProviderUndoLabel(currentIntent: Intent, previousIntent: Intent): string {
  if (previousIntent.asset !== currentIntent.asset) {
    return 'Undo asset change';
  }
  if (previousIntent.preset !== currentIntent.preset) {
    return 'Undo amount change';
  }
  return 'Undo';
}

export function applyTimingTick(
  state: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): CutlineState {
  const nextCooldowns = pruneCooldowns(state.cooldowns, wallNowMs);
  const nextRetry =
    state.retryAfterUntilMs !== null && wallNowMs < state.retryAfterUntilMs
      ? state.retryAfterUntilMs
      : null;

  let nextState: CutlineState =
    nextRetry !== state.retryAfterUntilMs || Object.keys(nextCooldowns).length !== Object.keys(state.cooldowns).length
      ? { ...state, cooldowns: nextCooldowns, retryAfterUntilMs: nextRetry }
      : state;

  const shouldCheck =
    nextState.phase === 'ready' ||
    nextState.phase === 'single_provider' ||
    nextState.phase === 'refresh_required' ||
    nextState.phase === 'building_locally' ||
    nextState.phase === 'stale';

  if (!shouldCheck) {
    return nextState;
  }

  const timing = evaluateCompareTiming(nextState.snapshot, wallNowMs, monoNowMs, {
    initialDisplay: nextState.phase === 'building_locally',
  });

  if (timing.status === 'check_device_time') {
    return {
      ...nextState,
      phase: 'check_device_time',
      expiryReason: null,
      statusMessage: 'Check device time',
      lastObserved: captureLastObserved(nextState),
    };
  }
  if (timing.status === 'expired') {
    return {
      ...nextState,
      phase: 'expired',
      expiryReason: timing.reason,
      statusMessage: timing.reason === 'permit2_expired' ? 'Local preview deadline expired' : 'Quote expired',
      lastObserved: captureLastObserved(nextState),
    };
  }
  if (timing.status === 'stale') {
    return {
      ...nextState,
      phase: 'stale',
      expiryReason: 'block_stale',
      statusMessage: 'Block state stale',
      lastObserved: captureLastObserved(nextState),
    };
  }
  if (timing.status === 'refresh_required') {
    return {
      ...nextState,
      phase: 'refresh_required',
      expiryReason: null,
      statusMessage: 'Refresh required',
      lastObserved: captureLastObserved(nextState),
    };
  }

  return nextState;
}

export function applyOfflineTransition(state: CutlineState): CutlineState {
  const nextInspector: ReceiptInspectorState =
    state.inspector.phase === 'checking'
      ? {
          ...state.inspector,
          requestId: state.inspector.requestId + 1,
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
        }
      : state.inspector;

  if (state.phase === 'offline' && nextInspector === state.inspector && !state.undoNotice && !state.pendingUndoRefreshNotice) {
    return state;
  }
  return {
    ...state,
    generation: state.generation + 1,
    phase: 'offline',
    expiryReason: null,
    statusMessage: 'Offline — reconnect to refresh',
    undoNotice: null,
    pendingUndoRefreshNotice: false,
    lastObserved: captureLastObserved(state),
    inspector: nextInspector,
  };
}

export function applyOnlineTransition(state: CutlineState): CutlineState {
  if (state.phase !== 'offline') {
    return state;
  }
  // Never resurrect past results on reconnect; require fresh Refresh quotes (§2.4, T51)
  return {
    ...state,
    phase: 'refresh_required',
    expiryReason: null,
    statusMessage: 'Back online — refresh quotes',
  };
}

// --- Independent Receipt Inspector Transitions (never overwrite swap comparison) ---

export function setInspectorInputText(state: CutlineState, rawText: string): CutlineState {
  if (rawText === state.inspector.inputText) {
    return state;
  }
  const shouldBumpRequestId =
    state.inspector.phase === 'checking' ||
    state.inspector.phase === 'done' ||
    state.inspector.record !== null;
  return {
    ...state,
    inspector: {
      ...state.inspector,
      requestId: shouldBumpRequestId
        ? state.inspector.requestId + 1
        : state.inspector.requestId,
      inputText: rawText,
      phase: 'idle',
      record: null,
      validationError: null,
    },
  };
}

export function startInspectorCheck(state: CutlineState):
  | { readonly shouldFetch: true; readonly state: CutlineState; readonly requestId: number; readonly txHash: Hex }
  | { readonly shouldFetch: false; readonly state: CutlineState } {
  const parsed = parseReceiptTxHashInput(state.inspector.inputText);
  if (!parsed.ok) {
    return {
      shouldFetch: false,
      state: {
        ...state,
        inspector: {
          ...state.inspector,
          phase: 'invalid',
          record: null,
          validationError: parsed.detail,
        },
      },
    };
  }
  const nextReqId = state.inspector.requestId + 1;
  return {
    shouldFetch: true,
    requestId: nextReqId,
    txHash: parsed.txHash,
    state: {
      ...state,
      inspector: {
        ...state.inspector,
        requestId: nextReqId,
        phase: 'checking',
        record: null,
        validationError: null,
      },
    },
  };
}

export function applyInspectorResult(
  state: CutlineState,
  requestId: number,
  record: ReceiptInspectionRecord,
  cooldowns?: Readonly<Record<string, number>>,
  wallNowMs: number = Date.now(),
): CutlineState {
  const nextCooldowns = mergeCooldowns(state.cooldowns, cooldowns, wallNowMs);
  if (requestId !== state.inspector.requestId) {
    return { ...state, cooldowns: nextCooldowns };
  }
  return {
    ...state,
    cooldowns: nextCooldowns,
    inspector: {
      ...state.inspector,
      phase: 'done',
      record,
      validationError: null,
    },
  };
}

// --- Derived View & Safe Public Copy ---

export interface DerivedCompareView {
  readonly mode: 'dual' | 'single' | 'inactive';
  readonly activeProvider: ProviderId | null;
  readonly otherProvider: ProviderId | null;
  readonly activeQuote: PublicProviderQuoteSummary | null;
  readonly activeBuild: PublicBuildSummary | null;
  readonly otherQuote: PublicProviderQuoteSummary | null;
  readonly otherBuild: PublicBuildSummary | null;
  readonly comparison: RouteComparisonMetrics | null;
  readonly baselineLine: string | null;
  readonly unavailableReason: string | null;
  readonly singleProviderTitle: string | null;
  readonly wrapDisplay: string | null;
  readonly quoteDisplay: string | null;
  readonly wrapUsdDisplay: string | null;
  readonly deltaWrapUsdDisplay: string | null;
  readonly switchLocked: boolean;
}

export function deriveCompareView(
  state: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): DerivedCompareView {
  const empty: DerivedCompareView = {
    mode: 'inactive',
    activeProvider: null,
    otherProvider: null,
    activeQuote: null,
    activeBuild: null,
    otherQuote: null,
    otherBuild: null,
    comparison: null,
    baselineLine: null,
    unavailableReason: null,
    singleProviderTitle: null,
    wrapDisplay: null,
    quoteDisplay: null,
    wrapUsdDisplay: null,
    deltaWrapUsdDisplay: null,
    switchLocked: true,
  };

  if (state.phase !== 'ready' && state.phase !== 'single_provider') {
    return empty;
  }

  const timing = evaluateCompareTiming(state.snapshot, wallNowMs, monoNowMs);
  if (timing.status !== 'ok') {
    return empty;
  }

  const joined = getVerifiedJoinedProviders(state.snapshot);
  if (joined.length === 0) {
    return empty;
  }

  const activeProvider = joined.includes(state.intent.preferredProvider)
    ? state.intent.preferredProvider
    : joined[0]!;
  const otherProvider: ProviderId = activeProvider === 'fynd' ? 'bebop' : 'fynd';

  const activeQuote = state.snapshot.quotes[activeProvider]!;
  const activeBuild = state.snapshot.builds[activeProvider]!;
  const symbol = state.snapshot.asset;
  const usdPrice = state.snapshot.price?.usdPrice ?? null;

  const decimals = state.intent.token?.decimals ?? 18;
  const wrapDisplay = formatTokenDisplay(activeBuild.outputM, symbol, { decimals });
  const quoteDisplay = formatTokenDisplay(activeQuote.buyAmount, symbol, { decimals });
  const wrapUsdDisplay = usdPrice !== null ? formatUsdEquivalent(activeBuild.outputM, usdPrice, { decimals }) : null;

  if (joined.length === 2) {
    const otherQuote = state.snapshot.quotes[otherProvider]!;
    const otherBuild = state.snapshot.builds[otherProvider]!;
    const comparison = computeRouteComparison({
      selectedProvider: activeProvider,
      otherProvider,
      selected: { buyAmount: activeQuote.buyAmount, minBuyAmount: activeBuild.outputM },
      other: { buyAmount: otherQuote.buyAmount, minBuyAmount: otherBuild.outputM },
      symbol, decimals,
    });
    const baselineLine =
      state.baselineProvider && state.baselineProvider !== activeProvider
        ? formatDeltaVsBaseline(
            activeBuild.outputM,
            state.snapshot.builds[state.baselineProvider]!.outputM,
            state.baselineProvider,
            symbol, decimals,
          )
        : null;
    const deltaWrapUsdDisplay =
      usdPrice !== null
        ? formatUsdEquivalent(comparison.deltaWrap, usdPrice, { signed: true, decimals })
        : null;

    return {
      mode: 'dual',
      activeProvider,
      otherProvider,
      activeQuote,
      activeBuild,
      otherQuote,
      otherBuild,
      comparison,
      baselineLine,
      unavailableReason: null,
      singleProviderTitle: null,
      wrapDisplay,
      quoteDisplay,
      wrapUsdDisplay,
      deltaWrapUsdDisplay,
      switchLocked: false,
    };
  }

  // Single provider mode (T08, T09, T10): distinguish config-only vs temporarily missing vs rejected
  const otherStatus = getEffectiveProviderStatus(state.snapshot, otherProvider);
  let singleProviderTitle: string;
  let unavailableReason: string;
  const activeName = activeProvider === 'bebop' ? 'Bebop' : 'Fynd';
  const otherName = otherProvider === 'bebop' ? 'Bebop' : 'Fynd';

  if (otherStatus.status === 'unsupported_by_config') {
    singleProviderTitle = `${activeName} only for ${symbol}`;
    unavailableReason = otherStatus.reason;
  } else if (otherStatus.status === 'unavailable') {
    singleProviderTitle = 'One quote unavailable';
    unavailableReason = `${otherName} quote was not returned in this snapshot.`;
  } else if (otherStatus.status === 'rejected') {
    singleProviderTitle = `${otherName} excluded`;
    unavailableReason = otherStatus.detail;
  } else if (otherStatus.status === 'build_failed') {
    singleProviderTitle = `${otherName} local preview failed`;
    unavailableReason = otherStatus.detail;
  } else {
    singleProviderTitle = 'One quote unavailable';
    unavailableReason = `${otherName} unavailable.`;
  }

  return {
    mode: 'single',
    activeProvider,
    otherProvider,
    activeQuote,
    activeBuild,
    otherQuote: null,
    otherBuild: null,
    comparison: null,
    baselineLine: null,
    unavailableReason,
    singleProviderTitle,
    wrapDisplay,
    quoteDisplay,
    wrapUsdDisplay,
    deltaWrapUsdDisplay: null,
    switchLocked: true,
  };
}

export function formatUtcTime(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} UTC`;
}

export function formatUtcDateTime(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mo}-${dd} ${formatUtcTime(unixSec)}`;
}

/**
 * Explicit public summary copy string (§2.2, T59):
 * Contains ONLY sample status, observation time, pair, providers, exact atomic amounts,
 * verification scope, and current expiry status.
 * NEVER includes raw txData, quoteId, keys, witnesses, nullifiers, payloads, or user-pasted receipt hashes.
 */
export function buildPublicSummaryCopyText(
  state: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): string {
  const { snapshot, intent, phase } = state;
  const lines: string[] = [
    'Cutline · Unsigned Shielded Swap Preview (Sample only · Fees excluded · No wallet or broadcast)',
    `Pair: ${intent.preset} USDT -> ${intent.asset} (BSC chainId 56)`,
  ];

  if (snapshot.bsc) {
    lines.push(
      `BSC block observed: ${snapshot.bsc.blockNumber} at ${formatUtcDateTime(snapshot.bsc.observedAtSec)}`,
    );
  }

  const timing = evaluateCompareTiming(snapshot, wallNowMs, monoNowMs);
  const statusLabel =
    phase === 'ready' || phase === 'single_provider'
      ? timing.status === 'ok'
        ? `Active (${Math.ceil(timing.remainingMs / 1000)}s remaining)`
        : timing.status
      : state.statusMessage || phase;
  lines.push(`Status: ${statusLabel}`);

  const verifiedSet = new Set<ProviderId>(getVerifiedJoinedProviders(snapshot));
  for (const p of ['fynd', 'bebop'] as const) {
    const name = p === 'bebop' ? 'Bebop' : 'Fynd';
    if (verifiedSet.has(p)) {
      const q = snapshot.quotes[p]!;
      const b = snapshot.builds[p]!;
      lines.push(
        `${name}: quote=${formatUnitsExact(q.buyAmount, intent.token?.decimals)} ${q.buySymbol} (${q.buyAmount.toString()} atomic) | wrap/min=${formatUnitsExact(b.outputM, intent.token?.decimals)} ${q.buySymbol} (${b.outputM.toString()} atomic) | expires=${formatUtcDateTime(q.expirySec)} | scope=${q.verificationScope}`,
      );
    } else {
      const eff = getEffectiveProviderStatus(snapshot, p);
      if (eff.status === 'rejected' && eff.code === 'binding_mismatch') {
        lines.push(`${name}: excluded (${eff.detail})`);
      }
    }
  }

  return lines.join('\n');
}
