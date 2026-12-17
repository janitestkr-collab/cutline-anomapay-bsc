import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { fetchBscLiveState, parseBscPinnedBatchResults, parseRelayBscStatePayload } from '../../src/read/bsc.ts';
import {
  fetchHistoricalExample,
  fetchRelayHistoryWithWire,
  isStrictlyVerifiedHistory,
  parseRelayHistoryPayload,
  runWithHistoryTimeout,
  verifyFixedHistoricalReceipt,
  verifyGalileoHealth,
  verifyGalileoNullifyingResponse,
  type HistoricalExampleRecord,
} from '../../src/read/history.ts';
import { PINS, buildFixedQuoteUrl, projectBscConfiguration, verifyQuoteResponse } from '../../src/read/registry.ts';
import { ReadWireClient, BYTE_LIMITS, parseRetryAfterSeconds } from '../../src/read/wire.ts';
import { buildSampleSwapLocally } from '../../src/build/route.ts';
import { handleReadonlyRelayRequest } from '../../edge/readonly.ts';
import { toHex } from '@anomaorg/anoma-app-sdk/primitives';
import { formatHistoryStatusSummary } from '../../src/ui/trace.ts';
import {
  applyBscAndQuote,
  applyBuildSuccess,
  applyGenerationFailure,
  applyHistoryResult,
  applyTimingTick,
  createInitialState,
  deriveDecisionView,
  editTargetText,
  formatMetaLine,
  resetStateForPageLifecycle,
  resetTargetToSample,
  setTargetAtomic,
  shouldSkipHistoryFetch,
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
  encodeSyntheticBebopSwapData,
  installOfflineWasmOnlyFetch,
  makeSyntheticBinding,
  makeSyntheticBscPinnedBatch,
  makeSyntheticBscPostHeaderBatch,
  makeSyntheticConfigAll,
  makeSyntheticHistoricalFixtures,
  makeSyntheticQuoteResponse,
} from '../fixtures/synthetic.ts';

