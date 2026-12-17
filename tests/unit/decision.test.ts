import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_U128,
  compareTarget,
  computeRulerScale,
  formatUnitsExact,
  parseTargetInput,
  valueToSvgX,
} from '../../src/decision/units.ts';
import {
  applyBscAndQuote,
  applyBuildSuccess,
  applyOfflineTransition,
  applyOnlineTransition,
  applyTimingTick,
  beginTargetDrag,
  createInitialState,
  deriveDecisionView,
  editTargetText,
  endTargetDrag,
  formatMetaLine,
  formatUtcTime,
  resetTargetToSample,
  setTargetAtomic,
  startNewGeneration,
  undoTarget,
  type PublicBscSummary,
  type PublicBuildSummary,
  type PublicQuoteSummary,
} from '../../src/decision/state.ts';
import {
  Q1_BEBOP_AMOUNT,
  Q1_EXPIRY_SEC,
  Q1_RECEIVED_SEC,
  Q2_BEBOP_AMOUNT,
  Q2_EXPIRY_SEC,
  Q2_RECEIVED_SEC,
  installOfflineWasmOnlyFetch,
  makeSyntheticBinding,
} from '../fixtures/synthetic.ts';
import { PINS } from '../../src/read/registry.ts';

installOfflineWasmOnlyFetch();

function makeBuildSummary(
  outputM: bigint,
  generation: number = 1,
  expirySec: number = Q1_EXPIRY_SEC,
): PublicBuildSummary {
  return {
    outputM,
    consumedCount: 3,
    createdCount: 2,
    ownedPersistentBCount: 1,
    callCount: 3,
    checksPassed: true,
    binding: makeSyntheticBinding({ generation, minBuyAmount: outputM, expirySec }),
    feesExcluded: true,
    sampleOnly: true,
    noOrderSent: true,
    steps: [
      { id: 'CU1', title: 'Unwrap', detail: '10 USDT unwrap' },
      { id: 'CU2', title: 'Public trade', detail: '3 bound calls' },
      { id: 'CU3', title: 'Wrap', detail: '1 owned output' },
    ],
  };
}

function makeBscSummary(tsSec: number, wallMs: number, monoMs: number): PublicBscSummary {
  return {
    blockNumber: 139_908_258,
    blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
    blockTimestampSec: tsSec,
    commitmentCount: 11_416n,
    latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
    paused: false,
    codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
    observedAtSec: tsSec + 1,
    observedWallMs: wallMs,
    observedMonoMs: monoMs,
  };
}

function makeQuoteSummary(
  amount: bigint,
  receivedSec: number,
  expirySec: number,
  wallMs: number,
  monoMs: number,
  generation: number = 1,
): PublicQuoteSummary {
  return {
    route: 'spyb',
    pairLabel: '10 USDT → SPYB',
    sellSymbol: 'USDT',
    buySymbol: 'SPYB',
    sellAmount: PINS.fixedSellAmount,
    buyAmount: amount,
    minBuyAmount: amount,
    provider: 'bebop',
    receivedAtSec: receivedSec,
    expirySec,
    receivedWallMs: wallMs,
    receivedMonoMs: monoMs,
    transportMode: 'direct',
    hooksCount: 1,
    binding: makeSyntheticBinding({ generation, minBuyAmount: amount, expirySec }),
    fyndReference: null,
  };
}

