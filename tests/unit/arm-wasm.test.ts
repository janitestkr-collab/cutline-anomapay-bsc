import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_TRANSFER_LOGIC_REF,
  NullifierKey,
  PayloadBuilder,
  PublicKey,
  Resource,
  SwapResolver,
  calculateGenericCallLabelRef,
  calculateGenericCallValueRef,
  createUserKeyring,
  deriveNonceFromNullifiers,
  getConsumedResources,
  getCreatedResources,
} from '@anomaorg/anoma-app-sdk';
import { fromBase64, fromHex, toBase64, toHex } from '@anomaorg/anoma-app-sdk/primitives';
import { decodeFunctionData, encodeFunctionData, type Hex } from 'viem';
import { ERC20_APPROVE_ABI } from '../../src/read/abi.ts';
import { PINS, projectBscConfiguration, verifyQuoteResponse } from '../../src/read/registry.ts';
import {
  assertValidWasmResponse,
  buildSampleSwapLocally,
  createSamplePersistentResource,
  getOrInitTransferBuilder,
  resetTransferBuilderForTests,
  toSupportedChainConfig,
} from '../../src/build/route.ts';
import {
  decodeStrictBase64,
  validateSampleAppResources,
  verifyGenericCallResourceBinding,
  verifySdkPlaceholderPermit2,
  verifySwapEvmCalls,
  verifySwapParametersInvariants,
} from '../../src/build/invariants.ts';
import { createInitialState, startNewGeneration } from '../../src/decision/state.ts';
import {
  Q1_BEBOP_AMOUNT,
  Q1_RECEIVED_SEC,
  installOfflineWasmOnlyFetch,
  makeSyntheticConfigAll,
  makeSyntheticQuoteResponse,
} from '../fixtures/synthetic.ts';

installOfflineWasmOnlyFetch();

const TEST_SEED = new Uint8Array(32).fill(7) as Uint8Array<ArrayBuffer>;
const OTHER_SEED = new Uint8Array(32).fill(9) as Uint8Array<ArrayBuffer>;

function getVerifiedConfigAndQ1() {
  const cfgRes = projectBscConfiguration(makeSyntheticConfigAll(), 'spyb');
  assert.equal(cfgRes.ok, true);
  const qRes = verifyQuoteResponse(makeSyntheticQuoteResponse({ includeFynd: true }), 'spyb', Q1_RECEIVED_SEC);
  assert.equal(qRes.ok, true);
  return { config: cfgRes.config, quote: qRes.quote };
}

