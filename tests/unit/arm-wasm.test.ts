import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_TRANSFER_LOGIC_REF,
  PayloadBuilder,
  PublicKey,
  SwapResolver,
  createUserKeyring,
  getConsumedResources,
  getCreatedResources,
} from '@anomaorg/anoma-app-sdk';
import { toBase64 } from '@anomaorg/anoma-app-sdk/primitives';
import { encodeFunctionData, type Hex } from 'viem';
import { ERC20_APPROVE_ABI } from '../../src/read/abi.ts';
import {
  PINS,
  computeSwapCallsDigest,
  projectBscConfiguration,
  verifyQuoteBatchResponse,
} from '../../src/read/registry.ts';
import {
  assertValidWasmResponse,
  buildSampleSwapLocally,
  createSamplePersistentResource,
  getOrInitTransferBuilder,
  resetTransferBuilderForTests,
  toSdkTokenRegistry,
  toSupportedChainConfig,
} from '../../src/build/route.ts';
import {
  validateSampleAppResources,
  verifyGenericCallResourceBinding,
  verifySdkPlaceholderPermit2,
  verifySwapEvmCalls,
  verifySwapParametersInvariants,
} from '../../src/build/invariants.ts';
import { validateArmPortPayload } from '../../src/build/arm.worker.ts';
import {
  applyBuildBatchResult,
  applyCompareReadReady,
  createInitialState,
  deriveCompareView,
  startRefreshGeneration,
} from '../../src/decision/state.ts';
import {
  REF_BEBOP_AMOUNT,
  REF_FYND_BUY,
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

const TEST_SEED_A = new Uint8Array(32).fill(7) as Uint8Array<ArrayBuffer>;
const TEST_SEED_B = new Uint8Array(32).fill(9) as Uint8Array<ArrayBuffer>;

function getVerifiedDualConfigAndQuotes() {
  const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'SPYB');
  assert.equal(cfgRes.ok, true);
  const batch = verifyQuoteBatchResponse(
    makeSyntheticQuoteResponse({ asset: 'SPYB', preset: 250, includeFynd: true, includeBebop: true }),
    cfgRes.config,
    250,
    REF_RECEIVED_SEC,
  );
  assert.equal(batch.ok, true);
  assert.equal(batch.providers.fynd.status, 'verified');
  assert.equal(batch.providers.bebop.status, 'verified');
  return {
    config: cfgRes.config,
    fyndQuote: batch.providers.fynd.quote,
    bebopQuote: batch.providers.bebop.quote,
  };
}

