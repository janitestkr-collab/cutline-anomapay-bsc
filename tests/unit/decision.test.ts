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
  applyCompareReadReady,
  applyOfflineTransition,
  applyOnlineTransition,
  applyTimingTick,
  changeIntent,
  createInitialState,
  deriveCompareView,
  evaluateCompareTiming,
  resetStateForPageLifecycle,
  startRefreshGeneration,
  switchProvider,
  undoLastIntent,
  type CutlineState,
} from '../../src/decision/state.ts';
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
    const nowSec = REF_RECEIVED_SEC;
    const freshIso = new Date((nowSec - 15) * 1000).toISOString();
    const check = verifyTokenPriceResponse(
      { prices: [{ network: 'bsc', address: PINS.spybAddress, usdPrice: 732.71348514, lastUpdatedAt: freshIso }] },
      'SPYB',
      nowSec,
    );
    assert.equal(check.ok, true);

    // Exact atomic delta: 0.002914376471097943 * 732.71348514 = $2.13540... -> ≈$2.14
    const deltaUsd = formatUsdEquivalent(REF_EXPECTED_DELTA_WRAP, check.price.usdPrice, { signed: true });
    assert.equal(deltaUsd, '+≈$2.14');

    // Tiny negative atomic amount never renders "-$0.00"
    const tinyNegUsd = formatUsdEquivalent(-1n, check.price.usdPrice, { signed: true });
    assert.equal(tinyNegUsd, '-≈<$0.01');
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
    assert.equal(view1.baselineLine, '+≈0.002914 SPYB vs Fynd');

    // Switch 2: Bebop -> Fynd
    const switched2 = switchProvider(switched1, 'fynd', wallMs + 4_000, monoMs + 4_000);
    assert.equal(switched2.generation, genBefore, 'Still zero new quote generation');
    assert.equal(switched2.intent.preferredProvider, 'fynd');
    assert.equal(switched2.baselineProvider, 'bebop');
    const view2 = deriveCompareView(switched2, wallMs + 4_000, monoMs + 4_000);
    assert.equal(view2.activeProvider, 'fynd');
    assert.equal(view2.wrapDisplay, '≈0.337748 SPYB');
    assert.equal(view2.baselineLine, '-≈0.002914 SPYB vs Bebop');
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
    assert.equal(undone.state.undoNotice, 'Quotes refreshed');
    assert.equal(Object.keys(undone.state.snapshot.quotes).length, 0);
    assert.equal(deriveCompareView(undone.state, wallMs + 90_000, monoMs + 90_000).mode, 'inactive');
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
});
