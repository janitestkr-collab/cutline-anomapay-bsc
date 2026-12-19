import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import {
  ALLOWED_ASSETS,
  ALLOWED_PRESETS,
  ASSET_SPECS,
  DEFAULT_INTENT,
  PINS,
  buildQuoteUrl,
  presetToSellAmount,
  projectBscConfiguration, projectCatalog,
  validateIntent,
  verifyQuoteBatchResponse,
} from '../../src/read/registry.ts';
import { FYND_OBSERVED_SELECTORS } from '../../src/read/abi.ts';
import { StartCompareSchema } from '../../src/read/network.worker.ts';
import {
  applyBuildBatchResult,
  applyCompareReadReady,
  changeIntent,
  createInitialState,
  deriveCompareView,
} from '../../src/decision/state.ts';
import {
  REF_BEBOP_AMOUNT,
  REF_BEBOP_EXPIRY_SEC,
  REF_FYND_BUY,
  REF_FYND_EXPIRY_SEC,
  REF_FYND_MIN,
  REF_RECEIVED_SEC,
  encodeSyntheticBebopSwapData,
  installOfflineWasmOnlyFetch,
  makeSyntheticConfigAll,
  makeSyntheticPublicBsc,
  makeSyntheticPublicBuild,
  makeSyntheticPublicQuote,
  makeSyntheticQuoteResponse,
} from '../fixtures/synthetic.ts';

import { parseUsdt } from '../../src/decision/units.ts';
import { compareFloors, floorLabels, sizesFor, sizeRow } from '../../src/decision/ladder.ts';

installOfflineWasmOnlyFetch();

it('custom amounts preserve the final atomic unit through quote verification', () => {
  const size = '12.000000000000000001';
  assert.equal(parseUsdt('1'), 10n ** 18n);
  assert.equal(parseUsdt('100000'), 10n ** 23n);
  for (const bad of ['0.99', '1e3', '100000.000000000000000001', '1.0000000000000000001']) {
    assert.equal(parseUsdt(bad), null);
  }
  assert.equal(new URL(buildQuoteUrl('SPYB', size)).searchParams.get('sell_amount'), '12000000000000000001');
  const cfg = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
  assert.ok(cfg.ok);
  const batch = verifyQuoteBatchResponse(makeSyntheticQuoteResponse({preset: size}), cfg.config, size, REF_RECEIVED_SEC);
  assert.equal(sizeRow(size, batch).fynd?.amount, REF_FYND_MIN);
});

it('catalog preserves symbol, address, decimals and the shared provider set', () => {
  const raw = makeSyntheticConfigAll();
  const tokens = raw.configurations[1]!['tokens'] as unknown[];
  tokens.push({symbol: '币X', name: 'Test', address: '0x' + '1'.repeat(40), decimals: 9, swapProviders: ['fynd']});
  const assets = projectCatalog(raw);
  const item = assets.find(t => t.symbol === '币X')!;
  assert.deepEqual(item.providers, ['fynd']);
  assert.equal(item.decimals, 9);
  assert.ok(!assets.some(t => t.symbol === 'USDT'));
  assert.ok(projectBscConfiguration(raw, item.symbol, item).ok);
  assert.ok(!projectBscConfiguration(raw, item.symbol, {...item, decimals: 18}).ok);
});

it('table picks set size and route together and requote even for the same size', () => {
  let state = createInitialState();
  for (const preset of ['42.125', '42.125', 50] as const) {
    const pick = changeIntent(state, { ...state.intent, preset, preferredProvider: 'bebop' }, 1000, 1000, 42n);
    assert.ok(pick.ok && pick.needsFetch);
    assert.equal(pick.state.generation, state.generation + 1);
    assert.equal(pick.state.intent.preset, preset);
    assert.equal(pick.state.intent.preferredProvider, 'bebop');
    assert.equal(pick.state.tableFloor, 42n);
    state = pick.state;
  }
});