describe('Decision units, scale & state (T01–T11)', () => {
  it('T01: Q1 with T=0.01393 reports Below target, short 6475927769082 atomic units', () => {
    const parsed = parseTargetInput('0.01393');
    assert.equal(parsed.kind, 'valid');
    const cmp = compareTarget(Q1_BEBOP_AMOUNT, parsed.value);
    assert.equal(cmp.verdict, 'below');
    assert.equal(cmp.headline, 'Below target');
    assert.equal(cmp.absDelta, 6_475_927_769_082n);
    assert.equal(cmp.exactDeltaText, '0.000006475927769082');
  });

  it('T02: Q1 with T=0.01390 reports Above target, spare 23524072230918 atomic units', () => {
    const parsed = parseTargetInput('0.01390');
    assert.equal(parsed.kind, 'valid');
    const cmp = compareTarget(Q1_BEBOP_AMOUNT, parsed.value);
    assert.equal(cmp.verdict, 'above');
    assert.equal(cmp.headline, 'Above target');
    assert.equal(cmp.absDelta, 23_524_072_230_918n);
    assert.equal(cmp.exactDeltaText, '0.000023524072230918');
  });

  it('T03: T=M reports Exact match with zero delta and no negative zero', () => {
    const cmp = compareTarget(Q1_BEBOP_AMOUNT, Q1_BEBOP_AMOUNT);
    assert.equal(cmp.verdict, 'exact');
    assert.equal(cmp.headline, 'Exact match');
    assert.equal(cmp.absDelta, 0n);
    assert.equal(cmp.signedDelta, 0n);
    assert.equal(cmp.exactDeltaText, '0');
    assert.equal(formatUnitsExact(0n), '0');
  });

  it('T04: T=M+1 atomic unit fails comparison without rounding away', () => {
    const cmp = compareTarget(Q1_BEBOP_AMOUNT, Q1_BEBOP_AMOUNT + 1n);
    assert.equal(cmp.verdict, 'below');
    assert.equal(cmp.absDelta, 1n);
    assert.equal(cmp.exactDeltaText, '0.000000000000000001');
  });

  it('T05: T=M-1 atomic unit shows 1 atomic unit spare', () => {
    const cmp = compareTarget(Q1_BEBOP_AMOUNT, Q1_BEBOP_AMOUNT - 1n);
    assert.equal(cmp.verdict, 'above');
    assert.equal(cmp.absDelta, 1n);
    assert.equal(cmp.exactDeltaText, '0.000000000000000001');
  });

  it('T06: Keeping T=0.013922 across refresh Q1 -> Q2 flips from +1524072230918 to -382010412217 without moving T', () => {
    const t1Wall = Q1_RECEIVED_SEC * 1000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q1_RECEIVED_SEC - 1, t1Wall, 1000),
      makeQuoteSummary(Q1_BEBOP_AMOUNT, Q1_RECEIVED_SEC, Q1_EXPIRY_SEC, t1Wall, 1000),
      t1Wall,
      1000,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(Q1_BEBOP_AMOUNT), t1Wall, 1000);
    st = editTargetText(st, '0.013922');

    const v1 = deriveDecisionView(st);
    assert.equal(v1.comparable, true);
    assert.equal(v1.comparison?.verdict, 'above');
    assert.equal(v1.comparison?.signedDelta, 1_524_072_230_918n);

    // Refresh to Q2 on same pair
    const t2Wall = Q2_RECEIVED_SEC * 1000;
    st = startNewGeneration(st, 'spyb');
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q2_RECEIVED_SEC - 1, t2Wall, 2000),
      makeQuoteSummary(Q2_BEBOP_AMOUNT, Q2_RECEIVED_SEC, Q2_EXPIRY_SEC, t2Wall, 2000, st.generation),
      t2Wall,
      2000,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(Q2_BEBOP_AMOUNT, st.generation, Q2_EXPIRY_SEC), t2Wall, 2000);

    assert.equal(st.target.targetAtomic, 13_922_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, false);
    const v2 = deriveDecisionView(st);
    assert.equal(v2.comparable, true);
    assert.equal(v2.comparison?.verdict, 'below');
    assert.equal(v2.comparison?.signedDelta, -382_010_412_217n);

    // P1-1: 0.01380 -> Reset -> Escape -> Refresh quote must keep 0.01380 and Your target (isSampleTarget=false)
    st = editTargetText(st, '0.01380');
    assert.equal(st.target.isSampleTarget, false);
    st = resetTargetToSample(st);
    assert.equal(st.target.isSampleTarget, true);
    assert.equal(st.target.previousValidTarget, 13_800_000_000_000_000n);
    assert.equal(st.target.previousValidIsSample, false);

    st = undoTarget(st);
    assert.equal(st.target.targetAtomic, 13_800_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, false);
    assert.equal(st.target.inputStatus, 'valid');
    assert.equal(deriveDecisionView(st).comparison?.verdict, 'above');

    const newM = 13_892_224_842_145_023n;
    const t3Wall = (Q2_RECEIVED_SEC + 60) * 1000;
    const t3Exp = Q2_RECEIVED_SEC + 120;
    st = startNewGeneration(st, 'spyb', { wallNowMs: t3Wall });
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q2_RECEIVED_SEC + 59, t3Wall, 3000),
      makeQuoteSummary(newM, Q2_RECEIVED_SEC + 60, t3Exp, t3Wall, 3000, st.generation),
      t3Wall,
      3000,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(newM, st.generation, t3Exp), t3Wall, 3000);
    assert.equal(st.target.targetAtomic, 13_800_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, false);
    assert.equal(st.target.inputStatus, 'valid');
    assert.equal(deriveDecisionView(st).comparison?.verdict, 'above');
  });

  it('T07: Exact formatting preserves 10 USDT and 18-decimal SPYB with zero Number round-trip', () => {
    assert.equal(formatUnitsExact(10_000_000_000_000_000_000n), '10');
    assert.equal(formatUnitsExact(13_923_524_072_230_918n), '0.013923524072230918');
    // Beyond Number.MAX_SAFE_INTEGER precision check
    const huge = 123_456_789_012_345_678_901_234_567_891n;
    assert.equal(formatUnitsExact(huge), '123456789012.345678901234567891');
  });

  it('T08: Distinguishes editing states (empty, trailing dot) from invalid inputs (0, negative, exponent, comma, space)', () => {
    assert.equal(parseTargetInput('').kind, 'editing');
    assert.equal(parseTargetInput('0.').kind, 'editing');
    assert.equal(parseTargetInput('1.').kind, 'editing');

    for (const bad of ['0', '0.0000', '-0.01', '1e-2', '1,000', ' 0.0139', '0.0139 ', '.5', '+0.01']) {
      const res = parseTargetInput(bad);
      assert.equal(res.kind, 'invalid', `Expected invalid for "${bad}"`);
    }
  });

  it('T09: Rejects 19-decimal inputs and u128 max + 1 without truncation', () => {
    const nineteen = parseTargetInput('0.0000000000000000001');
    assert.equal(nineteen.kind, 'invalid');
    assert.equal(nineteen.reason, 'precision');

    const overMaxStr = formatUnitsExact(MAX_U128 + 1n);
    const overMax = parseTargetInput(overMaxStr);
    assert.equal(overMax.kind, 'invalid');
    assert.equal(overMax.reason, 'overflow');
  });

  it('T10: Q1 default ruler scale has Q=10^13, C=0.01392, default T=0.01393, x(M)≈762.3', () => {
    const scale = computeRulerScale(Q1_BEBOP_AMOUNT);
    assert.equal(scale.rulerEnabled, true);
    assert.equal(scale.baseStepQ, 10n ** 13n);
    assert.equal(scale.centerC, 13_920_000_000_000_000n);
    assert.equal(scale.defaultSampleTarget, 13_930_000_000_000_000n);
    assert.equal(scale.min, 13_880_000_000_000_000n);
    assert.equal(scale.max, 13_960_000_000_000_000n);

    const xM = valueToSvgX(Q1_BEBOP_AMOUNT, scale.min, scale.max, 240, 1200);
    const xC = valueToSvgX(scale.centerC, scale.min, scale.max, 240, 1200);
    const xTA = valueToSvgX(13_930_000_000_000_000n, scale.min, scale.max, 240, 1200);
    const xTB = valueToSvgX(13_900_000_000_000_000n, scale.min, scale.max, 240, 1200);
    assert.ok(Math.abs(xM - 762.2889) < 0.05, `Expected x(M)≈762.3, got ${xM}`);
    assert.equal(xC, 720);
    assert.equal(xTA, 840);
    assert.equal(xTB, 480);
  });

  it('T11: Out-of-range T expands symmetrically without value loss; Undo restores prior; Reset restores sample; 0 network calls', () => {
    const wall = Q1_RECEIVED_SEC * 1000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q1_RECEIVED_SEC - 1, wall, 1000),
      makeQuoteSummary(Q1_BEBOP_AMOUNT, Q1_RECEIVED_SEC, Q1_EXPIRY_SEC, wall, 1000),
      wall,
      1000,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(Q1_BEBOP_AMOUNT), wall, 1000);

    // Out-of-range valid target 0.01450 (distance 58*Q > 4*Q -> expands symmetrically)
    st = editTargetText(st, '0.01450');
    const view = deriveDecisionView(st);
    assert.equal(view.comparable, true);
    assert.equal(st.target.targetAtomic, 14_500_000_000_000_000n);
    assert.ok(view.scale!.expansionMultiplier > 1n);
    assert.ok(st.target.targetAtomic! <= view.scale!.max);
    assert.equal(view.scale!.centerC - view.scale!.min, view.scale!.max - view.scale!.centerC);

    // Undo restores previous valid target (sample 0.01393) and sample flag atomically
    st = undoTarget(st);
    assert.equal(st.target.targetAtomic, 13_930_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, true);
    assert.equal(st.target.inputStatus, 'sample');

    // Drag from sample -> undo restores sample flag atomically
    st = beginTargetDrag(st);
    st = setTargetAtomic(st, 13_900_000_000_000_000n, { duringDrag: true, tickFracDigits: 5 });
    st = endTargetDrag(st);
    assert.equal(st.target.isSampleTarget, false);
    st = undoTarget(st);
    assert.equal(st.target.targetAtomic, 13_930_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, true);

    // Edit to 0.01380 -> Reset -> Escape restores BOTH 0.01380 and isSampleTarget=false (P1-1)
    st = editTargetText(st, '0.01380');
    assert.equal(st.target.isSampleTarget, false);
    st = resetTargetToSample(st);
    assert.equal(st.target.targetAtomic, 13_930_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, true);
    st = undoTarget(st);
    assert.equal(st.target.targetAtomic, 13_800_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, false);
    assert.equal(st.target.inputStatus, 'valid');
    assert.equal(deriveDecisionView(st).comparison?.verdict, 'above');

    // Second Escape toggles back to sample target with isSampleTarget=true
    st = undoTarget(st);
    assert.equal(st.target.targetAtomic, 13_930_000_000_000_000n);
    assert.equal(st.target.isSampleTarget, true);
    assert.equal(st.target.inputStatus, 'sample');

    // P0-1 regression: pasting 0.01389 then 0.01399 then Escape keeps inputText, targetAtomic, and verdict sign strictly aligned
    st = editTargetText(st, '0.01389');
    st = editTargetText(st, '0.01399');
    assert.equal(st.target.inputText, '0.01399');
    assert.equal(deriveDecisionView(st).comparison?.verdict, 'below');
    st = undoTarget(st);
    assert.equal(st.target.inputText, '0.01389');
    assert.equal(st.target.targetAtomic, 13_890_000_000_000_000n);
    assert.equal(deriveDecisionView(st).comparison?.verdict, 'above');

    // Escape during invalid edit cancels back to active valid target without mismatch
    st = editTargetText(st, 'abc');
    assert.equal(st.target.inputStatus, 'invalid');
    st = undoTarget(st);
    assert.equal(st.target.inputText, '0.01389');
    assert.equal(st.target.inputStatus, 'valid');
    assert.equal(deriveDecisionView(st).comparison?.verdict, 'above');
  });

  it('P0-2 lifecycle: offline immediately clears verdict and online requires manual refresh without resurrecting stale verdict', () => {
    const wall = Q1_RECEIVED_SEC * 1000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q1_RECEIVED_SEC - 1, wall, 1000),
      makeQuoteSummary(Q1_BEBOP_AMOUNT, Q1_RECEIVED_SEC, Q1_EXPIRY_SEC, wall, 1000, st.generation),
      wall,
      1000,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(Q1_BEBOP_AMOUNT, st.generation), wall, 1000);
    assert.equal(deriveDecisionView(st).comparable, true);

    st = applyOfflineTransition(st);
    assert.equal(st.phase, 'offline');
    assert.equal(st.snapshot.build, null);
    assert.equal(deriveDecisionView(st).comparable, false);

    st = applyOnlineTransition(st);
    assert.equal(st.phase, 'refresh_required');
    assert.equal(st.snapshot.build, null);
    assert.equal(deriveDecisionView(st).comparable, false);
  });

  it('P2-1: formatMetaLine shows Expired only when remainingMs <= 0 and never prematurely on refresh_required or reconnect', () => {
    const wall = Q1_RECEIVED_SEC * 1000;
    const mono = 1000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall });
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q1_RECEIVED_SEC - 1, wall, mono),
      makeQuoteSummary(Q1_BEBOP_AMOUNT, Q1_RECEIVED_SEC, Q1_EXPIRY_SEC, wall, mono, st.generation),
      wall,
      mono,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(Q1_BEBOP_AMOUNT, st.generation), wall, mono);

    const expiryUtc = formatUtcTime(Q1_EXPIRY_SEC);

    // Comparable (remaining 30s)
    const metaActive = formatMetaLine(st, wall + 30_000, mono + 30_000);
    assert.ok(metaActive.includes(`Expires ${expiryUtc}`), metaActive);
    assert.equal(metaActive.includes('Expired'), false, metaActive);

    // refresh_required at +56.5s (3.5s remaining > 0) -> MUST show Expires, NEVER Expired
    const stRefresh = applyTimingTick(st, wall + 56_500, mono + 56_500);
    assert.equal(stRefresh.phase, 'refresh_required');
    const metaRefresh = formatMetaLine(stRefresh, wall + 56_500, mono + 56_500);
    assert.ok(metaRefresh.includes(`Expires ${expiryUtc}`), metaRefresh);
    assert.equal(metaRefresh.includes('Expired'), false, metaRefresh);

    // Post-reconnect while quote still has 30s remaining -> honest reconnect label + Expires, NEVER Expired
    const stReconnected = applyOnlineTransition(applyOfflineTransition(st));
    assert.equal(stReconnected.phase, 'refresh_required');
    const metaReconnected = formatMetaLine(stReconnected, wall + 30_000, mono + 30_000);
    assert.ok(metaReconnected.includes('Reconnected'), metaReconnected);
    assert.ok(metaReconnected.includes(`Expires ${expiryUtc}`), metaReconnected);
    assert.equal(metaReconnected.includes('Expired'), false, metaReconnected);

    // Actually expired at +60s (remainingMs <= 0) -> shows Expired HH:MM:SS UTC
    const stExpired = applyTimingTick(stRefresh, wall + 60_000, mono + 60_000);
    assert.equal(stExpired.phase, 'quote_expired');
    const metaExpired = formatMetaLine(stExpired, wall + 60_000, mono + 60_000);
    assert.ok(metaExpired.includes(`Expired ${expiryUtc}`), metaExpired);
  });

  it('R3 P2-1: 90s quote with stale H at +70s blocks comparison with consistent stale-block heading/meta, then switches both to Quote expired / Expired at +90s and +91s', () => {
    const wall = Q1_RECEIVED_SEC * 1000;
    const mono = 1_000;
    const expiry90Sec = Q1_RECEIVED_SEC + 90;
    const expiryUtc = formatUtcTime(expiry90Sec);
    const bscUtc = formatUtcTime(Q1_RECEIVED_SEC);

    let st = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall });
    st = applyBscAndQuote(
      st,
      st.generation,
      makeBscSummary(Q1_RECEIVED_SEC - 1, wall, mono),
      makeQuoteSummary(Q1_BEBOP_AMOUNT, Q1_RECEIVED_SEC, expiry90Sec, wall, mono, st.generation),
      wall,
      mono,
    );
    st = applyBuildSuccess(st, st.generation, makeBuildSummary(Q1_BEBOP_AMOUNT, st.generation, expiry90Sec), wall, mono);
    assert.equal(st.phase, 'comparable');
    assert.equal(deriveDecisionView(st).comparable, true);

    // At +70s: H age > 60s, quote remaining is 20s > 0 -> phase stays quote_expired (T31) with reason 'block_stale'
    const st70 = applyTimingTick(st, wall + 70_000, mono + 70_000);
    assert.equal(st70.phase, 'quote_expired');
    assert.equal(st70.expiryReason, 'block_stale');
    assert.equal(st70.statusMessage, 'Block state stale');
    assert.equal(st70.statusMessage.includes('Quote expired'), false);
    assert.equal(deriveDecisionView(st70).comparable, false);
    const meta70 = formatMetaLine(st70, wall + 70_000, mono + 70_000);
    assert.ok(meta70.includes(`Block checked ${bscUtc} (stale)`), meta70);
    assert.ok(meta70.includes(`Expires ${expiryUtc}`), meta70);
    assert.equal(meta70.includes('Expired'), false, meta70);

    // Backward wall-clock jump never resurrects comparable or refresh_required once block_stale
    const stBackJump = applyTimingTick(st70, wall - 10_000, mono + 71_000);
    assert.equal(stBackJump.phase, 'quote_expired');
    assert.equal(stBackJump.expiryReason, 'block_stale');
    assert.equal(deriveDecisionView(stBackJump).comparable, false);

    // At +90s and +91s: watchdog transitions BOTH heading and meta to Quote expired / Expired
    const st90 = applyTimingTick(st70, wall + 90_000, mono + 90_000);
    assert.equal(st90.phase, 'quote_expired');
    assert.equal(st90.expiryReason, 'quote');
    assert.equal(st90.statusMessage, 'Quote expired');
    const meta90 = formatMetaLine(st90, wall + 90_000, mono + 90_000);
    assert.ok(meta90.includes(`Expired ${expiryUtc}`), meta90);
    assert.equal(meta90.includes('Expires '), false, meta90);

    const st91 = applyTimingTick(st70, wall + 91_000, mono + 91_000);
    assert.equal(st91.phase, 'quote_expired');
    assert.equal(st91.expiryReason, 'quote');
    assert.equal(st91.statusMessage, 'Quote expired');
    const meta91 = formatMetaLine(st91, wall + 91_000, mono + 91_000);
    assert.ok(meta91.includes(`Expired ${expiryUtc}`), meta91);
    assert.equal(meta91.includes('Expires '), false, meta91);
  });
});
