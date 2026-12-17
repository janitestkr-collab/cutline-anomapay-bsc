import {
  buildSwapCalls,
  createUserKeyring,
  PayloadBuilder,
  selectTransferResources,
  SwapResolver,
  TransferBuilder,
  type AppResource,
  type EvmCall,
  type Parameters,
  type ResolvedParameters,
  type SupportedChainConfig,
  type UserKeyring,
} from '@anomaorg/anoma-app-sdk';
import { fromHex } from '@anomaorg/anoma-app-sdk/primitives';
import { PINS, type ProjectedBscConfig, type VerifiedBebopQuote } from '../read/registry.ts';
import type { PublicBuildSummary, QuoteBuildBinding } from '../decision/state.ts';
import { validateSampleAppResources, verifySwapParametersInvariants } from './invariants.ts';

let builderPromise: Promise<TransferBuilder> | null = null;
let initializedKey: string | null = null;

/**
 * Strictly validate that a fetched WASM response is HTTP 200, non-redirected,
 * same-origin (in browser/worker contexts), and carries exact `application/wasm` MIME.
 * Prevents arm-bindings' instantiateStreaming fallback from accepting application/octet-stream or HTML 200 (P1-4).
 */
export async function assertValidWasmResponse(
  response: Response,
  requestUrl: string,
  expectedOrigin: string | null = null,
): Promise<Response> {
  if (expectedOrigin) {
    let parsed: URL;
    try {
      parsed = new URL(requestUrl, expectedOrigin);
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new Error('WASM URL invalid.');
    }
    if (parsed.origin !== expectedOrigin || !parsed.pathname.endsWith('.wasm')) {
      await response.body?.cancel().catch(() => {});
      throw new Error('WASM URL must be same-origin .wasm asset.');
    }
  } else if (!requestUrl.split('?')[0]!.endsWith('.wasm')) {
    await response.body?.cancel().catch(() => {});
    throw new Error('WASM URL must end with .wasm.');
  }

  if (
    response.type === 'opaqueredirect' ||
    response.status !== 200
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`WASM HTTP error: status=${response.status} type=${response.type}`);
  }

  const rawContentType = response.headers.get('content-type') ?? '';
  const mediaType = rawContentType.split(';')[0]!.trim().toLowerCase();
  if (mediaType !== 'application/wasm') {
    await response.body?.cancel().catch(() => {});
    throw new Error(`WASM MIME mismatch: expected application/wasm, got ${mediaType || 'missing'}`);
  }

  return response;
}

function getExpectedBrowserOrigin(): string | null {
  if (
    typeof self !== 'undefined' &&
    'location' in self &&
    self.location &&
    typeof self.location.origin === 'string' &&
    (self.location.origin.startsWith('http://') || self.location.origin.startsWith('https://'))
  ) {
    return self.location.origin;
  }
  return null;
}

async function initTransferBuilderWithStrictWasmCheck(
  transferLogicVerifyingKey: string,
): Promise<TransferBuilder> {
  const prevFetch = globalThis.fetch;
  const expectedOrigin = getExpectedBrowserOrigin();
  const guardedFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const isBrowserHttp = expectedOrigin !== null;
    const reqInit: RequestInit | undefined = isBrowserHttp
      ? { ...init, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer' }
      : init;
    const resp = await prevFetch.call(globalThis, input, reqInit);
    return await assertValidWasmResponse(resp, urlStr, expectedOrigin);
  };

  globalThis.fetch = guardedFetch;
  try {
    return await TransferBuilder.init(transferLogicVerifyingKey);
  } finally {
    if (globalThis.fetch === guardedFetch) {
      globalThis.fetch = prevFetch;
    }
  }
}

/**
 * Initialize TransferBuilder once per worker/runtime and reuse the Promise (§2.5 step 1, P1-4).
 * Failure promises stay cached within the worker so warmup + build_swap never duplicate WASM fetches;
 * an explicit single user retry terminates and spawns a fresh worker.
 * Never substitutes a JS mock if WASM init fails.
 */
export function getOrInitTransferBuilder(
  transferLogicVerifyingKey: string = PINS.transferLogicVerifyingKey,
): Promise<TransferBuilder> {
  if (builderPromise && initializedKey === transferLogicVerifyingKey) {
    return builderPromise;
  }
  initializedKey = transferLogicVerifyingKey;
  const p = initTransferBuilderWithStrictWasmCheck(transferLogicVerifyingKey);
  // Prevent unhandledRejection noise if warmup triggers init before build awaits it
  p.catch(() => {});
  builderPromise = p;
  return builderPromise;
}

export function resetTransferBuilderForTests(): void {
  builderPromise = null;
  initializedKey = null;
}

export function toSupportedChainConfig(config: ProjectedBscConfig): SupportedChainConfig {
  return {
    chainId: config.chainId,
    enabled: config.enabled,
    testnet: config.testnet,
    protocolAdapterAddress: config.protocolAdapterAddress,
    transferLogicVerifyingKey: config.transferLogicVerifyingKey,
    forwarderAddress: config.forwarderAddress,
    percentageFee: config.percentageFee,
    baseFee: config.baseFee,
    resourceFee: config.resourceFee,
    genericCallForwarderAddress: config.genericCallForwarderAddress,
    genericCallLogicVerifyingKey: config.genericCallLogicVerifyingKey,
    network: config.network,
    tokens: [
      { ...config.tokenA, swapProviders: [...config.tokenA.swapProviders] },
      { ...config.tokenB, swapProviders: [...config.tokenB.swapProviders] },
    ],
    feePublicKeys: {
      authorityPublicKey: fromHex(config.feePublicKeysHex.authorityPublicKey),
      discoveryPublicKey: fromHex(config.feePublicKeysHex.discoveryPublicKey),
      encryptionPublicKey: fromHex(config.feePublicKeysHex.encryptionPublicKey),
      nullifierKeyCommitment: fromHex(config.feePublicKeysHex.nullifierKeyCommitment),
    },
  };
}

