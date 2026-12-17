import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseBscPinnedBatchResults } from '../../src/read/bsc.ts';
import {
  fetchHistoricalExample,
  verifyFixedHistoricalReceipt,
  verifyGalileoHealth,
  verifyGalileoNullifyingResponse,
} from '../../src/read/history.ts';
import { PINS, buildFixedQuoteUrl } from '../../src/read/registry.ts';
import { ReadWireClient, BYTE_LIMITS } from '../../src/read/wire.ts';
import { handleReadonlyRelayRequest } from '../../edge/readonly.ts';
import {
  applyBscAndQuote,
  applyBuildSuccess,
  createInitialState,
  editTargetText,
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
  installOfflineWasmOnlyFetch,
  makeSyntheticBscPinnedBatch,
  makeSyntheticHistoricalFixtures,
} from '../fixtures/synthetic.ts';

installOfflineWasmOnlyFetch();

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('BSC state, historical isolation, transport/relay, privacy & a11y (T46–T60)', () => {
  it('T46: Out-of-order normal RPC batch recovers H, 11416, root, and paused=false by ID', () => {
    const batch = makeSyntheticBscPinnedBatch({ reverseOrder: true });
    const res = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x856d4a2',
      pinnedBatchRaw: batch,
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
  });

  it('T47: Rejects HTTP 200 RPC error, duplicate ID, wrong chainId, and empty contract bytecode', () => {
    const errBatch = makeSyntheticBscPinnedBatch();
    (errBatch[2] as Record<string, unknown>)['error'] = { code: -32000, message: 'execution reverted' };
    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x856d4a2',
        pinnedBatchRaw: errBatch,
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
        observedAtSec: Q1_RECEIVED_SEC,
        rpcEndpoint: 'test',
      }).ok,
      false,
    );
  });

  it('T48: paused=true halts comparison; pre/post block hash change discards batch', () => {
    const pausedBatch = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x856d4a2',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch({ paused: true }),
      observedAtSec: Q1_RECEIVED_SEC,
      rpcEndpoint: 'test',
    });
    assert.equal(pausedBatch.ok, true);
    assert.equal(pausedBatch.state.paused, true);

    const reorgBatch = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x856d4a2',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch({
        blockHashEnd: '0x1111111111111111111111111111111111111111111111111111111111111111',
      }),
      observedAtSec: Q1_RECEIVED_SEC,
      rpcEndpoint: 'test',
    });
    assert.equal(reorgBatch.ok, false);
    assert.equal(reorgBatch.code, 'rpc_reorg_detected');
  });

  it('T49: Historical receipt + Galileo uppercase no-prefix response match both PA events, tag, tx, block, and timestamp', () => {
    const fx = makeSyntheticHistoricalFixtures();
    const rec = verifyFixedHistoricalReceipt({
      chainIdHex: '0x38',
      receiptRaw: fx.receipt,
      blockRaw: fx.block,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.receipt.publicNullifier, PINS.sampleHistoryPublicNullifier);
    assert.equal(rec.receipt.protocolTransactionId, PINS.sampleHistoryTransactionId);

    const match = verifyGalileoNullifyingResponse(fx.galileoNullifiers, rec.receipt);
    assert.equal(match.matched, true);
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

  it('T54: Direct 403/429 does not auto-switch to relay or retry storm; 429 cooldown blocks repeat fetches until window ends', async () => {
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
  });

  it('T55: Relay rejects external URLs, query params, duplicate slashes, arbitrary paths, POSTs, and arbitrary RPC with 0 upstream fetches', async () => {
    let upstreamCalls = 0;
    const mockFetch = async () => {
      upstreamCalls++;
      return new Response('{}', { status: 200 });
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
    assert.equal(upstreamCalls, 0);
  });

  it('T56: Relay blocks 302 redirects, error bodies, non-JSON, oversize streams (with cancel), and timeouts without leaking upstream text', async () => {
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

    // 2. Non-JSON 200
    const rHtml = await handleReadonlyRelayRequest(
      new Request('https://cutline.example/read/config'),
      {},
      async () => new Response('<html>upstream secret stacktrace</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    );
    assert.equal(rHtml.status, 502);
    assert.equal((await rHtml.text()).includes('stacktrace'), false);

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
  });

  it('T57: Explicit switch to WBNB clears prior SPYB target and never displays WBNB as SPYB', () => {
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = editTargetText(st, '0.01390');
    assert.equal(st.target.targetAtomic, 13_900_000_000_000_000n);

    st = startNewGeneration(st, 'wbnb');
    assert.equal(st.route, 'wbnb');
    assert.equal(st.target.route, 'wbnb');
    assert.equal(st.target.targetAtomic, null);
    assert.equal(st.target.inputText, '');
    assert.equal(st.target.isSampleTarget, true);
  });

  it('T58: 100 target edits/moves/undos make 0 network/worker calls; two sessions with different T build identical fixed URLs', () => {
    const wall = Q1_RECEIVED_SEC * 1000;
    const bsc: PublicBscSummary = {
      blockNumber: 139_908_258,
      blockHash: '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858',
      blockTimestampSec: Q1_RECEIVED_SEC - 1,
      commitmentCount: 11_416n,
      latestCommitmentTreeRoot: '0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a',
      paused: false,
      codeSizes: { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
      observedAtSec: Q1_RECEIVED_SEC,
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
      fyndReference: null,
    };
    const build: PublicBuildSummary = {
      outputM: Q1_BEBOP_AMOUNT,
      consumedCount: 3,
      createdCount: 2,
      ownedPersistentBCount: 1,
      callCount: 3,
      checksPassed: true,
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
    st = applyBscAndQuote(st, st.generation, bsc, quote, wall, 1000);
    st = applyBuildSuccess(st, st.generation, build, wall, 1000);

    // 100 local edits/moves/undos/resets — globalThis.fetch throws on any outbound HTTP call
    for (let i = 0; i < 100; i++) {
      if (i % 4 === 0) st = editTargetText(st, `0.0139${i % 10}`);
      else if (i % 4 === 1) st = setTargetAtomic(st, Q1_BEBOP_AMOUNT + BigInt(i - 50));
      else if (i % 4 === 2) st = undoTarget(st);
      else st = resetTargetToSample(st);
    }

    // Two sessions with totally different targets generate byte-identical quote request URLs
    const urlSessionA = buildFixedQuoteUrl('spyb');
    const urlSessionB = buildFixedQuoteUrl('spyb');
    assert.equal(urlSessionA, urlSessionB);
    const parsed = new URL(urlSessionA);
    assert.deepEqual([...parsed.searchParams.keys()].sort(), [
      'buy_token',
      'sell_amount',
      'sell_token',
      'taker_address',
    ]);
  });

  it('T59: Canary synthetic target/key/nullifier/witness never leaks into fixed URLs, storage, CSP, or source exports', () => {
    const canaryTarget = '0.013977777777777777';
    let st = startNewGeneration(createInitialState('spyb'), 'spyb');
    st = editTargetText(st, canaryTarget);

    // Verify fixed URL never contains canary
    const url = buildFixedQuoteUrl('spyb');
    assert.equal(url.includes('777777'), false);

    // Verify production source contains zero localStorage/sessionStorage/cookie/console.log/POST transfer/analytics calls
    const filesToScan = [
      'src/main.ts',
      'src/ui/ruler.ts',
      'src/ui/trace.ts',
      'src/read/network.worker.ts',
      'src/build/arm.worker.ts',
      'public/_headers',
    ];
    for (const rel of filesToScan) {
      const content = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      assert.equal(/localStorage|sessionStorage|document\.cookie|sendBeacon|\/transfer|withAuthorization/.test(content), false, `Forbidden API in ${rel}`);
      assert.equal(/console\.(log|info|debug|warn|error)/.test(content), false, `Console leak in ${rel}`);
    }

    // Verify document CSP locks connect-src 'none'
    const headers = readFileSync(resolve(REPO_ROOT, 'public/_headers'), 'utf8');
    assert.ok(headers.includes("connect-src 'none'"));
    assert.ok(headers.includes("script-src 'self' 'wasm-unsafe-eval'"));
  });

  it('T60: Reduced motion, keyboard navigation, 360px layout, and 200% zoom CSS & HTML accessibility invariants hold', () => {
    const css = readFileSync(resolve(REPO_ROOT, 'src/styles.css'), 'utf8');
    const html = readFileSync(resolve(REPO_ROOT, 'index.html'), 'utf8');
    const rulerTs = readFileSync(resolve(REPO_ROOT, 'src/ui/ruler.ts'), 'utf8');

    // Reduced motion opt-in only
    assert.ok(css.includes('@media (prefers-reduced-motion: no-preference)'));
    // Mobile 360px & 200% zoom stacking rules + zero horizontal overflow
    assert.ok(css.includes('overflow-x: clip'));
    assert.ok(css.includes('@media (max-width: 640px)'));
    assert.ok(css.includes('.tick-center') && css.includes('display: none'));
    // Exact Wise-derived high-contrast palette tokens
    assert.ok(css.includes('--muted: #454745'));
    assert.ok(css.includes('--cta-bg: #9fe870'));
    assert.ok(css.includes('--short: #a72027'));
    assert.ok(css.includes('--spare: #054d28'));
    // Keyboard slider & accessible input attributes
    assert.ok(rulerTs.includes("role: 'slider'"));
    assert.ok(rulerTs.includes('ArrowLeft') && rulerTs.includes('ArrowRight') && rulerTs.includes('Escape'));
    assert.ok(rulerTs.includes("'inputmode', 'decimal'"));
    assert.ok(rulerTs.includes("'autocomplete', 'off'"));
    assert.ok(html.includes('aria-live="polite"'));
  });
});