it('size rows distinguish catalog support, missing quotes and validation exclusions', () => {
  const cfg = projectBscConfiguration(makeSyntheticConfigAll(), 'AAPLB');
  assert.ok(cfg.ok);
  const raw = makeSyntheticQuoteResponse({ asset: 'AAPLB', preset: 250, includeBebop: false });
  const row = sizeRow(250, verifyQuoteBatchResponse(raw, cfg.config, 250, REF_RECEIVED_SEC));
  assert.ok(row.fynd);
  assert.equal(row.reasons?.bebop, 'Fynd only');
  assert.equal(sizeRow(250).reasons?.bebop, 'No quote · Retry');
  assert.equal(sizeRow(250, undefined, ['fynd']).reasons?.bebop, 'Fynd only');
  const expired = sizeRow(250, verifyQuoteBatchResponse(raw, cfg.config, 250, REF_FYND_EXPIRY_SEC));
  assert.equal(expired.reasons?.fynd, 'Expired');
  assert.match(sizeRow(250, verifyQuoteBatchResponse({}, cfg.config, 250, 1)).reasons?.fynd ?? '', /schema invalid/);
});

it('size comparison sorts and deduplicates amounts, ranks exact floors in bp and removes expired floors', () => {
  assert.deepEqual(sizesFor('50.0'), [10, 50, 250]);
  assert.deepEqual(sizesFor('50.1'), [10, 50, '50.1', 250]);
  assert.deepEqual(sizesFor('49.999999999999999999'), [10, '49.999999999999999999', 50, 250]);
  const row = {size: '50.1', fynd: {amount: 1000000000n, expiry: 15}, bebop: {amount: 1500000000n, expiry: 12}};
  assert.equal(compareFloors(row, 10, 9, 4).lead, 'Bebop +5000.0 bp · ≈$2.00');
  assert.equal(compareFloors(row, 12, 9, 4).lead, 'No comparison');
  row.fynd.amount = row.bebop.amount + 1n;
  const tiny = compareFloors(row, 10, 9, null);
  assert.equal(tiny.lead, 'Fynd <0.1 bp · USD n/a');
  const labels = floorLabels(tiny.fynd, tiny.bebop, 9);
  assert.notEqual(labels.fynd, labels.bebop);
});