/**
 * Create a single persistent sample AppResource from createMintResources (§2.5 steps 2-3).
 * Keeps ONLY createdResource.encode() — companion consumedResource and actionTree are discarded.
 */
export function createSamplePersistentResource(params: {
  readonly builder: TransferBuilder;
  readonly keyring: UserKeyring;
  readonly config: ProjectedBscConfig;
  readonly quantity: bigint;
}): AppResource {
  const { builder, keyring, config, quantity } = params;
  const mint = builder.client.createMintResources({
    userAddress: config.genericCallForwarderAddress,
    forwarderAddress: config.forwarderAddress,
    token: config.tokenA.address,
    quantity,
    keyring,
  });

  const encoded = mint.createdResource.encode();
  return {
    isEphemeral: encoded.isEphemeral,
    quantity: encoded.quantity,
    logicRef: encoded.logicRef,
    labelRef: encoded.labelRef,
    valueRef: encoded.valueRef,
    nonce: encoded.nonce,
    randSeed: encoded.randSeed,
    nkCommitment: encoded.nkCommitment,
    chainId: config.chainId,
    network: config.network,
    erc20TokenAddress: config.tokenA.address,
    forwarder: config.forwarderAddress,
  };
}

export interface LocalSwapBuildArtifacts {
  readonly calls: EvmCall[];
  readonly resolved: ResolvedParameters;
  readonly parameters: Parameters;
  readonly summary: PublicBuildSummary;
  readonly keyring: UserKeyring;
}

export type LocalSwapBuildResult =
  | { readonly ok: true; readonly artifacts: LocalSwapBuildArtifacts }
  | { readonly ok: false; readonly code: string; readonly detail: string };

/**
 * Full unsigned local ARM swap build (§2.5 steps 1–7).
 * Never calls withAuthorization, never exports keys/witness/payload outside the caller's scope.
 */
export async function buildSampleSwapLocally(params: {
  readonly config: ProjectedBscConfig;
  readonly quote: VerifiedBebopQuote;
  readonly binding?: QuoteBuildBinding;
  readonly seed?: Uint8Array<ArrayBuffer>;
  readonly sampleResourcesOverride?: readonly AppResource[];
  readonly builderOverride?: TransferBuilder;
  readonly feeOverride?: bigint;
}): Promise<LocalSwapBuildResult> {
  const { config, quote } = params;

  let builder: TransferBuilder;
  try {
    builder = params.builderOverride ?? (await getOrInitTransferBuilder(config.transferLogicVerifyingKey));
  } catch {
    return {
      ok: false,
      code: 'local_build_unavailable',
      detail: 'Local ARM WebAssembly initialization failed.',
    };
  }

  const keyring = params.seed ? createUserKeyring(params.seed) : createUserKeyring();
  const chainConfig = toSupportedChainConfig(config);

  const sampleResources =
    params.sampleResourcesOverride ??
    [
      createSamplePersistentResource({
        builder,
        keyring,
        config,
        quantity: quote.sellAmount,
      }),
    ];

  const resourceGate = validateSampleAppResources(sampleResources, config);
  if (!resourceGate.ok) {
    return resourceGate;
  }

  // Verify transfer resource selection covers fixed sellAmount + fee (not user target T!)
  const fee = params.feeOverride ?? 0n;
  try {
    const selected = selectTransferResources(resourceGate.value, quote.sellAmount + fee);
    const totalSelected = selected.reduce((acc, s) => acc + s.targetAmount, 0n);
    if (totalSelected !== quote.sellAmount + fee) {
      return { ok: false, code: 'insufficient_sample_resources', detail: 'Selected sample resources do not cover sell amount.' };
    }
  } catch {
    return { ok: false, code: 'insufficient_sample_resources', detail: 'Sample balance insufficient for fixed sell amount.' };
  }

  const calls = buildSwapCalls({
    tokenA: config.tokenA.address,
    tokenB: config.tokenB.address,
    sellAmount: quote.sellAmount,
    minBuyAmount: quote.minBuyAmount,
    txData: quote.txData,
    destinationAddress: PINS.bebopRouterAddress,
    txAmount: quote.txValue,
    approvalTarget: quote.approvalTarget,
  });

  const resolver = new SwapResolver(builder, keyring, chainConfig);
  const resolved = resolver.resolve({
    senderResources: resourceGate.value,
    tokenA: { ...config.tokenA, swapProviders: [...config.tokenA.swapProviders] },
    tokenB: { ...config.tokenB, swapProviders: [...config.tokenB.swapProviders] },
    swapAmount: quote.sellAmount,
    minBuyAmount: quote.minBuyAmount,
    calls,
    fee,
  });

  // Intentionally omit withAuthorization() — preview has zero signature or approval (§2.5 step 6, T45)
  const parameters = new PayloadBuilder(resolved).build();

  const inv = verifySwapParametersInvariants({
    parameters,
    calls,
    config,
    quote,
    keyring,
    ...(params.binding ? { binding: params.binding } : {}),
  });
  if (!inv.ok) {
    return inv;
  }

  return {
    ok: true,
    artifacts: {
      calls,
      resolved,
      parameters,
      summary: inv.value,
      keyring,
    },
  };
}
