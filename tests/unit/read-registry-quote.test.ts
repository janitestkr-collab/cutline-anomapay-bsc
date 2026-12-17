import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PINS, projectBscConfiguration, verifyQuoteResponse } from '../../src/read/registry.ts';
import {
  applyBscAndQuote,
  applyBuildSuccess,
  applyTimingTick,
  createInitialState,
  deriveDecisionView,
  formatMetaLine,
  startNewGeneration,
  type PublicBscSummary,
  type PublicBuildSummary,
  type PublicQuoteSummary,
} from '../../src/decision/state.ts';
import {
  Q1_BEBOP_AMOUNT,
  Q1_EXPIRY_SEC,
  Q1_FYND_BUY_AMOUNT,
  Q1_FYND_MIN_BUY_AMOUNT,
  Q1_RECEIVED_SEC,
  Q2_BEBOP_AMOUNT,
  Q2_EXPIRY_SEC,
  Q2_RECEIVED_SEC,
  encodeSyntheticBebopSwapData,
  installOfflineWasmOnlyFetch,
  makeSyntheticBinding,
  makeSyntheticConfigAll,
  makeSyntheticQuoteResponse,
} from '../fixtures/synthetic.ts';

installOfflineWasmOnlyFetch();

describe('Config projection, quote & router verification, timing & generations (T12–T32)', () => {
  it('T12: Reordering config rows and adding unknown metadata still projects only the unique BSC row without leaking extra fields', () => {
    const raw = makeSyntheticConfigAll({ extraneousTrackingField: 'should-not-leak' });
    raw.configurations.reverse();
    const res = projectBscConfiguration(raw, 'spyb');
    assert.equal(res.ok, true);
    assert.equal('extraneousTrackingField' in (res.config as unknown as Record<string, unknown>), false);
    assert.equal(res.config.chainId, 56);
    assert.equal(res.config.tokenB.symbol, 'SPYB');
  });

  it('T13: Duplicate BSC row, testnet=true, disabled, or CAIP mismatch stops config projection', () => {
    const dup = makeSyntheticConfigAll();
    dup.configurations.push({ ...dup.configurations[1]! });
    assert.equal(projectBscConfiguration(dup, 'spyb').ok, false);

    assert.equal(projectBscConfiguration(makeSyntheticConfigAll({ testnet: true }), 'spyb').ok, false);
    assert.equal(projectBscConfiguration(makeSyntheticConfigAll({ enabled: false }), 'spyb').ok, false);
    assert.equal(projectBscConfiguration(makeSyntheticConfigAll({ caip2ChainId: 'eip155:1' }), 'spyb').ok, false);
  });

  it('T14: One-char mutation in PA, F, or G, or swapping F and G fails pin validation', () => {
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ protocolAdapterAddress: '0x96f77c57a9fd3c3bd9fa249ded3d81335bfd053a' }),
        'spyb',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ forwarderAddress: '0x4902fdf89caa9f5957892367fe6ef2fa65daa608' }),
        'spyb',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ genericCallForwarderAddress: '0xd6809e7fee86a353986ddda268d081559b722bcd' }),
        'spyb',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({
          forwarderAddress: PINS.genericCallForwarderAddress,
          genericCallForwarderAddress: PINS.forwarderAddress,
        }),
        'spyb',
      ).ok,
      false,
    );
  });

  it('T15: Verifying key with 0x prefix, odd length, or non-hex is rejected before SDK', () => {
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ transferLogicVerifyingKey: `0x${PINS.transferLogicVerifyingKey}` }),
        'spyb',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ transferLogicVerifyingKey: PINS.transferLogicVerifyingKey.slice(1) }),
        'spyb',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ genericCallLogicVerifyingKey: 'z'.repeat(64) }),
        'spyb',
      ).ok,
      false,
    );
  });

  it('T16: 32-byte fee pubkey or 33-byte nullifierKeyCommitment fails conversion', () => {
    assert.equal(
      projectBscConfiguration(makeSyntheticConfigAll({ feeAuthorityPk: '11'.repeat(32) }), 'spyb').ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(makeSyntheticConfigAll({ feeNullifierKeyCommitment: '22'.repeat(33) }), 'spyb').ok,
      false,
    );
  });

  it('T17: Duplicate token address, spoofed B symbol, or decimals=6 stops projection', () => {
    const base = makeSyntheticConfigAll();
    const bsc = base.configurations[1]! as { tokens: Array<Record<string, unknown>> };
    const dupAddr = structuredClone(base);
    (dupAddr.configurations[1]! as { tokens: Array<Record<string, unknown>> }).tokens.push({ ...bsc.tokens[1]! });
    assert.equal(projectBscConfiguration(dupAddr, 'spyb').ok, false);

    const spoofSym = structuredClone(base);
    (spoofSym.configurations[1]! as { tokens: Array<Record<string, unknown>> }).tokens[1]!['symbol'] = 'FAKE';
    assert.equal(projectBscConfiguration(spoofSym, 'spyb').ok, false);

    const badDecimals = structuredClone(base);
    (badDecimals.configurations[1]! as { tokens: Array<Record<string, unknown>> }).tokens[1]!['decimals'] = 6;
    assert.equal(projectBscConfiguration(badDecimals, 'spyb').ok, false);
  });

  it('T18: Missing baseFee & resourceFee maps to sample-only 0 with feesExcluded=true', () => {
    const res = projectBscConfiguration(makeSyntheticConfigAll(), 'spyb');
    assert.equal(res.ok, true);
    assert.equal(res.config.baseFee, 0);
    assert.equal(res.config.resourceFee, 0);
    assert.equal(res.config.feesExcluded, true);
  });

  it('T19: Fynd first and Bebop second still selects unique Bebop and excludes fynd from SDK swapProviders', () => {
    const cfg = projectBscConfiguration(makeSyntheticConfigAll(), 'spyb');
    assert.equal(cfg.ok, true);
    assert.deepEqual(cfg.config.tokenA.swapProviders, ['bebop']);
    assert.deepEqual(cfg.config.tokenB.swapProviders, ['bebop']);

    const quoteRaw = makeSyntheticQuoteResponse({ fyndFirst: true, includeFynd: true });
    const q = verifyQuoteResponse(quoteRaw, 'spyb', Q1_RECEIVED_SEC);
    assert.equal(q.ok, true);
    assert.equal(q.quote.provider, 'bebop');
    assert.equal(q.quote.minBuyAmount, Q1_BEBOP_AMOUNT);
  });

  it('T20: Q1 Fynd expected > T does not override Bebop; Fynd-only returns no_supported_quote', () => {
    const both = verifyQuoteResponse(makeSyntheticQuoteResponse({ includeFynd: true }), 'spyb', Q1_RECEIVED_SEC);
    assert.equal(both.ok, true);
    assert.equal(both.quote.fyndReference?.buyAmount, Q1_FYND_BUY_AMOUNT);
    assert.equal(both.quote.fyndReference?.minBuyAmount, Q1_FYND_MIN_BUY_AMOUNT);
    // Selected quote remains Bebop, NOT Fynd
    assert.equal(both.quote.minBuyAmount, Q1_BEBOP_AMOUNT);

    const fyndOnly = makeSyntheticQuoteResponse({ includeFynd: true });
    fyndOnly.quotes = fyndOnly.quotes.filter((x) => x.provider === 'fynd');
    const res = verifyQuoteResponse(fyndOnly, 'spyb', Q1_RECEIVED_SEC);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'no_supported_quote');
  });

  it('T21: Empty quotes array returns no_supported_quote; two Bebop quotes return ambiguous_quote', () => {
    const empty = verifyQuoteResponse({ network: 'bsc', quotes: [] }, 'spyb', Q1_RECEIVED_SEC);
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'no_supported_quote');

    const raw = makeSyntheticQuoteResponse({ includeFynd: false });
    raw.quotes.push({ ...raw.quotes[0]!, quoteId: 'synthetic-bebop-dup' });
    const dup = verifyQuoteResponse(raw, 'spyb', Q1_RECEIVED_SEC);
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'ambiguous_quote');
  });

  it('T22: Wrong network, reversed pair, or sellAmount +/-1 unit is rejected', () => {
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ network: 'ethereum' }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
    const reversed = makeSyntheticQuoteResponse({ includeFynd: false });
    reversed.quotes[0]!.sellToken = PINS.spybAddress;
    reversed.quotes[0]!.buyToken = PINS.usdtAddress;
    assert.equal(verifyQuoteResponse(reversed, 'spyb', Q1_RECEIVED_SEC).ok, false);

    assert.equal(
      verifyQuoteResponse(
        makeSyntheticQuoteResponse({ sellAmount: (PINS.fixedSellAmount + 1n).toString() }),
        'spyb',
        Q1_RECEIVED_SEC,
      ).ok,
      false,
    );
  });

  it('T23: Zero minBuyAmount, minBuyAmount > buyAmount, or Bebop buyAmount != minBuyAmount is rejected', () => {
    const zeroMin = makeSyntheticQuoteResponse({ includeFynd: false });
    zeroMin.quotes[0]!.minBuyAmount = '0';
    assert.equal(verifyQuoteResponse(zeroMin, 'spyb', Q1_RECEIVED_SEC).ok, false);

    const minGtBuy = verifyQuoteResponse(
      makeSyntheticQuoteResponse({ buyAmount: Q1_BEBOP_AMOUNT, minBuyAmount: Q1_BEBOP_AMOUNT + 1n }),
      'spyb',
      Q1_RECEIVED_SEC,
    );
    assert.equal(minGtBuy.ok, false);

    const bebopDiff = verifyQuoteResponse(
      makeSyntheticQuoteResponse({ buyAmount: Q1_BEBOP_AMOUNT, minBuyAmount: Q1_BEBOP_AMOUNT - 1n }),
      'spyb',
      Q1_RECEIVED_SEC,
    );
    assert.equal(bebopDiff.ok, false);
  });

  it('T24: Non-R approvalTarget/tx.to or tx.value=1 is rejected', () => {
    const foreignAddr = '0x1111111111111111111111111111111111111111';
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ approvalTarget: foreignAddr }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txTo: foreignAddr }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txValue: '1' }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
  });

  it('T25: Truncated calldata, unsupported selector, or trailing non-canonical padding fails router verification', () => {
    const valid = makeSyntheticQuoteResponse({ includeFynd: false });
    const goodHex = valid.quotes[0]!.tx.data;

    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: goodHex.slice(0, 20) as `0x${string}` }), 'spyb', Q1_RECEIVED_SEC)
        .ok,
      false,
    );
    assert.equal(
      verifyQuoteResponse(
        makeSyntheticQuoteResponse({ txData: (`0xdeadbeef${goodHex.slice(10)}`) as `0x${string}` }),
        'spyb',
        Q1_RECEIVED_SEC,
      ).ok,
      false,
    );
    // Append extra zero word so decode succeeds in lenient decoders but re-encode differs
    assert.equal(
      verifyQuoteResponse(
        makeSyntheticQuoteResponse({ txData: (`${goodHex}${'00'.repeat(32)}`) as `0x${string}` }),
        'spyb',
        Q1_RECEIVED_SEC,
      ).ok,
      false,
    );
  });

  it('T26: Router receiver or tokensOwner != G is rejected even when amounts match', () => {
    const other = '0x2222222222222222222222222222222222222222' as const;
    const badRecv = encodeSyntheticBebopSwapData({
      toAmount: Q1_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC,
      receiver: other,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badRecv }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );

    const badOwner = encodeSyntheticBebopSwapData({
      toAmount: Q1_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC,
      tokensOwner: other,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badOwner }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
  });

  it('T27: Single-field mutation in exactAmount, toAmount, or info expiry is caught', () => {
    const badExact = encodeSyntheticBebopSwapData({
      exactAmount: PINS.fixedSellAmount - 1n,
      toAmount: Q1_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badExact }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );

    const badTo = encodeSyntheticBebopSwapData({
      toAmount: Q1_BEBOP_AMOUNT - 1n,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badTo }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );

    const badExpiry = encodeSyntheticBebopSwapData({
      toAmount: Q1_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC + 1,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badExpiry }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
  });

  it('T28: Nonzero limitAmount or unsignedFlags is rejected as unsupported order format', () => {
    const badLimit = encodeSyntheticBebopSwapData({
      toAmount: Q1_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC,
      limitAmount: 1n,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badLimit }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );

    const badFlags = encodeSyntheticBebopSwapData({
      toAmount: Q1_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: Q1_EXPIRY_SEC,
      unsignedFlags: 1n,
    });
    assert.equal(
      verifyQuoteResponse(makeSyntheticQuoteResponse({ txData: badFlags }), 'spyb', Q1_RECEIVED_SEC).ok,
      false,
    );
  });

  it('T29: Rejects initial quote with 14s remaining, millisecond expiry, or <15s remaining at initial build display (P1-3)', () => {
    const shortRes = verifyQuoteResponse(
      makeSyntheticQuoteResponse({ expirySec: Q1_RECEIVED_SEC + 14 }),
      'spyb',
      Q1_RECEIVED_SEC,
    );
    assert.equal(shortRes.ok, false);
    assert.equal(shortRes.code, 'quote_window_too_short');

    const tooLongRes = verifyQuoteResponse(
      makeSyntheticQuoteResponse({ expirySec: Q1_RECEIVED_SEC + 121 }),
      'spyb',
      Q1_RECEIVED_SEC,
    );
    assert.equal(tooLongRes.ok, false);
    assert.equal(tooLongRes.code, 'quote_window_too_long');

    const msRaw = makeSyntheticQuoteResponse({ includeFynd: false });
    msRaw.quotes[0]!.expiry = Q1_EXPIRY_SEC * 1000;
    const msRes = verifyQuoteResponse(msRaw, 'spyb', Q1_RECEIVED_SEC);
    assert.equal(msRes.ok, false);
    assert.equal(msRes.code, 'quote_expiry_invalid');

    // P1-3: Q1 received at 60s remaining, H 1s earlier, build completes +46s later (only 14s left at first display) -> MUST NOT be comparable!
    const wall0 = Q1_RECEIVED_SEC * 1000;
    const mono0 = 50_000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    const b = makeSyntheticBinding({ generation: st.generation, minBuyAmount: Q1_BEBOP_AMOUNT, expirySec: Q1_EXPIRY_SEC });
    st = applyBscAndQuote(
      st,
      st.generation,
      {
        blockNumber: 139_908_258,
        blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
        blockTimestampSec: Q1_RECEIVED_SEC - 1,
        commitmentCount: 11_416n,
        latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
        paused: false,
        codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
        observedAtSec: Q1_RECEIVED_SEC,
        observedWallMs: wall0,
        observedMonoMs: mono0,
      },
      {
        route: 'spyb',
        pairLabel: '10 USDT → SPYB',
        sellSymbol: 'USDT',
        buySymbol: 'SPYB',
        sellAmount: PINS.fixedSellAmount,
        buyAmount: Q1_BEBOP_AMOUNT,
        minBuyAmount: Q1_BEBOP_AMOUNT,
        provider: 'bebop',
        receivedAtSec: Q1_RECEIVED_SEC,
        expirySec: Q1_EXPIRY_SEC,
        receivedWallMs: wall0,
        receivedMonoMs: mono0,
        transportMode: 'direct',
        hooksCount: 1,
        binding: b,
        fyndReference: null,
      },
      wall0,
      mono0,
    );
    assert.equal(st.phase, 'building_browser');
    const slowBuild: PublicBuildSummary = {
      outputM: Q1_BEBOP_AMOUNT,
      consumedCount: 3,
      createdCount: 2,
      ownedPersistentBCount: 1,
      callCount: 3,
      checksPassed: true,
      binding: b,
      feesExcluded: true,
      sampleOnly: true,
      noOrderSent: true,
      steps: [
        { id: 'CU1', title: 'Unwrap', detail: '' },
        { id: 'CU2', title: 'Public trade', detail: '' },
        { id: 'CU3', title: 'Wrap', detail: '' },
      ],
    };
    const stSlow = applyBuildSuccess(st, st.generation, slowBuild, wall0 + 46_000, mono0 + 46_000);
    assert.equal(stSlow.phase, 'refresh_required');
    assert.equal(deriveDecisionView(stSlow).comparable, false);

    // At +45s (exactly 15s remaining): allowed to become comparable
    const stOk = applyBuildSuccess(st, st.generation, slowBuild, wall0 + 45_000, mono0 + 45_000);
    assert.equal(stOk.phase, 'comparable');
    assert.equal(deriveDecisionView(stOk).comparable, true);
  });

  it('T30: Remaining 6s -> 5s -> 0s transitions comparable -> refresh_required -> quote_expired', () => {
    const wall0 = Q1_RECEIVED_SEC * 1000;
    const mono0 = 10_000;
    const bsc: PublicBscSummary = {
      blockNumber: 139_908_258,
      blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
      blockTimestampSec: Q1_RECEIVED_SEC - 1,
      commitmentCount: 11_416n,
      latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
      paused: false,
      codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
      observedAtSec: Q1_RECEIVED_SEC,
      observedWallMs: wall0,
      observedMonoMs: mono0,
    };
    const quote: PublicQuoteSummary = {
      route: 'spyb',
      pairLabel: '10 USDT → SPYB',
      sellSymbol: 'USDT',
      buySymbol: 'SPYB',
      sellAmount: PINS.fixedSellAmount,
      buyAmount: Q1_BEBOP_AMOUNT,
      minBuyAmount: Q1_BEBOP_AMOUNT,
      provider: 'bebop',
      receivedAtSec: Q1_RECEIVED_SEC,
      expirySec: Q1_EXPIRY_SEC, // +60s
      receivedWallMs: wall0,
      receivedMonoMs: mono0,
      transportMode: 'direct',
      hooksCount: 1,
      binding: makeSyntheticBinding({ generation: 1, minBuyAmount: Q1_BEBOP_AMOUNT, expirySec: Q1_EXPIRY_SEC }),
      fyndReference: null,
    };
    const build: PublicBuildSummary = {
      outputM: Q1_BEBOP_AMOUNT,
      consumedCount: 3,
      createdCount: 2,
      ownedPersistentBCount: 1,
      callCount: 3,
      checksPassed: true,
      binding: makeSyntheticBinding({ generation: 1, minBuyAmount: Q1_BEBOP_AMOUNT, expirySec: Q1_EXPIRY_SEC }),
      feesExcluded: true,
      sampleOnly: true,
      noOrderSent: true,
      steps: [
        { id: 'CU1', title: 'Unwrap', detail: '' },
        { id: 'CU2', title: 'Public trade', detail: '' },
        { id: 'CU3', title: 'Wrap', detail: '' },
      ],
    };

    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = applyBscAndQuote(st, st.generation, bsc, quote, wall0, mono0);
    st = applyBuildSuccess(st, st.generation, build, wall0, mono0);

    // At +54s (6s remaining): still comparable
    st = applyTimingTick(st, wall0 + 54_000, mono0 + 54_000);
    assert.equal(st.phase, 'comparable');

    // At +55s (5s remaining): refresh_required — meta line shows Expires, NOT Expired (P2-1)
    st = applyTimingTick(st, wall0 + 55_000, mono0 + 55_000);
    assert.equal(st.phase, 'refresh_required');
    const metaAt55 = formatMetaLine(st, wall0 + 55_000, mono0 + 55_000);
    assert.ok(metaAt55.includes('Expires '), metaAt55);
    assert.equal(metaAt55.includes('Expired'), false, metaAt55);

    // At +60s (0s remaining): quote_expired — meta line now shows Expired
    st = applyTimingTick(st, wall0 + 60_000, mono0 + 60_000);
    assert.equal(st.phase, 'quote_expired');
    const metaAt60 = formatMetaLine(st, wall0 + 60_000, mono0 + 60_000);
    assert.ok(metaAt60.includes('Expired '), metaAt60);
  });

  it('T31: Backward wall-clock jump does not resurrect expiry; >15s block drift holds as check_device_time; >60s H staleness expires', () => {
    const wall0 = Q1_RECEIVED_SEC * 1000;
    const mono0 = 5_000;
    const bscOk: PublicBscSummary = {
      blockNumber: 139_908_258,
      blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
      blockTimestampSec: Q1_RECEIVED_SEC - 1,
      commitmentCount: 11_416n,
      latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
      paused: false,
      codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
      observedAtSec: Q1_RECEIVED_SEC,
      observedWallMs: wall0,
      observedMonoMs: mono0,
    };
    const quote: PublicQuoteSummary = {
      route: 'spyb',
      pairLabel: '10 USDT → SPYB',
      sellSymbol: 'USDT',
      buySymbol: 'SPYB',
      sellAmount: PINS.fixedSellAmount,
      buyAmount: Q1_BEBOP_AMOUNT,
      minBuyAmount: Q1_BEBOP_AMOUNT,
      provider: 'bebop',
      receivedAtSec: Q1_RECEIVED_SEC,
      expirySec: Q1_EXPIRY_SEC,
      receivedWallMs: wall0,
      receivedMonoMs: mono0,
      transportMode: 'direct',
      hooksCount: 1,
      binding: makeSyntheticBinding({ generation: 1, minBuyAmount: Q1_BEBOP_AMOUNT, expirySec: Q1_EXPIRY_SEC }),
      fyndReference: null,
    };
    const build: PublicBuildSummary = {
      outputM: Q1_BEBOP_AMOUNT,
      consumedCount: 3,
      createdCount: 2,
      ownedPersistentBCount: 1,
      callCount: 3,
      checksPassed: true,
      binding: makeSyntheticBinding({ generation: 1, minBuyAmount: Q1_BEBOP_AMOUNT, expirySec: Q1_EXPIRY_SEC }),
      feesExcluded: true,
      sampleOnly: true,
      noOrderSent: true,
      steps: [
        { id: 'CU1', title: 'Unwrap', detail: '' },
        { id: 'CU2', title: 'Public trade', detail: '' },
        { id: 'CU3', title: 'Wrap', detail: '' },
      ],
    };

    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = applyBscAndQuote(st, st.generation, bscOk, quote, wall0, mono0);
    st = applyBuildSuccess(st, st.generation, build, wall0, mono0);

    // User rolls wall clock backward by 30 seconds, while monotonic clock advanced 61s (tab suspended/resumed)
    st = applyTimingTick(st, wall0 - 30_000, mono0 + 61_000);
    assert.equal(st.phase, 'quote_expired');

    // Separate check: block timestamp drifted > 15s from local UTC
    const bscDrift: PublicBscSummary = { ...bscOk, blockTimestampSec: Q1_RECEIVED_SEC - 16 };
    let stDrift = startNewGeneration(createInitialState('spyb'), 'spyb');
    stDrift = applyBscAndQuote(stDrift, stDrift.generation, bscDrift, quote, wall0, mono0);
    assert.equal(stDrift.phase, 'check_device_time');

    // Separate check: H > 60s old expires even if quote expiry is 90s away (P1-3)
    const longQuote: PublicQuoteSummary = {
      ...quote,
      expirySec: Q1_RECEIVED_SEC + 90,
      binding: makeSyntheticBinding({ generation: 1, minBuyAmount: Q1_BEBOP_AMOUNT, expirySec: Q1_RECEIVED_SEC + 90 }),
    };
    const longBuild: PublicBuildSummary = {
      ...build,
      binding: longQuote.binding,
    };
    let stHStale = startNewGeneration(createInitialState('spyb'), 'spyb');
    stHStale = applyBscAndQuote(stHStale, stHStale.generation, bscOk, longQuote, wall0, mono0);
    stHStale = applyBuildSuccess(stHStale, stHStale.generation, longBuild, wall0, mono0);
    assert.equal(stHStale.phase, 'comparable');
    stHStale = applyTimingTick(stHStale, wall0 + 61_000, mono0 + 61_000);
    assert.equal(stHStale.phase, 'quote_expired');
    assert.equal(stHStale.expiryReason, 'block_stale');
    assert.equal(stHStale.statusMessage, 'Block state stale');
    stHStale = applyTimingTick(stHStale, wall0 + 91_000, mono0 + 91_000);
    assert.equal(stHStale.phase, 'quote_expired');
    assert.equal(stHStale.expiryReason, 'quote');
    assert.equal(stHStale.statusMessage, 'Quote expired');
  });

  it('T32: Late cross-generation Q1 discarded; same-generation out-of-order build_ok before read_ready converges; mismatched route/binding rejected (P1-2)', () => {
    const wall1 = Q1_RECEIVED_SEC * 1000;
    const wall2 = Q2_RECEIVED_SEC * 1000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb'); // gen 1
    const gen1 = st.generation;
    st = startNewGeneration(st, 'spyb'); // gen 2
    const gen2 = st.generation;

    const bsc2: PublicBscSummary = {
      blockNumber: 139_908_300,
      blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
      blockTimestampSec: Q2_RECEIVED_SEC - 1,
      commitmentCount: 11_417n,
      latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
      paused: false,
      codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
      observedAtSec: Q2_RECEIVED_SEC,
      observedWallMs: wall2,
      observedMonoMs: 2000,
    };
    const binding2 = makeSyntheticBinding({
      generation: gen2,
      route: 'spyb',
      minBuyAmount: Q2_BEBOP_AMOUNT,
      expirySec: Q2_EXPIRY_SEC,
      bindingToken: 'gen2-unique-token-0000111122223333',
    });
    const quote2: PublicQuoteSummary = {
      route: 'spyb',
      pairLabel: '10 USDT → SPYB',
      sellSymbol: 'USDT',
      buySymbol: 'SPYB',
      sellAmount: PINS.fixedSellAmount,
      buyAmount: Q2_BEBOP_AMOUNT,
      minBuyAmount: Q2_BEBOP_AMOUNT,
      provider: 'bebop',
      receivedAtSec: Q2_RECEIVED_SEC,
      expirySec: Q2_EXPIRY_SEC,
      receivedWallMs: wall2,
      receivedMonoMs: 2000,
      transportMode: 'direct',
      hooksCount: 1,
      binding: binding2,
      fyndReference: null,
    };
    const build2: PublicBuildSummary = {
      outputM: Q2_BEBOP_AMOUNT,
      consumedCount: 3,
      createdCount: 2,
      ownedPersistentBCount: 1,
      callCount: 3,
      checksPassed: true,
      binding: binding2,
      feesExcluded: true,
      sampleOnly: true,
      noOrderSent: true,
      steps: [
        { id: 'CU1', title: 'Unwrap', detail: '' },
        { id: 'CU2', title: 'Public trade', detail: '' },
        { id: 'CU3', title: 'Wrap', detail: '' },
      ],
    };

    st = applyBscAndQuote(st, gen2, bsc2, quote2, wall2, 2000);
    st = applyBuildSuccess(st, gen2, build2, wall2, 2000);
    assert.equal(st.phase, 'comparable');

    // 1. Late gen1 build arrives with Q1_BEBOP_AMOUNT -> MUST be ignored!
    const build1Late: PublicBuildSummary = {
      ...build2,
      outputM: Q1_BEBOP_AMOUNT,
      binding: makeSyntheticBinding({ generation: gen1, minBuyAmount: Q1_BEBOP_AMOUNT }),
    };
    const afterLate = applyBuildSuccess(st, gen1, build1Late, wall1, 1000);
    assert.equal(afterLate.snapshot.build?.outputM, Q2_BEBOP_AMOUNT);
    assert.equal(afterLate.generation, gen2);

    // 2. P1-2: Same-generation build_ok arrives BEFORE read_ready -> MUST converge to comparable!
    let stOutOfOrder = startNewGeneration(createInitialState('spyb'), 'spyb'); // gen 1
    const bindingOoo = makeSyntheticBinding({
      generation: stOutOfOrder.generation,
      route: 'spyb',
      minBuyAmount: Q2_BEBOP_AMOUNT,
      expirySec: Q2_EXPIRY_SEC,
      bindingToken: 'ooo-token-abcdef0123456789abcdef',
    });
    stOutOfOrder = applyBuildSuccess(
      stOutOfOrder,
      stOutOfOrder.generation,
      { ...build2, binding: bindingOoo },
      wall2,
      2000,
    );
    assert.equal(stOutOfOrder.phase, 'reading_chain');
    stOutOfOrder = applyBscAndQuote(
      stOutOfOrder,
      stOutOfOrder.generation,
      bsc2,
      { ...quote2, binding: bindingOoo },
      wall2,
      2000,
    );
    assert.equal(stOutOfOrder.phase, 'comparable');
    assert.equal(deriveDecisionView(stOutOfOrder).comparable, true);

    // 3. P1-2: Same-generation route mismatch (wbnb quote with spyb build of equal outputM) -> MUST fail as output_mismatch!
    let stMismatch = startNewGeneration(createInitialState('wbnb'), 'wbnb');
    const wbnbQuote: PublicQuoteSummary = {
      ...quote2,
      route: 'wbnb',
      pairLabel: '10 USDT → WBNB',
      buySymbol: 'WBNB',
      binding: { ...bindingOoo, generation: stMismatch.generation, route: 'wbnb' },
    };
    const spybBuildSameAmount: PublicBuildSummary = {
      ...build2,
      binding: { ...bindingOoo, generation: stMismatch.generation, route: 'spyb' },
    };
    stMismatch = applyBscAndQuote(stMismatch, stMismatch.generation, bsc2, wbnbQuote, wall2, 2000);
    stMismatch = applyBuildSuccess(stMismatch, stMismatch.generation, spybBuildSameAmount, wall2, 2000);
    assert.equal(stMismatch.phase, 'output_mismatch');
    assert.equal(deriveDecisionView(stMismatch).comparable, false);

    // 4. P1-2: Same-generation mismatched bindingToken -> MUST fail as output_mismatch!
    let stBadToken = startNewGeneration(createInitialState('spyb'), 'spyb');
    const qTok = { ...quote2, binding: { ...bindingOoo, generation: stBadToken.generation, bindingToken: 'token-a-1111111111111111' } };
    const bTok = { ...build2, binding: { ...bindingOoo, generation: stBadToken.generation, bindingToken: 'token-b-2222222222222222' } };
    stBadToken = applyBscAndQuote(stBadToken, stBadToken.generation, bsc2, qTok, wall2, 2000);
    stBadToken = applyBuildSuccess(stBadToken, stBadToken.generation, bTok, wall2, 2000);
    assert.equal(stBadToken.phase, 'output_mismatch');
    assert.equal(deriveDecisionView(stBadToken).comparable, false);
  });
});
