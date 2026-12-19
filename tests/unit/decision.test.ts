import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRouteComparison,
  formatComparisonDelta,
  formatDistinctPair,
  formatTokenDisplay,
  formatUsdEquivalent,
} from '../../src/decision/units.ts';
import { PINS, projectBscConfiguration, verifyQuoteBatchResponse, verifyTokenPriceResponse } from '../../src/read/registry.ts';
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
  evaluateCompareTiming,
  formatUtcDateTime,
  getSingleProviderUndoLabel,
  getVerifiedJoinedProviders,
  hasUndoAction,
  resetStateForPageLifecycle,
  startInspectorCheck,
  setInspectorInputText,
  startRefreshGeneration,
  switchProvider,
  undoLastIntent,
  type CutlineState,
} from '../../src/decision/state.ts';
import {
  getPublicSummaryText,
  isCurrentWorkerEvent,
  runChangeIntent,
  runRefresh,
  runUndo,
} from '../../src/main.ts';
import {
  formatHeroReasonText,
  formatOffchainExpiryText,
  formatOffchainQuoteLine,
} from '../../src/ui/ledger.ts';
import {
  ARM_STATIC_WRAP_NOTE,
  formatBundleExpiryStatus,
  formatContractBytecodeSummary,
  formatReceiptHeading,
  getObservedRouteRowModel,
  selectInspectedBundleProvider,
} from '../../src/ui/trace.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REF_BEBOP_AMOUNT,
  REF_BEBOP_EXPIRY_SEC,
  REF_EXPECTED_DELTA_QUOTE,
  REF_EXPECTED_DELTA_WRAP,
  REF_FYND_BUY,
  REF_FYND_EXPIRY_SEC,
  REF_FYND_MIN,
  REF_RECEIVED_SEC,
  installOfflineWasmOnlyFetch,
  makeSyntheticConfigAll,
  makeSyntheticPublicBsc,
  makeSyntheticPublicBuild,
  makeSyntheticPublicQuote,
  makeSyntheticQuoteResponse,
} from '../fixtures/synthetic.ts';

installOfflineWasmOnlyFetch();

function makeReadyDualState(options?: {
  readonly wallMs?: number;
  readonly monoMs?: number;
  readonly fyndPermit2OffsetSec?: number;
  readonly bebopPermit2OffsetSec?: number;
  readonly bscBlockTsSec?: number;
}): CutlineState {
  const wallMs = options?.wallMs ?? REF_RECEIVED_SEC * 1000;
  const monoMs = options?.monoMs ?? 100_000;

  let st = createInitialState({ asset: 'SPYB', preset: 250, preferredProvider: 'fynd' });
  st = startRefreshGeneration(st, wallMs);

  const bsc = makeSyntheticPublicBsc({
    observedAtSec: REF_RECEIVED_SEC,
    observedWallMs: wallMs,
    observedMonoMs: monoMs,
    blockTimestampSec: options?.bscBlockTsSec ?? REF_RECEIVED_SEC - 1,
  });

  const fyndQ = makeSyntheticPublicQuote('fynd', {
    receivedAtSec: REF_RECEIVED_SEC,
    receivedWallMs: wallMs,
    receivedMonoMs: monoMs,
    expirySec: REF_FYND_EXPIRY_SEC,
  });
  const bebopQ = makeSyntheticPublicQuote('bebop', {
    receivedAtSec: REF_RECEIVED_SEC,
    receivedWallMs: wallMs,
    receivedMonoMs: monoMs,
    expirySec: REF_BEBOP_EXPIRY_SEC,
  });

  const fyndB = makeSyntheticPublicBuild(fyndQ, {
    permit2DeadlineSec: REF_RECEIVED_SEC + (options?.fyndPermit2OffsetSec ?? 60),
    builtWallMs: wallMs,
    builtMonoMs: monoMs,
  });
  const bebopB = makeSyntheticPublicBuild(bebopQ, {
    permit2DeadlineSec: REF_RECEIVED_SEC + (options?.bebopPermit2OffsetSec ?? 60),
    builtWallMs: wallMs,
    builtMonoMs: monoMs,
  });

  st = applyCompareReadReady(
    st,
    {
      generation: st.generation,
      asset: 'SPYB',
      preset: 250,
      bsc,
      price: null,
      supportedProviders: ['fynd', 'bebop'],
      providerStatuses: {
        fynd: { status: 'verified' },
        bebop: { status: 'verified' },
      },
      unknownProviders: [],
      quotes: { fynd: fyndQ, bebop: bebopQ },
    },
    wallMs,
    monoMs,
  );
  st = applyBuildBatchResult(
    st,
    {
      generation: st.generation,
      results: {
        fynd: { ok: true, summary: fyndB },
        bebop: { ok: true, summary: bebopB },
      },
    },
    wallMs,
    monoMs,
  );
  return st;
}