describe('Intent, Config Projection & Dual-Provider Quote Verification (T01–T23)', () => {
  it('T01: Empty initial load defaults to 250 USDT -> SPYB, preferredProvider=fynd, with zero unverified numbers', () => {
    const state = createInitialState();
    assert.deepEqual(state.intent, DEFAULT_INTENT);
    assert.equal(state.intent.preset, 250);
    assert.equal(state.intent.asset, 'SPYB');
    assert.equal(state.intent.preferredProvider, 'fynd');
    assert.equal(state.phase, 'loading');
    assert.equal(Object.keys(state.snapshot.quotes).length, 0);
    assert.equal(Object.keys(state.snapshot.builds).length, 0);
    assert.equal(state.snapshot.bsc, null);
    assert.equal(state.lastObserved, null);
    const view = deriveCompareView(state, REF_RECEIVED_SEC * 1000, 100_000);
    assert.equal(view.mode, 'inactive');
    assert.equal(view.wrapDisplay, null);
  });

  it('T02: 10/50/250 × 4 assets produce 12 exact allowlisted quote URLs with exact sell_amount, addresses, and taker', () => {
    let count = 0;
    for (const asset of ALLOWED_ASSETS) {
      for (const preset of ALLOWED_PRESETS) {
        const url = new URL(buildQuoteUrl(asset, preset));
        assert.equal(url.origin, 'https://pay.v2.prod.heliax.app');
        assert.equal(url.pathname, '/swap/bsc/quote');
        assert.equal(url.searchParams.get('sell_token'), PINS.usdtAddress);
        assert.equal(url.searchParams.get('buy_token'), ASSET_SPECS[asset]!.address);
        assert.equal(url.searchParams.get('sell_amount'), presetToSellAmount(preset).toString());
        assert.equal(url.searchParams.get('taker_address'), PINS.genericCallForwarderAddress);
        count++;
      }
    }
    assert.equal(count, 12);
  });

  it('T03: Unsupported inputs and URL injections are rejected before any worker request', () => {
    assert.equal(validateIntent({ asset: 'ETH', preset: 250, preferredProvider: 'fynd' }).ok, false);
    assert.equal(validateIntent({ asset: 'SPYB', preset: 100, preferredProvider: 'fynd' }).ok, false);
    assert.equal(validateIntent({ asset: 'SPYB', preset: 250, preferredProvider: '1inch' }).ok, false);
    assert.equal(
      validateIntent({ asset: 'https://evil.example/?x=1', preset: 250, preferredProvider: 'fynd' }).ok,
      false,
    );
    assert.equal(
      validateIntent({ asset: 'SPYB', preset: 250, preferredProvider: 'fynd', url: 'https://evil.example' }).ok,
      false,
    );

    const state = createInitialState();
    const res = changeIntent(state, { asset: 'SPYB', preset: 999, preferredProvider: 'fynd' }, 1000, 1000);
    assert.equal(res.ok, false);

    // Worker schema also strictly rejects injected fields / URLs
    assert.equal(
      StartCompareSchema.safeParse({
        type: 'start_compare',
        generation: 1,
        intent: { asset: 'SPYB', preset: 250, preferredProvider: 'fynd' },
        rpcUrl: 'https://evil.example',
      }).success,
      false,
    );
  });

  it('T04: Duplicate chain 56 row, testnet=true, disabled, or bad CAIP-2 rejects configuration', () => {
    const dup = makeSyntheticConfigAll();
    dup.configurations.push({ ...dup.configurations[1]! });
    assert.equal(projectBscConfiguration(dup, 'SPYB').ok, false);

    assert.equal(projectBscConfiguration(makeSyntheticConfigAll({ overrides: { testnet: true } }), 'SPYB').ok, false);
    assert.equal(projectBscConfiguration(makeSyntheticConfigAll({ overrides: { enabled: false } }), 'SPYB').ok, false);
    assert.equal(
      projectBscConfiguration(makeSyntheticConfigAll({ overrides: { caip2ChainId: 'eip155:1' } }), 'SPYB').ok,
      false,
    );
  });

  it('T05: 1-char mutation in PA, F, or G, or swapping F and G blocks quote requests', () => {
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ overrides: { protocolAdapterAddress: '0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053a' } }),
        'SPYB',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ overrides: { forwarderAddress: '0x4902fdf89caa9f5957892367fe6ef2fa65daa608' } }),
        'SPYB',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({
          overrides: { genericCallForwarderAddress: '0xd6809e7fee86a353986ddda268d081559b722bcd' },
        }),
        'SPYB',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({
          overrides: {
            forwarderAddress: PINS.genericCallForwarderAddress,
            genericCallForwarderAddress: PINS.forwarderAddress,
          },
        }),
        'SPYB',
      ).ok,
      false,
    );
  });

  it('T06: Logic key mutation or fee key length/format error blocks build', () => {
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ overrides: { transferLogicVerifyingKey: `0x${PINS.transferLogicVerifyingKey}` } }),
        'SPYB',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ overrides: { genericCallLogicVerifyingKey: '00'.repeat(32) } }),
        'SPYB',
      ).ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(makeSyntheticConfigAll({ overrides: { feeAuthorityPk: 'ab'.repeat(32) } }), 'SPYB').ok,
      false,
    );
    assert.equal(
      projectBscConfiguration(
        makeSyntheticConfigAll({ overrides: { feeNullifierKeyCommitment: 'ab'.repeat(33) } }),
        'SPYB',
      ).ok,
      false,
    );
  });

  it('T07: Duplicate symbol, swapped token addresses, or changed decimals fails without substituting another asset', () => {
    const dupSym = makeSyntheticConfigAll();
    (dupSym.configurations[1]!['tokens'] as unknown[]).push({
      symbol: 'SPYB',
      name: 'Fake SPYB',
      decimals: 18,
      address: '0x0000000000000000000000000000000000001234',
      swapProviders: ['fynd', 'bebop'],
    });
    assert.equal(projectBscConfiguration(dupSym, 'SPYB').ok, false);

    const swapped = makeSyntheticConfigAll();
    const tokens = swapped.configurations[1]!['tokens'] as Array<Record<string, unknown>>;
    const spyb = tokens.find((t) => t['symbol'] === 'SPYB')!;
    const wbnb = tokens.find((t) => t['symbol'] === 'WBNB')!;
    const tmp = spyb['address'];
    spyb['address'] = wbnb['address'];
    wbnb['address'] = tmp;
    assert.equal(projectBscConfiguration(swapped, 'SPYB').ok, false);

    const badDec = makeSyntheticConfigAll();
    const badTokens = badDec.configurations[1]!['tokens'] as Array<Record<string, unknown>>;
    badTokens.find((t) => t['symbol'] === 'NVDAB')!['decimals'] = 6;
    assert.equal(projectBscConfiguration(badDec, 'NVDAB').ok, false);
  });

  it('T08: When live config lists both fynd & bebop for AAPLB, no hardcoded Fynd-only copy appears', () => {
    const cfgRes = projectBscConfiguration(
      makeSyntheticConfigAll({ aaplbProviders: ['fynd', 'bebop'] }),
      'AAPLB',
    );
    assert.equal(cfgRes.ok, true);
    assert.deepEqual(cfgRes.config.supportedProviders, ['fynd', 'bebop']);

    const raw = makeSyntheticQuoteResponse({ asset: 'AAPLB', preset: 250, includeFynd: true, includeBebop: true });
    const batch = verifyQuoteBatchResponse(raw, cfgRes.config, 250, REF_RECEIVED_SEC);
    assert.equal(batch.ok, true);
    assert.equal(batch.providers.fynd.status, 'verified');
    assert.equal(batch.providers.bebop.status, 'verified');
    assert.equal(batch.verifiedQuotes.length, 2);
  });

  it('T09: AAPLB Fynd-only config with valid Fynd quote shows disabled Bebop reason and preserves Undo', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'AAPLB');
    assert.equal(cfgRes.ok, true);
    assert.deepEqual(cfgRes.config.supportedProviders, ['fynd']);

    const raw = makeSyntheticQuoteResponse({ asset: 'AAPLB', preset: 250, includeFynd: true, includeBebop: false });
    const batch = verifyQuoteBatchResponse(raw, cfgRes.config, 250, REF_RECEIVED_SEC);
    assert.equal(batch.ok, true);
    assert.equal(batch.providers.fynd.status, 'verified');
    assert.equal(batch.providers.bebop.status, 'unsupported_by_config');

    // State transition from SPYB+Bebop -> AAPLB shows Fynd only for AAPLB + Undo
    let st = createInitialState({ asset: 'SPYB', preset: 250, preferredProvider: 'bebop' });
    const moved = changeIntent(st, { asset: 'AAPLB', preset: 250, preferredProvider: 'bebop' }, REF_RECEIVED_SEC * 1000, 100_000);
    assert.equal(moved.ok, true);
    st = moved.state;
    const bsc = makeSyntheticPublicBsc();
    const fyndQ = makeSyntheticPublicQuote('fynd', {
      asset: 'AAPLB',
      preset: 250,
      binding: {
        generation: st.generation,
        chainId: 56,
        asset: 'AAPLB',
        provider: 'fynd',
        sellAmount: presetToSellAmount(250),
        buyAmount: REF_FYND_BUY,
        minBuyAmount: REF_FYND_MIN,
        expirySec: REF_FYND_EXPIRY_SEC,
        router: PINS.fyndRouterAddress,
        selector: '0x0c1a0ee7',
        callDigest: `0x${'ab'.repeat(32)}` as Hex,
        bindingToken: 'aaplb-binding-token-0123456789abcdef',
      },
    });
    const fyndB = makeSyntheticPublicBuild(fyndQ);

    st = applyCompareReadReady(
      st,
      {
        generation: st.generation,
        asset: 'AAPLB',
        preset: 250,
        bsc,
        price: null,
        supportedProviders: ['fynd'],
        providerStatuses: {
          fynd: { status: 'verified' },
          bebop: { status: 'unsupported_by_config', reason: 'Fynd only for AAPLB' },
        },
        unknownProviders: [],
        quotes: { fynd: fyndQ },
      },
      REF_RECEIVED_SEC * 1000,
      100_000,
    );
    st = applyBuildBatchResult(
      st,
      { generation: st.generation, results: { fynd: { ok: true, summary: fyndB } } },
      REF_RECEIVED_SEC * 1000,
      100_000,
    );

    assert.equal(st.phase, 'single_provider');
    assert.notEqual(st.undoHistory, null);
    assert.equal(st.undoHistory!.previousIntent.asset, 'SPYB');
    assert.equal(st.undoHistory!.previousIntent.preferredProvider, 'bebop');

    const view = deriveCompareView(st, REF_RECEIVED_SEC * 1000, 100_000);
    assert.equal(view.mode, 'single');
    assert.equal(view.singleProviderTitle, 'Fynd only for AAPLB');
    assert.equal(view.switchLocked, true);
    assert.equal(view.comparison, null);
  });

  it('T10: When config supports both providers but one is missing from response, marks "One quote unavailable" distinct from single-provider support', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const raw = makeSyntheticQuoteResponse({ asset: 'SPYB', preset: 250, includeFynd: true, includeBebop: false });
    const batch = verifyQuoteBatchResponse(raw, cfgRes.config, 250, REF_RECEIVED_SEC);
    assert.equal(batch.ok, true);
    assert.equal(batch.providers.fynd.status, 'verified');
    assert.equal(batch.providers.bebop.status, 'unavailable');
    if (batch.providers.bebop.status === 'unavailable') {
      assert.equal(batch.providers.bebop.detail, 'One quote unavailable');
    }
  });

  it('T11: Duplicate provider entry is rejected as ambiguous and unknown providers are isolated and unselectable', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const dupBebop = makeSyntheticQuoteResponse({ includeFynd: true, includeBebop: true });
    const bebopCopy = { ...(dupBebop.quotes[1] as Record<string, unknown>) };
    const raw = makeSyntheticQuoteResponse({
      includeFynd: true,
      includeBebop: true,
      extraQuotes: [
        bebopCopy,
        {
          provider: 'mystery-dex',
          quoteId: 'x',
          expiry: REF_BEBOP_EXPIRY_SEC,
          sellToken: PINS.usdtAddress,
          buyToken: PINS.spybAddress,
          sellAmount: presetToSellAmount(250).toString(),
          buyAmount: REF_BEBOP_AMOUNT.toString(),
          minBuyAmount: REF_BEBOP_AMOUNT.toString(),
        },
      ],
    });

    const batch = verifyQuoteBatchResponse(raw, cfgRes.config, 250, REF_RECEIVED_SEC);
    assert.equal(batch.ok, true);
    assert.equal(batch.providers.bebop.status, 'rejected');
    if (batch.providers.bebop.status === 'rejected') {
      assert.equal(batch.providers.bebop.code, 'ambiguous_quote');
    }
    assert.equal(batch.providers.fynd.status, 'verified');
    assert.deepEqual(batch.unknownProviders, ['mystery-dex']);
    assert.equal(batch.verifiedQuotes.length, 1);
  });

  it('T12: Wrong network, mismatched pair, or wrong sellAmount cannot be accepted', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const badNet = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ network: 'ethereum' }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(badNet.ok, false);

    const badSell = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ sellAmountOverride: presetToSellAmount(50).toString() }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(badSell.ok, true);
    assert.equal(badSell.verifiedQuotes.length, 0);

    const badPair = makeSyntheticQuoteResponse({ asset: 'WBNB', preset: 250 });
    const resPair = verifyQuoteBatchResponse(badPair, cfgRes.config, 250, REF_RECEIVED_SEC);
    assert.equal(resPair.ok, true);
    assert.equal(resPair.verifiedQuotes.length, 0);
  });

  it('T13: 0, negative, scientific notation, >u128, and minBuyAmount > buyAmount fail integer validation', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const badAmounts = ['0', '-5', '1e18', (1n << 128n).toString(), '0123'];
    for (const bad of badAmounts) {
      const raw = makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true });
      (raw.quotes[0] as Record<string, unknown>)['buyAmount'] = bad;
      const res = verifyQuoteBatchResponse(raw, cfgRes.config, 250, REF_RECEIVED_SEC);
      assert.equal(res.ok, true);
      assert.equal(res.providers.fynd.status, 'rejected', `Expected rejection for buyAmount=${bad}`);
    }

    const minGtBuy = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({
        includeBebop: false,
        includeFynd: true,
        fyndBuy: 100n,
        fyndMin: 101n,
      }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(minGtBuy.ok, true);
    assert.equal(minGtBuy.providers.fynd.status, 'rejected');
  });

  it('T14: Empty quoteId or non-second expiry (ms, float, negative) rejects provider', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const emptyId = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ fyndQuoteId: '   ', includeBebop: false }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(emptyId.ok, true);
    assert.equal(emptyId.providers.fynd.status, 'rejected');

    const msExpiry = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ fyndExpirySec: REF_FYND_EXPIRY_SEC * 1000, includeBebop: false }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(msExpiry.ok, true);
    assert.equal(msExpiry.providers.fynd.status, 'rejected');

    const floatExpiry = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ fyndExpirySec: REF_FYND_EXPIRY_SEC + 0.5, includeBebop: false }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(floatExpiry.ok, true);
    assert.equal(floatExpiry.providers.fynd.status, 'rejected');
  });

  it('T15: tx.value "0" and "0x0" pass; "1" or "0x1" fail', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    for (const okVal of ['0', '0x0']) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ bebopTxValue: okVal, fyndTxValue: okVal }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.verifiedQuotes.length, 2, `Expected pass for tx.value=${okVal}`);
    }

    for (const badVal of ['1', '0x1', '0x00']) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ bebopTxValue: badVal, fyndTxValue: badVal }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.verifiedQuotes.length, 0, `Expected fail for tx.value=${badVal}`);
    }
  });

  it('T16: Bebop baseline order with 1 hook re-encodes byte-identically and surfaces only hook count', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const res = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeFynd: false, includeBebop: true, bebopHooksCount: 1 }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(res.ok, true);
    assert.equal(res.providers.bebop.status, 'verified');
    if (res.providers.bebop.status === 'verified' && res.providers.bebop.quote.provider === 'bebop') {
      assert.equal(res.providers.bebop.quote.hooksCount, 1);
      assert.equal(res.providers.bebop.quote.verificationScope, 'Bebop order fields checked');
    }
  });

  it('T17: Mutated Bebop selector, trailing bytes, or truncated length fails ABI verification', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);
    const valid = encodeSyntheticBebopSwapData({
      toAmount: REF_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: REF_BEBOP_EXPIRY_SEC,
    });

    const badSel = (`0x11223344${valid.slice(10)}`) as Hex;
    const trailing = (`${valid}deadbeef`) as Hex;
    const truncated = valid.slice(0, valid.length - 4) as Hex;

    for (const badData of [badSel, trailing, truncated]) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ includeFynd: false, includeBebop: true, bebopTxData: badData }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.providers.bebop.status, 'rejected');
    }
  });

  it('T18: Bebop exactAmount, fromAmount, toAmount mismatch, or buyAmount !== minBuyAmount is rejected', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const badExact = encodeSyntheticBebopSwapData({
      exactAmount: presetToSellAmount(250) + 1n,
      fromAmount: presetToSellAmount(250),
      toAmount: REF_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: REF_BEBOP_EXPIRY_SEC,
    });
    const badFrom = encodeSyntheticBebopSwapData({
      exactAmount: presetToSellAmount(250),
      fromAmount: presetToSellAmount(250) - 1n,
      toAmount: REF_BEBOP_AMOUNT,
      toToken: PINS.spybAddress,
      expirySec: REF_BEBOP_EXPIRY_SEC,
    });
    const badTo = encodeSyntheticBebopSwapData({
      toAmount: REF_BEBOP_AMOUNT - 1n,
      toToken: PINS.spybAddress,
      expirySec: REF_BEBOP_EXPIRY_SEC,
    });

    for (const badData of [badExact, badFrom, badTo]) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ includeFynd: false, includeBebop: true, bebopTxData: badData }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.providers.bebop.status, 'rejected');
    }

    const buyNeMin = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({
        includeFynd: false,
        includeBebop: true,
        bebopBuy: REF_BEBOP_AMOUNT,
        bebopMin: REF_BEBOP_AMOUNT - 1n,
      }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(buyNeMin.ok, true);
    assert.equal(buyNeMin.providers.bebop.status, 'rejected');
  });

  it('T19: Mutated Bebop PMM tokens, tokensOwner, or receiver fails recipient verification', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);
    const attacker = '0x000000000000000000000000000000000000beef' as const;

    const cases = [
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, pmmFromToken: attacker, expirySec: REF_BEBOP_EXPIRY_SEC }),
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, pmmToToken: attacker, expirySec: REF_BEBOP_EXPIRY_SEC }),
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, tokensOwner: attacker, expirySec: REF_BEBOP_EXPIRY_SEC }),
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, receiver: attacker, expirySec: REF_BEBOP_EXPIRY_SEC }),
    ];

    for (const badData of cases) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ includeFynd: false, includeBebop: true, bebopTxData: badData }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.providers.bebop.status, 'rejected');
    }
  });

  it('T20: Mutated Bebop info expiry, non-zero limitAmount, or unsignedFlags rejects order', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const cases = [
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, expirySec: REF_BEBOP_EXPIRY_SEC + 1 }),
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, expirySec: REF_BEBOP_EXPIRY_SEC, limitAmount: 1n }),
      encodeSyntheticBebopSwapData({ toAmount: REF_BEBOP_AMOUNT, toToken: PINS.spybAddress, expirySec: REF_BEBOP_EXPIRY_SEC, unsignedFlags: 2n }),
    ];

    for (const badData of cases) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ includeFynd: false, includeBebop: true, bebopTxData: badData }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.providers.bebop.status, 'rejected');
    }
  });

  it('T21: All 3 observed Fynd selectors pass allowlist with opaque call scope and zero internal decode claims', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    for (const sel of FYND_OBSERVED_SELECTORS) {
      const res = verifyQuoteBatchResponse(
        makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true, fyndSelector: sel }),
        cfgRes.config,
        250,
        REF_RECEIVED_SEC,
      );
      assert.equal(res.ok, true);
      assert.equal(res.providers.fynd.status, 'verified');
      if (res.providers.fynd.status === 'verified') {
        assert.equal(res.providers.fynd.quote.selector, sel);
        assert.equal(res.providers.fynd.quote.verificationScope, 'Fynd router checked · call contents opaque');
      }
    }
  });

  it('T22: Mutating only Fynd tx.to or only approvalTarget rejects route', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);
    const other = '0x000000000000000000000000000000000000f1ad';

    const badTo = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true, fyndTxTo: other }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(badTo.ok, true);
    assert.equal(badTo.providers.fynd.status, 'rejected');

    const badApproval = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true, fyndApprovalTarget: other }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(badApproval.ok, true);
    assert.equal(badApproval.providers.fynd.status, 'rejected');
  });

  it('T23: Fynd unknown selector, odd-length hex, or 32,769-byte calldata is excluded with explicit cause', () => {
    const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
    assert.equal(cfgRes.ok, true);

    const unknownSel = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true, fyndTxData: '0xdeadbeef00112233' }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(unknownSel.ok, true);
    assert.equal(unknownSel.providers.fynd.status, 'rejected');
    if (unknownSel.providers.fynd.status === 'rejected') {
      assert.equal(unknownSel.providers.fynd.code, 'unknown_route_format');
      assert.equal(unknownSel.providers.fynd.selector, '0xdeadbeef');
    }

    const oddHex = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true, fyndTxData: '0x0c1a0ee7123' as Hex }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(oddHex.ok, true);
    assert.equal(oddHex.providers.fynd.status, 'rejected');

    const oversize = (`0x0c1a0ee7${'ab'.repeat(32_765)}`) as Hex; // 4 + 32765 = 32769 bytes
    const overRes = verifyQuoteBatchResponse(
      makeSyntheticQuoteResponse({ includeBebop: false, includeFynd: true, fyndTxData: oversize }),
      cfgRes.config,
      250,
      REF_RECEIVED_SEC,
    );
    assert.equal(overRes.ok, true);
    assert.equal(overRes.providers.fynd.status, 'rejected');
  });
});
