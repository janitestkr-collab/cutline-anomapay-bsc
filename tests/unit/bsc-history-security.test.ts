import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { z } from '../../src/read/zod-jitless.ts';
import { fetchBscLiveState, parseBscPinnedBatchResults } from '../../src/read/bsc.ts';
import {
  inspectBscReceipt,
  parseReceiptTxHashInput,
  verifyProtocolAdapterReceipt,
} from '../../src/read/history.ts';
import { ALLOWED_UPSTREAMS, PINS } from '../../src/read/registry.ts';
import { BYTE_LIMITS, ReadWireClient } from '../../src/read/wire.ts';
import {
  applyBuildBatchResult,
  applyCompareReadReady,
  buildPublicSummaryCopyText,
  createInitialState,
  setInspectorInputText,
  startInspectorCheck,
  startRefreshGeneration,
} from '../../src/decision/state.ts';
import {
  EXAMPLE_BLOCK_HASH,
  EXAMPLE_BLOCK_TS,
  EXAMPLE_COMMITMENT,
  EXAMPLE_NULLIFIER,
  REF_RECEIVED_SEC,
  installOfflineWasmOnlyFetch,
  makeSyntheticBscPinnedBatch,
  makeSyntheticBscPostHeaderBatch,
  makeSyntheticPublicBsc,
  makeSyntheticPublicBuild,
  makeSyntheticPublicQuote,
  makeSyntheticReceiptFixtures,
} from '../fixtures/synthetic.ts';