describe('Real ARM WASM Build, Invariants & Port Isolation (T29–T44)', () => {
  it('T29: SDK token conversion omits optional swapProviders without casting Fynd to Bebop while preserving API providers', () => {
    const { config } = getVerifiedDualConfigAndQuotes();
    const sdkA = toSdkTokenRegistry(config.tokenA);
    const sdkB = toSdkTokenRegistry(config.tokenB);
    assert.equal('swapProviders' in sdkA, false);
    assert.equal('swapProviders' in sdkB, false);

    const chainCfg = toSupportedChainConfig(config);
    for (const tok of chainCfg.tokens) {
      assert.equal('swapProviders' in tok, false);
    }
    assert.deepEqual(config.supportedProviders, ['fynd', 'bebop']);
    assert.ok(config.tokenBMeta.observedProviders.includes('fynd'));
  });

  it('T30: Cross-origin URL, redirect, HTML 200, or wrong WASM MIME fails init without mock fallback', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const savedFetch = globalThis.fetch;

    try {
      // Cross-origin check
      await assert.rejects(
        () =>
          assertValidWasmResponse(
            new Response(new Uint8Array([0, 97, 115, 109]), {
              status: 200,
              headers: { 'Content-Type': 'application/wasm' },
            }),
            'https://evil.example/assets/index_bg.wasm',
            'https://cutline.example',
          ),
        /same-origin/,
      );

      // Redirect 302
      await assert.rejects(
        () =>
          assertValidWasmResponse(
            new Response(null, { status: 302, headers: { Location: '/other.wasm' } }),
            'https://cutline.example/assets/index_bg.wasm',
            'https://cutline.example',
          ),
        /WASM HTTP error/,
      );

      // HTML 200 fallback
      resetTransferBuilderForTests();
      globalThis.fetch = (async () =>
        new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } })) as typeof fetch;
      const htmlBuild = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
      assert.equal(htmlBuild.ok, false);
      assert.equal(htmlBuild.code, 'local_build_unavailable');

      // application/octet-stream MIME rejected
      resetTransferBuilderForTests();
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const real = await savedFetch(input);
        return new Response(await real.arrayBuffer(), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }) as typeof fetch;
      const octetBuild = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
      assert.equal(octetBuild.ok, false);
      assert.equal(octetBuild.code, 'local_build_unavailable');
    } finally {
      globalThis.fetch = savedFetch;
      resetTransferBuilderForTests();
    }
  });

  it('T31: Concurrent warmup + build initializes WASM once per generation; failure is cached until fresh retry', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const savedFetch = globalThis.fetch;

    try {
      resetTransferBuilderForTests();
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls++;
        return new Response('bad', { status: 500, headers: { 'Content-Type': 'application/wasm' } });
      }) as typeof fetch;

      const p1 = getOrInitTransferBuilder(config.transferLogicVerifyingKey);
      const p2 = getOrInitTransferBuilder(config.transferLogicVerifyingKey);
      assert.equal(p1, p2);
      await assert.rejects(() => p1);
      const bFail = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
      assert.equal(bFail.ok, false);
      assert.equal(fetchCalls, 1, 'Concurrent warmup + build must not double-fetch failed WASM');

      // Fresh worker retry (reset + restore valid WASM fetch) succeeds once
      resetTransferBuilderForTests();
      globalThis.fetch = savedFetch;
      const bOk = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
      assert.equal(bOk.ok, true);
    } finally {
      globalThis.fetch = savedFetch;
      resetTransferBuilderForTests();
    }
  });

  it('T32: Bad chain/network, legacy logicRef, duplicate, or ephemeral sample resource is rejected pre-selection', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
    const keyring = createUserKeyring(TEST_SEED_A);
    const good = createSamplePersistentResource({ builder, keyring, config, quantity: fyndQuote.sellAmount });

    assert.equal(validateSampleAppResources([{ ...good, chainId: 1 }], config).ok, false);
    assert.equal(validateSampleAppResources([{ ...good, logicRef: LEGACY_TRANSFER_LOGIC_REF }], config).ok, false);
    assert.equal(validateSampleAppResources([{ ...good, isEphemeral: true }], config).ok, false);
    assert.equal(validateSampleAppResources([good, { ...good }], config).ok, false);
  });

  it('T33: Insufficient sell balance or positive fee shortage blocks output creation', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
    const keyring = createUserKeyring(TEST_SEED_A);
    const shortRes = createSamplePersistentResource({
      builder,
      keyring,
      config,
      quantity: fyndQuote.sellAmount - 1n,
    });

    const r1 = await buildSampleSwapLocally({
      config,
      quote: fyndQuote,
      seed: TEST_SEED_A,
      sampleResourcesOverride: [shortRes],
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'insufficient_sample_resources');

    const exactRes = createSamplePersistentResource({
      builder,
      keyring,
      config,
      quantity: fyndQuote.sellAmount,
    });
    const r2 = await buildSampleSwapLocally({
      config,
      quote: fyndQuote,
      seed: TEST_SEED_A,
      sampleResourcesOverride: [exactRes],
      feeOverride: 1n,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'insufficient_sample_resources');
  });

  it('T34: Real SDK + WASM builds both Fynd and Bebop into 3 calls & 5 resources (consumed, created, consumed, consumed, created) with matching callDigest', async () => {
    const { config, fyndQuote, bebopQuote } = getVerifiedDualConfigAndQuotes();

    for (const [quote, seed] of [
      [fyndQuote, TEST_SEED_A],
      [bebopQuote, TEST_SEED_B],
    ] as const) {
      const expectedDigest = await computeSwapCallsDigest(config, quote);
      const built = await buildSampleSwapLocally({
        config,
        quote,
        seed,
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
          callDigest: expectedDigest,
          bindingToken: `tok-${quote.provider}-0123456789abcdef`,
        },
      });
      assert.equal(built.ok, true, built.ok ? '' : `${quote.provider}: ${built.code} ${built.detail}`);
      assert.equal(built.artifacts.calls.length, 3);
      const res = built.artifacts.parameters.resources;
      assert.equal(res.length, 5);
      assert.ok('consumed' in res[0]!);
      assert.ok('created' in res[1]!);
      assert.ok('consumed' in res[2]!);
      assert.ok('consumed' in res[3]!);
      assert.ok('created' in res[4]!);
      assert.equal(built.artifacts.summary.outputM, quote.minBuyAmount);
      assert.equal(built.artifacts.summary.binding.callDigest, expectedDigest);
      if (quote.provider === 'fynd') {
        assert.equal(built.artifacts.summary.outputM, REF_FYND_MIN);
      } else {
        assert.equal(built.artifacts.summary.outputM, REF_BEBOP_AMOUNT);
      }
    }
  });

  it('T35: Mutating first approve spender or sellAmount fails call verification', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    const badSpenderCalls = [...built.artifacts.calls];
    badSpenderCalls[0] = {
      ...badSpenderCalls[0]!,
      data: encodeFunctionData({
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [PINS.bebopRouterAddress, fyndQuote.sellAmount], // wrong spender for Fynd!
      }),
    };
    assert.equal(verifySwapEvmCalls(badSpenderCalls, config, fyndQuote).ok, false);

    const badSellCalls = [...built.artifacts.calls];
    badSellCalls[0] = {
      ...badSellCalls[0]!,
      data: encodeFunctionData({
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [PINS.fyndRouterAddress, fyndQuote.sellAmount + 1n],
      }),
    };
    assert.equal(verifySwapEvmCalls(badSellCalls, config, fyndQuote).ok, false);
  });

  it('T36: Mutating 1 byte or native value of middle router call fails preservation check', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    const origData = built.artifacts.calls[1]!.data;
    const flipped = (`${origData.slice(0, -2)}ff`) as Hex;
    const badByteCalls = [built.artifacts.calls[0]!, { ...built.artifacts.calls[1]!, data: flipped }, built.artifacts.calls[2]!];
    assert.equal(verifySwapEvmCalls(badByteCalls, config, fyndQuote).ok, false);

    const badValCalls = [built.artifacts.calls[0]!, { ...built.artifacts.calls[1]!, value: 1n }, built.artifacts.calls[2]!];
    assert.equal(verifySwapEvmCalls(badValCalls, config, fyndQuote).ok, false);
  });

  it('T37: Using Fynd buyAmount instead of minBuyAmount or replacing Permit2 in call[2] fails output_mismatch', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    const buyInsteadOfMin = [
      built.artifacts.calls[0]!,
      built.artifacts.calls[1]!,
      {
        ...built.artifacts.calls[2]!,
        data: encodeFunctionData({
          abi: ERC20_APPROVE_ABI,
          functionName: 'approve',
          args: [PINS.permit2Address, REF_FYND_BUY], // buy != min!
        }),
      },
    ];
    const r1 = verifySwapEvmCalls(buyInsteadOfMin, config, fyndQuote);
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'output_mismatch');

    const badPermit2 = [
      built.artifacts.calls[0]!,
      built.artifacts.calls[1]!,
      {
        ...built.artifacts.calls[2]!,
        data: encodeFunctionData({
          abi: ERC20_APPROVE_ABI,
          functionName: 'approve',
          args: [PINS.fyndRouterAddress, REF_FYND_MIN],
        }),
      },
    ];
    assert.equal(verifySwapEvmCalls(badPermit2, config, fyndQuote).ok, false);
  });

  it('T38: Mutating generic call labelRef, valueRef, or witness fails binding verification', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    const gcConsumed = getConsumedResources(built.artifacts.parameters)[1]!;
    const badLabel = {
      ...gcConsumed,
      resource: { ...gcConsumed.resource, labelRef: toBase64(new Uint8Array(32).fill(1)) },
    };
    assert.equal(verifyGenericCallResourceBinding(badLabel, built.artifacts.calls, config.genericCallForwarderAddress).ok, false);

    const badValue = {
      ...gcConsumed,
      resource: { ...gcConsumed.resource, valueRef: toBase64(new Uint8Array(32).fill(2)) },
    };
    assert.equal(verifyGenericCallResourceBinding(badValue, built.artifacts.calls, config.genericCallForwarderAddress).ok, false);

    const badWitness = {
      ...gcConsumed,
      witnessData: {
        GenericCallEphemeral: {
          ...gcConsumed.witnessData.GenericCallEphemeral!,
          forwarderAddress: PINS.forwarderAddress,
        },
      },
    };
    assert.equal(verifyGenericCallResourceBinding(badWitness, built.artifacts.calls, config.genericCallForwarderAddress).ok, false);
  });

  it('T39: Mutated Permit2 placeholder signature, nonce length, or expired deadline is rejected', () => {
    const validNonce = toBase64(new Uint8Array(32).fill(3));
    const sigBytes = new Uint8Array(65);
    sigBytes[64] = 27;
    const validSig = toBase64(sigBytes);

    assert.equal(verifySdkPlaceholderPermit2({ deadline: 2_000_000_000, nonce: validNonce, signature: validSig }, { nowSec: 1_999_999_900 }), true);

    // Expired deadline
    assert.equal(verifySdkPlaceholderPermit2({ deadline: 1_999_999_900, nonce: validNonce, signature: validSig }, { nowSec: 1_999_999_900 }), false);

    // Wrong nonce length (16 bytes)
    assert.equal(verifySdkPlaceholderPermit2({ deadline: 2_000_000_000, nonce: toBase64(new Uint8Array(16)), signature: validSig }), false);

    // Non-zero byte in first 64 bytes of dummy signature
    const badSig1 = new Uint8Array(65);
    badSig1[0] = 1;
    badSig1[64] = 27;
    assert.equal(verifySdkPlaceholderPermit2({ deadline: 2_000_000_000, nonce: validNonce, signature: toBase64(badSig1) }), false);

    // Trailing byte !== 27
    const badSig2 = new Uint8Array(65);
    badSig2[64] = 28;
    assert.equal(verifySdkPlaceholderPermit2({ deadline: 2_000_000_000, nonce: validNonce, signature: toBase64(badSig2) }), false);
  });

  it('T40: Non-empty senderAuthorizationSignature refuses unsigned summary publication', async () => {
    const { config, bebopQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: bebopQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    // Re-build WITH authorization signature -> invariants must reject as non-unsigned!
    const signedParams = new PayloadBuilder(built.artifacts.resolved)
      .withAuthorization(built.artifacts.keyring.authorityKeyPair.privateKey)
      .build();

    const inv = verifySwapParametersInvariants({
      parameters: signedParams,
      calls: built.artifacts.calls,
      config,
      quote: bebopQuote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(inv.ok, false);
    assert.equal(inv.code, 'unexpected_authorization_signature');
  });

  it('T41: Mutating CU3 consumed/created quantity or receiver owner key fails conservation/ownership checks', async () => {
    const { config, bebopQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: bebopQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    const otherKeyring = createUserKeyring(TEST_SEED_B);
    const otherEncB64 = new PublicKey(otherKeyring.encryptionKeyPair.publicKey).toBase64();

    // Mutate CU3 consumed quantity
    const p1 = structuredClone(built.artifacts.parameters);
    const r3 = p1.resources[3]!;
    assert.ok('consumed' in r3);
    r3.consumed.resource.quantity = bebopQuote.minBuyAmount - 1n;
    assert.equal(
      verifySwapParametersInvariants({
        parameters: p1,
        calls: built.artifacts.calls,
        config,
        quote: bebopQuote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );

    // Mutate CU3 created receiver owner key
    const p2 = structuredClone(built.artifacts.parameters);
    const r4 = p2.resources[4]!;
    assert.ok('created' in r4);
    r4.created.witnessData.TokenTransferPersistent!.receiverEncryptionPublicKey = otherEncB64;
    assert.equal(
      verifySwapParametersInvariants({
        parameters: p2,
        calls: built.artifacts.calls,
        config,
        quote: bebopQuote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );
  });

  it('T42: Swapping created resource nonces is detected by official two-index nonce recomputation', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: fyndQuote, seed: TEST_SEED_A });
    assert.equal(built.ok, true);

    const mutated = structuredClone(built.artifacts.parameters);
    const created = getCreatedResources(mutated);
    const tmpNonce = created[0]!.resource.nonce;
    created[0]!.resource.nonce = created[1]!.resource.nonce;
    created[1]!.resource.nonce = tmpNonce;

    const inv = verifySwapParametersInvariants({
      parameters: mutated,
      calls: built.artifacts.calls,
      config,
      quote: fyndQuote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(inv.ok, false);
    assert.equal(inv.code, 'created_nonce_mismatch');
  });

  it('T43: ARM port strict schema rejects extra nested fields, duplicate providers, and generation mismatch', async () => {
    const { config, fyndQuote } = getVerifiedDualConfigAndQuotes();
    const callDigest = await computeSwapCallsDigest(config, fyndQuote);

    const validPayload = {
      type: 'build_swap_batch',
      generation: 3,
      config,
      items: [
        {
          bindingToken: 'valid-token-0123456789abcdef',
          callDigest,
          quote: fyndQuote,
        },
      ],
    };
    assert.equal(validateArmPortPayload(validPayload, 3).ok, true);

    // Wrong generation
    assert.equal(validateArmPortPayload(validPayload, 4).ok, false);

    // Extra nested field inside config
    const extraInConfig = {
      ...validPayload,
      config: { ...config, injectedField: 'leak' },
    };
    assert.equal(validateArmPortPayload(extraInConfig, 3).ok, false);

    // Extra nested field inside quote
    const extraInQuote = {
      ...validPayload,
      items: [
        {
          ...validPayload.items[0]!,
          quote: { ...fyndQuote, targetT: '999' },
        },
      ],
    };
    assert.equal(validateArmPortPayload(extraInQuote, 3).ok, false);

    // Duplicate provider in batch
    const dupProvider = {
      ...validPayload,
      items: [validPayload.items[0]!, { ...validPayload.items[0]!, bindingToken: 'second-token-0123456789abcdef' }],
    };
    assert.equal(validateArmPortPayload(dupProvider, 3).ok, false);
  });

  it('T44: Reversed read/build arrival joins cleanly on full binding match, while swapped provider/digest/token blocks display', () => {
    const wallMs = REF_RECEIVED_SEC * 1000;
    const monoMs = 100_000;

    let st = startRefreshGeneration(createInitialState(), wallMs);
    const bsc = makeSyntheticPublicBsc({ observedWallMs: wallMs, observedMonoMs: monoMs });
    const fyndQ = makeSyntheticPublicQuote('fynd', { receivedWallMs: wallMs, receivedMonoMs: monoMs });
    const bebopQ = makeSyntheticPublicQuote('bebop', { receivedWallMs: wallMs, receivedMonoMs: monoMs });
    const fyndB = makeSyntheticPublicBuild(fyndQ, { builtWallMs: wallMs, builtMonoMs: monoMs });
    const bebopB = makeSyntheticPublicBuild(bebopQ, { builtWallMs: wallMs, builtMonoMs: monoMs });

    // Build arrives BEFORE read_ready (reversed order!)
    st = applyBuildBatchResult(
      st,
      { generation: st.generation, results: { fynd: { ok: true, summary: fyndB }, bebop: { ok: true, summary: bebopB } } },
      wallMs,
      monoMs,
    );
    assert.equal(st.phase, 'loading', 'Must not display before read_ready also arrives');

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
    assert.equal(st.phase, 'ready');
    assert.equal(deriveCompareView(st, wallMs, monoMs).mode, 'dual');

    // Swapping bindingToken or callDigest prevents join
    let badSt = startRefreshGeneration(createInitialState(), wallMs);
    const badDigestBuild = makeSyntheticPublicBuild(fyndQ, {
      binding: { ...fyndQ.binding, callDigest: `0x${'ff'.repeat(32)}` as Hex },
    });
    const badTokenBuild = makeSyntheticPublicBuild(bebopQ, {
      binding: { ...bebopQ.binding, bindingToken: 'wrong-token-0123456789abcdef' },
    });
    badSt = applyCompareReadReady(
      badSt,
      {
        generation: badSt.generation,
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
    badSt = applyBuildBatchResult(
      badSt,
      {
        generation: badSt.generation,
        results: {
          fynd: { ok: true, summary: badDigestBuild },
          bebop: { ok: true, summary: badTokenBuild },
        },
      },
      wallMs,
      monoMs,
    );
    assert.equal(badSt.phase, 'local_preview_unavailable');
    assert.equal(deriveCompareView(badSt, wallMs, monoMs).mode, 'inactive');
  });

  it('T67: Bebop Call 2 verificationNote includes unverified hook count and CU2 labels use typographic arrow', async () => {
    const { config, bebopQuote } = getVerifiedDualConfigAndQuotes();
    const built = await buildSampleSwapLocally({ config, quote: bebopQuote, seed: TEST_SEED_B });
    assert.equal(built.ok, true);
    const calls = built.artifacts.summary.callsSummary;
    assert.match(calls[0].label, /USDT approve → Bebop router/);
    assert.match(calls[1].verificationNote, /\(1 hook, unverified\)/);
    assert.match(calls[2].label, /SPYB approve → Permit2/);
    assert.match(built.artifacts.summary.steps[1].detail, /→/);
  });
});
