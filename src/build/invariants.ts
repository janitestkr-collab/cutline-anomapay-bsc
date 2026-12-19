import {
  AuthorityVerifyingKey,
  calculateGenericCallLabelRef,
  calculateGenericCallValueRef,
  calculateLabelRef,
  calculateValueRefFromAuth,
  calculateValueRefFromUserAddress,
  deriveNonceFromNullifiers,
  getConsumedResources,
  getCreatedResources,
  getOwnedCreatedResources,
  NullifierKey,
  PublicKey,
  Resource,
  type AppResource,
  type ConsumedResource,
  type Digest,
  type EvmCall,
  type Parameters,
  type Permit2Data,
  type UserKeyring,
} from '@anomaorg/anoma-app-sdk';
import { fromBase64, fromHex, toBase64, toHex } from '@anomaorg/anoma-app-sdk/primitives';
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { ERC20_APPROVE_ABI } from '../read/abi.ts';
import {
  PINS,
  addressesMatch,
  type ProjectedBscConfig,
  type VerifiedProviderQuote,
} from '../read/registry.ts';
import {
  getCommonMonoMs,
  type PublicBuildSummary,
  type PublicCallSummary,
  type QuoteBuildBinding,
} from '../decision/state.ts';
import { formatUnitsExact } from '../decision/units.ts';

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function decodeStrictBase64(raw: string): Uint8Array | null {
  if (raw.startsWith('0x') || raw.startsWith('0X')) {
    return null;
  }
  if (!STRICT_BASE64_REGEX.test(raw)) {
    return null;
  }
  try {
    const bytes = fromBase64(raw);
    if (toBase64(bytes) !== raw) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

function bytesMatchBase64(raw: string, expected: Uint8Array): boolean {
  const decoded = decodeStrictBase64(raw);
  return decoded !== null && bytesEqual(decoded, expected);
}

function hasExactWitnessVariant(witnessData: Record<string, unknown>, expectedKey: string): boolean {
  const presentKeys = Object.keys(witnessData).filter((k) => witnessData[k] !== undefined);
  return presentKeys.length === 1 && presentKeys[0] === expectedKey;
}

/**
 * Verify that CU3's permit2Data matches the exact SDK ERC-1271 forwarder placeholder:
 * positive integer deadline (and remaining time > 0 when nowSec provided), strict 32-byte base64 nonce,
 * and 65-byte base64 dummy signature (64 zero bytes + trailing v=27). (T39)
 */
export function verifySdkPlaceholderPermit2(
  permit2: Permit2Data | undefined,
  options?: { readonly nowSec?: number },
): boolean {
  if (!permit2) return false;
  if (typeof permit2.deadline !== 'number' || !Number.isSafeInteger(permit2.deadline) || permit2.deadline <= 0) {
    return false;
  }
  if (options?.nowSec !== undefined) {
    if (permit2.deadline <= options.nowSec) {
      return false;
    }
  }
  if (typeof permit2.nonce !== 'string' || typeof permit2.signature !== 'string') {
    return false;
  }
  const nonceBytes = decodeStrictBase64(permit2.nonce);
  if (!nonceBytes || nonceBytes.byteLength !== 32) {
    return false;
  }
  const sigBytes = decodeStrictBase64(permit2.signature);
  if (!sigBytes || sigBytes.byteLength !== 65 || sigBytes[64] !== 27) {
    return false;
  }
  for (let i = 0; i < 64; i++) {
    if (sigBytes[i] !== 0) {
      return false;
    }
  }
  return true;
}

export type InvariantResult<T = true> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly detail: string };

/**
 * Strict pre-selection gate on AppResource[] (T32).
 * Verifies chainId, network, tokenA, forwarder F, non-ephemeral, positive quantity,
 * BSC v2 transfer logicRef, and uniqueness before resource selection.
 */
export function validateSampleAppResources(
  resources: readonly AppResource[],
  config: ProjectedBscConfig,
): InvariantResult<AppResource[]> {
  if (resources.length === 0) {
    return { ok: false, code: 'no_sample_resources', detail: 'Sample resource list is empty.' };
  }
  const expectedLogicRefB64 = toBase64(fromHex(`0x${config.transferLogicVerifyingKey}` as Hex));
  const seen = new Set<string>();

  for (const res of resources) {
    if (res.chainId !== config.chainId || res.network !== config.network) {
      return { ok: false, code: 'resource_chain_mismatch', detail: 'Resource chainId or network mismatch.' };
    }
    if (!addressesMatch(res.erc20TokenAddress, config.tokenA.address)) {
      return { ok: false, code: 'resource_token_mismatch', detail: 'Resource token address does not match token A.' };
    }
    if (!addressesMatch(res.forwarder, config.forwarderAddress)) {
      return { ok: false, code: 'resource_forwarder_mismatch', detail: 'Resource forwarder does not match pinned F.' };
    }
    if (res.isEphemeral) {
      return { ok: false, code: 'resource_ephemeral_rejected', detail: 'Ephemeral resource cannot be used as persistent balance.' };
    }
    if (res.quantity <= 0n) {
      return { ok: false, code: 'resource_nonpositive_quantity', detail: 'Resource quantity must be positive.' };
    }
    if (res.logicRef !== expectedLogicRefB64) {
      return { ok: false, code: 'resource_legacy_or_foreign_logic', detail: 'Resource logicRef is not BSC v2 transfer logic.' };
    }
    const fingerprint = `${res.logicRef}|${res.labelRef}|${res.valueRef}|${res.nonce}|${res.randSeed}|${res.nkCommitment}|${res.quantity.toString()}`;
    if (seen.has(fingerprint)) {
      return { ok: false, code: 'resource_duplicate_input', detail: 'Duplicate sample resource input detected.' };
    }
    seen.add(fingerprint);
  }

  return { ok: true, value: [...resources] };
}

export function getPinnedRouterForProvider(provider: 'bebop' | 'fynd'): `0x${string}` {
  return provider === 'bebop' ? PINS.bebopRouterAddress : PINS.fyndRouterAddress;
}

/**
 * Decode and verify the 3 EvmCall entries for CU2 across both Bebop and Fynd (§2.2, §3, T35–T37).
 */
export function verifySwapEvmCalls(
  calls: readonly EvmCall[],
  config: ProjectedBscConfig,
  quote: VerifiedProviderQuote,
): InvariantResult<{
  readonly approveSellAmount: bigint;
  readonly approveMinBuyAmount: bigint;
  readonly callsSummary: readonly [PublicCallSummary, PublicCallSummary, PublicCallSummary];
}> {
  if (calls.length !== 3) {
    return { ok: false, code: 'call_count_mismatch', detail: 'Expected exactly 3 swap EVM calls.' };
  }

  for (const call of calls) {
    if (call.value !== 0n) {
      return { ok: false, code: 'call_nonzero_value', detail: 'All swap generic calls must carry 0 native value.' };
    }
  }

  const expectedRouter = getPinnedRouterForProvider(quote.provider);
  if (
    !addressesMatch(quote.approvalTarget, expectedRouter) ||
    !addressesMatch(quote.txTo, expectedRouter)
  ) {
    return { ok: false, code: 'router_pin_mismatch', detail: 'Quote router or approvalTarget does not match provider pin.' };
  }

  const [approveA, routerCall, approveB] = calls as [EvmCall, EvmCall, EvmCall];

  // Call 0: tokenA.approve(expectedRouter, sellAmount) (T35)
  if (!addressesMatch(approveA.to, config.tokenA.address)) {
    return { ok: false, code: 'call0_target_mismatch', detail: 'First call must target token A.' };
  }
  let decodedA: ReturnType<typeof decodeFunctionData<typeof ERC20_APPROVE_ABI>>;
  try {
    decodedA = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approveA.data });
  } catch {
    return { ok: false, code: 'call0_decode_failed', detail: 'First call is not ERC-20 approve.' };
  }
  const [spenderA, amountA] = decodedA.args;
  if (!addressesMatch(spenderA, expectedRouter) || amountA !== quote.sellAmount) {
    return { ok: false, code: 'call0_args_mismatch', detail: 'Token A approve spender or sellAmount mismatch.' };
  }

  // Call 1: routerCall to expectedRouter with exact preserved bytes & value 0 (T36)
  if (!addressesMatch(routerCall.to, expectedRouter)) {
    return { ok: false, code: 'call1_target_mismatch', detail: 'Second call must target pinned provider router.' };
  }
  if (routerCall.data.toLowerCase() !== quote.txData.toLowerCase()) {
    return { ok: false, code: 'call1_data_mismatch', detail: 'Router call calldata differs from verified quote.' };
  }

  // Call 2: tokenB.approve(Permit2, minBuyAmount) (T37)
  if (!addressesMatch(approveB.to, config.tokenB.address)) {
    return { ok: false, code: 'call2_target_mismatch', detail: 'Third call must target token B.' };
  }
  let decodedB: ReturnType<typeof decodeFunctionData<typeof ERC20_APPROVE_ABI>>;
  try {
    decodedB = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approveB.data });
  } catch {
    return { ok: false, code: 'call2_decode_failed', detail: 'Third call is not ERC-20 approve.' };
  }
  const [spenderB, amountB] = decodedB.args;
  if (!addressesMatch(spenderB, PINS.permit2Address) || amountB !== quote.minBuyAmount) {
    return { ok: false, code: 'output_mismatch', detail: 'Token B Permit2 approve amount or spender mismatch.' };
  }

  const providerName = quote.provider === 'bebop' ? 'Bebop' : 'Fynd';
  const routerVerificationNote =
    quote.provider === 'bebop' && quote.hooksCount !== undefined
      ? `${quote.verificationScope} (${quote.hooksCount} hook${quote.hooksCount === 1 ? '' : 's'}, unverified)`
      : quote.verificationScope;
  const callsSummary: readonly [PublicCallSummary, PublicCallSummary, PublicCallSummary] = [
    {
      index: 0,
      label: `USDT approve \u2192 ${providerName} router`,
      target: config.tokenA.address,
      selector: approveA.data.slice(0, 10).toLowerCase() as Hex,
      amountAtomic: amountA,
      verificationNote: 'ERC-20 approve decoded and matched to sell amount and pinned router.',
    },
    {
      index: 1,
      label: `${providerName} router call`,
      target: expectedRouter,
      selector: quote.selector,
      verificationNote: routerVerificationNote,
    },
    {
      index: 2,
      label: `${config.tokenB.symbol} approve \u2192 Permit2`,
      target: config.tokenB.address,
      selector: approveB.data.slice(0, 10).toLowerCase() as Hex,
      amountAtomic: amountB,
      verificationNote: 'ERC-20 approve decoded and matched to Permit2 and quote minBuyAmount.',
    },
  ];

  return {
    ok: true,
    value: {
      approveSellAmount: amountA,
      approveMinBuyAmount: amountB,
      callsSummary,
    },
  };
}