installOfflineWasmOnlyFetch();

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('Wire Limits, BSC State, Dynamic Receipt + Galileo, Privacy & CSP (T52–T59)', () => {
  it('T52: 429 cooldown persists across worker recreation, oversize stream cancels, and timeouts abort cleanly', async () => {
    let now = 1_000_000;
    let fetches = 0;
    const wire1 = new ReadWireClient(
      async () => {
        fetches++;
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '45' } });
      },
      () => now,
    );

    const r1 = await wire1.requestJson({
      url: 'https://pay.v2.prod.heliax.app/configuration/all',
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
      rateLimitKey: 'cfg',
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'rate_limited');
    assert.equal(r1.retryAfterSec, 45);

    // Export cooldowns to simulate recreating network.worker in a new generation
    const exported = wire1.exportCooldowns();
    const wire2 = new ReadWireClient(
      async () => {
        fetches++;
        return jsonRes({ ok: true });
      },
      () => now + 10_000,
      exported,
    );

    const r2 = await wire2.requestJson({
      url: 'https://pay.v2.prod.heliax.app/configuration/all',
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
      rateLimitKey: 'cfg',
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'rate_limited');
    assert.equal(fetches, 1, 'Recreated worker must respect exported 429 cooldown without hitting network');

    // Oversize stream cancellation
    let streamCancelled = false;
    const oversizeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64).fill(65));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const wireOver = new ReadWireClient(async () => {
      return new Response(oversizeStream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const overRes = await wireOver.requestJson({
      url: 'https://pay.v2.prod.heliax.app/tokens/prices',
      method: 'GET',
      maxBytes: 32,
    });
    assert.equal(overRes.ok, false);
    assert.equal(overRes.code, 'body_too_large');
    assert.equal(streamCancelled, true);

    // Timeout enforcement
    const wireTimeout = new ReadWireClient(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const toRes = await wireTimeout.requestJson({
      url: 'https://pay.v2.prod.heliax.app/configuration/all',
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
      timeoutMs: 25,
    });
    assert.equal(toRes.ok, false);
    assert.equal(toRes.code, 'timeout');
  });

  it('T53: Duplicate RPC ID, reorg, empty code, either pause true locks comparison; missing depth hides denominator; single fallback skips 429', async () => {
    // Valid batch with out-of-order responses + both pause flags false + depth 14
    const okRes = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x85b48f0',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch({ reverseOrder: true, commitmentTreeDepth: 14 }),
      postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
      observedAtSec: REF_RECEIVED_SEC,
      rpcEndpoint: ALLOWED_UPSTREAMS.bscPrimaryRpc,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.state.commitmentCount, 11_453n);
    assert.equal(okRes.state.commitmentTreeDepth, 14);
    assert.equal(okRes.state.paused, false);
    assert.equal(okRes.state.riscZeroVerifierPaused, false);

    // Missing depth -> null (denominator hidden cleanly without failing)
    const noDepth = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x85b48f0',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch({ commitmentTreeDepth: null }),
      postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
      observedAtSec: REF_RECEIVED_SEC,
      rpcEndpoint: ALLOWED_UPSTREAMS.bscPrimaryRpc,
    });
    assert.equal(noDepth.ok, true);
    assert.equal(noDepth.state.commitmentTreeDepth, null);

    // Duplicate RPC ID rejected
    assert.equal(
      parseBscPinnedBatchResults({
        chainIdHex: '0x38',
        blockNumberHex: '0x85b48f0',
        pinnedBatchRaw: makeSyntheticBscPinnedBatch({ duplicateId: true }),
        postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
        observedAtSec: REF_RECEIVED_SEC,
        rpcEndpoint: ALLOWED_UPSTREAMS.bscPrimaryRpc,
      }).ok,
      false,
    );

    // Reorg (post-header hash differs) rejected
    const reorg = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x85b48f0',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch(),
      postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch({ blockHash: (`0x${'99'.repeat(32)}`) as Hex }),
      observedAtSec: REF_RECEIVED_SEC,
      rpcEndpoint: ALLOWED_UPSTREAMS.bscPrimaryRpc,
    });
    assert.equal(reorg.ok, false);
    assert.equal(reorg.code, 'rpc_reorg_detected');

    // Empty bytecode rejected
    const emptyCode = parseBscPinnedBatchResults({
      chainIdHex: '0x38',
      blockNumberHex: '0x85b48f0',
      pinnedBatchRaw: makeSyntheticBscPinnedBatch({ paCode: '0x' }),
      postHeaderBatchRaw: makeSyntheticBscPostHeaderBatch(),
      observedAtSec: REF_RECEIVED_SEC,
      rpcEndpoint: ALLOWED_UPSTREAMS.bscPrimaryRpc,
    });
    assert.equal(emptyCode.ok, false);
    assert.equal(emptyCode.code, 'rpc_empty_code');

    // Either paused=true OR riscZeroVerifierPaused=true locks comparison in state machine
    for (const [paused, rzPaused] of [
      [true, false],
      [false, true],
    ] as const) {
      let st = startRefreshGeneration(createInitialState(), REF_RECEIVED_SEC * 1000);
      st = applyCompareReadReady(
        st,
        {
          generation: st.generation,
          asset: 'SPYB',
          preset: 250,
          bsc: makeSyntheticPublicBsc({ paused, riscZeroVerifierPaused: rzPaused }),
          price: null,
          supportedProviders: ['fynd', 'bebop'],
          providerStatuses: { fynd: { status: 'verified' }, bebop: { status: 'verified' } },
          unknownProviders: [],
          quotes: { fynd: makeSyntheticPublicQuote('fynd') },
        },
        REF_RECEIVED_SEC * 1000,
        100_000,
      );
      assert.equal(st.phase, 'paused');
    }

    // Single full-stage fallback to secondary RPC on primary transport failure (and NO fallback on 429)
    const calledUrls: string[] = [];
    const wireFallback = new ReadWireClient(async (url, init) => {
      calledUrls.push(url);
      if (url === ALLOWED_UPSTREAMS.bscPrimaryRpc) {
        throw new Error('primary down');
      }
      const req = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      if (req[0]!.id === 1) {
        return jsonRes([
          { jsonrpc: '2.0', id: 1, result: '0x38' },
          { jsonrpc: '2.0', id: 2, result: '0x85b48f0' },
        ]);
      }
      if (req[0]!.id === 10) {
        return jsonRes(makeSyntheticBscPinnedBatch());
      }
      return jsonRes(makeSyntheticBscPostHeaderBatch());
    });
    const fbRes = await fetchBscLiveState(wireFallback);
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.state.rpcEndpoint, ALLOWED_UPSTREAMS.bscSecondaryRpc);
    assert.equal(calledUrls[0], ALLOWED_UPSTREAMS.bscPrimaryRpc);
    assert.ok(calledUrls.includes(ALLOWED_UPSTREAMS.bscSecondaryRpc));

    const called429: string[] = [];
    const wire429 = new ReadWireClient(async (url) => {
      called429.push(url);
      return new Response('429', { status: 429, headers: { 'Retry-After': '10' } });
    });
    const r429 = await fetchBscLiveState(wire429);
    assert.equal(r429.ok, false);
    assert.equal(r429.code, 'rpc_rate_limited');
    assert.deepEqual(called429, [ALLOWED_UPSTREAMS.bscPrimaryRpc], 'Must NOT auto-fallback on 429');
  });

  it('T54: Invalid hash or paste-only makes ZERO external requests and stops before explicit check', async () => {
    assert.equal(parseReceiptTxHashInput('not-a-hash').ok, false);
    assert.equal(parseReceiptTxHashInput('0x1234').ok, false);
    assert.equal(parseReceiptTxHashInput(`  ${PINS.exampleReceiptTxHash}  `).ok, true);

    let networkCalls = 0;
    const wire = new ReadWireClient(async () => {
      networkCalls++;
      return jsonRes({});
    });

    // Paste-only state update makes zero requests
    let st = createInitialState();
    st = setInspectorInputText(st, PINS.exampleReceiptTxHash);
    assert.equal(st.inspector.phase, 'idle');

    // Invalid hash check stops with shouldFetch=false
    st = setInspectorInputText(st, '0xbad');
    const started = startInspectorCheck(st);
    assert.equal(started.shouldFetch, false);
    assert.equal(started.state.inspector.phase, 'invalid');

    // Direct inspectBscReceipt with invalid hash also performs 0 network calls
    const res = await inspectBscReceipt(wire, '0xinvalid');
    assert.equal(res.status, 'invalid_hash');
    assert.equal(networkCalls, 0);
  });

  it('T55: receipt=null, reverted, non-PA address, and removed log are each distinguished with ZERO Galileo calls', async () => {
    const cases = [
      { name: 'null', receipt: null, expectedStatus: 'unavailable_or_pending' },
      { name: 'reverted', receipt: makeSyntheticReceiptFixtures({ status: '0x0' }).receipt, expectedStatus: 'reverted' },
      {
        name: 'outside_scope',
        receipt: makeSyntheticReceiptFixtures({ to: '0x000000000000000000000000000000000000cafe' }).receipt,
        expectedStatus: 'outside_scope',
      },
      { name: 'removed', receipt: makeSyntheticReceiptFixtures({ removed: true }).receipt, expectedStatus: 'rpc_unavailable' },
    ] as const;

    for (const tc of cases) {
      let galileoCalls = 0;
      const fix = makeSyntheticReceiptFixtures();
      const wire = new ReadWireClient(async (url, init) => {
        if (url.includes('galileo')) {
          galileoCalls++;
          return jsonRes({});
        }
        const req = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        if (req[0]!.id === 201) {
          return jsonRes([
            { jsonrpc: '2.0', id: 201, result: '0x38' },
            { jsonrpc: '2.0', id: 202, result: tc.receipt },
          ]);
        }
        return jsonRes([{ jsonrpc: '2.0', id: 203, result: fix.block }]);
      });

      const out = await inspectBscReceipt(wire, PINS.exampleReceiptTxHash, { disableFallback: true });
      assert.equal(out.status, tc.expectedStatus, `Case ${tc.name}`);
      assert.equal(galileoCalls, 0, `Case ${tc.name} must never call Galileo`);
    }
  });

  it('T56: Replaying log 341/343 structure sends ONLY nullifier 0xf0d42933... to Galileo (excluding commitment) and matches 1/1', async () => {
    const fix = makeSyntheticReceiptFixtures();
    let sentNullifierPayload: { nullifiers: string[] } | null = null;
    let postHeaderReChecked = false;

    const wire = new ReadWireClient(async (url, init) => {
      if (url.endsWith('/health')) {
        return jsonRes(fix.galileoHealth);
      }
      if (url.endsWith('/nullifying-transactions')) {
        sentNullifierPayload = JSON.parse(String(init?.body));
        return jsonRes(fix.galileoNullifiers);
      }
      const req = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      if (req[0]!.id === 201) {
        return jsonRes([
          { jsonrpc: '2.0', id: 201, result: '0x38' },
          { jsonrpc: '2.0', id: 202, result: fix.receipt },
        ]);
      }
      if (req[0]!.id === 203) {
        return jsonRes([{ jsonrpc: '2.0', id: 203, result: fix.block }]);
      }
      if (req[0]!.id === 204) {
        postHeaderReChecked = true;
        return jsonRes([{ jsonrpc: '2.0', id: 204, result: fix.block }]);
      }
      return jsonRes([]);
    });

    const out = await inspectBscReceipt(wire, PINS.exampleReceiptTxHash);
    assert.equal(out.status, 'matched');
    assert.equal(out.label, 'Galileo matched 1/1');
    assert.equal(out.matchedNullifiers, 1);
    assert.equal(out.totalNullifiers, 1);
    assert.equal(postHeaderReChecked, true);
    assert.deepEqual(sentNullifierPayload, { nullifiers: [EXAMPLE_NULLIFIER] });
    assert.deepEqual(out.receipt?.commitments, [EXAMPLE_COMMITMENT]);
    assert.ok(!JSON.stringify(sentNullifierPayload).includes(EXAMPLE_COMMITMENT.slice(2)));
  });

  it('T57: Multi-action unique nullifiers pass; duplicate tag, multiple TransactionExecuted, reversed order, and empty/>32 fail', () => {
    const nf1 = EXAMPLE_NULLIFIER;
    const nf2 = ('0x' + 'aa'.repeat(32)) as Hex;

    // Valid multi-action (2 ActionExecuted before 1 TransactionExecuted)
    const multiOk = makeSyntheticReceiptFixtures({
      actions: [
        { logIndexHex: '0x10', nullifiers: [nf1] },
        { logIndexHex: '0x11', nullifiers: [nf2] },
      ],
      txExecutedLogIndices: ['0x12'],
    });
    const rMulti = verifyProtocolAdapterReceipt({
      requestedTxHash: PINS.exampleReceiptTxHash,
      chainIdHex: '0x38',
      receiptRaw: multiOk.receipt,
      blockRaw: multiOk.block,
    });
    assert.equal(rMulti.ok, true);
    assert.equal(rMulti.receipt.nullifiers.length, 2);

    // Duplicate tag across actions rejected
    const dupTag = makeSyntheticReceiptFixtures({
      actions: [
        { logIndexHex: '0x10', nullifiers: [nf1] },
        { logIndexHex: '0x11', nullifiers: [nf1] },
      ],
      txExecutedLogIndices: ['0x12'],
    });
    assert.equal(
      verifyProtocolAdapterReceipt({
        requestedTxHash: PINS.exampleReceiptTxHash,
        chainIdHex: '0x38',
        receiptRaw: dupTag.receipt,
        blockRaw: dupTag.block,
      }).ok,
      false,
    );

    // Multiple TransactionExecuted rejected
    const multiTx = makeSyntheticReceiptFixtures({ txExecutedLogIndices: ['0x157', '0x158'] });
    assert.equal(
      verifyProtocolAdapterReceipt({
        requestedTxHash: PINS.exampleReceiptTxHash,
        chainIdHex: '0x38',
        receiptRaw: multiTx.receipt,
        blockRaw: multiTx.block,
      }).ok,
      false,
    );

    // Reversed order (TransactionExecuted before ActionExecuted) rejected
    const reversed = makeSyntheticReceiptFixtures({
      actions: [{ logIndexHex: '0x159', nullifiers: [nf1] }],
      txExecutedLogIndices: ['0x157'],
    });
    assert.equal(
      verifyProtocolAdapterReceipt({
        requestedTxHash: PINS.exampleReceiptTxHash,
        chainIdHex: '0x38',
        receiptRaw: reversed.receipt,
        blockRaw: reversed.block,
      }).ok,
      false,
    );

    // >32 nullifiers rejected as not_queryable
    const tooMany = Array.from({ length: 33 }, (_, i) => `0x${(i + 1).toString(16).padStart(64, '0')}` as Hex);
    const over32 = makeSyntheticReceiptFixtures({
      actions: [{ logIndexHex: '0x10', nullifiers: tooMany }],
      txExecutedLogIndices: ['0x11'],
    });
    const r33 = verifyProtocolAdapterReceipt({
      requestedTxHash: PINS.exampleReceiptTxHash,
      chainIdHex: '0x38',
      receiptRaw: over32.receipt,
      blockRaw: over32.block,
    });
    assert.equal(r33.ok, false);
    if (!r33.ok) {
      assert.equal(r33.status, 'not_queryable');
    }
  });

  it('T58: Galileo index lag, wrong timestamp/hash, duplicate row, partial response, or post-check reorg never yields false match', async () => {
    const runScenario = async (fix: ReturnType<typeof makeSyntheticReceiptFixtures>, postBlockHash?: Hex) => {
      const wire = new ReadWireClient(async (url, init) => {
        if (url.endsWith('/health')) return jsonRes(fix.galileoHealth);
        if (url.endsWith('/nullifying-transactions')) return jsonRes(fix.galileoNullifiers);
        const req = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        if (req[0]!.id === 201) {
          return jsonRes([
            { jsonrpc: '2.0', id: 201, result: '0x38' },
            { jsonrpc: '2.0', id: 202, result: fix.receipt },
          ]);
        }
        if (req[0]!.id === 204 && postBlockHash) {
          return jsonRes([{ jsonrpc: '2.0', id: 204, result: { ...fix.block, hash: postBlockHash } }]);
        }
        return jsonRes([{ jsonrpc: '2.0', id: req[0]!.id, result: fix.block }]);
      });
      return await inspectBscReceipt(wire, PINS.exampleReceiptTxHash);
    };

    // Index lag behind receipt block
    const lagged = await runScenario(makeSyntheticReceiptFixtures({ galileoProcessedBlock: PINS.exampleReceiptBlockNumber - 1 }));
    assert.equal(lagged.status, 'index_pending');

    // Wrong timestamp
    const badTs = await runScenario(
      makeSyntheticReceiptFixtures({
        galileoRowsOverride: [
          {
            tag: EXAMPLE_NULLIFIER.slice(2),
            block: PINS.exampleReceiptBlockNumber,
            timestamp: EXAMPLE_BLOCK_TS + 1,
            transaction_hash: PINS.exampleReceiptTxHash.slice(2),
          },
        ],
      }),
    );
    assert.equal(badTs.status, 'unconfirmed');

    // Duplicate Galileo row
    const dupRow = await runScenario(
      makeSyntheticReceiptFixtures({
        galileoRowsOverride: [
          {
            tag: EXAMPLE_NULLIFIER.slice(2),
            block: PINS.exampleReceiptBlockNumber,
            timestamp: EXAMPLE_BLOCK_TS,
            transaction_hash: PINS.exampleReceiptTxHash.slice(2),
          },
          {
            tag: EXAMPLE_NULLIFIER.slice(2),
            block: PINS.exampleReceiptBlockNumber,
            timestamp: EXAMPLE_BLOCK_TS,
            transaction_hash: PINS.exampleReceiptTxHash.slice(2),
          },
        ],
      }),
    );
    assert.equal(dupRow.status, 'unconfirmed');

    // Partial response (1 of 2 matched)
    const nf2 = ('0x' + 'bb'.repeat(32)) as Hex;
    const partial = await runScenario(
      makeSyntheticReceiptFixtures({
        actions: [{ logIndexHex: '0x10', nullifiers: [EXAMPLE_NULLIFIER, nf2] }],
        txExecutedLogIndices: ['0x11'],
        galileoRowsOverride: [
          {
            tag: EXAMPLE_NULLIFIER.slice(2),
            block: PINS.exampleReceiptBlockNumber,
            timestamp: EXAMPLE_BLOCK_TS,
            transaction_hash: PINS.exampleReceiptTxHash.slice(2),
          },
        ],
      }),
    );
    assert.equal(partial.status, 'unconfirmed');

    // Post-check block reorg
    const reorged = await runScenario(makeSyntheticReceiptFixtures(), (`0x${'cc'.repeat(32)}`) as Hex);
    assert.equal(reorged.status, 'unconfirmed');
  });

  it('T59: Worker summaries, copy export, source tree, and CSP headers enforce zero secret/txData/hash leaks and strict hosts', () => {
    // 1. Public copy summary excludes raw txData, quoteId, keys, witnesses, and pasted receipt hashes
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;
    let st = startRefreshGeneration(createInitialState(), wallMs);
    const bsc = makeSyntheticPublicBsc({ observedWallMs: wallMs, observedMonoMs: monoMs });
    const fyndQ = makeSyntheticPublicQuote('fynd', { receivedWallMs: wallMs, receivedMonoMs: monoMs });
    const fyndB = makeSyntheticPublicBuild(fyndQ, { builtWallMs: wallMs, builtMonoMs: monoMs });
    st = applyCompareReadReady(
      st,
      {
        generation: st.generation,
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
      },
      wallMs,
      monoMs,
    );
    st = applyBuildBatchResult(st, { generation: st.generation, results: { fynd: { ok: true, summary: fyndB } } }, wallMs, monoMs);
    st = setInspectorInputText(st, PINS.exampleReceiptTxHash);

    const copy = buildPublicSummaryCopyText(st, wallMs + 1000, monoMs + 1000);
    assert.ok(copy.includes('Sample only'));
    assert.ok(copy.includes('250 USDT -> SPYB'));
    assert.match(copy, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/, 'Copy summary must include full YYYY-MM-DD HH:MM:SS UTC date');
    assert.ok(copy.includes(fyndQ.minBuyAmount.toString()));
    assert.ok(!copy.includes(PINS.exampleReceiptTxHash), 'Pasted receipt hash must NOT appear in copy summary');
    assert.ok(!copy.includes('quoteId'));
    assert.ok(!copy.includes('txData'));

    // 2. PublicBuildSummary & PublicProviderQuoteSummary contain zero secret fields
    const quoteKeys = Object.keys(fyndQ);
    assert.ok(!quoteKeys.includes('txData'));
    assert.ok(!quoteKeys.includes('quoteId'));
    const buildKeys = Object.keys(fyndB);
    assert.ok(!buildKeys.includes('keyring'));
    assert.ok(!buildKeys.includes('witnessData'));
    assert.ok(!buildKeys.includes('parameters'));

    // 3. CSP headers check in public/_headers
    const headersText = readFileSync(resolve(REPO_ROOT, 'public/_headers'), 'utf8');
    assert.match(headersText, /^\/[\r\n]+[\s\S]*connect-src 'none'/m);
    assert.match(headersText, /^\/index\.html[\r\n]+[\s\S]*connect-src 'none'/m);
    assert.match(headersText, /\/assets\/network\.worker\.js[\r\n]+[\s\S]*https:\/\/pay\.v2\.prod\.heliax\.app https:\/\/galileo\.v2\.prod\.heliax\.app https:\/\/bsc-dataseed\.binance\.org https:\/\/bsc-dataseed\.bnbchain\.org/);
    assert.match(headersText, /\/assets\/arm\.worker\.js[\r\n]+[\s\S]*'wasm-unsafe-eval'; connect-src 'self'/);
    assert.ok(!/\/assets\/network\.worker\.js[\s\S]*'wasm-unsafe-eval'/.test(headersText.split('/assets/arm.worker.js')[0]!));

    // 4. Zero node:* imports, zero localStorage/sessionStorage, zero local Windows path leaks in src/
    const srcFiles = [
      'src/read/abi.ts',
      'src/read/bsc.ts',
      'src/read/history.ts',
      'src/read/network.worker.ts',
      'src/read/registry.ts',
      'src/read/wire.ts',
      'src/read/zod-jitless.ts',
      'src/build/arm.worker.ts',
      'src/build/invariants.ts',
      'src/build/route.ts',
      'src/decision/state.ts',
      'src/decision/units.ts',
      'src/main.ts',
    ];
    for (const rel of srcFiles) {
      const content = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      assert.ok(!content.includes('node:'), `${rel} must not import node:* builtins`);
      assert.ok(!content.includes('localStorage'), `${rel} must not touch localStorage`);
      assert.ok(!content.includes('sessionStorage'), `${rel} must not touch sessionStorage`);
      assert.ok(!/[A-Z]:\\Users\\/i.test(content), `${rel} must not leak local paths`);
      assert.ok(!/F:\\AutonomousWork/i.test(content), `${rel} must not leak workspace paths`);
    }
  });

  it('T68: network.worker posts build_swap_batch and closes armPort strictly BEFORE compare_read_ready', () => {
    const workerSrc = readFileSync(resolve(REPO_ROOT, 'src/read/network.worker.ts'), 'utf8');
    const portPostIdx = workerSrc.indexOf("type: 'build_swap_batch'");
    const portCloseIdx = workerSrc.indexOf('armPort.close()', portPostIdx);
    const readReadyIdx = workerSrc.indexOf("type: 'compare_read_ready'", workerSrc.indexOf('async function runCompareGeneration'));
    assert.ok(portPostIdx > 0 && portCloseIdx > portPostIdx && readReadyIdx > portCloseIdx, 'armPort handoff must precede compare_read_ready');
  });

  it('T69: Outside-scope receipt names ProtocolAdapter and src/styles.css contains zero leaked Hallmark comments', () => {
    const fix = makeSyntheticReceiptFixtures({ to: '0x000000000000000000000000000000000000cafe' });
    const res = verifyProtocolAdapterReceipt({
      requestedTxHash: PINS.exampleReceiptTxHash,
      chainIdHex: '0x38',
      receiptRaw: fix.receipt,
      blockRaw: fix.block,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 'outside_scope');
      assert.match(res.detail, /ProtocolAdapter/);
    }

    const css = readFileSync(resolve(REPO_ROOT, 'src/styles.css'), 'utf8');
    assert.ok(!/\/\*\s*Hallmark/i.test(css), 'Public src/styles.css must not contain internal Hallmark comments');
  });

  it('T74: Corrupt ProtocolAdapter event wire framing (extra topic, non-empty TransactionExecuted data, trailing ActionExecuted byte) fails with unsupported_structure and 0 Galileo calls', async () => {
    const extraTopic = (`0x${'ab'.repeat(32)}`) as Hex;
    const findLog = (
      receipt: ReturnType<typeof makeSyntheticReceiptFixtures>['receipt'],
      logIndexHex: string,
    ): Record<string, unknown> => {
      const hit = receipt.logs.find((l) => l['logIndex'] === logIndexHex);
      assert.ok(hit, `Expected synthetic log at ${logIndexHex}`);
      return hit;
    };
    const cases = [
      {
        name: 'txExecutedExtraTopic',
        mutate: (receipt: ReturnType<typeof makeSyntheticReceiptFixtures>['receipt']) => {
          const txLog = findLog(receipt, '0x157');
          const topics = txLog['topics'] as string[];
          topics.push(extraTopic);
        },
      },
      {
        name: 'txExecutedNonEmptyData',
        mutate: (receipt: ReturnType<typeof makeSyntheticReceiptFixtures>['receipt']) => {
          const txLog = findLog(receipt, '0x157');
          txLog['data'] = '0x01';
        },
      },
      {
        name: 'actionExecutedExtraTopic',
        mutate: (receipt: ReturnType<typeof makeSyntheticReceiptFixtures>['receipt']) => {
          const actLog = findLog(receipt, '0x155');
          const topics = actLog['topics'] as string[];
          topics.push(extraTopic);
        },
      },
      {
        name: 'actionExecutedTrailingByte',
        mutate: (receipt: ReturnType<typeof makeSyntheticReceiptFixtures>['receipt']) => {
          const actLog = findLog(receipt, '0x155');
          actLog['data'] = `${String(actLog['data'])}00`;
        },
      },
    ] as const;

    for (const tc of cases) {
      const fix = makeSyntheticReceiptFixtures();
      tc.mutate(fix.receipt);

      let galileoCalls = 0;
      let postHeaderCalls = 0;
      const wire = new ReadWireClient(async (url, init) => {
        if (url.includes('galileo')) {
          galileoCalls++;
          return jsonRes(url.endsWith('/health') ? fix.galileoHealth : fix.galileoNullifiers);
        }
        const req = JSON.parse(String(init?.body)) as Array<{ id: number }>;
        if (req[0]!.id === 201) {
          return jsonRes([
            { jsonrpc: '2.0', id: 201, result: '0x38' },
            { jsonrpc: '2.0', id: 202, result: fix.receipt },
          ]);
        }
        if (req[0]!.id === 204) {
          postHeaderCalls++;
        }
        return jsonRes([{ jsonrpc: '2.0', id: req[0]!.id, result: fix.block }]);
      });

      const out = await inspectBscReceipt(wire, PINS.exampleReceiptTxHash, { disableFallback: true });
      assert.equal(out.status, 'unsupported_structure', `${tc.name}: expected unsupported_structure`);
      assert.equal(galileoCalls, 0, `${tc.name}: expected 0 Galileo calls`);
      assert.equal(postHeaderCalls, 0, `${tc.name}: expected 0 post-header calls`);
    }
  });

  it('T76: Zod v4 runs in jitless mode before first schema creation in main, network.worker, and arm.worker while keeping strict CSP unchanged', () => {
    assert.equal(z.config().jitless, true, 'Zod global config must enable jitless mode');

    // All three entry points must evaluate zod-jitless.ts as their very first import
    const entryFiles = [
      { rel: 'src/main.ts', pattern: /^import ['"]\.\/read\/zod-jitless\.ts['"];/m },
      { rel: 'src/read/network.worker.ts', pattern: /^import \{ z \} from ['"]\.\/zod-jitless\.ts['"];/m },
      { rel: 'src/build/arm.worker.ts', pattern: /^import \{ z \} from ['"]\.\.\/read\/zod-jitless\.ts['"];/m },
    ] as const;
    for (const entry of entryFiles) {
      const content = readFileSync(resolve(REPO_ROOT, entry.rel), 'utf8');
      const firstImport = content.match(/^import .*$/m)?.[0] ?? '';
      assert.match(firstImport, entry.pattern, `${entry.rel} must import zod-jitless.ts first`);
    }

    // No src/ file outside zod-jitless.ts may import directly from 'zod'
    const otherSrcFiles = [
      'src/read/registry.ts',
      'src/read/bsc.ts',
      'src/read/history.ts',
      'src/read/network.worker.ts',
      'src/build/arm.worker.ts',
      'src/main.ts',
    ];
    for (const rel of otherSrcFiles) {
      const content = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      assert.doesNotMatch(content, /from ['"]zod['"]/, `${rel} must import z via zod-jitless.ts`);
    }

    // Strict CSP in public/_headers must remain free of unsafe-eval
    const headersText = readFileSync(resolve(REPO_ROOT, 'public/_headers'), 'utf8');
    assert.ok(!headersText.includes('unsafe-eval') || !/'unsafe-eval'/.test(headersText), 'CSP must never allow unsafe-eval');
  });
});
