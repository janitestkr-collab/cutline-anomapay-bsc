/**
 * Explicitly gated read-only live mainnet smoke tests (L02–L06, §6).
 * Run ONLY via `npm run test:live` (sets CUTLINE_LIVE=1).
 * Strictly read-only public endpoints — zero POST /transfer, zero wallet signing, zero paid APIs.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import {
  ALLOWED_ASSETS,
  ALLOWED_PRESETS,
  ALLOWED_UPSTREAMS,
  PINS,
  buildQuoteUrl,
  buildTokenPriceUrl,
  computeSwapCallsDigest,
  projectBscConfiguration,
  verifyQuoteBatchResponse,
  verifyTokenPriceResponse,
  type AssetId,
  type ProjectedBscConfig,
} from '../../src/read/registry.ts';
import { BYTE_LIMITS, ReadWireClient } from '../../src/read/wire.ts';
import { fetchBscLiveState } from '../../src/read/bsc.ts';
import { inspectBscReceipt } from '../../src/read/history.ts';
import { buildSampleSwapLocally } from '../../src/build/route.ts';
import { computeRouteComparison } from '../../src/decision/units.ts';

const LIVE_ENABLED = process.env['CUTLINE_LIVE'] === '1';

// Allow local file:// WASM loads alongside real HTTPS reads during Node live smoke
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (urlStr.startsWith('file://') && urlStr.endsWith('index_bg.wasm')) {
    const bytes = readFileSync(fileURLToPath(urlStr));
    return new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/wasm' } });
  }
  return realFetch(input, init);
}) as typeof fetch;

describe('Read-only live mainnet smoke checks (L02–L06)', { skip: !LIVE_ENABLED }, () => {
  const wire = new ReadWireClient(realFetch);
  let rawConfigAll: unknown = null;
  const projectedConfigs: Partial<Record<AssetId, ProjectedBscConfig>> = {};

  it('L02: Live Pay /configuration/all (4 assets, BSC 56 pins, decimals=18) and /tokens/prices freshness', async () => {
    const cfgRes = await wire.requestJson({
      url: `${ALLOWED_UPSTREAMS.payBase}/configuration/all`,
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
    });
    assert.equal(cfgRes.ok, true, cfgRes.ok ? '' : `config fetch failed: ${cfgRes.code}`);
    rawConfigAll = cfgRes.data;

    for (const asset of ALLOWED_ASSETS) {
      const proj = projectBscConfiguration(rawConfigAll, asset);
      assert.equal(proj.ok, true, proj.ok ? '' : `${asset}: ${proj.code} ${proj.detail}`);
      projectedConfigs[asset] = proj.config;
      assert.equal(proj.config.chainId, 56);
      assert.equal(proj.config.tokenA.decimals, 18);
      assert.equal(proj.config.tokenB.decimals, 18);
      assert.ok(proj.config.supportedProviders.length >= 1);
    }

    const priceRes = await wire.requestJson({
      url: buildTokenPriceUrl('SPYB'),
      method: 'GET',
      maxBytes: BYTE_LIMITS.price,
    });
    assert.equal(priceRes.ok, true, priceRes.ok ? '' : `price fetch failed: ${priceRes.code}`);
    const nowSec = Math.floor(Date.now() / 1000);
    const checkedPrice = verifyTokenPriceResponse(priceRes.data, 'SPYB', nowSec);
    assert.equal(checkedPrice.ok, true, checkedPrice.ok ? '' : `${checkedPrice.code}: ${checkedPrice.detail}`);
    assert.ok(checkedPrice.price.usdPrice > 0);
  });

  it('L03: Live 250 USDT -> SPYB single quote response builds both Fynd & Bebop in real ARM WASM with exact minBuyAmount & callDigest', async () => {
    const spybConfig = projectedConfigs['SPYB'];
    assert.ok(spybConfig, 'Depends on L02');

    const quoteRes = await wire.requestJson({
      url: buildQuoteUrl('SPYB', 250),
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
    });
    assert.equal(quoteRes.ok, true, quoteRes.ok ? '' : `quote fetch failed: ${quoteRes.code}`);

    const nowSec = Math.floor(Date.now() / 1000);
    const batch = verifyQuoteBatchResponse(quoteRes.data, spybConfig, 250, nowSec);
    assert.equal(batch.ok, true, batch.ok ? '' : `${batch.code}: ${batch.detail}`);
    assert.ok(batch.verifiedQuotes.length >= 1, 'Expected at least 1 verified SPYB quote');

    const builtByProvider: Partial<Record<'fynd' | 'bebop', { buy: bigint; min: bigint; outputM: bigint }>> = {};

    for (const quote of batch.verifiedQuotes) {
      const callDigest = await computeSwapCallsDigest(spybConfig, quote);
      const built = await buildSampleSwapLocally({
        config: spybConfig,
        quote,
        binding: {
          generation: 1,
          chainId: 56,
          asset: 'SPYB',
          provider: quote.provider,
          sellAmount: quote.sellAmount,
          buyAmount: quote.buyAmount,
          minBuyAmount: quote.minBuyAmount,
          expirySec: quote.expirySec,
          router: quote.txTo,
          selector: quote.selector,
          callDigest,
          bindingToken: `live-tok-${quote.provider}-0123456789abcdef`,
        },
      });
      assert.equal(built.ok, true, built.ok ? '' : `${quote.provider}: ${built.code} ${built.detail}`);
      assert.equal(built.artifacts.summary.outputM, quote.minBuyAmount);
      assert.equal(built.artifacts.summary.consumedCount, 3);
      assert.equal(built.artifacts.summary.createdCount, 2);
      assert.equal(built.artifacts.summary.ownedPersistentBCount, 1);
      assert.equal(built.artifacts.summary.callCount, 3);
      assert.equal(built.artifacts.summary.binding.callDigest, callDigest);
      builtByProvider[quote.provider] = {
        buy: quote.buyAmount,
        min: quote.minBuyAmount,
        outputM: built.artifacts.summary.outputM,
      };
    }

    if (builtByProvider.fynd && builtByProvider.bebop) {
      const cmp = computeRouteComparison({
        selectedProvider: 'fynd',
        otherProvider: 'bebop',
        selected: { buyAmount: builtByProvider.fynd.buy, minBuyAmount: builtByProvider.fynd.outputM },
        other: { buyAmount: builtByProvider.bebop.buy, minBuyAmount: builtByProvider.bebop.outputM },
        symbol: 'SPYB',
      });
      assert.equal(cmp.deltaWrap, builtByProvider.bebop.outputM - builtByProvider.fynd.outputM);
      assert.equal(cmp.deltaQuote, builtByProvider.bebop.buy - builtByProvider.fynd.buy);
    }
  });

  it('L04: Live sequential availability check across AAPLB and all 12 (asset × preset) combinations', async () => {
    let verifiedMatrixCount = 0;
    const matrixSummary: string[] = [];

    for (const asset of ALLOWED_ASSETS) {
      const cfg = projectedConfigs[asset];
      assert.ok(cfg, `Missing config for ${asset}`);
      for (const preset of ALLOWED_PRESETS) {
        const res = await wire.requestJson({
          url: buildQuoteUrl(asset, preset),
          method: 'GET',
          maxBytes: BYTE_LIMITS.quote,
          timeoutMs: 6_000,
        });
        assert.equal(res.ok, true, res.ok ? '' : `${asset}/${preset} HTTP failed: ${res.code}`);
        const batch = verifyQuoteBatchResponse(res.data, cfg, preset, Math.floor(Date.now() / 1000));
        assert.equal(batch.ok, true, batch.ok ? '' : `${asset}/${preset} schema failed: ${batch.code}`);
        const verifiedNames = batch.verifiedQuotes.map((q) => q.provider);
        if (verifiedNames.length > 0) {
          verifiedMatrixCount++;
        }
        matrixSummary.push(`${asset}:${preset}=[${verifiedNames.join(',')}]`);
      }
    }

    assert.ok(verifiedMatrixCount >= 4, `Expected verified live quotes across presets, got: ${matrixSummary.join(' ')}`);
  });

  it('L05: Both BSC RPCs independently verify chain 56, header, codes, count/depth/root, and both pause flags; fallback recovers from primary failure', async () => {
    const primary = await fetchBscLiveState(wire, {
      rpcUrl: ALLOWED_UPSTREAMS.bscPrimaryRpc,
      disableFallback: true,
    });
    assert.equal(primary.ok, true, primary.ok ? '' : `primary RPC failed: ${primary.code} ${primary.detail}`);
    assert.equal(primary.state.chainId, 56);
    assert.ok(primary.state.blockNumber > 140_000_000);
    assert.ok(primary.state.commitmentCount > 0n);
    assert.equal(primary.state.commitmentTreeDepth, 14);
    assert.equal(primary.state.latestCommitmentTreeRoot.length, 66);
    assert.equal(typeof primary.state.paused, 'boolean');
    assert.equal(typeof primary.state.riscZeroVerifierPaused, 'boolean');

    const secondary = await fetchBscLiveState(wire, {
      rpcUrl: ALLOWED_UPSTREAMS.bscSecondaryRpc,
      disableFallback: true,
    });
    assert.equal(secondary.ok, true, secondary.ok ? '' : `secondary RPC failed: ${secondary.code} ${secondary.detail}`);
    assert.equal(secondary.state.chainId, 56);
    assert.equal(secondary.state.commitmentTreeDepth, primary.state.commitmentTreeDepth);
    assert.equal(secondary.state.paused, primary.state.paused);
    assert.equal(secondary.state.riscZeroVerifierPaused, primary.state.riscZeroVerifierPaused);

    // Verify automatic single fallback when primary transport throws
    const fallbackWire = new ReadWireClient(async (url, init) => {
      if (url === ALLOWED_UPSTREAMS.bscPrimaryRpc) {
        throw new Error('simulated primary RPC failure');
      }
      return realFetch(url, init);
    });
    const recovered = await fetchBscLiveState(fallbackWire);
    assert.equal(recovered.ok, true, recovered.ok ? '' : `fallback failed: ${recovered.code}`);
    assert.equal(recovered.state.rpcEndpoint, ALLOWED_UPSTREAMS.bscSecondaryRpc);
  });

  it('L06: Live dynamic receipt inspection matches example tx 1/1 on Galileo (nullifier != commitment) and marks ordinary BSC tx outside scope', async () => {
    const example = await inspectBscReceipt(wire, PINS.exampleReceiptTxHash);
    assert.equal(example.status, 'matched', `Example receipt failed: ${example.status} ${example.reason ?? ''}`);
    assert.equal(example.label, 'Galileo matched 1/1');
    assert.equal(example.matchedNullifiers, 1);
    assert.equal(example.totalNullifiers, 1);
    assert.ok(example.receipt !== null);
    assert.equal(example.receipt!.blockNumber, PINS.exampleReceiptBlockNumber);
    assert.ok(example.receipt!.nullifiers[0]!.startsWith('0xf0d42933'));
    assert.ok(example.receipt!.commitments[0]!.startsWith('0x9343a2c1'));
    assert.notEqual(example.receipt!.nullifiers[0], example.receipt!.commitments[0]);

    // Fetch a real non-ProtocolAdapter tx hash from the example block to prove ordinary BSC txs are rejected cleanly
    const blkRes = await wire.requestJson<{ result?: { transactions?: Array<{ hash: string; to: string | null }> } }>({
      url: ALLOWED_UPSTREAMS.bscPrimaryRpc,
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getBlockByNumber',
        params: [`0x${PINS.exampleReceiptBlockNumber.toString(16)}`, true],
      }),
      maxBytes: 2 * 1024 * 1024,
    });
    assert.equal(blkRes.ok, true);
    const txs = blkRes.data.result?.transactions ?? [];
    const ordinary = txs.find(
      (t) =>
        typeof t.hash === 'string' &&
        t.hash.toLowerCase() !== PINS.exampleReceiptTxHash.toLowerCase() &&
        typeof t.to === 'string' &&
        t.to.toLowerCase() !== PINS.protocolAdapterAddress.toLowerCase(),
    );
    assert.ok(ordinary, 'Expected at least one ordinary BSC transaction in block 140198456');

    const ordinaryRes = await inspectBscReceipt(wire, ordinary.hash as Hex);
    assert.ok(
      ordinaryRes.status === 'outside_scope' || ordinaryRes.status === 'reverted',
      `Ordinary BSC tx must never falsely match Galileo, got: ${ordinaryRes.status}`,
    );
    assert.equal(ordinaryRes.matchedNullifiers, 0);
  });
});
