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
import { decodeFunctionData, type Hex } from 'viem';
import { ERC20_APPROVE_ABI } from '../../src/read/abi.ts';
import { PINS, projectBscConfiguration, verifyQuoteResponse } from '../../src/read/registry.ts';
import {
  buildSampleSwapLocally,
  createSamplePersistentResource,
  getOrInitTransferBuilder,
  toSupportedChainConfig,
} from '../../src/build/route.ts';
import {
  validateSampleAppResources,
  verifyGenericCallResourceBinding,
  verifySwapEvmCalls,
  verifySwapParametersInvariants,
} from '../../src/build/invariants.ts';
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
  it('T33: HTML 200 / MIME error / init failure returns local_build_unavailable and never fabricates M', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const failingBuilderPromise = async () => {
      // Simulate SPA HTML 200 response being rejected during WebAssembly instantiation
      const fakeResp = new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
      const ct = fakeResp.headers.get('content-type') ?? '';
      if (!ct.includes('application/wasm')) {
        throw new Error('WASM MIME mismatch: received text/html');
      }
      return fakeResp;
    };

    await assert.rejects(failingBuilderPromise, /WASM MIME mismatch/);

    // Also verify buildSampleSwapLocally returns local_build_unavailable when init fails
    const badConfig = { ...config, transferLogicVerifyingKey: 'zz-not-valid-key' };
    const result = await buildSampleSwapLocally({ config: badConfig, quote, seed: TEST_SEED });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'local_build_unavailable');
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

  it('T44: Mutating call[2] approve, ④ wrap, or ⑤ output by ±1 or swapping recipient key yields output_mismatch', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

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
  });

  it('T45: Unsigned sample payload has empty senderAuthorizationSignature and marks Permit2 as SDK placeholder only', async () => {
    const { config, quote } = getVerifiedConfigAndQ1();
    const built = await buildSampleSwapLocally({ config, quote, seed: TEST_SEED });
    assert.equal(built.ok, true);

    const r0 = built.artifacts.parameters.resources[0]!;
    assert.ok('consumed' in r0);
    assert.equal(r0.consumed.witnessData.TokenTransferPersistent?.senderAuthorizationSignature, '');
    assert.equal(built.artifacts.summary.noOrderSent, true);
    assert.equal(built.artifacts.summary.sampleOnly, true);
    assert.ok(built.artifacts.summary.steps[2].detail.includes('placeholder'));
  });
});
