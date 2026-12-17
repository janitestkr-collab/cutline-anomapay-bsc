/**
 * Explicitly gated read-only live smoke tests (L1–L8, §5.2).
 * Run ONLY via `npm run test:live` (requires CUTLINE_LIVE=1).
 * Strictly read-only public endpoints — zero POST /transfer, zero wallet signing, zero paid APIs.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_UPSTREAMS,
  PINS,
  buildFixedQuoteUrl,
  projectBscConfiguration,
  verifyQuoteResponse,
  type ProjectedBscConfig,
  type VerifiedBebopQuote,
} from '../../src/read/registry.ts';
import { BYTE_LIMITS, ReadWireClient } from '../../src/read/wire.ts';
import { fetchBscLiveState } from '../../src/read/bsc.ts';
import { fetchHistoricalExample } from '../../src/read/history.ts';
import { buildSampleSwapLocally } from '../../src/build/route.ts';

const LIVE_ENABLED = process.env['CUTLINE_LIVE'] === '1';

// Allow file:// WASM loads in Node alongside real HTTPS reads during live smoke
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (urlStr.startsWith('file://') && urlStr.endsWith('index_bg.wasm')) {
    const bytes = readFileSync(fileURLToPath(urlStr));
    return new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/wasm' } });
  }
  return realFetch(input, init);
}) as typeof fetch;

describe('Read-only live mainnet smoke checks (L1–L8)', { skip: !LIVE_ENABLED }, () => {
  const wire = new ReadWireClient(realFetch);
  let liveConfig: ProjectedBscConfig | null = null;
  let liveSpybQuote: VerifiedBebopQuote | null = null;

  it('L1: Pay /configuration/all returns 200 and matches BSC chain 56 pins', async () => {
    const res = await wire.requestJson({
      url: `${ALLOWED_UPSTREAMS.payBase}/configuration/all`,
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
    });
    assert.equal(res.ok, true);
    const projected = projectBscConfiguration(res.data, 'spyb');
    assert.equal(projected.ok, true);
    liveConfig = projected.config;
    assert.equal(liveConfig.chainId, 56);
    assert.equal(liveConfig.feesExcluded, true);
  });

  it('L2: Fixed 10 USDT -> SPYB quote returns 200 and passes Bebop + BebopRouter.swap decode', async () => {
    const url = buildFixedQuoteUrl('spyb');
    const res = await wire.requestJson({
      url,
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
    });
    assert.equal(res.ok, true);
    const nowSec = Math.floor(Date.now() / 1000);
    const verified = verifyQuoteResponse(res.data, 'spyb', nowSec);
    assert.equal(verified.ok, true, verified.ok ? '' : `${verified.code}: ${verified.detail}`);
    liveSpybQuote = verified.quote;
    assert.equal(liveSpybQuote.sellAmount, PINS.fixedSellAmount);
    assert.ok(liveSpybQuote.minBuyAmount > 0n);
  });

  it('L3: BSC RPC single-block read H passes pre/post hash check, code sizes, commitmentCount, root, paused', async () => {
    const bsc = await fetchBscLiveState(wire);
    assert.equal(bsc.ok, true, bsc.ok ? '' : `${bsc.code}: ${bsc.detail}`);
    assert.equal(bsc.state.chainId, 56);
    assert.ok(bsc.state.blockNumber > 139_000_000);
    assert.ok(bsc.state.commitmentCount > 0n);
    assert.equal(bsc.state.latestCommitmentTreeRoot.length, 66);
    assert.equal(bsc.state.codeSizes.protocolAdapter > 0, true);
  });

  let liveHistory: Awaited<ReturnType<typeof fetchHistoricalExample>> | null = null;

  it('L4: Isolated historical BSC receipt decodes TransactionExecuted & ActionExecuted for pinned example', async () => {
    liveHistory = await fetchHistoricalExample(wire);
    assert.equal(liveHistory.receipt !== null, true, `History failed: ${liveHistory.reason ?? 'unknown'}`);
    assert.equal(liveHistory.receipt!.blockNumber, PINS.sampleHistoryBlockNumber);
    assert.equal(liveHistory.receipt!.publicNullifier, PINS.sampleHistoryPublicNullifier);
  });

  it('L5: Galileo v2 health & public tag cross-check match the fixed historical example with 0 private tags', async () => {
    assert.ok(liveHistory, 'Depends on L4');
    assert.equal(liveHistory.galileoHealth !== null, true);
    assert.equal(liveHistory.galileoMatched, true, `Galileo match failed: ${liveHistory.reason ?? 'unknown'}`);
  });

  it('L6: Real ARM WASM builds live SPYB quote into 5 sample resources / 3 calls with exact last-digit output match', async () => {
    assert.ok(liveConfig && liveSpybQuote, 'Depends on L1 & L2 live config and quote');
    const built = await buildSampleSwapLocally({
      config: liveConfig,
      quote: liveSpybQuote,
    });
    assert.equal(built.ok, true, built.ok ? '' : `${built.code}: ${built.detail}`);
    assert.equal(built.artifacts.summary.outputM, liveSpybQuote.minBuyAmount);
    assert.equal(built.artifacts.summary.consumedCount, 3);
    assert.equal(built.artifacts.summary.createdCount, 2);
    assert.equal(built.artifacts.summary.ownedPersistentBCount, 1);
    assert.equal(built.artifacts.summary.callCount, 3);
  });

  it('L7: Direct CORS headers on Pay configuration allow read-only origin access', async () => {
    const resp = await realFetch(`${ALLOWED_UPSTREAMS.payBase}/configuration/all`, {
      method: 'GET',
      headers: { Origin: 'https://example.org' },
      redirect: 'manual',
    });
    assert.equal(resp.status, 200);
    const acao = resp.headers.get('access-control-allow-origin');
    await resp.body?.cancel();
    assert.ok(acao === '*' || acao === 'https://example.org', `Unexpected ACAO: ${acao}`);
  });

  it('L8: Alternate 10 USDT -> WBNB quote stays separate and passes router verification', async () => {
    const res = await wire.requestJson({
      url: buildFixedQuoteUrl('wbnb'),
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
    });
    assert.equal(res.ok, true);
    const verified = verifyQuoteResponse(res.data, 'wbnb', Math.floor(Date.now() / 1000));
    assert.equal(verified.ok, true, verified.ok ? '' : `${verified.code}: ${verified.detail}`);
    assert.equal(verified.quote.route, 'wbnb');
    assert.ok(verified.quote.minBuyAmount > 0n);
  });
});