describe('Real ARM WASM build & invariants (T33–T45)', () => {
  it('T33: HTML 200, application/octet-stream MIME, init failure cache (1 fetch), and single-retry flag preservation (P1-4)', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const savedFetch = globalThis.fetch;

    try {
      // 1. HTML 200 SPA fallback: rejected by real getOrInitTransferBuilder AND failure promise is cached (1 fetch total across warmup + build)
      resetTransferBuilderForTests();
      let htmlFetches = 0;
      globalThis.fetch = (async () => {
        htmlFetches++;
        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }) as typeof fetch;

      await assert.rejects(() => getOrInitTransferBuilder(config.transferLogicVerifyingKey), /WASM MIME mismatch/);
      const resHtml = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
      assert.equal(resHtml.ok, false);
      assert.equal(resHtml.code, 'local_build_unavailable');
      assert.equal(htmlFetches, 1, 'Failed WASM init promise must be cached so warmup + build never double-fetch');

      // 2. Real WASM bytes served with wrong MIME application/octet-stream: MUST be rejected before instantiate fallback!
      resetTransferBuilderForTests();
      let octetFetches = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        octetFetches++;
        const realResp = await savedFetch(input);
        const bytes = await realResp.arrayBuffer();
        return new Response(bytes, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }) as typeof fetch;

      const resOctet = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
      assert.equal(resOctet.ok, false);
      assert.equal(resOctet.code, 'local_build_unavailable');
      assert.equal(octetFetches, 1);

      // 3. Cross-origin WASM URL check in assertValidWasmResponse
      await assert.rejects(
        () =>
          assertValidWasmResponse(
            new Response(new Uint8Array([0, 97, 115, 109]), {
              status: 200,
              headers: { 'Content-Type': 'application/wasm' },
            }),
            'https://cdn.evil.example/assets/index_bg.wasm',
            'https://cutline.example',
          ),
        /same-origin/,
      );

      // 4. Single-retry flag preserved across startNewGeneration (P1-4)
      let st = startNewGeneration(createInitialState('spyb'), 'spyb');
      assert.equal(st.wasmRetryUsed, false);
      st = { ...st, wasmRetryUsed: true };
      const retryGen = startNewGeneration(st, 'spyb');
      assert.equal(retryGen.wasmRetryUsed, true);
    } finally {
      globalThis.fetch = savedFetch;
      resetTransferBuilderForTests();
    }

    // 5. Invalid verifying key also returns local_build_unavailable cleanly
    const badConfig = { ...config, transferLogicVerifyingKey: 'zz-not-valid-key' };
    const result = await buildSampleSwapLocally({ config: badConfig, quote, seed: TEST_SEED });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'local_build_unavailable');
    resetTransferBuilderForTests();
  });

  it('T34: Single sample persistent A resource covers fixed sellAmount without including companion mint pair', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
    const keyring = createUserKeyring(TEST_SEED);
    const sample = createSamplePersistentResource({
      builder,
      keyring,
      config,
      quantity: quote.sellAmount,
    });

    assert.equal(sample.isEphemeral, false);
    assert.equal(sample.quantity, PINS.fixedSellAmount);
    assert.equal(sample.chainId, 56);

    const built = await buildSampleSwapLocally({
      config,
      quote,
      seed: TEST_SEED,
      sampleResourcesOverride: [sample],
    });
    assert.equal(built.ok, true);
    assert.equal(built.artifacts.summary.outputM, Q1_BEBOP_AMOUNT);
  });

  it('T35: Pre-selection gate rejects wrong chain, wrong forwarder, ephemeral, legacy v1 logic, and duplicate inputs', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
    const keyring = createUserKeyring(TEST_SEED);
    const valid = createSamplePersistentResource({ builder, keyring, config, quantity: quote.sellAmount });

    assert.equal(validateSampleAppResources([{ ...valid, chainId: 1 }], config).ok, false);
    assert.equal(
      validateSampleAppResources(
        [{ ...valid, forwarder: '0x1111111111111111111111111111111111111111' }],
        config,
      ).ok,
      false,
    );
    assert.equal(validateSampleAppResources([{ ...valid, isEphemeral: true }], config).ok, false);
    assert.equal(
      validateSampleAppResources(
        [{ ...valid, logicRef: toBase64(fromHex(LEGACY_TRANSFER_LOGIC_REF)) }],
        config,
      ).ok,
      false,
    );
    assert.equal(validateSampleAppResources([valid, { ...valid }], config).ok, false);
  });

  it('T36: Synthetic input 1 atomic unit short stops with insufficient_sample_resources and never tops up', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
    const keyring = createUserKeyring(TEST_SEED);
    const shortSample = createSamplePersistentResource({
      builder,
      keyring,
      config,
      quantity: quote.sellAmount - 1n,
    });

    const result = await buildSampleSwapLocally({
      config,
      quote,
      seed: TEST_SEED,
      sampleResourcesOverride: [shortSample],
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'insufficient_sample_resources');
  });

  it('T37: Excess test input A=12, sell=10, synthetic fee=1 creates fee=1 and change=1 and is rejected by 5-resource production rule', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
    const keyring = createUserKeyring(TEST_SEED);
    const twelveUsdt = 12_000_000_000_000_000_000n;
    const oneUsdt = 1_000_000_000_000_000_000n;
    const sample12 = createSamplePersistentResource({ builder, keyring, config, quantity: twelveUsdt });

    // Resolver itself produces fee (1) + change (1) extra created outputs
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const resolver = new SwapResolver(builder, keyring, toSupportedChainConfig(config));
    const resolvedWithFee = resolver.resolve({
      senderResources: [sample12],
      tokenA: { ...config.tokenA, swapProviders: ['bebop'] },
      tokenB: { ...config.tokenB, swapProviders: ['bebop'] },
      swapAmount: quote.sellAmount,
      minBuyAmount: quote.minBuyAmount,
      calls: built.artifacts.calls,
      fee: oneUsdt,
    });
    const paramsWithFee = new PayloadBuilder(resolvedWithFee).build();
    const created = getCreatedResources(paramsWithFee);
    const aPersistentOutputs = created.filter(
      (c) =>
        !c.resource.isEphemeral &&
        c.witnessData.TokenTransferPersistent?.tokenContractAddress?.toLowerCase() === config.tokenA.address.toLowerCase(),
    );
    // Must contain fee output (1 USDT) + change output (1 USDT)
    assert.equal(aPersistentOutputs.length, 2);
    assert.deepEqual(
      aPersistentOutputs.map((x) => x.resource.quantity),
      [oneUsdt, oneUsdt],
    );

    // Production 5-resource invariant MUST reject this 7-resource payload
    const inv = verifySwapParametersInvariants({
      parameters: paramsWithFee,
      calls: built.artifacts.calls,
      config,
      quote,
      keyring,
    });
    assert.equal(inv.ok, false);
    assert.equal(inv.code, 'resource_count_mismatch');
  });

  it('T38: Decodes the 3 EvmCalls with ERC-20 ABI in exact order (A->R, R raw, B->P) with all value=0', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const calls = built.artifacts.calls;
    assert.equal(calls.length, 3);
    assert.equal(verifySwapEvmCalls(calls, config, quote).ok, true);

    const d0 = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: calls[0]!.data });
    assert.equal(d0.functionName, 'approve');
    assert.equal(d0.args[0].toLowerCase(), PINS.bebopRouterAddress.toLowerCase());
    assert.equal(d0.args[1], quote.sellAmount);

    assert.equal(calls[1]!.to.toLowerCase(), PINS.bebopRouterAddress.toLowerCase());
    assert.equal(calls[1]!.data.toLowerCase(), quote.txData.toLowerCase());

    const d2 = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: calls[2]!.data });
    assert.equal(d2.functionName, 'approve');
    assert.equal(d2.args[0].toLowerCase(), PINS.permit2Address.toLowerCase());
    assert.equal(d2.args[1], quote.minBuyAmount);
    assert.deepEqual(
      calls.map((c) => c.value),
      [0n, 0n, 0n],
    );
  });

  it('T39: 1-byte mutation in generic call keeps labelRef identical, changes valueRef, and fails binding check', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const calls = built.artifacts.calls;
    const origLabel = calculateGenericCallLabelRef(config.genericCallForwarderAddress).toBytes();
    const origValue = calculateGenericCallValueRef(calls).toBytes();

    const lastByte = parseInt(calls[1]!.data.slice(-2), 16) ^ 0x01;
    const mutatedData = `${calls[1]!.data.slice(0, -2)}${lastByte.toString(16).padStart(2, '0')}` as Hex;
    const mutatedCalls = [calls[0]!, { ...calls[1]!, data: mutatedData }, calls[2]!];

    const newLabel = calculateGenericCallLabelRef(config.genericCallForwarderAddress).toBytes();
    const newValue = calculateGenericCallValueRef(mutatedCalls).toBytes();

    assert.deepEqual(origLabel, newLabel);
    assert.notDeepEqual(origValue, newValue);

    const gcItem = built.artifacts.parameters.resources[2]!;
    assert.ok('consumed' in gcItem);
    const bindingCheck = verifyGenericCallResourceBinding(
      gcItem.consumed,
      mutatedCalls,
      config.genericCallForwarderAddress,
    );
    assert.equal(bindingCheck.ok, false);
    assert.equal(bindingCheck.code, 'generic_call_value_mismatch');
  });

  it('T40: Base64 witness call data restores exact original bytes in order; hex/base64 mixing fails', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const gcItem = built.artifacts.parameters.resources[2]!;
    assert.ok('consumed' in gcItem);
    const witnessCalls = gcItem.consumed.witnessData.GenericCallEphemeral!.calls;
    for (let i = 0; i < 3; i++) {
      const restored = toHex(fromBase64(witnessCalls[i]!.data)).toLowerCase();
      assert.equal(restored, built.artifacts.calls[i]!.data.toLowerCase());
    }

    // Mutate witness call[0].data to raw hex string instead of base64 -> must fail
    const badWitness = structuredClone(gcItem.consumed);
    badWitness.witnessData.GenericCallEphemeral!.calls[0]!.data = built.artifacts.calls[0]!.data;
    const check = verifyGenericCallResourceBinding(
      badWitness,
      built.artifacts.calls,
      config.genericCallForwarderAddress,
    );
    assert.equal(check.ok, false);
    assert.equal(check.code, 'generic_call_witness_base64');
  });

  it('T41: Real ARM WASM Q1 build produces exact 5-resource sequence (consumed, created, consumed, consumed, created), 3+2=5, 1 owned B', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const kinds = built.artifacts.parameters.resources.map((r) => ('consumed' in r ? 'consumed' : 'created'));
    assert.deepEqual(kinds, ['consumed', 'created', 'consumed', 'consumed', 'created']);
    assert.equal(built.artifacts.summary.consumedCount, 3);
    assert.equal(built.artifacts.summary.createdCount, 2);
    assert.equal(built.artifacts.summary.ownedPersistentBCount, 1);
    assert.equal(built.artifacts.summary.outputM, Q1_BEBOP_AMOUNT);
  });

  it('T42: Reordering consumed resources or created resources fails action order invariant', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    // Swap consumed [0] and [2]
    const swappedConsumed = [...built.artifacts.parameters.resources];
    [swappedConsumed[0], swappedConsumed[2]] = [swappedConsumed[2]!, swappedConsumed[0]!];
    const r1 = verifySwapParametersInvariants({
      parameters: { resources: swappedConsumed },
      calls: built.artifacts.calls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(r1.ok, false);

    // Swap created [1] and [4]
    const swappedCreated = [...built.artifacts.parameters.resources];
    [swappedCreated[1], swappedCreated[4]] = [swappedCreated[4]!, swappedCreated[1]!];
    const r2 = verifySwapParametersInvariants({
      parameters: { resources: swappedCreated },
      calls: built.artifacts.calls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(r2.ok, false);
  });

  it('T43: Using overall action index instead of created index for created nonce disagrees with official derivation', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const consumed = getConsumedResources(built.artifacts.parameters);
    const nullifiers = consumed.map((c) => Resource.decode(c.resource).nullifier(NullifierKey.fromBase64(c.nullifierKey)));
    const officialCreated1 = deriveNonceFromNullifiers(1, nullifiers).toBytes();
    const wrongOverallIndex4 = deriveNonceFromNullifiers(4, nullifiers).toBytes();
    assert.notDeepEqual(officialCreated1, wrongOverallIndex4);

    // Inject wrong overall-index nonce into created[1] (action index 4) and verify invariant rejects it
    const tampered = structuredClone(built.artifacts.parameters);
    const last = tampered.resources[4]!;
    assert.ok('created' in last);
    last.created.resource.nonce = toBase64(wrongOverallIndex4);

    const check = verifySwapParametersInvariants({
      parameters: tampered,
      calls: built.artifacts.calls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(check.ok, false);
    assert.equal(check.code, 'created_nonce_mismatch');
  });

  it('T44: Mutating call[2] approve, ④ wrap, ⑤ output, keys, refs, or Permit2 placeholder yields rejection (P1-1)', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    // 0. Mutate call[2] Permit2 approve amount by +1 -> output_mismatch
    const mutatedApproveBData = encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: 'approve',
      args: [PINS.permit2Address, quote.minBuyAmount + 1n],
    });
    const badCalls = [
      built.artifacts.calls[0]!,
      built.artifacts.calls[1]!,
      { ...built.artifacts.calls[2]!, data: mutatedApproveBData },
    ];
    const resCall2 = verifySwapParametersInvariants({
      parameters: built.artifacts.parameters,
      calls: badCalls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(resCall2.ok, false);
    assert.equal(resCall2.code, 'output_mismatch');

    // 1. Mutate ④ wrap quantity by -1
    const mut4 = structuredClone(built.artifacts.parameters);
    const r3 = mut4.resources[3]!;
    assert.ok('consumed' in r3);
    r3.consumed.resource.quantity = quote.minBuyAmount - 1n;
    const res4 = verifySwapParametersInvariants({
      parameters: mut4,
      calls: built.artifacts.calls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(res4.ok, false);
    assert.equal(res4.code, 'output_mismatch');

    // 2. Mutate ⑤ created quantity by +1
    const mut5 = structuredClone(built.artifacts.parameters);
    const r4 = mut5.resources[4]!;
    assert.ok('created' in r4);
    r4.created.resource.quantity = quote.minBuyAmount + 1n;
    const res5 = verifySwapParametersInvariants({
      parameters: mut5,
      calls: built.artifacts.calls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(res5.ok, false);
    assert.equal(res5.code, 'output_mismatch');

    // 3. Swap recipient encryption public key to another keyring
    const otherKeyring = createUserKeyring(OTHER_SEED);
    const mutKey = structuredClone(built.artifacts.parameters);
    const r4k = mutKey.resources[4]!;
    assert.ok('created' in r4k);
    r4k.created.witnessData.TokenTransferPersistent!.receiverEncryptionPublicKey = new PublicKey(
      otherKeyring.encryptionKeyPair.publicKey,
    ).toBase64();
    const resKey = verifySwapParametersInvariants({
      parameters: mutKey,
      calls: built.artifacts.calls,
      config,
      quote,
      keyring: built.artifacts.keyring,
    });
    assert.equal(resKey.ok, false);
    assert.equal(resKey.code, 'output_mismatch');

    // 4. P1-1 single-field mutations: ① remove senderAuthorizationVerifyingKey
    const mutNoSenderAuth = structuredClone(built.artifacts.parameters);
    const r0a = mutNoSenderAuth.resources[0]!;
    assert.ok('consumed' in r0a);
    delete (r0a.consumed.witnessData.TokenTransferPersistent as Record<string, unknown>)['senderAuthorizationVerifyingKey'];
    assert.equal(
      verifySwapParametersInvariants({
        parameters: mutNoSenderAuth,
        calls: built.artifacts.calls,
        config,
        quote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );

    // 5. P1-1 single-field mutations: ① remove senderEncryptionPublicKey
    const mutNoSenderEnc = structuredClone(built.artifacts.parameters);
    const r0e = mutNoSenderEnc.resources[0]!;
    assert.ok('consumed' in r0e);
    delete (r0e.consumed.witnessData.TokenTransferPersistent as Record<string, unknown>)['senderEncryptionPublicKey'];
    assert.equal(
      verifySwapParametersInvariants({
        parameters: mutNoSenderEnc,
        calls: built.artifacts.calls,
        config,
        quote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );

    // 6. P1-1 single-field mutations: ⑤ replace logicRef with ③'s genericCall logicRef
    const mutLogic = structuredClone(built.artifacts.parameters);
    const r2orig = mutLogic.resources[2]!;
    const r4l = mutLogic.resources[4]!;
    assert.ok('consumed' in r2orig && 'created' in r4l);
    r4l.created.resource.logicRef = r2orig.consumed.resource.logicRef;
    assert.equal(
      verifySwapParametersInvariants({
        parameters: mutLogic,
        calls: built.artifacts.calls,
        config,
        quote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );

    // 7. P1-1 single-field mutations: ⑤ replace labelRef with ②'s labelRef
    const mutLabel = structuredClone(built.artifacts.parameters);
    const r1orig = mutLabel.resources[1]!;
    const r4lb = mutLabel.resources[4]!;
    assert.ok('created' in r1orig && 'created' in r4lb);
    r4lb.created.resource.labelRef = r1orig.created.resource.labelRef;
    assert.equal(
      verifySwapParametersInvariants({
        parameters: mutLabel,
        calls: built.artifacts.calls,
        config,
        quote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );

    // 8. P1-1 single-field mutations: ⑤ replace valueRef with ②'s valueRef
    const mutVal = structuredClone(built.artifacts.parameters);
    const r1v = mutVal.resources[1]!;
    const r4v = mutVal.resources[4]!;
    assert.ok('created' in r1v && 'created' in r4v);
    r4v.created.resource.valueRef = r1v.created.resource.valueRef;
    assert.equal(
      verifySwapParametersInvariants({
        parameters: mutVal,
        calls: built.artifacts.calls,
        config,
        quote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );

    // 9. P1-1 single-field mutations: ④ set permit2Data.signature to ''
    const mutPermitEmpty = structuredClone(built.artifacts.parameters);
    const r3p = mutPermitEmpty.resources[3]!;
    assert.ok('consumed' in r3p);
    r3p.consumed.witnessData.TokenTransferEphemeralWrap!.permit2Data.signature = '';
    assert.equal(
      verifySwapParametersInvariants({
        parameters: mutPermitEmpty,
        calls: built.artifacts.calls,
        config,
        quote,
        keyring: built.artifacts.keyring,
      }).ok,
      false,
    );
  });

  it('T45: Unsigned sample payload has empty senderAuthorizationSignature and verified 65-byte SDK Permit2 ERC-1271 placeholder', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const r0 = built.artifacts.parameters.resources[0]!;
    const r3 = built.artifacts.parameters.resources[3]!;
    assert.ok('consumed' in r0 && 'consumed' in r3);
    assert.equal(r0.consumed.witnessData.TokenTransferPersistent?.senderAuthorizationSignature, '');

    const permit2 = r3.consumed.witnessData.TokenTransferEphemeralWrap?.permit2Data;
    assert.ok(permit2);
    assert.equal(verifySdkPlaceholderPermit2(permit2), true);
    const nonceBytes = decodeStrictBase64(permit2.nonce);
    const sigBytes = decodeStrictBase64(permit2.signature);
    assert.equal(nonceBytes?.byteLength, 32);
    assert.equal(sigBytes?.byteLength, 65);
    assert.equal(sigBytes![64], 27);
    assert.equal(sigBytes!.slice(0, 64).every((b) => b === 0), true);

    // Non-placeholder signature (non-zero byte in first 64 bytes) must be rejected
    const nonPlaceholderSig = new Uint8Array(65);
    nonPlaceholderSig[0] = 0xab;
    nonPlaceholderSig[64] = 27;
    assert.equal(
      verifySdkPlaceholderPermit2({ ...permit2, signature: toBase64(nonPlaceholderSig) }),
      false,
    );

    assert.equal(built.artifacts.summary.noOrderSent, true);
    assert.equal(built.artifacts.summary.sampleOnly, true);
    assert.ok(built.artifacts.summary.steps[2].detail.includes('placeholder'));
  });
});