describe('Delta Math, Display Formatting, USD Prices, Switching, Undo & Timing (T24–T28, T45–T51)', () => {
  it('T24: 06:15:30 atomic reference table yields exact BigInt Δwrap=+2914376471097943 and Δquote=-497216415175709', () => {
    const cmp = computeRouteComparison({
      selectedProvider: 'fynd',
      otherProvider: 'bebop',
      selected: { buyAmount: REF_FYND_BUY, minBuyAmount: REF_FYND_MIN },
      other: { buyAmount: REF_BEBOP_AMOUNT, minBuyAmount: REF_BEBOP_AMOUNT },
      symbol: 'SPYB',
    });

    assert.equal(cmp.deltaWrap, REF_EXPECTED_DELTA_WRAP);
    assert.equal(cmp.deltaQuote, REF_EXPECTED_DELTA_QUOTE);
    assert.equal(cmp.rankingInverted, true);
    assert.equal(cmp.otherWrapRelation, 'higher');
    assert.equal(cmp.otherQuoteRelation, 'lower');
    assert.match(cmp.headlineReason, /Bebop wraps ≈0\.002914 SPYB more, despite a lower quote\./);
  });

  it('T25: Reverse ranking, exact tie, and non-inverted higher-both cases match signs and sentences', () => {
    // Reverse ranking (selected=bebop, other=fynd -> fynd wraps less despite higher quote)
    const rev = computeRouteComparison({
      selectedProvider: 'bebop',
      otherProvider: 'fynd',
      selected: { buyAmount: REF_BEBOP_AMOUNT, minBuyAmount: REF_BEBOP_AMOUNT },
      other: { buyAmount: REF_FYND_BUY, minBuyAmount: REF_FYND_MIN },
      symbol: 'SPYB',
    });
    assert.equal(rev.deltaWrap, -REF_EXPECTED_DELTA_WRAP);
    assert.equal(rev.deltaQuote, -REF_EXPECTED_DELTA_QUOTE);
    assert.equal(rev.rankingInverted, true);
    assert.match(rev.headlineReason, /Bebop wraps ≈0\.002914 SPYB more, despite a lower quote\./);

    // Exact tie
    const tie = computeRouteComparison({
      selectedProvider: 'fynd',
      otherProvider: 'bebop',
      selected: { buyAmount: REF_BEBOP_AMOUNT, minBuyAmount: REF_BEBOP_AMOUNT },
      other: { buyAmount: REF_BEBOP_AMOUNT, minBuyAmount: REF_BEBOP_AMOUNT },
      symbol: 'SPYB',
    });
    assert.equal(tie.deltaWrap, 0n);
    assert.equal(tie.deltaQuote, 0n);
    assert.equal(tie.rankingInverted, false);
    assert.match(tie.headlineReason, /Same wrap amount/);

    // Both higher (no inversion)
    const bothHigher = computeRouteComparison({
      selectedProvider: 'fynd',
      otherProvider: 'bebop',
      selected: { buyAmount: 100n * 10n ** 16n, minBuyAmount: 99n * 10n ** 16n },
      other: { buyAmount: 102n * 10n ** 16n, minBuyAmount: 101n * 10n ** 16n },
      symbol: 'SPYB',
    });
    assert.equal(bothHigher.rankingInverted, false);
    assert.equal(bothHigher.otherWrapRelation, 'higher');
    assert.equal(bothHigher.otherQuoteRelation, 'higher');
    assert.doesNotMatch(bothHigher.headlineReason, /despite/);
  });

  it('T26: 1 atomic unit difference and tiny negative never distort to 0 or -0 and preserve unit & direction', () => {
    const posTiny = formatComparisonDelta(1n, 'SPYB');
    assert.equal(posTiny.sign, 1);
    assert.equal(posTiny.isTiny, true);
    assert.equal(posTiny.signedDisplay, '+<0.00000001 SPYB');
    assert.equal(posTiny.differenceNote, 'Difference <0.00000001 SPYB');

    const negTiny = formatComparisonDelta(-1n, 'SPYB');
    assert.equal(negTiny.sign, -1);
    assert.equal(negTiny.isTiny, true);
    assert.equal(negTiny.signedDisplay, '-<0.00000001 SPYB');
    assert.ok(!negTiny.signedDisplay.includes('-0'));

    const negZeroCheck = formatTokenDisplay(-1n, 'SPYB');
    assert.equal(negZeroCheck, '-<0.00000001 SPYB');
    assert.ok(!negZeroCheck.includes('-0 '));

    // Rounded collision at 6 decimals escalates precision up to 8 decimals
    const pair = formatDistinctPair(340_000_000_000_000_000n, 340_000_020_000_000_000n, 'SPYB');
    assert.notEqual(pair.aText, pair.bText);
    assert.equal(pair.decimalsUsed, 8);
  });

  it('T27: Stale price (>5m), wrong token, 0 price, or future timestamp hides USD while keeping SPYB intact', () => {
    const nowSec = REF_RECEIVED_SEC;
    const staleIso = new Date((nowSec - 301) * 1000).toISOString();
    const futureIso = new Date((nowSec + 10) * 1000).toISOString();
    const freshIso = new Date((nowSec - 30) * 1000).toISOString();

    assert.equal(
      verifyTokenPriceResponse(
        { prices: [{ network: 'bsc', address: PINS.spybAddress, usdPrice: 732.7, lastUpdatedAt: staleIso }] },
        'SPYB',
        nowSec,
      ).ok,
      false,
    );
    assert.equal(
      verifyTokenPriceResponse(
        { prices: [{ network: 'bsc', address: PINS.wbnbAddress, usdPrice: 453.7, lastUpdatedAt: freshIso }] },
        'SPYB',
        nowSec,
      ).ok,
      false,
    );
    assert.equal(
      verifyTokenPriceResponse(
        { prices: [{ network: 'bsc', address: PINS.spybAddress, usdPrice: 0, lastUpdatedAt: freshIso }] },
        'SPYB',
        nowSec,
      ).ok,
      false,
    );
    assert.equal(
      verifyTokenPriceResponse(
        { prices: [{ network: 'bsc', address: PINS.spybAddress, usdPrice: 732.7, lastUpdatedAt: futureIso }] },
        'SPYB',
        nowSec,
      ).ok,
      false,
    );
    assert.equal(formatUsdEquivalent(REF_BEBOP_AMOUNT, 0), null);
  });

  it('T28: Valid USD price applies once directly to atomic difference without pre-rounding distortion', () => {
    assert.equal(formatUsdEquivalent(10n ** 19n, 1.25e-10, { decimals: 9 }), '≈$1.25');
    const nowSec = REF_RECEIVED_SEC;
    const freshIso = new Date((nowSec - 15) * 1000).toISOString();
    const check = verifyTokenPriceResponse(
      { prices: [{ network: 'bsc', address: PINS.spybAddress, usdPrice: 732.71348514, lastUpdatedAt: freshIso }] },
      'SPYB',
      nowSec,
    );
    assert.equal(check.ok, true);

    // Exact atomic delta: 0.002914376471097943 * 732.71348514 = $2.13540... -> ≈+$2.14
    const deltaUsd = formatUsdEquivalent(REF_EXPECTED_DELTA_WRAP, check.price.usdPrice, { signed: true });
    assert.equal(deltaUsd, '≈+$2.14');

    // Tiny negative atomic amount never renders "-$0.00"
    const tinyNegUsd = formatUsdEquivalent(-1n, check.price.usdPrice, { signed: true });
    assert.equal(tinyNegUsd, '≈-<$0.01');
  });

  it('T45: Switching provider twice updates both quantities and baseline copy with ZERO new quote requests', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const initial = makeReadyDualState({ wallMs, monoMs });
    const genBefore = initial.generation;

    // Switch 1: Fynd -> Bebop
    const switched1 = switchProvider(initial, 'bebop', wallMs + 2_000, monoMs + 2_000);
    assert.equal(switched1.generation, genBefore, 'Zero new quote generation on local switch');
    assert.equal(switched1.intent.preferredProvider, 'bebop');
    assert.equal(switched1.baselineProvider, 'fynd');
    const view1 = deriveCompareView(switched1, wallMs + 2_000, monoMs + 2_000);
    assert.equal(view1.activeProvider, 'bebop');
    assert.equal(view1.wrapDisplay, '≈0.340662 SPYB');
    assert.equal(view1.baselineLine, '≈+0.002914 SPYB vs Fynd');

    // Switch 2: Bebop -> Fynd
    const switched2 = switchProvider(switched1, 'fynd', wallMs + 4_000, monoMs + 4_000);
    assert.equal(switched2.generation, genBefore, 'Still zero new quote generation');
    assert.equal(switched2.intent.preferredProvider, 'fynd');
    assert.equal(switched2.baselineProvider, 'bebop');
    const view2 = deriveCompareView(switched2, wallMs + 4_000, monoMs + 4_000);
    assert.equal(view2.activeProvider, 'fynd');
    assert.equal(view2.wrapDisplay, '≈0.337748 SPYB');
    assert.equal(view2.baselineLine, '≈-0.002914 SPYB vs Bebop');
  });

  it('T46: Undo during in-flight AAPLB request restores SPYB+Bebop cleanly and drops late AAPLB response', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const spybFynd = makeReadyDualState({ wallMs, monoMs });
    const spybBebop = switchProvider(spybFynd, 'bebop', wallMs + 1_000, monoMs + 1_000);

    // Move to AAPLB (in-flight generation G_aaplb)
    const moved = changeIntent(
      spybBebop,
      { asset: 'AAPLB', preset: 250, preferredProvider: 'bebop' },
      wallMs + 2_000,
      monoMs + 2_000,
    );
    assert.equal(moved.ok, true);
    const aaplbGen = moved.state.generation;
    assert.equal(moved.state.phase, 'loading');

    // Immediately Undo before AAPLB returns
    const undone = undoLastIntent(moved.state, wallMs + 3_000, monoMs + 3_000);
    assert.equal(undone.needsRefresh, false);
    assert.equal(undone.state.intent.asset, 'SPYB');
    assert.equal(undone.state.intent.preferredProvider, 'bebop');
    assert.equal(undone.state.phase, 'ready');
    assert.equal(undone.state.undoHistory, null);

    // Late AAPLB read_ready arrives for cancelled aaplbGen -> MUST be ignored without polluting state
    const afterLate = applyCompareReadReady(
      undone.state,
      {
        generation: aaplbGen,
        asset: 'AAPLB',
        preset: 250,
        bsc: makeSyntheticPublicBsc(),
        price: null,
        supportedProviders: ['fynd'],
        providerStatuses: {
          fynd: { status: 'verified' },
          bebop: { status: 'unsupported_by_config', reason: 'Fynd only for AAPLB' },
        },
        unknownProviders: [],
        quotes: { fynd: makeSyntheticPublicQuote('fynd', { asset: 'AAPLB' }) },
      },
      wallMs + 4_000,
      monoMs + 4_000,
    );
    assert.equal(afterLate.intent.asset, 'SPYB');
    assert.equal(afterLate.intent.preferredProvider, 'bebop');
    assert.equal(afterLate.snapshot.asset, 'SPYB');
    assert.equal(afterLate.phase, 'ready');
  });

  it('T47: Undo after saved snapshot expired restores ONLY selection with no stale comparison', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const spybBebop = switchProvider(makeReadyDualState({ wallMs, monoMs }), 'bebop', wallMs + 1_000, monoMs + 1_000);

    const moved = changeIntent(
      spybBebop,
      { asset: 'AAPLB', preset: 250, preferredProvider: 'bebop' },
      wallMs + 2_000,
      monoMs + 2_000,
    );
    assert.equal(moved.ok, true);

    // Advance 90 seconds so saved SPYB snapshot (60s Bebop / 60s Permit2) has expired
    const undone = undoLastIntent(moved.state, wallMs + 90_000, monoMs + 90_000);
    assert.equal(undone.needsRefresh, true);
    assert.equal(undone.state.intent.asset, 'SPYB');
    assert.equal(undone.state.intent.preferredProvider, 'bebop');
    assert.equal(undone.state.phase, 'loading');
    assert.equal(undone.state.undoNotice, null, 'Must not show Quotes refreshed before refresh succeeds');
    assert.equal(undone.state.pendingUndoRefreshNotice, true);
    assert.equal(Object.keys(undone.state.snapshot.quotes).length, 0);
    assert.equal(deriveCompareView(undone.state, wallMs + 90_000, monoMs + 90_000).mode, 'inactive');

    // Finalizing with fresh quotes/builds promotes "Quotes refreshed"
    const freshWall = wallMs + 91_000;
    const freshMono = monoMs + 91_000;
    const freshSec = Math.floor(freshWall / 1000);
    const freshBsc = makeSyntheticPublicBsc({
      observedAtSec: freshSec,
      observedWallMs: freshWall,
      observedMonoMs: freshMono,
      blockTimestampSec: freshSec - 1,
    });
    const baseFreshQ = makeSyntheticPublicQuote('fynd', {
      receivedAtSec: freshSec,
      receivedWallMs: freshWall,
      receivedMonoMs: freshMono,
      expirySec: freshSec + 300,
    });
    const freshFyndQ = {
      ...baseFreshQ,
      binding: { ...baseFreshQ.binding, generation: undone.state.generation },
    };
    const freshFyndB = makeSyntheticPublicBuild(freshFyndQ, {
      permit2DeadlineSec: freshSec + 60,
      builtWallMs: freshWall,
      builtMonoMs: freshMono,
    });
    let refreshed = applyCompareReadReady(
      undone.state,
      {
        generation: undone.state.generation,
        asset: 'SPYB',
        preset: 250,
        bsc: freshBsc,
        price: null,
        supportedProviders: ['fynd'],
        providerStatuses: {
          fynd: { status: 'verified' },
          bebop: { status: 'unavailable', code: 'quote_missing', detail: 'One quote unavailable' },
        },
        unknownProviders: [],
        quotes: { fynd: freshFyndQ },
      },
      freshWall,
      freshMono,
    );
    refreshed = applyBuildBatchResult(
      refreshed,
      { generation: refreshed.generation, results: { fynd: { ok: true, summary: freshFyndB } } },
      freshWall,
      freshMono,
    );
    assert.equal(refreshed.phase, 'single_provider');
    assert.equal(refreshed.undoNotice, 'Quotes refreshed');
    assert.equal(refreshed.pendingUndoRefreshNotice, false);
  });

  it('T48: Initial TTL boundaries allow >=15s and enforce per-provider caps (Bebop <=120s, Fynd <=360s)', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    // 14s rejected, 15s accepted
    const r14 = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ bebopExpirySec: REF_RECEIVED_SEC + 14, fyndExpirySec: REF_RECEIVED_SEC + 14 }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(r14.ok, true);
    assert.equal(r14.providers.bebop.status, 'rejected');
    assert.equal(r14.providers.fynd.status, 'rejected');

    const r15 = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ bebopExpirySec: REF_RECEIVED_SEC + 15, fyndExpirySec: REF_RECEIVED_SEC + 15 }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(r15.ok, true);
    assert.equal(r15.providers.bebop.status, 'verified');
    assert.equal(r15.providers.fynd.status, 'verified');

    // Bebop 120s ok, 121s rejected
    const rB120 = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeFynd: false, bebopExpirySec: REF_RECEIVED_SEC + 120 }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(rB120.ok, true);
    assert.equal(rB120.providers.bebop.status, 'verified');

    const rB121 = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeFynd: false, bebopExpirySec: REF_RECEIVED_SEC + 121 }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(rB121.ok, true);
    assert.equal(rB121.providers.bebop.status, 'rejected');

    // Fynd 300s & 360s ok, 361s rejected
    for (const okSec of [300, 360]) {
      const rF = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ includeBebop: false, fyndExpirySec: REF_RECEIVED_SEC + okSec }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(rF.ok, true);
      assert.equal(rF.providers.fynd.status, 'verified');
    }
    const rF361 = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeBebop: false, fyndExpirySec: REF_RECEIVED_SEC + 361 }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(rF361.ok, true);
    assert.equal(rF361.providers.fynd.status, 'rejected');
  });

  it('T49: Remaining <=5s locks switching (refresh_required), <=0s expires, and earlier local Permit2 deadline caps Fynd 300s quote', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    // Set Permit2 deadline to 40s while Fynd quote expires in 300s and Bebop in 60s
    const st = makeReadyDualState({ wallMs, monoMs, fyndPermit2OffsetSec: 40, bebopPermit2OffsetSec: 60 });

    // At +35s -> 5s left on Fynd Permit2 deadline -> refresh_required & switch locked!
    const at5s = applyTimingTick(st, wallMs + 35_000, monoMs + 35_000);
    assert.equal(at5s.phase, 'refresh_required');
    const attemptSwitch = switchProvider(st, 'bebop', wallMs + 35_000, monoMs + 35_000);
    assert.equal(attemptSwitch.phase, 'refresh_required');
    assert.equal(attemptSwitch.intent.preferredProvider, 'fynd', 'Switching locked at <=5s remaining');

    // At +40s -> 0s left on Fynd local Permit2 deadline (even though Fynd quote still has 260s left!)
    const at0s = applyTimingTick(st, wallMs + 40_000, monoMs + 40_000);
    assert.equal(at0s.phase, 'expired');
    assert.equal(at0s.expiryReason, 'permit2_expired');
  });

  it('T50: Backward wall-clock jump never extends TTL; >15s block skew triggers check_device_time; 60s block triggers stale', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const st = makeReadyDualState({ wallMs, monoMs, fyndPermit2OffsetSec: 120, bebopPermit2OffsetSec: 120 });

    // Wall clock jumps BACKWARDS by 120s, while monotonic clock advances 56s (4s left on Bebop 60s TTL)
    const afterJump = evaluateCompareTiming(st.snapshot, wallMs - 120_000, monoMs + 56_000);
    assert.equal(afterJump.status, 'refresh_required', 'Backward wall clock must never extend TTL');

    // Block observed >= 60s ago triggers stale (with longer quotes/permit2 so block staleness wins)
    const longSt = makeReadyDualState({ wallMs, monoMs, fyndPermit2OffsetSec: 120, bebopPermit2OffsetSec: 120 });
    // Extend bebop expiry in snapshot to 100s to isolate 60s block staleness
    const longBebop = makeSyntheticPublicQuote('bebop', {
      receivedAtSec: REF_RECEIVED_SEC,
      receivedWallMs: wallMs,
      receivedMonoMs: monoMs,
      expirySec: REF_RECEIVED_SEC + 100,
    });
    const longSnap = {
      ...longSt.snapshot,
      quotes: { ...longSt.snapshot.quotes, bebop: longBebop },
      builds: { ...longSt.snapshot.builds, bebop: makeSyntheticPublicBuild(longBebop, { permit2DeadlineSec: REF_RECEIVED_SEC + 120, builtWallMs: wallMs, builtMonoMs: monoMs }) },
    };
    const at60s = evaluateCompareTiming(longSnap, wallMs + 60_000, monoMs + 60_000);
    assert.equal(at60s.status, 'stale');
    if (at60s.status === 'stale') {
      assert.equal(at60s.reason, 'block_stale');
    }

    // 16s skew between device wall clock and block timestamp triggers check_device_time
    const skewed = makeReadyDualState({ wallMs, monoMs, bscBlockTsSec: REF_RECEIVED_SEC - 16 });
    assert.equal(skewed.phase, 'check_device_time');
  });

  it('T51: Offline clears comparison, online does not auto-restore, and pagehide/BFCache wipes state while preserving 429 cooldowns', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const ready = makeReadyDualState({ wallMs, monoMs });
    const withCooldown: CutlineState = {
      ...ready,
      cooldowns: { 'quote:SPYB:250': wallMs + 30_000 },
      retryAfterUntilMs: wallMs + 30_000,
      inspector: { ...ready.inspector, inputText: PINS.exampleReceiptTxHash },
    };

    const off = applyOfflineTransition(withCooldown);
    assert.equal(off.phase, 'offline');
    assert.equal(deriveCompareView(off, wallMs + 1000, monoMs + 1000).mode, 'inactive');

    const backOn = applyOnlineTransition(off);
    assert.equal(backOn.phase, 'refresh_required');
    assert.equal(deriveCompareView(backOn, wallMs + 2000, monoMs + 2000).mode, 'inactive');

    const wiped = resetStateForPageLifecycle(withCooldown, wallMs + 5_000);
    assert.equal(wiped.undoHistory, null);
    assert.equal(wiped.lastObserved, null);
    assert.equal(wiped.inspector.inputText, '');
    assert.equal(Object.keys(wiped.snapshot.quotes).length, 0);
    assert.equal(wiped.cooldowns['quote:SPYB:250'], wallMs + 30_000);
    assert.equal(wiped.phase, 'rate_limited');
  });

  it('T61: Expired-Undo failure or offline clears pendingUndoRefreshNotice and never displays stale Quotes refreshed', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const spybBebop = switchProvider(makeReadyDualState({ wallMs, monoMs }), 'bebop', wallMs + 1_000, monoMs + 1_000);
    const moved = changeIntent(
      spybBebop,
      { asset: 'AAPLB', preset: 250, preferredProvider: 'bebop' },
      wallMs + 2_000,
      monoMs + 2_000,
    );
    assert.equal(moved.ok, true);
    const undone = undoLastIntent(moved.state, wallMs + 90_000, monoMs + 90_000);
    assert.equal(undone.state.pendingUndoRefreshNotice, true);
    assert.equal(undone.state.undoNotice, null);

    const errored = applyCompareError(undone.state, undone.state.generation, 'unavailable', 'Could not fetch live swap quotes.');
    assert.equal(errored.undoNotice, null);
    assert.equal(errored.pendingUndoRefreshNotice, false);

    const offlined = applyOfflineTransition(undone.state);
    assert.equal(offlined.undoNotice, null);
    assert.equal(offlined.pendingUndoRefreshNotice, false);
  });

  it('T62: Dynamic single-provider Undo CTA label reflects asset vs preset change; baseline Undo stays synced after AAPLB Undo', () => {
    assert.equal(
      getSingleProviderUndoLabel(
        { asset: 'AAPLB', preset: 250, preferredProvider: 'fynd' },
        { asset: 'SPYB', preset: 250, preferredProvider: 'bebop' },
      ),
      'Undo asset change',
    );
    assert.equal(
      getSingleProviderUndoLabel(
        { asset: 'AAPLB', preset: 50, preferredProvider: 'fynd' },
        { asset: 'AAPLB', preset: 250, preferredProvider: 'fynd' },
      ),
      'Undo amount change',
    );
    assert.equal(
      getSingleProviderUndoLabel(
        { asset: 'AAPLB', preset: 250, preferredProvider: 'fynd' },
        { asset: 'AAPLB', preset: 250, preferredProvider: 'bebop' },
      ),
      'Undo',
    );

    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const spybFynd = makeReadyDualState({ wallMs, monoMs });
    const spybBebop = switchProvider(spybFynd, 'bebop', wallMs + 1_000, monoMs + 1_000);
    const moved = changeIntent(
      spybBebop,
      { asset: 'AAPLB', preset: 250, preferredProvider: 'bebop' },
      wallMs + 2_000,
      monoMs + 2_000,
    );
    assert.equal(moved.ok, true);
    const backToBebop = undoLastIntent(moved.state, wallMs + 3_000, monoMs + 3_000);
    const viewBebop = deriveCompareView(backToBebop.state, wallMs + 3_000, monoMs + 3_000);
    assert.equal(backToBebop.state.baselineProvider, 'fynd');
    assert.equal(hasUndoAction(backToBebop.state, viewBebop), true, 'Undo remains synced when baselineProvider is active');

    // Second Undo restores initial Fynd cleanly and hides Undo again
    const backToFynd = undoLastIntent(backToBebop.state, wallMs + 4_000, monoMs + 4_000);
    const viewFynd = deriveCompareView(backToFynd.state, wallMs + 4_000, monoMs + 4_000);
    assert.equal(backToFynd.state.intent.preferredProvider, 'fynd');
    assert.equal(backToFynd.state.baselineProvider, null);
    assert.equal(hasUndoAction(backToFynd.state, viewFynd), false);
  });

  it('T63: Zero-quote snapshot surfaces rejected provider detail & selector instead of generic fallback', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    let st = createInitialState({ asset: 'AAPLB', preset: 250, preferredProvider: 'fynd' });
    st = startRefreshGeneration(st, wallMs);
    const res = applyCompareReadReady(
      st,
      {
        generation: st.generation,
        asset: 'AAPLB',
        preset: 250,
        bsc: makeSyntheticPublicBsc({ observedAtSec: REF_RECEIVED_SEC, observedWallMs: wallMs, observedMonoMs: monoMs }),
        price: null,
        supportedProviders: ['fynd'],
        providerStatuses: {
          fynd: { status: 'rejected', code: 'unknown_selector', detail: 'Unknown route format', selector: '0xdeadbeef' },
          bebop: { status: 'unsupported_by_config', reason: 'Bebop is not configured for AAPLB' },
        },
        unknownProviders: [],
        quotes: {},
      },
      wallMs,
      monoMs,
    );
    assert.equal(res.phase, 'unavailable');
    assert.match(res.statusMessage, /AAPLB unavailable: Fynd returned Unknown route format \(0xdeadbeef\)\./);
  });

  it('T64: Tab 1 Group 3 remains inspectable as Last observed on refresh_required/expired/stale while switching stays locked', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const ready = makeReadyDualState({ wallMs, monoMs, fyndPermit2OffsetSec: 40, bebopPermit2OffsetSec: 60 });

    // Inline toggle selects Bebop calls while hero remains on Fynd
    const liveView = deriveCompareView(ready, wallMs + 2_000, monoMs + 2_000);
    const toggled = selectInspectedBundleProvider(ready, liveView, 'bebop');
    assert.equal(toggled.provider, 'bebop');
    assert.equal(toggled.isLastObserved, false);

    // At +36s -> refresh_required (switchLocked=true), Group 3 stays visible as Last observed
    const refReq = applyTimingTick(ready, wallMs + 36_000, monoMs + 36_000);
    const refReqView = deriveCompareView(refReq, wallMs + 36_000, monoMs + 36_000);
    assert.equal(refReq.phase, 'refresh_required');
    assert.equal(refReqView.switchLocked, true);
    const inspectedRefReq = selectInspectedBundleProvider(refReq, refReqView, null);
    assert.equal(inspectedRefReq.provider, 'fynd');
    assert.equal(inspectedRefReq.isLastObserved, true);

    // At +45s -> expired, Group 3 STILL visible as Last observed
    const expired = applyTimingTick(ready, wallMs + 45_000, monoMs + 45_000);
    const expiredView = deriveCompareView(expired, wallMs + 45_000, monoMs + 45_000);
    assert.equal(expired.phase, 'expired');
    assert.equal(expiredView.switchLocked, true);
    const inspectedExp = selectInspectedBundleProvider(expired, expiredView, 'bebop');
    assert.equal(inspectedExp.provider, 'bebop');
    assert.equal(inspectedExp.isLastObserved, true);
  });

  it('T65: Off-chain expiry suppresses Permit2 suffix on <5s skew while syncing countdown to effSec, and shows (Permit2 Ns) when >=5s below quote TTL', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    // Bebop quote 60s, Permit2 58s (2s skew < 5s) -> suppress (Permit2 ...), clamp Bebop to 56s to match Inspector Active (56s remaining)
    const smallSkew = makeReadyDualState({ wallMs, monoMs, fyndPermit2OffsetSec: 58, bebopPermit2OffsetSec: 58 });
    const txtSmall = formatOffchainExpiryText(smallSkew, wallMs + 2_000, monoMs + 2_000);
    const inspSmall = formatBundleExpiryStatus(smallSkew, wallMs + 2_000, monoMs + 2_000);
    assert.equal(txtSmall, 'Fynd 298s, Bebop 56s');
    assert.equal(inspSmall, 'Active (56s remaining)');
    assert.ok(!txtSmall.includes('local'));
    assert.ok(!txtSmall.includes('Permit2'));

    // Bebop quote 60s, Permit2 45s (15s skew >= 5s) -> show (Permit2 43s) matching Inspector Active (43s remaining)
    const bigSkew = makeReadyDualState({ wallMs, monoMs, fyndPermit2OffsetSec: 45, bebopPermit2OffsetSec: 45 });
    const txtBig = formatOffchainExpiryText(bigSkew, wallMs + 2_000, monoMs + 2_000);
    const inspBig = formatBundleExpiryStatus(bigSkew, wallMs + 2_000, monoMs + 2_000);
    assert.equal(txtBig, 'Fynd 298s, Bebop 58s (Permit2 43s)');
    assert.equal(inspBig, 'Active (43s remaining)');
  });

  it('T66: formatUtcDateTime includes YYYY-MM-DD, receipt heading shows 429 retryAfterSec, and offline aborts active Tab 2 check', () => {
    assert.equal(formatUtcDateTime(REF_RECEIVED_SEC), '2026-12-19 06:15:30 UTC');

    assert.equal(
      formatReceiptHeading({
        status: 'index_unavailable',
        label: 'Index unavailable',
        receipt: null,
        galileoHealth: null,
        matchedNullifiers: 0,
        totalNullifiers: 0,
        observedAtSec: REF_RECEIVED_SEC,
        rpcEndpoint: null,
        retryAfterSec: 12,
      }),
      'Index unavailable (rate limited; retry in 12s)',
    );

    let st = createInitialState();
    st = setInspectorInputText(st, PINS.exampleReceiptTxHash);
    const started = startInspectorCheck(st);
    assert.equal(started.shouldFetch, true);
    assert.equal(started.state.inspector.phase, 'checking');

    const offlined = applyOfflineTransition(started.state);
    assert.equal(offlined.phase, 'offline');
    assert.equal(offlined.inspector.phase, 'done');
    assert.equal(offlined.inspector.record?.reason, 'offline');
    assert.equal(offlined.inspector.requestId, started.requestId + 1);
  });

  it('T70: Hero causal minBuy clause formats both inverted directions accurately and Tab 1 ARM static wrap note is present', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const baseState = makeReadyDualState({ wallMs, monoMs });
    const withPrice: CutlineState = {
      ...baseState,
      snapshot: {
        ...baseState.snapshot,
        price: {
          asset: 'SPYB',
          address: PINS.spybAddress,
          usdPrice: 732.71348514,
          lastUpdatedAt: new Date((REF_RECEIVED_SEC - 30) * 1000).toISOString(),
          lastUpdatedAtSec: REF_RECEIVED_SEC - 30,
        },
      },
    };

    // Lower-wrap active (Fynd), alt.buy (Bebop) < cur.buy (Fynd)
    const fyndViewWithPrice = deriveCompareView(withPrice, wallMs + 1_000, monoMs + 1_000);
    assert.equal(
      formatHeroReasonText(withPrice, fyndViewWithPrice, wallMs + 1_000),
      'Bebop wraps ≈0.002914 SPYB more (≈$2.14): lower quote, higher minBuy wrap.',
    );

    const fyndViewNoPrice = deriveCompareView(baseState, wallMs + 1_000, monoMs + 1_000);
    assert.equal(
      formatHeroReasonText(baseState, fyndViewNoPrice, wallMs + 1_000),
      'Bebop wraps ≈0.002914 SPYB more: lower quote, higher minBuy wrap.',
    );

    // Higher-wrap active (Bebop), alt.buy (Fynd) > cur.buy (Bebop)
    const switchedWithPrice = switchProvider(withPrice, 'bebop', wallMs + 2_000, monoMs + 2_000);
    const bebopViewWithPrice = deriveCompareView(switchedWithPrice, wallMs + 2_000, monoMs + 2_000);
    assert.equal(
      formatHeroReasonText(switchedWithPrice, bebopViewWithPrice, wallMs + 2_000),
      'Fynd quotes higher (≈0.341159 vs ≈0.340662), but wraps ≈0.002914 SPYB less at minBuy (≈$2.14).',
    );

    const switchedNoPrice = switchProvider(baseState, 'bebop', wallMs + 2_000, monoMs + 2_000);
    const bebopViewNoPrice = deriveCompareView(switchedNoPrice, wallMs + 2_000, monoMs + 2_000);
    assert.equal(
      formatHeroReasonText(switchedNoPrice, bebopViewNoPrice, wallMs + 2_000),
      'Fynd quotes higher (≈0.341159 vs ≈0.340662), but wraps ≈0.002914 SPYB less at minBuy.',
    );

    assert.equal(
      ARM_STATIC_WRAP_NOTE,
      'ARM binds static wrap to minBuyAmount; any fill above minBuyAmount depends on opaque router settlement (not verified).',
    );
  });

  it('T71: Off-chain quote uses USD ref HH:MM:SS UTC and header/Inspector countdown seconds stay synced on shared tick', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const baseState = makeReadyDualState({ wallMs, monoMs });
    // Simulate BSC observed 1s earlier than quotes (creating 1s BSC staleness lead over Bebop TTL)
    const bscEarlierState: CutlineState = {
      ...baseState,
      snapshot: {
        ...baseState.snapshot,
        bsc: {
          ...baseState.snapshot.bsc!,
          observedWallMs: wallMs - 1_000,
          observedMonoMs: monoMs - 1_000,
        },
        price: {
          asset: 'SPYB',
          address: PINS.spybAddress,
          usdPrice: 732.71348514,
          lastUpdatedAt: new Date((REF_RECEIVED_SEC - 30) * 1000).toISOString(),
          lastUpdatedAtSec: REF_RECEIVED_SEC - 30, // 06:15:00 UTC
        },
      },
    };

    const tickWall = wallMs + 5_000;
    const tickMono = monoMs + 5_000;
    const view = deriveCompareView(bscEarlierState, tickWall, tickMono);
    const quoteLine = formatOffchainQuoteLine(bscEarlierState, view);
    assert.ok(quoteLine.includes('USD ref 06:15:00 UTC'), `Expected USD ref timestamp, got: ${quoteLine}`);
    assert.ok(!quoteLine.includes(' at 06:15:00 UTC'), `Must not use ambiguous "at" timestamp: ${quoteLine}`);

    const headerExpiry = formatOffchainExpiryText(bscEarlierState, tickWall, tickMono);
    const inspectorExpiry = formatBundleExpiryStatus(bscEarlierState, tickWall, tickMono);
    assert.equal(headerExpiry, 'Fynd 295s, Bebop 54s');
    assert.equal(inspectorExpiry, 'Active (54s remaining)');

    // Refresh-required window (<=5s) also matches identically
    const refReqWall = wallMs + 56_000;
    const refReqMono = monoMs + 56_000;
    assert.equal(formatOffchainExpiryText(bscEarlierState, refReqWall, refReqMono), 'Expires in 3s');
    assert.equal(formatBundleExpiryStatus(bscEarlierState, refReqWall, refReqMono), 'Refresh required (3s remaining)');
  });

  it('T72: Tab 2 bytecode summary appends (proxy) for 1..200 B PA/ERC20Forwarder and CSS enforces #inspector-toggle:focus-visible & neutral single-provider Undo', () => {
    assert.equal(
      formatContractBytecodeSummary({ protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 }),
      'PA 100 B (proxy), ERC20Forwarder 100 B (proxy), GenericCallForwarder 3829 B',
    );
    assert.equal(
      formatContractBytecodeSummary({ protocolAdapter: 1, forwarder: 200, genericCallForwarder: 100 }),
      'PA 1 B (proxy), ERC20Forwarder 200 B (proxy), GenericCallForwarder 100 B',
    );
    assert.equal(
      formatContractBytecodeSummary({ protocolAdapter: 0, forwarder: 201, genericCallForwarder: 3829 }),
      'PA 0 B, ERC20Forwarder 201 B, GenericCallForwarder 3829 B',
    );

    const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
    const css = readFileSync(resolve(repoRoot, 'src/styles.css'), 'utf8');
    assert.match(css, /#inspector-toggle:focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--ink\);/);
    assert.match(css, /#undo-btn\[data-variant="secondary"\]\s*\{[\s\S]*?background-color:\s*var\(--canvas-soft\);/);
  });

  it('T73: Unverified routes failing outputM, bindingToken, digest, or generation are excluded from Tab 1 table, calls toggle, copy summary, and post-expiry Last observed', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    const tamperedOutputM = REF_BEBOP_AMOUNT + 1n;

    const buildMutations = [
      {
        name: 'outputM',
        mutate: (bebopQ: ReturnType<typeof makeSyntheticPublicQuote>) =>
          makeSyntheticPublicBuild(bebopQ, {
            outputM: tamperedOutputM,
            permit2DeadlineSec: REF_RECEIVED_SEC + 60,
            builtWallMs: wallMs,
            builtMonoMs: monoMs,
          }),
      },
      {
        name: 'bindingToken',
        mutate: (bebopQ: ReturnType<typeof makeSyntheticPublicQuote>) =>
          makeSyntheticPublicBuild(bebopQ, {
            permit2DeadlineSec: REF_RECEIVED_SEC + 60,
            builtWallMs: wallMs,
            builtMonoMs: monoMs,
            binding: { ...bebopQ.binding, bindingToken: 'tampered-token-0123456789abcdef' },
          }),
      },
      {
        name: 'callDigest',
        mutate: (bebopQ: ReturnType<typeof makeSyntheticPublicQuote>) =>
          makeSyntheticPublicBuild(bebopQ, {
            permit2DeadlineSec: REF_RECEIVED_SEC + 60,
            builtWallMs: wallMs,
            builtMonoMs: monoMs,
            binding: { ...bebopQ.binding, callDigest: `0x${'ee'.repeat(32)}` },
          }),
      },
      {
        name: 'generation',
        mutate: (bebopQ: ReturnType<typeof makeSyntheticPublicQuote>, gen: number) =>
          makeSyntheticPublicBuild(bebopQ, {
            permit2DeadlineSec: REF_RECEIVED_SEC + 60,
            builtWallMs: wallMs,
            builtMonoMs: monoMs,
            binding: { ...bebopQ.binding, generation: gen + 9 },
          }),
      },
    ] as const;

    for (const tc of buildMutations) {
      let st = createInitialState({ asset: 'SPYB', preset: 250, preferredProvider: 'fynd' });
      st = startRefreshGeneration(st, wallMs);
      const bsc = makeSyntheticPublicBsc({
        observedAtSec: REF_RECEIVED_SEC,
        observedWallMs: wallMs,
        observedMonoMs: monoMs,
        blockTimestampSec: REF_RECEIVED_SEC - 1,
      });
      const fyndQ = makeSyntheticPublicQuote('fynd', {
        receivedAtSec: REF_RECEIVED_SEC,
        receivedWallMs: wallMs,
        receivedMonoMs: monoMs,
        expirySec: REF_FYND_EXPIRY_SEC,
      });
      const bebopQ = makeSyntheticPublicQuote('bebop', {
        receivedAtSec: REF_RECEIVED_SEC,
        receivedWallMs: wallMs,
        receivedMonoMs: monoMs,
        expirySec: REF_BEBOP_EXPIRY_SEC,
      });
      const fyndB = makeSyntheticPublicBuild(fyndQ, {
        permit2DeadlineSec: REF_RECEIVED_SEC + 60,
        builtWallMs: wallMs,
        builtMonoMs: monoMs,
      });
      const bebopB = tc.mutate(bebopQ, st.generation);

      st = applyCompareReadReady(
        st,
        {
          generation: st.generation,
          asset: 'SPYB',
          preset: 250,
          bsc,
          price: null,
          supportedProviders: ['fynd', 'bebop'],
          providerStatuses: { fynd: { status: 'verified' }, bebop: { status: 'verified' } },
          unknownProviders: [],
          quotes: { fynd: fyndQ, bebop: bebopQ },
        },
        wallMs,
        monoMs,
      );
      st = applyBuildBatchResult(
        st,
        {
          generation: st.generation,
          results: {
            fynd: { ok: true, summary: fyndB },
            bebop: { ok: true, summary: bebopB },
          },
        },
        wallMs,
        monoMs,
      );

      assert.deepEqual(getVerifiedJoinedProviders(st.snapshot), ['fynd'], `${tc.name}: only Fynd verified`);
      assert.equal(st.phase, 'single_provider', `${tc.name}: degrades to single_provider`);
      const view = deriveCompareView(st, wallMs + 1_000, monoMs + 1_000);
      assert.equal(view.mode, 'single');
      assert.equal(view.activeProvider, 'fynd');
      assert.equal(view.singleProviderTitle, 'Bebop excluded');
      assert.equal(view.unavailableReason, 'Local build verification mismatch');

      // Tab 1 route table: Bebop shows only exclusion reason, never tampered amounts
      const fyndRow = getObservedRouteRowModel(st, view, 'fynd');
      const bebopRow = getObservedRouteRowModel(st, view, 'bebop');
      assert.equal(fyndRow.verified, true);
      assert.equal(bebopRow.verified, false, `${tc.name}: Bebop row must not be verified`);
      if (!bebopRow.verified) {
        assert.equal(bebopRow.statusLabel, 'Excluded');
        assert.equal(bebopRow.reasonText, 'Local build verification mismatch');
      }

      // Tab 1 calls switcher & detail: cannot override to Bebop
      const inspected = selectInspectedBundleProvider(st, view, 'bebop');
      assert.equal(inspected.provider, 'fynd', `${tc.name}: Bebop calls must not be selectable`);
      assert.equal(inspected.isLastObserved, false);

      // Copy public summary: excludes tampered amounts and states exclusion reason only
      const copy = buildPublicSummaryCopyText(st, wallMs + 1_000, monoMs + 1_000);
      assert.ok(copy.includes(REF_FYND_MIN.toString()), `${tc.name}: Fynd verified amount remains`);
      assert.ok(!copy.includes(tamperedOutputM.toString()), `${tc.name}: tampered outputM must not appear`);
      assert.ok(!copy.includes(REF_BEBOP_AMOUNT.toString()), `${tc.name}: unverified Bebop amount must not appear`);
      assert.ok(
        copy.includes('Bebop: excluded (Local build verification mismatch)'),
        `${tc.name}: exclusion reason must appear in summary`,
      );

      // Post-expiry Last observed: still excludes Bebop even when userOverride='bebop'
      const expired = applyTimingTick(st, wallMs + 70_000, monoMs + 70_000);
      const expiredView = deriveCompareView(expired, wallMs + 70_000, monoMs + 70_000);
      const inspectedExp = selectInspectedBundleProvider(expired, expiredView, 'bebop');
      assert.equal(inspectedExp.provider, 'fynd', `${tc.name}: post-expiry must still exclude Bebop`);
      assert.equal(inspectedExp.isLastObserved, true);
    }
  });

  it('T75: Undo during in-flight load terminates discarded workers & timers and gates stale ErrorEvent/MessageEvent on spawn generation + instance identity', () => {
    const markerA = {};
    const markerB = {};
    assert.equal(isCurrentWorkerEvent(3, 3, markerA, markerA), true);
    assert.equal(isCurrentWorkerEvent(2, 3, markerA, markerA), false);
    assert.equal(isCurrentWorkerEvent(3, 3, markerA, markerB), false);
    assert.equal(isCurrentWorkerEvent(3, 3, markerA, null), false);

    type Listener = (ev: unknown) => void;
    class FakeWorker {
      readonly url: string;
      readonly name: string;
      readonly listeners = new Map<string, Listener[]>();
      terminated = false;
      posted: unknown[] = [];

      constructor(url: URL | string, opts?: { name?: string }) {
        this.url = String(url);
        this.name = opts?.name ?? '';
        spawnedWorkers.push(this);
      }

      addEventListener(type: string, fn: Listener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }

      postMessage(msg: unknown): void {
        this.posted.push(msg);
      }

      emit(type: string, ev: unknown): void {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(ev);
        }
      }

      terminate(): void {
        this.terminated = true;
      }
    }

    const spawnedWorkers: FakeWorker[] = [];
    const activeTimers = new Set<number>();
    let nextTimerId = 1;

    const origWorker = globalThis.Worker;
    const origWindow = (globalThis as Record<string, unknown>)['window'];
    const origDateNow = Date.now;

    const fakeNowMs = REF_RECEIVED_SEC * 1000;
    try {
      Date.now = () => fakeNowMs;
      (globalThis as Record<string, unknown>)['Worker'] = FakeWorker;
      (globalThis as Record<string, unknown>)['window'] = {
        setTimeout: () => {
          const id = nextTimerId++;
          activeTimers.add(id);
          return id;
        },
        clearTimeout: (id: number) => {
          activeTimers.delete(id);
        },
      };

      // 1. Initial SPYB load succeeds
      runRefresh({ resetWasmRetry: true });
      const spybNet = spawnedWorkers.find((w) => w.name === 'cutline-network-compare')!;
      const spybArm = spawnedWorkers.find((w) => w.name === 'cutline-arm')!;
      const startMsg1 = spybNet.posted.find(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'start_compare',
      ) as { generation: number };
      const gen1 = startMsg1.generation;

      const monoNow = performance.timeOrigin + performance.now();
      const bsc = makeSyntheticPublicBsc({
        observedAtSec: REF_RECEIVED_SEC,
        observedWallMs: fakeNowMs,
        observedMonoMs: monoNow,
        blockTimestampSec: REF_RECEIVED_SEC - 1,
      });
      const fyndQBase = makeSyntheticPublicQuote('fynd', {
        receivedAtSec: REF_RECEIVED_SEC,
        receivedWallMs: fakeNowMs,
        receivedMonoMs: monoNow,
        expirySec: REF_FYND_EXPIRY_SEC,
      });
      const fyndQ = { ...fyndQBase, binding: { ...fyndQBase.binding, generation: gen1 } };
      const fyndB = makeSyntheticPublicBuild(fyndQ, {
        permit2DeadlineSec: REF_RECEIVED_SEC + 60,
        builtWallMs: fakeNowMs,
        builtMonoMs: monoNow,
      });

      spybNet.emit('message', {
        data: {
          type: 'compare_read_ready',
          generation: gen1,
          asset: 'SPYB',
          preset: 250,
          bsc,
          price: null,
          supportedProviders: ['fynd'],
          providerStatuses: {
            fynd: { status: 'verified' },
            bebop: { status: 'unavailable', code: 'quote_missing', detail: 'One quote unavailable' },
          },
          unknownProviders: [],
          quotes: { fynd: fyndQ },
          cooldowns: {},
        },
      });
      spybArm.emit('message', {
        data: {
          type: 'build_batch_result',
          generation: gen1,
          results: { fynd: { ok: true, summary: fyndB } },
        },
      });
      const summaryBefore = getPublicSummaryText();
      assert.ok(summaryBefore.includes('250 USDT -> SPYB'));
      assert.ok(summaryBefore.includes('Status: Active'));

      // 2. Switch to AAPLB (in-flight loading generation gen2)
      const countBeforeAaplb = spawnedWorkers.length;
      runChangeIntent({ asset: 'AAPLB', preset: 250, preferredProvider: 'fynd' });
      const aaplbNet = spawnedWorkers.slice(countBeforeAaplb).find((w) => w.name === 'cutline-network-compare')!;
      const aaplbArm = spawnedWorkers.slice(countBeforeAaplb).find((w) => w.name === 'cutline-arm')!;
      const startMsg2 = aaplbNet.posted.find(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'start_compare',
      ) as { generation: number };
      const gen2 = startMsg2.generation;
      assert.equal(aaplbNet.terminated, false);
      assert.equal(aaplbArm.terminated, false);
      assert.equal(activeTimers.size, 1, 'In-flight generation timeout must be armed');

      // 3. Immediately Undo while AAPLB is loading -> restores cached SPYB & terminates AAPLB workers + timer
      runUndo();
      assert.equal(aaplbNet.terminated, true, 'Discarded AAPLB network worker must be terminated on Undo');
      assert.equal(aaplbArm.terminated, true, 'Discarded AAPLB arm worker must be terminated on Undo');
      assert.equal(activeTimers.size, 0, 'Discarded generation timer must be cleared on Undo');

      // 4. Fire late synthetic ErrorEvent and MessageEvent on BOTH discarded workers
      aaplbNet.emit('error', new Event('error'));
      aaplbArm.emit('error', new Event('error'));
      aaplbNet.emit('message', {
        data: {
          type: 'compare_read_error',
          generation: gen2,
          code: 'unavailable',
          detail: 'Late AAPLB read failure',
          cooldowns: {},
        },
      });
      aaplbArm.emit('message', {
        data: {
          type: 'build_error',
          generation: gen2,
          code: 'local_build_unavailable',
          detail: 'Late AAPLB build failure',
        },
      });
      // Even a forged message with current generation (gen2 + 1) on the discarded instance must be dropped
      aaplbNet.emit('message', {
        data: {
          type: 'compare_read_error',
          generation: gen2 + 1,
          code: 'unavailable',
          detail: 'Forged generation on stale worker',
          cooldowns: {},
        },
      });

      const summaryAfter = getPublicSummaryText();
      assert.ok(summaryAfter.includes('250 USDT -> SPYB'), `Restored SPYB must remain intact: ${summaryAfter}`);
      assert.ok(summaryAfter.includes('Status: Active'), `Restored Active status must not be cleared: ${summaryAfter}`);
      assert.ok(summaryAfter.includes(REF_FYND_MIN.toString()), 'Restored Fynd wrap amount must remain intact');
    } finally {
      Date.now = origDateNow;
      (globalThis as Record<string, unknown>)['Worker'] = origWorker;
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>)['window'];
      } else {
        (globalThis as Record<string, unknown>)['window'] = origWindow;
      }
    }
  });

  it('T77: Editing #receipt-hash-input clears stale receipt verdict immediately and bumps requestId to drop in-flight replies', () => {
    let st = createInitialState();
    st = setInspectorInputText(st, PINS.exampleReceiptTxHash);
    const started = startInspectorCheck(st);
    assert.equal(started.shouldFetch, true);

    const matchedRecord = {
      status: 'matched' as const,
      label: 'Galileo matched 1/1',
      receipt: null,
      galileoHealth: null,
      matchedNullifiers: 1,
      totalNullifiers: 1,
      observedAtSec: REF_RECEIVED_SEC,
      rpcEndpoint: 'https://bsc-dataseed.binance.org/',
    };

    // Case 1: Completed matched 1/1 verdict -> edit to another syntactically valid 66-char hash
    const done = applyInspectorResult(started.state, started.requestId, matchedRecord);
    assert.equal(done.inspector.phase, 'done');
    assert.equal(done.inspector.record?.label, 'Galileo matched 1/1');

    const editedAfterDone = setInspectorInputText(done, `0x${'1'.repeat(64)}`);
    assert.equal(editedAfterDone.inspector.phase, 'idle');
    assert.equal(editedAfterDone.inspector.record, null);
    assert.equal(editedAfterDone.inspector.requestId, done.inspector.requestId + 1);

    // Case 2: In-flight checking -> edit input bumps requestId and drops late reply
    const editedWhileChecking = setInspectorInputText(started.state, `0x${'2'.repeat(64)}`);
    assert.equal(editedWhileChecking.inspector.phase, 'idle');
    assert.equal(editedWhileChecking.inspector.record, null);
    assert.equal(editedWhileChecking.inspector.requestId, started.requestId + 1);

    const afterLateReply = applyInspectorResult(editedWhileChecking, started.requestId, matchedRecord);
    assert.equal(afterLateReply.inspector.phase, 'idle');
    assert.equal(afterLateReply.inspector.record, null);
  });

  it('T78: Hero provider, CTA row, primary CTA, and ledger amount/unit slots reserve stable desktop widths with responsive resets', () => {
    const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
    const css = readFileSync(resolve(repoRoot, 'src/styles.css'), 'utf8');
    assert.match(css, /\.route-provider\s*\{[\s\S]*?min-width:\s*6ch;/);
    assert.match(css, /\.cta-row\s*\{[\s\S]*?min-width:\s*256px;/);
    assert.match(css, /\.primary-cta\s*\{[\s\S]*?min-width:\s*176px;/);
    assert.match(css, /\.ledger-amount-num\s*\{[\s\S]*?min-width:\s*9\.5ch;/);
    assert.match(css, /\.ledger-amount-unit\s*\{[\s\S]*?min-width:\s*5\.5ch;/);
  });
});