/**
 * Verify CU2 GenericCallEphemeral digest bindings (labelRef, valueRef) and base64 call witness fidelity (T38).
 */
export function verifyGenericCallResourceBinding(
  genericConsumed: ConsumedResource,
  expectedCalls: readonly EvmCall[],
  forwarderAddress: Address,
): InvariantResult<{ readonly callDigestHex: Hex }> {
  const { resource, witnessData } = genericConsumed;
  if (!resource.isEphemeral || resource.quantity !== 0n) {
    return { ok: false, code: 'generic_call_shape_invalid', detail: 'Generic call resource must be ephemeral with quantity 0.' };
  }

  const actualLabelBytes = decodeStrictBase64(resource.labelRef);
  const actualValueBytes = decodeStrictBase64(resource.valueRef);
  if (!actualLabelBytes || !actualValueBytes) {
    return { ok: false, code: 'generic_call_ref_encoding', detail: 'Generic call labelRef or valueRef is not valid base64.' };
  }

  const expectedLabelDigest = calculateGenericCallLabelRef(forwarderAddress);
  const expectedValueDigest = calculateGenericCallValueRef([...expectedCalls]);
  if (!bytesEqual(actualLabelBytes, expectedLabelDigest.toBytes())) {
    return { ok: false, code: 'generic_call_label_mismatch', detail: 'Generic call labelRef does not bind forwarder G.' };
  }
  if (!bytesEqual(actualValueBytes, expectedValueDigest.toBytes())) {
    return { ok: false, code: 'generic_call_value_mismatch', detail: 'Generic call valueRef does not bind exact EVM calls.' };
  }

  const gcWitness = witnessData.GenericCallEphemeral;
  if (!gcWitness || !addressesMatch(gcWitness.forwarderAddress, forwarderAddress)) {
    return { ok: false, code: 'generic_call_witness_forwarder', detail: 'Generic call witness forwarder mismatch.' };
  }
  if (gcWitness.calls.length !== expectedCalls.length) {
    return { ok: false, code: 'generic_call_witness_count', detail: 'Generic call witness length mismatch.' };
  }

  for (let i = 0; i < expectedCalls.length; i++) {
    const wCall = gcWitness.calls[i]!;
    const eCall = expectedCalls[i]!;
    if (!addressesMatch(wCall.to, eCall.to) || wCall.value !== eCall.value || wCall.value !== 0n) {
      return { ok: false, code: 'generic_call_witness_target', detail: `Generic call witness[${i}] to/value mismatch.` };
    }
    const decodedBytes = decodeStrictBase64(wCall.data);
    if (!decodedBytes) {
      return { ok: false, code: 'generic_call_witness_base64', detail: `Generic call witness[${i}] data is not strict base64.` };
    }
    const hexRestored = toHex(new Uint8Array(decodedBytes)).toLowerCase();
    if (hexRestored !== eCall.data.toLowerCase()) {
      return { ok: false, code: 'generic_call_witness_bytes', detail: `Generic call witness[${i}] decoded bytes differ from original call.` };
    }
  }

  return {
    ok: true,
    value: {
      callDigestHex: `0x${expectedValueDigest.toHex().toLowerCase()}` as Hex,
    },
  };
}