installOfflineWasmOnlyFetch();

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('BSC state, historical isolation, transport/relay, privacy & a11y (T46–T60)', () => {
  it('T46: Out-of-order normal RPC batch + separate post-header read recovers H, 11416, root, and paused=false by ID (P1-7)', async () => {
    const batch = makeSyntheticBscPinnedBatch({ reverseOrder: true });
    const postBatch = makeSyntheticBscPostHeaderBatch();
    const res = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x856d4a2',
      pinnedBatchRaw: batch,
      postHeaderBatchRaw: postBatch,
      observedAtSec: Q1_RECEIVED_SEC,
      rpcEndpoint: 'https://bsc-dataseed.binance.org/',
    });
    assert.equal(res.ok, true);
    assert.equal(res.state.blockNumber, 139_908_258);
    assert.equal(res.state.commitmentCount, 11_416n);
    assert.equal(
      res.state.latestCommitmentTreeRoot,
      '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
    );
    assert.equal(res.state.paused, false);

    // P1-7: mutating ONLY post-header number to 0x1 or timestamp MUST fail
    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: makeSyntheticBscPinnedBatch(),
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch({ blockNumberHex: '0x1' }),
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );
    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: makeSyntheticBscPinnedBatch(),
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch({ blockTimestampSec: Q1_RECEIVED_SEC - 2 }),
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );

    // P1-7: fetchBscLiveState MUST issue 3 separate sequential RPC calls (head -> pinned reads -> separate post-header read)
    const callMethods: string[][] = [];
    const wire = new ReadWireClient(async (_url, init) => {
      const reqs = JSON.parse(String(init?.body)) as Array<{ id: number; method: string }>;
      callMethods.push(reqs.map((r) => r.method));
      if (callMethods.length === 1) {
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 1, result: '0x38' },
            { jsonrpc: '2.0', id: 2, result: '0x856d4a2' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (callMethods.length === 2) {
        return new Response(JSON.stringify(makeSyntheticBscPinnedBatch()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(makeSyntheticBscPostHeaderBatch()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const fetched = await fetchBscLiveState(wire);
    assert.equal(fetched.ok, true);
    assert.equal(callMethods.length, 3);
    assert.deepEqual(callMethods[0], ['eth_chainId', 'eth_blockNumber']);
    assert.equal(callMethods[1]!.length, 7);
    assert.deepEqual(callMethods[2], ['eth_getBlockByNumber']);
  });

  it('T47: Rejects HTTP 200 RPC error, duplicate ID, wrong chainId, and empty contract bytecode', () => {
    const errBatch = makeSyntheticBscPinnedBatch();
    (errBatch[2] as Record<string, unknown>)['error'] = { code: -32000, message: 'execution reverted' };
    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: errBatch,
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );

    const dupBatch = makeSyntheticBscPinnedBatch();
    dupBatch[1]!.id = dupBatch[0]!.id;
    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: dupBatch,
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );

    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x1',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: makeSyntheticBscPinnedBatch(),
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );

    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: makeSyntheticBscPinnedBatch({ paCode: '0x' }),
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );
  });

  it('T48: paused=true halts comparison in state machine; pre/post block hash change discards batch', () => {
    const pausedBatch = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x856d4a2',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch({ paused: true }),
      postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
      observedAtSec: Q1_RECEIVED_SEC,
      rpcEndpoint: 'test',
    });
    assert.equal(pausedBatch.ok, true);
    assert.equal(pausedBatch.state.paused, true);

    // Also verify paused=true actually halts comparison in CutlineState
    const wall = Q1_RECEIVED_SEC * 1000;
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    const bscPaused: PublicBscSummary = {
      blockNumber: pausedBatch.state.blockNumber,
      blockHash: pausedBatch.state.blockHash,
      blockTimestampSec: pausedBatch.state.blockTimestampSec,
      commitmentCount: pausedBatch.state.commitmentCount,
      latestCommitmentTreeRoot: pausedBatch.state.latestCommitmentTreeRoot,
      paused: true,
      codeSizes: pausedBatch.state.codeSizes,
      observedAtSec: pausedBatch.state.observedAtSec,
      observedWallMs: wall,
      observedMonoMs: 1000,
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
      receivedWallMs: wall,
      receivedMonoMs: 1000,
      transportMode: 'direct',
      hooksCount: 1,
      binding: makeSyntheticBinding({ generation: st.generation }),
      fyndReference: null,
    };
    st = applyBscAndQuote(st, st.generation, bscPaused, quote, wall, 1000);
    assert.equal(st.phase, 'adapter_paused');
    assert.equal(deriveDecisionView(st).comparable, false);

    const reorgBatch = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x856d4a2',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch(),
      postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch({
        blockHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
      }),
      observedAtSec: Q1_RECEIVED_SEC,
      rpcEndpoint: 'test',
    });
    assert.equal(reorgBatch.ok, false);
    assert.equal(reorgBatch.code, 'rpc_reorg_detected');
  });

  it('T49: Historical receipt + Galileo match; missing removed, wrong log blockNumber, or altered logIndex/order are rejected (P1-7)', () => {
    const fx = makeSyntheticHistoricalFixtures();
    const rec = verifyFixedHistoricalReceipt({
      chainIdHex: '0x38',
      receiptRaw: fx.receipt,
      blockRaw: fx.block,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.receipt.publicNullifier, PINS.sampleHistoryPublicNullifier);
    assert.equal(rec.receipt.protocolTransactionId, PINS.sampleHistoryTransactionId);
    assert.equal(rec.receipt.actionExecutedLogIndex, PINS.sampleHistoryActionExecutedLogIndex);
    assert.equal(rec.receipt.txExecutedLogIndex, PINS.sampleHistoryTxExecutedLogIndex);

    const match = verifyGalileoNullifyingResponse(fx.galileoNullifiers, rec.receipt);
    assert.equal(match.matched, true);

    // P1-7: omitting removed field MUST fail
    const noRemoved = structuredClone(fx.receipt);
    delete (noRemoved.logs[0] as Record<string, unknown>)['removed'];
    assert.equal(
      verifyFixedHistoricalReceipt({ chainIdHex: '0x38', receiptRaw: noRemoved, blockRaw: fx.block }).ok,
      false,
    );

    // P1-7: mutating log blockNumber to 0x1 MUST fail
    const badLogBlock = structuredClone(fx.receipt);
    badLogBlock.logs[0]!.blockNumber = '0x1';
    assert.equal(
      verifyFixedHistoricalReceipt({ chainIdHex: '0x38', receiptRaw: badLogBlock, blockRaw: fx.block }).ok,
      false,
    );

    // P1-7: mutating logIndex to 0x1 MUST fail
    const badLogIdx = structuredClone(fx.receipt);
    badLogIdx.logs[0]!.logIndex = '0x1';
    assert.equal(
      verifyFixedHistoricalReceipt({ chainIdHex: '0x38', receiptRaw: badLogIdx, blockRaw: fx.block }).ok,
      false,
    );

    // P1-7: swapping event logIndex ordering MUST fail
    const swappedOrder = structuredClone(fx.receipt);
    swappedOrder.logs[0]!.logIndex = '0x5b5';
    swappedOrder.logs[1]!.logIndex = '0x5b3';
    assert.equal(
      verifyFixedHistoricalReceipt({ chainIdHex: '0x38', receiptRaw: swappedOrder, blockRaw: fx.block }).ok,
      false,
    );
  });

  it('T50: Wrong issuer, removed log, failed status, or mismatched blockHash stops BEFORE calling Galileo', async () => {
    let galileoCalls = 0;
    const cases = [
      makeSyntheticHistoricalFixtures({ to: '0x1111111111111111111111111111111111111111' }),
      makeSyntheticHistoricalFixtures({ removed: true }),
      makeSyntheticHistoricalFixtures({ status: '0x0' }),
      makeSyntheticHistoricalFixtures({
        blockHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
      }),
    ];

    for (const fx of cases) {
      const wire = new ReadWireClient(async (url) => {
        if (url.includes('galileo')) {
          galileoCalls++;
          throw new Error('Galileo must not be called after invalid receipt');
        }
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 101, result: '0x38' },
            { jsonrpc: '2.0', id: 102, result: fx.receipt },
            { jsonrpc: '2.0', id: 103, result: fx.block },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });
      const out = await fetchHistoricalExample(wire);
      assert.equal(out.status, 'unavailable');
    }
    assert.equal(galileoCalls, 0);
  });

  it('T51: Substituting transactionId as EVM tx hash or injecting a different public nullifier halts before Galileo', async () => {
    let galileoCalls = 0;
    const badTxId = makeSyntheticHistoricalFixtures({ txHash: PINS.sampleHistoryTransactionId });
    const badNullifier = makeSyntheticHistoricalFixtures({
      nullifier: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    for (const fx of [badTxId, badNullifier]) {
      const wire = new ReadWireClient(async (url) => {
        if (url.includes('galileo')) {
          galileoCalls++;
        }
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 101, result: '0x38' },
            { jsonrpc: '2.0', id: 102, result: fx.receipt },
            { jsonrpc: '2.0', id: 103, result: fx.block },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });
      const out = await fetchHistoricalExample(wire);
      assert.equal(out.status, 'unavailable');
    }
    assert.equal(galileoCalls, 0);
  });

  it('T52: Galileo empty, wrong chain, duplicate match, or timestamp mismatch marks unconfirmed without touching local preview', () => {
    const fx = makeSyntheticHistoricalFixtures();
    const rec = verifyFixedHistoricalReceipt({
      chainIdHex: '0x38',
      receiptRaw: fx.receipt,
      blockRaw: fx.block,
    });
    assert.equal(rec.ok, true);

    assert.equal(verifyGalileoNullifyingResponse([], rec.receipt).matched, false);

    const wrongChain = structuredClone(fx.galileoNullifiers);
    wrongChain[0]!.chain_id = 1;
    assert.equal(verifyGalileoNullifyingResponse(wrongChain, rec.receipt).matched, false);

    const dupMatch = structuredClone(fx.galileoNullifiers);
    dupMatch[0]!.nullifiers.push({ ...dupMatch[0]!.nullifiers[0]! });
    assert.equal(verifyGalileoNullifyingResponse(dupMatch, rec.receipt).matched, false);

    const wrongTs = structuredClone(fx.galileoNullifiers);
    wrongTs[0]!.nullifiers[0]!.timestamp = PINS.sampleHistoryTimestamp + 1;
    assert.equal(verifyGalileoNullifyingResponse(wrongTs, rec.receipt).matched, false);
  });

  it('T53: Uses indexing_progress (not indexed_chains.last_block); lags below sample block return index_pending', () => {
    const fx = makeSyntheticHistoricalFixtures();
    const okHealth = verifyGalileoHealth(fx.galileoHealth);
    assert.equal(okHealth.ok, true);
    assert.equal(okHealth.health.status, 'ok');
    assert.equal(okHealth.health.blockLag, 0);

    const behind = structuredClone(fx.galileoHealth);
    behind.indexing_progress[0]!.latest_processed_block = PINS.sampleHistoryBlockNumber - 10;
    const pending = verifyGalileoHealth(behind);
    assert.equal(pending.ok, true);
    assert.equal(pending.health.status, 'index_pending');
    assert.ok(pending.health.blockLag > 0);
  });

  it('T54: Direct 403/429 blocks repeat fetches, preserves Retry-After >3600 & RPC 429, and unlocks state on expiry (P1-5)', async () => {
    let calls = 0;
    let fakeNowMs = 1_000_000;
    const wire = new ReadWireClient(
      async () => {
        calls++;
        if (calls === 1) {
          return new Response('', { status: 403 });
        }
        return new Response('', { status: 429, headers: { 'Retry-After': '20' } });
      },
      () => fakeNowMs,
    );

    const r403 = await wire.requestJson({
      url: 'https://pay.v2.prod.heliax.app/configuration/all',
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
      rateLimitKey: 'k403',
    });
    assert.equal(r403.ok, false);
    assert.equal(r403.code, 'forbidden');
    assert.equal(calls, 1);

    const r429 = await wire.requestJson({
      url: 'https://pay.v2.prod.heliax.app/swap/bsc/quote',
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
      rateLimitKey: 'k429',
    });
    assert.equal(r429.ok, false);
    assert.equal(r429.code, 'rate_limited');
    assert.equal(r429.retryAfterSec, 20);
    assert.equal(calls, 2);

    // Immediate retry within 20s cooldown makes ZERO upstream calls
    const rBlocked = await wire.requestJson({
      url: 'https://pay.v2.prod.heliax.app/swap/bsc/quote',
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
      rateLimitKey: 'k429',
    });
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.code, 'rate_limited');
    assert.equal(calls, 2);

    // After 21s, cooldown expires
    fakeNowMs += 21_000;
    assert.equal(wire.getBlockedUntilMs('k429'), null);

    // P1-5: Retry-After 7200 must NOT be clamped to 3600
    assert.equal(parseRetryAfterSeconds('7200', fakeNowMs), 7200);

    // P1-5: BSC RPC 429 preserves retryAfterSec
    const rpc429Wire = new ReadWireClient(
      async () => new Response('', { status: 429, headers: { 'Retry-After': '45' } }),
      () => fakeNowMs,
    );
    const rpc429 = await fetchBscLiveState(rpc429Wire);
    assert.equal(rpc429.ok, false);
    assert.equal(rpc429.code, 'rpc_rate_limited');
    assert.equal(rpc429.retryAfterSec, 45);

    // P1-5: applyTimingTick clears retryAfterUntilMs once wall clock passes deadline even in rate_limited phase
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = applyGenerationFailure(st, st.generation, 'rate_limited', 'Rate limited — try again shortly', {
      retryAfterUntilMs: fakeNowMs + 1_000,
    });
    assert.equal(st.snapshot.retryAfterUntilMs, fakeNowMs + 1_000);
    const stillLocked = applyTimingTick(st, fakeNowMs + 500, 500);
    assert.equal(stillLocked.snapshot.retryAfterUntilMs, fakeNowMs + 1_000);
    const unlocked = applyTimingTick(st, fakeNowMs + 1_001, 1_001);
    assert.equal(unlocked.snapshot.retryAfterUntilMs, null);
  });

  it('T55: Relay rejects bad routes/origins (including default same-origin), strips unknown fields, forwards 429, and validates relay payloads (P1-8)', async () => {
    let upstreamCalls = 0;
    const mockFetch = async () => {
      upstreamCalls++;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const badRequests = [
      new Request('https://cutline.example/read/config?url=https://evil.example'),
      new Request('https://cutline.example/read//config'),
      new Request('https://cutline.example/read/quote/spyb?target=0.01393'),
      new Request('https://cutline.example/read/arbitrary'),
      new Request('https://cutline.example/read/state', { method: 'POST', body: '{"method":"eth_accounts"}' }),
      new Request('https://cutline.example/read/config', {
        method: 'GET',
        headers: { Origin: 'https://untrusted.example' },
      }),
    ];

    for (const req of badRequests) {
      const resp = await handleReadonlyRelayRequest(req, { ALLOWED_ORIGIN: 'https://cutline.example' }, mockFetch);
      assert.ok(resp.status >= 400 && resp.status < 500, `Expected 4xx for ${req.url}, got ${resp.status}`);
    }

    // P1-8: Even when ALLOWED_ORIGIN is unset, cross-origin requests MUST be denied (default same-origin)
    const defaultOriginResp = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/config', {
        method: 'GET',
        headers: { Origin: 'https://evil.example' },
      }),
      {},
      mockFetch,
    );
    assert.equal(defaultOriginResp.status, 403);
    assert.equal(upstreamCalls, 0);

    // P1-8: /read/config projects only BSC row & allowlisted fields — unknown field `marker` MUST be stripped
    const cfgWithMarker = makeSyntheticConfigAll({ marker: 'MUST_NOT_LEAK' });
    (cfgWithMarker as Record<string, unknown>)['topMarker'] = 'TOP_LEAK';
    const cfgResp = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/config', {
        headers: { Origin: 'https://cutline.example' },
      }),
      {},
      async () =>
        new Response(JSON.stringify(cfgWithMarker), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    assert.equal(cfgResp.status, 200);
    const cfgText = await cfgResp.text();
    assert.equal(cfgText.includes('MUST_NOT_LEAK'), false);
    assert.equal(cfgText.includes('TOP_LEAK'), false);
    assert.equal(cfgText.includes('base'), false);

    // P1-8: Relay preserves upstream 429 + Retry-After instead of turning into 502
    const r429 = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/config'),
      {},
      async () => new Response('', { status: 429, headers: { 'Retry-After': '77' } }),
    );
    assert.equal(r429.status, 429);
    assert.equal(r429.headers.get('retry-after'), '77');

    // P1-8: Client relay state/history parsers reject missing/wrong chainId and unknown fields
    assert.equal(
      parseRelayBscStatePayload({ blockNumber: 1, chainId: 1 }, Date.now(), 1000).ok,
      false,
    );
    assert.equal(
      parseRelayBscStatePayload(
        {
          chainId: 56,
          blockNumber: 139_908_258,
          blockNumberHex: '0x856d4a2',
          blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
          blockTimestampSec: Q1_RECEIVED_SEC,
          commitmentCount: '11416',
          latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
          paused: false,
          codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
          observedAtSec: Q1_RECEIVED_SEC,
          extraField: 'reject-me',
        },
        Date.now(),
        1000,
      ).ok,
      false,
    );
    const badHist = parseRelayHistoryPayload({ status: 'verified', receipt: null, galileoHealth: null, galileoMatched: false, observedAtSec: Q1_RECEIVED_SEC }, Q1_RECEIVED_SEC);
    assert.equal(badHist.status, 'unavailable');
  });

  it('T56: Relay & wire block 302, missing/spoofed JSON MIME, oversize streams (with cancel), and real timeouts without leaking upstream text', async () => {
    let streamCancelled = false;

    // 1. 302 redirect
    const r302 = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/config'),
      {},
      async () => new Response('secret redirect body', { status: 302, headers: { Location: 'https://evil.example' } }),
    );
    assert.equal(r302.status, 502);
    const body302 = await r302.text();
    assert.equal(body302.includes('secret'), false);
    assert.equal(body302.includes('evil'), false);

    // 2. Non-JSON 200, missing Content-Type, and spoofed application/notjson (P1-8)
    for (const ct of ['text/html', null, 'application/notjson']) {
      const headers: Record<string, string> = ct ? { 'Content-Type': ct } : {};
      const rBadMime = await handleReadonlyRelayRequest(
        new Request('https://cutline.example/read/config'),
        {},
        async () => new Response('{"secret":"stacktrace"}', { status: 200, headers }),
      );
      assert.equal(rBadMime.status, 502, `Expected 502 for Content-Type=${String(ct)}`);
      const text = await rBadMime.text();
      assert.equal(text.includes('stacktrace'), false);
      assert.equal(JSON.parse(text).error, 'not_json');
    }

    // 3. Infinite / oversize chunked stream -> reader.cancel() called and body_too_large returned
    const rHuge = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/config'),
      {},
      async () => {
        const chunk = new Uint8Array(64 * 1024).fill(0x20);
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    );
    assert.equal(rHuge.status, 502);
    assert.equal(streamCancelled, true);
    const hugeJson = (await rHuge.json()) as { error: string };
    assert.equal(hugeJson.error, 'body_too_large');

    // 4. Actual timeout execution in ReadWireClient (closes T56 timeout gap!)
    const timeoutWire = new ReadWireClient(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const rTimeout = await timeoutWire.requestJson({
      url: 'https://pay.v2.prod.heliax.app/configuration/all',
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
      timeoutMs: 30,
    });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.code, 'timeout');
  });

  it('T57: Explicit switch to WBNB clears prior SPYB target, history, and open trace, and never displays WBNB as SPYB', () => {
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = editTargetText(st, '0.01390');
    st = {
      ...st,
      traceOpen: true,
      history: {
        status: 'verified',
        receipt: null,
        galileoHealth: null,
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
    };
    assert.equal(st.target.targetAtomic, 13_900_000_000_000_000n);

    st = startNewGeneration(st, 'wbnb');
    assert.equal(st.route, 'wbnb');
    assert.equal(st.target.route, 'wbnb');
    assert.equal(st.target.targetAtomic, null);
    assert.equal(st.target.inputText, '');
    assert.equal(st.target.isSampleTarget, true);
    assert.equal(st.history, null);
    assert.equal(st.traceOpen, false);
  });

  it('T58: 100 target edits/moves/undos make 0 network/worker calls; two full sessions with different T emit byte-identical requests', async () => {
    const wall1 = Q1_RECEIVED_SEC * 1000;
    const wall2 = Q2_RECEIVED_SEC * 1000;
    const fxHist = makeSyntheticHistoricalFixtures();

    async function runTwoGenRecordedSession(targetText: string) {
      const outboundRequests: Array<{ url: string; method: string; body: string | null }> = [];
      const workerMessages: Array<{ worker: 'network' | 'arm'; payload: unknown }> = [];

      const wire = new ReadWireClient(async (url, init) => {
        outboundRequests.push({
          url,
          method: init?.method ?? 'GET',
          body: init?.body ? String(init.body) : null,
        });
        if (url.includes('/configuration/all')) {
          return new Response(JSON.stringify(makeSyntheticConfigAll()), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/swap/bsc/quote')) {
          return new Response(JSON.stringify(makeSyntheticQuoteResponse()), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/health')) {
          return new Response(JSON.stringify(fxHist.galileoHealth), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/nullifying-transactions')) {
          return new Response(JSON.stringify(fxHist.galileoNullifiers), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const reqs = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        if (reqs.some((r) => r.id === 101)) {
          return new Response(
            JSON.stringify([
              { jsonrpc: '2.0', id: 101, result: '0x38' },
              { jsonrpc: '2.0', id: 102, result: fxHist.receipt },
              { jsonrpc: '2.0', id: 103, result: fxHist.block },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (reqs.some((r) => r.id === 1)) {
          return new Response(
            JSON.stringify([
              { jsonrpc: '2.0', id: 1, result: '0x38' },
              { jsonrpc: '2.0', id: 2, result: '0x856d4a2' },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (reqs.some((r) => r.id === 10)) {
          return new Response(JSON.stringify(makeSyntheticBscPinnedBatch()), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(makeSyntheticBscPostHeaderBatch()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const runGenerationReads = async (
        st: ReturnType<typeof createInitialState>,
        wallMs: number,
        monoMs: number,
        receivedSec: number,
        expirySec: number,
        amount: bigint,
      ) => {
        const skipHistory = shouldSkipHistoryFetch(st, wallMs);
        workerMessages.push({ worker: 'arm', payload: { type: 'warmup' } });
        workerMessages.push({ worker: 'arm', payload: { type: 'attach_channel', generation: st.generation } });
        workerMessages.push({
          worker: 'network',
          payload: {
            type: 'start',
            generation: st.generation,
            route: st.route,
            transportMode: 'direct',
            skipHistory,
          },
        });

        const cfgRes = await wire.requestJson({
          url: 'https://pay.v2.prod.heliax.app/configuration/all',
          method: 'GET',
          maxBytes: BYTE_LIMITS.config,
        });
        assert.equal(cfgRes.ok, true);
        const bscRes = await fetchBscLiveState(wire);
        assert.equal(bscRes.ok, true);
        const qRes = await wire.requestJson({
          url: buildFixedQuoteUrl('spyb'),
          method: 'GET',
          maxBytes: BYTE_LIMITS.quote,
        });
        assert.equal(qRes.ok, true);
        const histRes = await fetchHistoricalExample(wire, { nowSec: () => receivedSec });
        assert.equal(histRes.status, 'verified');

        const binding = makeSyntheticBinding({ generation: st.generation, minBuyAmount: amount, expirySec });
        const bsc: PublicBscSummary = {
          ...bscRes.state,
          blockTimestampSec: receivedSec - 1,
          observedAtSec: receivedSec,
          observedWallMs: wallMs,
          observedMonoMs: monoMs,
        };
        const quote: PublicQuoteSummary = {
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
          binding,
          fyndReference: null,
        };
        const build: PublicBuildSummary = {
          outputM: amount,
          consumedCount: 3,
          createdCount: 2,
          ownedPersistentBCount: 1,
          callCount: 3,
          checksPassed: true,
          binding,
          feesExcluded: true,
          sampleOnly: true,
          noOrderSent: true,
          steps: [
            { id: 'CU1', title: 'Unwrap', detail: '' },
            { id: 'CU2', title: 'Public trade', detail: '' },
            { id: 'CU3', title: 'Wrap', detail: '' },
          ],
        };
        let next = applyBscAndQuote(st, st.generation, bsc, quote, wallMs, monoMs);
        next = applyBuildSuccess(next, next.generation, build, wallMs, monoMs);
        next = applyHistoryResult(next, next.generation, histRes, wallMs);
        return next;
      };

      // Generation 1
      let st = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall1 });
      st = await runGenerationReads(st, wall1, 1000, Q1_RECEIVED_SEC, Q1_EXPIRY_SEC, Q1_BEBOP_AMOUNT);

      // Set/edit distinct T AND run 100 local edits/moves/undos/resets BEFORE Refresh quote (0 network & 0 worker calls)
      const reqCountBeforeEdits = outboundRequests.length;
      const msgCountBeforeEdits = workerMessages.length;
      for (let i = 0; i < 100; i++) {
        if (i % 4 === 0) st = editTargetText(st, `0.0139${i % 10}`);
        else if (i % 4 === 1) st = setTargetAtomic(st, Q1_BEBOP_AMOUNT + BigInt(i - 50));
        else if (i % 4 === 2) st = undoTarget(st);
        else st = resetTargetToSample(st);
      }
      st = editTargetText(st, targetText);
      assert.equal(outboundRequests.length, reqCountBeforeEdits);
      assert.equal(workerMessages.length, msgCountBeforeEdits);

      // Generation 2 (Refresh quote) WITH distinct T already set in state
      st = startNewGeneration(st, 'spyb', { wallNowMs: wall2 });
      st = await runGenerationReads(st, wall2, 2000, Q2_RECEIVED_SEC, Q2_EXPIRY_SEC, Q2_BEBOP_AMOUNT);
      return { outboundRequests, workerMessages, st };
    }

    const sessionA = await runTwoGenRecordedSession('0.013999999999999999');
    const sessionB = await runTwoGenRecordedSession('0.013800000000000001');

    // Verify 2 full generations (each has config + 3 BSC RPC + quote + history RPC + Galileo health + Galileo tag = 8 calls -> 16 total)
    assert.equal(sessionA.outboundRequests.length, 16);
    assert.deepEqual(sessionA.outboundRequests, sessionB.outboundRequests);
    assert.deepEqual(sessionA.workerMessages, sessionB.workerMessages);
    assert.equal(deriveDecisionView(sessionA.st).comparison?.verdict, 'below');
    assert.equal(deriveDecisionView(sessionB.st).comparison?.verdict, 'above');

    const serializedA = JSON.stringify({
      outbound: sessionA.outboundRequests,
      worker: sessionA.workerMessages,
    });
    assert.equal(serializedA.includes('0.013999999999999999'), false);
    assert.equal(serializedA.includes('0.013800000000000001'), false);

    const parsed = new URL(buildFixedQuoteUrl('spyb'));
    assert.deepEqual([...parsed.searchParams.keys()].sort(), [
      'buy_token',
      'sell_amount',
      'sell_token',
      'taker_address',
    ]);
  });

  it('T59: Canary synthetic target, keyring keys, nullifierKey, and witness never leak into public summaries, URLs, or CSP headers (P1-6)', async () => {
    const canaryTarget = '0.013977777777777777';
    const canaryQuoteId = 'CANARY-QUOTE-ID-999';
    const canarySeedHex = '5a'.repeat(32);
    const canarySeed = new Uint8Array(32).fill(0x5a) as Uint8Array<ArrayBuffer>;

    // Spy on console.* during entire run to assert zero console leaks
    const consoleCalls: string[] = [];
    const origConsole = {
      log: console.log,
      info: console.info,
      debug: console.debug,
      warn: console.warn,
      error: console.error,
    };
    const spy = (...args: unknown[]) => {
      consoleCalls.push(args.map((a) => String(a)).join(' '));
    };
    console.log = spy;
    console.info = spy;
    console.debug = spy;
    console.warn = spy;
    console.error = spy;

    try {
      let st = startNewGeneration(createInitialState('spyb'), 'spyb');
      st = editTargetText(st, canaryTarget);

      // Run real WASM build with canary seed & canary quoteId
      const cfg = projectBscConfiguration(makeSyntheticConfigAll(), 'spyb');
      const canaryTxData = encodeSyntheticBebopSwapData({
        toAmount: Q1_BEBOP_AMOUNT,
        toToken: PINS.spybAddress,
        expirySec: Q1_EXPIRY_SEC,
      });
      const q = verifyQuoteResponse(
        makeSyntheticQuoteResponse({ quoteId: canaryQuoteId, txData: canaryTxData }),
        'spyb',
        Q1_RECEIVED_SEC,
      );
      assert.equal(cfg.ok && q.ok, true);
      if (!cfg.ok || !q.ok) return;

      const built = await buildSampleSwapLocally({ config: cfg.config, quote: q.quote, seed: canarySeed });
      assert.equal(built.ok, true);
      if (!built.ok) return;

      const r0 = built.artifacts.parameters.resources[0]!;
      assert.ok('consumed' in r0);
      const r2 = built.artifacts.parameters.resources[2]!;
      assert.ok('consumed' in r2);
      const witnessSerialized = JSON.stringify(built.artifacts.parameters.resources, (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v,
      );
      // Extract concrete witness substring (serialized generic call data base64)
      const genericCallMatch = witnessSerialized.match(/"data":"([A-Za-z0-9+/=]{24,})"/);
      assert.ok(genericCallMatch && genericCallMatch[1], 'Expected base64 witness call bytes');
      const witnessCanaryChunk = genericCallMatch[1]!.slice(0, 32);

      const kr = built.artifacts.keyring;
      const sensitiveCanaries = [
        canaryTarget,
        '77777777',
        canaryQuoteId,
        canarySeedHex,
        canarySeedHex.slice(0, 24),
        toHex(kr.authorityKeyPair.privateKey).slice(2),
        toHex(kr.authorityKeyPair.publicKey).slice(2),
        toHex(kr.encryptionKeyPair.privateKey).slice(2),
        toHex(kr.encryptionKeyPair.publicKey).slice(2),
        toHex(kr.discoveryKeyPair.privateKey).slice(2),
        toHex(kr.discoveryKeyPair.publicKey).slice(2),
        toHex(kr.nullifierKeyPair.nk).slice(2),
        toHex(kr.nullifierKeyPair.cnk).slice(2),
        r0.consumed.nullifierKey,
        r0.consumed.resource.randSeed,
        witnessCanaryChunk,
        q.quote.txData.slice(10, 42),
      ].filter((s) => s.length >= 8);

      // Also exercise error paths (bad quote + relay upstream error body with canary text)
      const badQuoteErr = verifyQuoteResponse(
        makeSyntheticQuoteResponse({ quoteId: canaryQuoteId, network: 'evil-chain' }),
        'spyb',
        Q1_RECEIVED_SEC,
      );
      assert.equal(badQuoteErr.ok, false);
      const relayErrResp = await handleReadonlyRelayRequest(
        new Request('https://cutline.example/read/config'),
        {},
        async () =>
          new Response(`upstream crash ${canaryQuoteId} ${r0.consumed.nullifierKey} ${witnessCanaryChunk}`, {
            status: 500,
            headers: { 'Content-Type': 'text/plain' },
          }),
      );
      const relayErrBody = await relayErrResp.text();

      const serializedPublicSummary = JSON.stringify(built.artifacts.summary, (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v,
      );
      const serializedErrors = JSON.stringify({ badQuoteErr, relayErrBody });
      const workerControlPayloads = JSON.stringify([
        { type: 'warmup' },
        { type: 'attach_channel', generation: st.generation },
        { type: 'start', generation: st.generation, route: st.route, transportMode: 'direct', skipHistory: false },
        { type: 'build_ok', generation: st.generation, summary: built.artifacts.summary },
      ], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      const fixedUrl = buildFixedQuoteUrl('spyb');
      const metaLine = formatMetaLine(st, Q1_RECEIVED_SEC * 1000, 1000);
      const consoleDump = consoleCalls.join('\n');

      for (const needle of sensitiveCanaries) {
        assert.equal(serializedPublicSummary.includes(needle), false, `PublicBuildSummary leaked sensitive value`);
        assert.equal(serializedErrors.includes(needle), false, `Error payload leaked sensitive value`);
        assert.equal(workerControlPayloads.includes(needle), false, `Worker postMessage leaked sensitive value`);
        assert.equal(fixedUrl.includes(needle), false, `Fixed URL leaked sensitive value`);
        assert.equal(metaLine.includes(needle), false, `Meta line leaked sensitive value`);
        assert.equal(consoleDump.includes(needle), false, `Console output leaked sensitive value`);
      }
      assert.equal(consoleCalls.length, 0, 'Expected zero console calls during build and validation');
    } finally {
      console.log = origConsole.log;
      console.info = origConsole.info;
      console.debug = origConsole.debug;
      console.warn = origConsole.warn;
      console.error = origConsole.error;
    }

    // Verify ALL production source files contain zero localStorage/sessionStorage/cookie/console.log/POST transfer/analytics calls
    const filesToScan = [
      'src/main.ts',
      'src/decision/state.ts',
      'src/decision/units.ts',
      'src/ui/ruler.ts',
      'src/ui/trace.ts',
      'src/read/network.worker.ts',
      'src/read/wire.ts',
      'src/read/registry.ts',
      'src/read/bsc.ts',
      'src/read/history.ts',
      'src/build/arm.worker.ts',
      'src/build/route.ts',
      'src/build/invariants.ts',
      'edge/readonly.ts',
      'public/_headers',
    ];
    for (const rel of filesToScan) {
      const content = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      const codeOnly = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.equal(/localStorage|sessionStorage|document\.cookie|sendBeacon|\/transfer|withAuthorization/.test(codeOnly), false, `Forbidden API in ${rel}`);
      assert.equal(/console\.(log|info|debug|warn|error)/.test(codeOnly), false, `Console leak in ${rel}`);
    }

    // P1-6: Verify public/_headers under real host APPEND semantics gives EVERY route exactly 1 non-overlapping CSP header
    const headersText = readFileSync(resolve(REPO_ROOT, 'public/_headers'), 'utf8');
    const rules: Array<{ pattern: string; headers: Array<[string, string]> }> = [];
    let current: { pattern: string; headers: Array<[string, string]> } | null = null;
    for (const rawLine of headersText.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line.trim()) continue;
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
        current = { pattern: line.trim(), headers: [] };
        rules.push(current);
      } else if (current) {
        const idx = line.indexOf(':');
        if (idx !== -1) current.headers.push([line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim()]);
      }
    }
    const collectCsp = (pathname: string) =>
      rules
        .filter((r) => (r.pattern === '/*' ? true : r.pattern.endsWith('*.wasm') ? pathname.endsWith('.wasm') : r.pattern === pathname))
        .flatMap((r) => r.headers.filter(([k]) => k === 'content-security-policy').map(([, v]) => v));

    const rootCsp = collectCsp('/');
    const indexCsp = collectCsp('/index.html');
    const netWorkerCsp = collectCsp('/assets/network.worker.js');
    const armWorkerCsp = collectCsp('/assets/arm.worker.js');
    assert.equal(rootCsp.length, 1);
    assert.equal(indexCsp.length, 1);
    assert.equal(netWorkerCsp.length, 1);
    assert.equal(armWorkerCsp.length, 1);
    assert.ok(rootCsp[0]!.includes("connect-src 'none'"));
    assert.equal(netWorkerCsp[0]!.includes("connect-src 'none'"), false);
    assert.ok(netWorkerCsp[0]!.includes('https://pay.v2.prod.heliax.app'));
    assert.ok(armWorkerCsp[0]!.includes("'wasm-unsafe-eval'"));
    assert.equal(armWorkerCsp[0]!.includes("connect-src 'none'"), false);
  });

  it('P1-2: History 429 cooldown persists across Refresh quote for direct & relay without blocking main verdict, and detached history honors bounded timeout', async () => {
    const wall0 = Q1_RECEIVED_SEC * 1000;
    const mono0 = 1000;

    // 1. Direct path: history RPC returns 429 with Retry-After: 7200
    let directHistoryCalls = 0;
    const directWire = new ReadWireClient(
      async () => {
        directHistoryCalls++;
        return new Response('', { status: 429, headers: { 'Retry-After': '7200' } });
      },
      () => wall0,
    );
    const directHist = await fetchHistoricalExample(directWire, { nowSec: () => Q1_RECEIVED_SEC });
    assert.equal(directHist.status, 'unavailable');
    assert.equal(directHist.reason, 'rpc_rate_limited');
    assert.equal(directHist.retryAfterSec, 7200);
    assert.equal(directHistoryCalls, 1);

    // Apply history 429 to state -> main verdict stays comparable and snapshot.retryAfterUntilMs stays null
    let st = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall0 });
    st = applyHistoryResult(st, st.generation, directHist, wall0);
    assert.equal(st.historyRetryAfterUntilMs, wall0 + 7_200_000);
    assert.equal(st.snapshot.retryAfterUntilMs, null);

    // Honest rate-limited notice in trace
    const traceNotice = formatHistoryStatusSummary(st.history, st.historyRetryAfterUntilMs);
    assert.equal(traceNotice.kind, 'unavailable');
    assert.ok(traceNotice.label.includes('rate-limited'), traceNotice.label);

    // Refresh quote 4,509ms later -> cooldown persists across new generation/worker and skips history fetch
    const refreshWall = wall0 + 4_509;
    st = startNewGeneration(st, 'spyb', { wallNowMs: refreshWall });
    assert.equal(shouldSkipHistoryFetch(st, refreshWall), true);
    assert.equal(st.historyRetryAfterUntilMs, wall0 + 7_200_000);
    assert.equal(st.history?.reason, 'history_rate_limited');
    assert.equal(st.history?.retryAfterSec, 7196);

    // Main quote refresh is NOT blocked by history 429
    const binding = makeSyntheticBinding({ generation: st.generation });
    const bsc: PublicBscSummary = {
      blockNumber: 139_908_258,
      blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
      blockTimestampSec: Math.floor(refreshWall / 1000) - 1,
      commitmentCount: 11_416n,
      latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
      paused: false,
      codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
      observedAtSec: Math.floor(refreshWall / 1000),
      observedWallMs: refreshWall,
      observedMonoMs: mono0 + 4_509,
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
      receivedAtSec: Math.floor(refreshWall / 1000),
      expirySec: Math.floor(refreshWall / 1000) + 60,
      receivedWallMs: refreshWall,
      receivedMonoMs: mono0 + 4_509,
      transportMode: 'direct',
      hooksCount: 1,
      binding: { ...binding, expirySec: Math.floor(refreshWall / 1000) + 60 },
      fyndReference: null,
    };
    const build: PublicBuildSummary = {
      outputM: Q1_BEBOP_AMOUNT,
      consumedCount: 3,
      createdCount: 2,
      ownedPersistentBCount: 1,
      callCount: 3,
      checksPassed: true,
      binding: quote.binding,
      feesExcluded: true,
      sampleOnly: true,
      noOrderSent: true,
      steps: [
        { id: 'CU1', title: 'Unwrap', detail: '' },
        { id: 'CU2', title: 'Public trade', detail: '' },
        { id: 'CU3', title: 'Wrap', detail: '' },
      ],
    };
    st = applyBscAndQuote(st, st.generation, bsc, quote, refreshWall, mono0 + 4_509);
    st = applyBuildSuccess(st, st.generation, build, refreshWall, mono0 + 4_509);
    assert.equal(st.phase, 'comparable');
    assert.equal(deriveDecisionView(st).comparable, true);

    // After 7200s elapse, applyTimingTick clears history cooldown
    st = applyTimingTick(st, wall0 + 7_200_001, mono0 + 7_200_001);
    assert.equal(st.historyRetryAfterUntilMs, null);
    assert.equal(shouldSkipHistoryFetch(st, wall0 + 7_200_001), false);

    // 2. Relay path: /read/history preserves full Retry-After on RPC 429 & Galileo 429, and fetchRelayHistoryWithWire preserves retryAfterSec
    const relayRespRpc429 = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/history'),
      {},
      async () => new Response('', { status: 429, headers: { 'Retry-After': '7200' } }),
    );
    assert.equal(relayRespRpc429.status, 429);
    assert.equal(relayRespRpc429.headers.get('retry-after'), '7200');

    const fxHist = makeSyntheticHistoricalFixtures();
    const relayRespGalileo429 = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/history'),
      {},
      async (url) => {
        if (url.includes('galileo')) {
          return new Response('', { status: 429, headers: { 'Retry-After': '3605' } });
        }
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 101, result: '0x38' },
            { jsonrpc: '2.0', id: 102, result: fxHist.receipt },
            { jsonrpc: '2.0', id: 103, result: fxHist.block },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );
    assert.equal(relayRespGalileo429.status, 429);
    assert.equal(relayRespGalileo429.headers.get('retry-after'), '3605');

    const relayClientWire = new ReadWireClient(
      async (url) =>
        await handleReadonlyRelayRequest(
          new Request(`https://cutline.example${url}`),
          {},
          async () => new Response('', { status: 429, headers: { 'Retry-After': '7200' } }),
        ),
      () => wall0,
    );
    const relayHist = await fetchRelayHistoryWithWire(relayClientWire, { nowSec: () => Q1_RECEIVED_SEC });
    assert.equal(relayHist.status, 'unavailable');
    assert.equal(relayHist.reason, 'relay_rate_limited');
    assert.equal(relayHist.retryAfterSec, 7200);

    let stRelay = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall0 });
    stRelay = applyHistoryResult(stRelay, stRelay.generation, relayHist, wall0);
    stRelay = startNewGeneration(stRelay, 'spyb', { wallNowMs: wall0 + 5_000 });
    assert.equal(shouldSkipHistoryFetch(stRelay, wall0 + 5_000), true);
    assert.equal(stRelay.historyRetryAfterUntilMs, wall0 + 7_200_000);

    // 3. Bounded detached history timeout terminates hanging history fetch cleanly
    const hangingWire = new ReadWireClient(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const tStart = Date.now();
    const timedOutHist = await runWithHistoryTimeout(
      (sig) => fetchHistoricalExample(hangingWire, { signal: sig, nowSec: () => Q1_RECEIVED_SEC }),
      { timeoutMs: 40, nowSec: () => Q1_RECEIVED_SEC },
    );
    assert.ok(Date.now() - tStart < 1000);
    assert.equal(timedOutHist.status, 'unavailable');
    assert.equal(timedOutHist.reason, 'history_timeout');
    assert.equal(timedOutHist.galileoMatched, false);
  });

  it('R3 P1-1: pagehide and persisted pageshow wipe target/generation/trace while preserving unexpired history & primary 429 cooldowns (direct & relay)', async () => {
    const wall0 = Q1_RECEIVED_SEC * 1000;
    const mono0 = 2_000;

    // 1. Direct history 429 -> user edits target & opens trace -> pagehide -> persisted pageshow
    const directWire429 = new ReadWireClient(
      async () => new Response('', { status: 429, headers: { 'Retry-After': '7200' } }),
      () => wall0,
    );
    const directHist429 = await fetchHistoricalExample(directWire429, { nowSec: () => Q1_RECEIVED_SEC });
    assert.equal(directHist429.retryAfterSec, 7200);

    let st = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall0 });
    st = applyHistoryResult(st, st.generation, directHist429, wall0);
    st = editTargetText(st, '0.01380');
    st = { ...st, traceOpen: true, wasmRetryUsed: true };
    assert.equal(st.target.inputText, '0.01380');
    assert.equal(st.traceOpen, true);

    // pagehide wipes target, generation, snapshot, trace, wasmRetryUsed, but preserves historyRetryAfterUntilMs
    const afterPagehide = resetStateForPageLifecycle(st, wall0 + 2_000, 'spyb');
    assert.equal(afterPagehide.generation, 0);
    assert.equal(afterPagehide.target.targetAtomic, null);
    assert.equal(afterPagehide.target.previousValidTarget, null);
    assert.equal(afterPagehide.target.inputText, '');
    assert.equal(afterPagehide.snapshot.quote, null);
    assert.equal(afterPagehide.snapshot.bsc, null);
    assert.equal(afterPagehide.snapshot.build, null);
    assert.equal(afterPagehide.traceOpen, false);
    assert.equal(afterPagehide.wasmRetryUsed, false);
    assert.equal(afterPagehide.snapshot.retryAfterUntilMs, null);
    assert.equal(afterPagehide.historyRetryAfterUntilMs, wall0 + 7_200_000);
    assert.equal(afterPagehide.phase, 'reading_chain');

    // pageshow(persisted=true) at +5s: cooldown survives, skipHistory is true, primary read succeeds
    const afterRestore = resetStateForPageLifecycle(afterPagehide, wall0 + 5_000, 'spyb');
    const genAfterRestore = startNewGeneration(afterRestore, 'spyb', { resetWasmRetry: true, wallNowMs: wall0 + 5_000 });
    assert.equal(genAfterRestore.generation, 1);
    assert.equal(shouldSkipHistoryFetch(genAfterRestore, wall0 + 5_000), true);
    assert.equal(genAfterRestore.historyRetryAfterUntilMs, wall0 + 7_200_000);
    assert.equal(genAfterRestore.history?.reason, 'history_rate_limited');
    assert.ok(formatHistoryStatusSummary(genAfterRestore.history, genAfterRestore.historyRetryAfterUntilMs).label.includes('rate-limited'));

    // After 7200s expiry, cooldown clears and history refetches again
    const afterExpiry = applyTimingTick(genAfterRestore, wall0 + 7_200_001, mono0 + 7_200_001);
    assert.equal(afterExpiry.historyRetryAfterUntilMs, null);
    assert.equal(shouldSkipHistoryFetch(afterExpiry, wall0 + 7_200_001), false);

    // 2. Relay parity: /read/history 429 preserves cooldown across pagehide/pageshow
    const relayHistWire = new ReadWireClient(
      async (url) =>
        await handleReadonlyRelayRequest(
          new Request(`https://cutline.example${url}`),
          {},
          async () => new Response('', { status: 429, headers: { 'Retry-After': '7200' } }),
        ),
      () => wall0,
    );
    const relayHist429 = await fetchRelayHistoryWithWire(relayHistWire, { nowSec: () => Q1_RECEIVED_SEC });
    assert.equal(relayHist429.retryAfterSec, 7200);
    let stRelay = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall0 });
    stRelay = applyHistoryResult(stRelay, stRelay.generation, relayHist429, wall0);
    stRelay = editTargetText(stRelay, '0.01380');
    stRelay = resetStateForPageLifecycle(stRelay, wall0 + 3_000, 'spyb');
    stRelay = resetStateForPageLifecycle(stRelay, wall0 + 6_000, 'spyb');
    assert.equal(stRelay.target.inputText, '');
    assert.equal(stRelay.historyRetryAfterUntilMs, wall0 + 7_200_000);
    const relayGen2 = startNewGeneration(stRelay, 'spyb', { resetWasmRetry: true, wallNowMs: wall0 + 6_000 });
    assert.equal(shouldSkipHistoryFetch(relayGen2, wall0 + 6_000), true);

    // 3. Primary 429 cooldown survival (direct & relay) across pagehide/pageshow
    const relayQuote429 = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/quote/spyb'),
      {},
      async () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }),
    );
    assert.equal(relayQuote429.status, 429);
    assert.equal(relayQuote429.headers.get('retry-after'), '120');

    let stPrimary = startNewGeneration(createInitialState('spyb'), 'spyb', { wallNowMs: wall0 });
    stPrimary = editTargetText(stPrimary, '0.01380');
    stPrimary = applyGenerationFailure(
      stPrimary,
      stPrimary.generation,
      'rate_limited',
      'Rate limited — try again shortly',
      { retryAfterUntilMs: wall0 + 120_000 },
    );
    assert.equal(stPrimary.snapshot.retryAfterUntilMs, wall0 + 120_000);

    const primaryAfterPagehide = resetStateForPageLifecycle(stPrimary, wall0 + 10_000, 'spyb');
    assert.equal(primaryAfterPagehide.target.inputText, '');
    assert.equal(primaryAfterPagehide.target.targetAtomic, null);
    assert.equal(primaryAfterPagehide.generation, 0);
    assert.equal(primaryAfterPagehide.phase, 'rate_limited');
    assert.equal(primaryAfterPagehide.statusMessage, 'Rate limited — try again shortly');
    assert.equal(primaryAfterPagehide.snapshot.retryAfterUntilMs, wall0 + 120_000);

    // Persisted pageshow before expiry keeps primary blocked until expiry
    const primaryAfterRestore = resetStateForPageLifecycle(primaryAfterPagehide, wall0 + 20_000, 'spyb');
    assert.equal(primaryAfterRestore.phase, 'rate_limited');
    assert.equal(primaryAfterRestore.snapshot.retryAfterUntilMs, wall0 + 120_000);

    // After expiry, applyTimingTick unlocks primary refresh; pageshow after expiry starts clean
    const primaryUnlocked = applyTimingTick(primaryAfterRestore, wall0 + 120_000, mono0 + 120_000);
    assert.equal(primaryUnlocked.snapshot.retryAfterUntilMs, null);
    const primaryRestoreAfterExpiry = resetStateForPageLifecycle(primaryAfterPagehide, wall0 + 120_001, 'spyb');
    assert.equal(primaryRestoreAfterExpiry.phase, 'reading_chain');
    assert.equal(primaryRestoreAfterExpiry.snapshot.retryAfterUntilMs, null);
  });

  it('P1-3: parseRelayHistoryPayload rejects all 4 contradictory combinations and bad heights/lags; trace never defaults lag to 0', () => {
    const fx = makeSyntheticHistoricalFixtures();
    const recRes = verifyFixedHistoricalReceipt({
      chainIdHex: '0x38',
      receiptRaw: fx.receipt,
      blockRaw: fx.block,
    });
    assert.equal(recRes.ok, true);
    if (!recRes.ok) return;

    const pendingLowHealth = {
      status: 'index_pending' as const,
      apiVersion: 'v2' as const,
      blockHeight: 123,
      latestProcessedBlock: 120,
      blockLag: 3,
    };

    // All 4 contradictory R2 combinations (verified/unconfirmed x null/index_pending(120,123)) with galileoMatched=true
    const fourContradictory: HistoricalExampleRecord[] = [
      {
        status: 'verified',
        receipt: recRes.receipt,
        galileoHealth: null,
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
      {
        status: 'verified',
        receipt: recRes.receipt,
        galileoHealth: pendingLowHealth,
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
      {
        status: 'unconfirmed',
        receipt: recRes.receipt,
        galileoHealth: null,
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
      {
        status: 'unconfirmed',
        receipt: recRes.receipt,
        galileoHealth: pendingLowHealth,
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
    ];

    for (const bad of fourContradictory) {
      const parsed = parseRelayHistoryPayload(bad, Q1_RECEIVED_SEC);
      assert.equal(parsed.status, 'unavailable');
      assert.equal(parsed.galileoMatched, false);
      assert.equal(parsed.receipt, null);
      assert.equal(parsed.galileoHealth, null);
      assert.equal(parsed.reason, 'relay_history_inconsistent');
      assert.equal(isStrictlyVerifiedHistory(bad), false);

      // Even if passed directly to trace formatting, MUST NEVER show Matched or default missing lag to 0
      const traceSummary = formatHistoryStatusSummary(bad);
      assert.notEqual(traceSummary.kind, 'verified');
      assert.equal(traceSummary.label.includes('Matched'), false, traceSummary.label);
      assert.equal(traceSummary.label.includes('lag 0'), false, traceSummary.label);
    }

    // Additional consistency checks: processedBlock < 139_890_683, chainBlock < processedBlock, lag != chainBlock - processedBlock
    const extraBadPayloads = [
      {
        status: 'verified',
        receipt: recRes.receipt,
        galileoHealth: {
          status: 'ok',
          apiVersion: 'v2',
          blockHeight: PINS.sampleHistoryBlockNumber,
          latestProcessedBlock: PINS.sampleHistoryBlockNumber - 1,
          blockLag: 1,
        },
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
      {
        status: 'verified',
        receipt: recRes.receipt,
        galileoHealth: {
          status: 'ok',
          apiVersion: 'v2',
          blockHeight: PINS.sampleHistoryBlockNumber - 1,
          latestProcessedBlock: PINS.sampleHistoryBlockNumber,
          blockLag: 0,
        },
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
      {
        status: 'verified',
        receipt: recRes.receipt,
        galileoHealth: {
          status: 'ok',
          apiVersion: 'v2',
          blockHeight: 139_908_525,
          latestProcessedBlock: 139_908_521,
          blockLag: 0,
        },
        galileoMatched: true,
        observedAtSec: Q1_RECEIVED_SEC,
      },
    ];
    for (const bad of extraBadPayloads) {
      const parsed = parseRelayHistoryPayload(bad, Q1_RECEIVED_SEC);
      assert.equal(parsed.status, 'unavailable');
      assert.equal(parsed.galileoMatched, false);
      assert.equal(parsed.reason, 'relay_history_inconsistent');
    }

    // Direct path verifyGalileoHealth also rejects chainBlock < processedBlock
    const badDirectHealth = structuredClone(fx.galileoHealth);
    badDirectHealth.indexing_progress[0]!.block_height = badDirectHealth.indexing_progress[0]!.latest_processed_block - 1;
    assert.equal(verifyGalileoHealth(badDirectHealth).ok, false);

    // Strictly valid verified relay payload IS accepted and renders exact lag
    const goodPayload = {
      status: 'verified',
      receipt: recRes.receipt,
      galileoHealth: {
        status: 'ok',
        apiVersion: 'v2',
        blockHeight: 139_908_525,
        latestProcessedBlock: 139_908_521,
        blockLag: 4,
      },
      galileoMatched: true,
      observedAtSec: Q1_RECEIVED_SEC,
    };
    const parsedGood = parseRelayHistoryPayload(goodPayload, Q1_RECEIVED_SEC);
    assert.equal(parsedGood.status, 'verified');
    assert.equal(parsedGood.galileoMatched, true);
    assert.equal(isStrictlyVerifiedHistory(parsedGood), true);
    const traceGood = formatHistoryStatusSummary(parsedGood);
    assert.equal(traceGood.kind, 'verified');
    assert.ok(traceGood.label.startsWith('Matched (lag 4 blocks · checked '), traceGood.label);
  });

  it('T60: Reduced motion, keyboard navigation, 360px layout, >=44px mobile handle, and 32/40 target typography invariants hold', () => {
    const css = readFileSync(resolve(REPO_ROOT, 'src/styles.css'), 'utf8');
    const html = readFileSync(resolve(REPO_ROOT, 'index.html'), 'utf8');
    const rulerTs = readFileSync(resolve(REPO_ROOT, 'src/ui/ruler.ts'), 'utf8');

    // Reduced motion opt-in only
    assert.ok(css.includes('@media (prefers-reduced-motion: no-preference)'));
    // Mobile 360px & 200% zoom stacking rules + zero horizontal overflow
    assert.ok(css.includes('overflow-x: clip'));
    assert.ok(css.includes('@media (max-width: 640px)'));
    assert.ok(css.includes('.tick-center') && css.includes('display: none'));
    // P2-1: fixed >=44px HTML handle hit target & spec 32/40 target typography
    assert.ok(css.includes('width: 48px') && css.includes('height: 48px'));
    assert.ok(css.includes('font-size: 32px') && css.includes('line-height: 40px'));
    // Exact Wise-derived high-contrast palette tokens
    assert.ok(css.includes('--muted: #454745'));
    assert.ok(css.includes('--cta-bg: #9fe870'));
    assert.ok(css.includes('--short: #a72027'));
    assert.ok(css.includes('--spare: #054d28'));
    // Keyboard slider & accessible input attributes
    assert.ok(rulerTs.includes("'role', 'slider'"));
    assert.ok(rulerTs.includes('ArrowLeft') && rulerTs.includes('ArrowRight') && rulerTs.includes('Escape'));
    assert.ok(rulerTs.includes("'inputmode', 'decimal'"));
    assert.ok(rulerTs.includes("'autocomplete', 'off'"));
    assert.ok(html.includes('aria-live="polite"'));
  });
});