/**
 * Full 15+ invariant verification on an unsigned ARM swap build (§2.2, §3, T34–T42).
 * Enforces: output === CU3 consumed === CU3 created === Permit2 approval === quote.minBuyAmount.
 */
export function verifySwapParametersInvariants(params: {
  readonly parameters: Parameters;
  readonly calls: readonly EvmCall[];
  readonly config: ProjectedBscConfig;
  readonly quote: VerifiedProviderQuote;
  readonly keyring: UserKeyring;
  readonly binding?: QuoteBuildBinding;
  readonly nowWallMs?: number;
  readonly nowMonoMs?: number;
}): InvariantResult<PublicBuildSummary> {
  const { parameters, calls, config, quote, keyring } = params;
  const builtWallMs = params.nowWallMs ?? Date.now();
  const builtMonoMs = params.nowMonoMs ?? getCommonMonoMs();
  const nowSec = Math.floor(builtWallMs / 1000);

  const callsCheck = verifySwapEvmCalls(calls, config, quote);
  if (!callsCheck.ok) {
    return callsCheck;
  }

  // Exact single-action 5-resource sequence: consumed, created, consumed, consumed, created (T34)
  const items = parameters.resources;
  if (items.length !== 5) {
    return { ok: false, code: 'resource_count_mismatch', detail: `Expected 5 action resources, got ${items.length}.` };
  }

  const r0 = items[0]!;
  const r1 = items[1]!;
  const r2 = items[2]!;
  const r3 = items[3]!;
  const r4 = items[4]!;

  if (
    !('consumed' in r0) ||
    !('created' in r1) ||
    !('consumed' in r2) ||
    !('consumed' in r3) ||
    !('created' in r4)
  ) {
    return { ok: false, code: 'action_order_mismatch', detail: 'Action resource order must be consumed, created, consumed, consumed, created.' };
  }

  const consumed = getConsumedResources(parameters);
  const created = getCreatedResources(parameters);
  if (consumed.length !== 3 || created.length !== 2) {
    return { ok: false, code: 'partition_count_mismatch', detail: 'Expected 3 consumed and 2 created resources.' };
  }

  // Independently derive expected cryptographic references for all 5 resources
  const transferLogicBytes = fromHex(`0x${config.transferLogicVerifyingKey}` as Hex);
  const genericCallLogicBytes = fromHex(`0x${config.genericCallLogicVerifyingKey}` as Hex);
  const labelRefABytes = calculateLabelRef(config.forwarderAddress, config.tokenA.address).toBytes();
  const labelRefBBytes = calculateLabelRef(config.forwarderAddress, config.tokenB.address).toBytes();
  const valueRefAuthBytes = calculateValueRefFromAuth(
    new AuthorityVerifyingKey(keyring.authorityKeyPair.publicKey),
    toHex(keyring.encryptionKeyPair.publicKey),
  ).toBytes();
  const valueRefForwarderGBytes = calculateValueRefFromUserAddress(config.genericCallForwarderAddress).toBytes();

  const ownerAuthKeyB64 = new PublicKey(keyring.authorityKeyPair.publicKey).toBase64();
  const ownerEncKeyB64 = new PublicKey(keyring.encryptionKeyPair.publicKey).toBase64();
  const ownerDiscKeyB64 = new PublicKey(keyring.discoveryKeyPair.publicKey).toBase64();
  const ownerNk = new NullifierKey(keyring.nullifierKeyPair.nk);
  const ownerNkB64 = ownerNk.toBase64();
  const ownerNkcB64 = ownerNk.commit().toBase64();
  const zeroNk = NullifierKey.zero();
  const zeroNkB64 = zeroNk.toBase64();
  const zeroNkcB64 = zeroNk.commit().toBase64();

  // CU1 ①: A persistent consumed (unsigned sample: senderAuthorizationSignature === '', T40)
  const cu1Consumed = r0.consumed;
  const cu1ConsumedWitness = cu1Consumed.witnessData.TokenTransferPersistent;
  if (
    !hasExactWitnessVariant(cu1Consumed.witnessData as Record<string, unknown>, 'TokenTransferPersistent') ||
    !cu1ConsumedWitness ||
    cu1Consumed.resource.isEphemeral ||
    cu1Consumed.resource.quantity !== quote.sellAmount ||
    !bytesMatchBase64(cu1Consumed.resource.logicRef, transferLogicBytes) ||
    !bytesMatchBase64(cu1Consumed.resource.labelRef, labelRefABytes) ||
    !bytesMatchBase64(cu1Consumed.resource.valueRef, valueRefAuthBytes) ||
    cu1Consumed.nullifierKey !== ownerNkB64 ||
    cu1Consumed.resource.nkCommitment !== ownerNkcB64
  ) {
    return { ok: false, code: 'cu1_consumed_invalid', detail: 'CU1 persistent A consumed resource or cryptographic ref mismatch.' };
  }
  if (cu1ConsumedWitness.senderAuthorizationSignature !== '') {
    return { ok: false, code: 'unexpected_authorization_signature', detail: 'Sample preview must never carry an authorization signature.' };
  }
  if (
    cu1ConsumedWitness.senderAuthorizationVerifyingKey !== ownerAuthKeyB64 ||
    cu1ConsumedWitness.senderEncryptionPublicKey !== ownerEncKeyB64
  ) {
    return { ok: false, code: 'cu1_sender_keys_invalid', detail: 'CU1 consumed sender public keys do not match sample keyring.' };
  }

  // CU1 ②: A ephemeral unwrap created -> receiverWalletAddress = G
  const cu1Created = r1.created;
  const cu1CreatedWitness = cu1Created.witnessData.TokenTransferEphemeralUnwrap;
  if (
    !hasExactWitnessVariant(cu1Created.witnessData as Record<string, unknown>, 'TokenTransferEphemeralUnwrap') ||
    !cu1CreatedWitness ||
    !cu1Created.resource.isEphemeral ||
    cu1Created.resource.quantity !== quote.sellAmount ||
    !bytesMatchBase64(cu1Created.resource.logicRef, transferLogicBytes) ||
    !bytesMatchBase64(cu1Created.resource.labelRef, labelRefABytes) ||
    !bytesMatchBase64(cu1Created.resource.valueRef, valueRefForwarderGBytes) ||
    cu1Created.resource.nkCommitment !== ownerNkcB64 ||
    !addressesMatch(cu1CreatedWitness.tokenContractAddress, config.tokenA.address) ||
    !addressesMatch(cu1CreatedWitness.receiverWalletAddress, config.genericCallForwarderAddress)
  ) {
    return { ok: false, code: 'cu1_created_invalid', detail: 'CU1 ephemeral unwrap A resource or cryptographic ref mismatch.' };
  }

  // CU2 ③: GenericCallEphemeral consumed (quantity 0, genericCall logicRef, labelRef = hash(G), valueRef = hash(calls), T38)
  const cu2Consumed = r2.consumed;
  if (
    !hasExactWitnessVariant(cu2Consumed.witnessData as Record<string, unknown>, 'GenericCallEphemeral') ||
    !bytesMatchBase64(cu2Consumed.resource.logicRef, genericCallLogicBytes) ||
    cu2Consumed.nullifierKey !== zeroNkB64 ||
    cu2Consumed.resource.nkCommitment !== zeroNkcB64
  ) {
    return { ok: false, code: 'generic_call_logic_or_nk_invalid', detail: 'CU2 generic call logicRef or zero nullifier key mismatch.' };
  }
  const gcCheck = verifyGenericCallResourceBinding(cu2Consumed, calls, config.genericCallForwarderAddress);
  if (!gcCheck.ok) {
    return gcCheck;
  }

  // Verify independent SDK callDigest matches network.worker binding digest (T44)
  const computedCallDigest = gcCheck.value.callDigestHex;
  if (params.binding && params.binding.callDigest.toLowerCase() !== computedCallDigest.toLowerCase()) {
    return { ok: false, code: 'binding_call_digest_mismatch', detail: 'Independent ARM callDigest disagrees with bound digest.' };
  }

  // CU3 ④: B ephemeral wrap consumed (senderWalletAddress = G, verified SDK ERC-1271 placeholder permit2Data, T39)
  const cu3Consumed = r3.consumed;
  const cu3ConsumedWitness = cu3Consumed.witnessData.TokenTransferEphemeralWrap;
  if (
    !hasExactWitnessVariant(cu3Consumed.witnessData as Record<string, unknown>, 'TokenTransferEphemeralWrap') ||
    !cu3ConsumedWitness ||
    !cu3Consumed.resource.isEphemeral ||
    !bytesMatchBase64(cu3Consumed.resource.logicRef, transferLogicBytes) ||
    !bytesMatchBase64(cu3Consumed.resource.labelRef, labelRefBBytes) ||
    !bytesMatchBase64(cu3Consumed.resource.valueRef, valueRefForwarderGBytes) ||
    cu3Consumed.nullifierKey !== ownerNkB64 ||
    cu3Consumed.resource.nkCommitment !== ownerNkcB64 ||
    !addressesMatch(cu3ConsumedWitness.senderWalletAddress, config.genericCallForwarderAddress) ||
    !addressesMatch(cu3ConsumedWitness.tokenContractAddress, config.tokenB.address) ||
    !verifySdkPlaceholderPermit2(cu3ConsumedWitness.permit2Data, { nowSec })
  ) {
    return { ok: false, code: 'cu3_consumed_invalid', detail: 'CU3 ephemeral wrap B resource, refs, or placeholder Permit2 invalid.' };
  }
  if (cu3Consumed.resource.quantity !== quote.minBuyAmount) {
    return { ok: false, code: 'output_mismatch', detail: 'CU3 wrap consumed quantity disagrees with quote minBuyAmount.' };
  }

  const permit2DeadlineSec = cu3ConsumedWitness.permit2Data!.deadline;

  // CU3 ⑤: B persistent created, owned by temporary keyring keys, verified refs (T41)
  const cu3Created = r4.created;
  const cu3CreatedWitness = cu3Created.witnessData.TokenTransferPersistent;
  if (
    !hasExactWitnessVariant(cu3Created.witnessData as Record<string, unknown>, 'TokenTransferPersistent') ||
    !cu3CreatedWitness ||
    cu3Created.resource.isEphemeral ||
    !bytesMatchBase64(cu3Created.resource.logicRef, transferLogicBytes) ||
    !bytesMatchBase64(cu3Created.resource.labelRef, labelRefBBytes) ||
    !bytesMatchBase64(cu3Created.resource.valueRef, valueRefAuthBytes) ||
    cu3Created.resource.nkCommitment !== ownerNkcB64 ||
    !cu3CreatedWitness.tokenContractAddress ||
    !addressesMatch(cu3CreatedWitness.tokenContractAddress, config.tokenB.address) ||
    cu3CreatedWitness.receiverEncryptionPublicKey !== ownerEncKeyB64 ||
    cu3CreatedWitness.receiverDiscoveryPublicKey !== ownerDiscKeyB64 ||
    cu3CreatedWitness.receiverAuthorizationVerifyingKey !== ownerAuthKeyB64
  ) {
    return { ok: false, code: 'output_mismatch', detail: 'CU3 persistent B output token, cryptographic refs, or owner keys mismatch.' };
  }

  // Owned created filter check (T41)
  const ownedCreated = getOwnedCreatedResources(created, keyring.encryptionKeyPair.publicKey);
  if (ownedCreated.length !== 1 || ownedCreated[0] !== cu3Created) {
    return { ok: false, code: 'output_mismatch', detail: 'Expected exactly one owned persistent B output resource.' };
  }

  const outputM = cu3Created.resource.quantity;
  // Core 5-way equality: output = CU3 consumed = CU3 created = Permit2 approval = minBuyAmount
  if (
    outputM !== quote.minBuyAmount ||
    outputM !== callsCheck.value.approveMinBuyAmount ||
    outputM !== cu3Consumed.resource.quantity
  ) {
    return { ok: false, code: 'output_mismatch', detail: 'Output mismatch between quote, Permit2 approval, wrap, and shielded output.' };
  }

  // Token conservation check (A sum and B sum independently)
  if (
    cu1Consumed.resource.quantity !== cu1Created.resource.quantity ||
    cu3Consumed.resource.quantity !== cu3Created.resource.quantity
  ) {
    return { ok: false, code: 'conservation_mismatch', detail: 'Token A or B consumed/created sums do not balance.' };
  }

  // Nonce derivation check for every created resource using created index 0, 1 (T42)
  let consumedNullifiers: Digest[];
  try {
    consumedNullifiers = consumed.map((c) => {
      const res = Resource.decode(c.resource);
      const nk = NullifierKey.fromBase64(c.nullifierKey);
      return res.nullifier(nk);
    });
  } catch {
    return { ok: false, code: 'nullifier_derivation_failed', detail: 'Failed to recompute consumed nullifiers.' };
  }

  for (let createdIdx = 0; createdIdx < created.length; createdIdx++) {
    const expectedNonce = deriveNonceFromNullifiers(createdIdx, consumedNullifiers);
    const actualNonceBytes = decodeStrictBase64(created[createdIdx]!.resource.nonce);
    if (!actualNonceBytes || !bytesEqual(actualNonceBytes, expectedNonce.toBytes())) {
      return { ok: false, code: 'created_nonce_mismatch', detail: `Created resource[${createdIdx}] nonce does not match official derivation.` };
    }
  }

  const sellFormatted = formatUnitsExact(quote.sellAmount);
  const outFormatted = formatUnitsExact(outputM, config.tokenB.decimals);
  const buySymbol = config.tokenB.symbol;
  const providerName = quote.provider === 'bebop' ? 'Bebop' : 'Fynd';

  const binding: QuoteBuildBinding = params.binding ?? {
    generation: 1,
    chainId: config.chainId,
    asset: quote.asset,
    provider: quote.provider,
    sellAmount: quote.sellAmount,
    buyAmount: quote.buyAmount,
    minBuyAmount: quote.minBuyAmount,
    expirySec: quote.expirySec,
    router: quote.txTo,
    selector: quote.selector,
    callDigest: computedCallDigest,
    bindingToken: 'local-direct-binding-token',
  };

  return {
    ok: true,
    value: {
      provider: quote.provider,
      asset: quote.asset,
      outputM,
      permit2DeadlineSec,
      builtWallMs,
      builtMonoMs,
      consumedCount: consumed.length,
      createdCount: created.length,
      ownedPersistentBCount: ownedCreated.length,
      callCount: calls.length,
      checksPassed: true,
      binding,
      feesExcluded: true,
      sampleOnly: true,
      noOrderSent: true,
      callsSummary: callsCheck.value.callsSummary,
      steps: [
        {
          id: 'CU1',
          title: 'Unwrap',
          detail: `${sellFormatted} USDT leaves the sample note to the generic-call forwarder (unsigned preview).`,
        },
        {
          id: 'CU2',
          title: 'Public trade',
          detail: `3 bound calls: USDT approve \u2192 ${providerName} (${quote.selector}) \u2192 ${buySymbol} Permit2 approve (${outFormatted} ${buySymbol}, value 0).`,
        },
        {
          id: 'CU3',
          title: 'Wrap',
          detail: `${outFormatted} ${buySymbol} re-wraps into 1 owned persistent shielded note (SDK ERC-1271 placeholder, unsigned).`,
        },
      ],
    },
  };
}
