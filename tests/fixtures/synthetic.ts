/**
 * Synthetic offline fixtures for Cutline v2 acceptance tests T01–T59 (§6).
 * Contains ZERO live quote IDs, ZERO live signatures, ZERO executable router bytes, and ZERO private keys.
 * All router calldata is synthesized cleanly from the pinned BebopRouter.swap ABI or Fynd selector allowlist.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createUserKeyring } from '@anomaorg/anoma-app-sdk';
import { toHex } from '@anomaorg/anoma-app-sdk/primitives';
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  type Hex,
} from 'viem';
import {
  BEBOP_ROUTER_SWAP_ABI,
  FYND_OBSERVED_SELECTORS,
  PROTOCOL_ADAPTER_EVENT_ABI,
  PROTOCOL_ADAPTER_READ_ABI,
  type FyndObservedSelector,
} from '../../src/read/abi.ts';
import {
  ASSET_SPECS,
  PINS,
  presetToSellAmount,
  type AssetId,
  type PresetUsdt,
  type ProviderId,
} from '../../src/read/registry.ts';
import type {
  PublicBscSummary,
  PublicBuildSummary,
  PublicProviderQuoteSummary,
  QuoteBuildBinding,
} from '../../src/decision/state.ts';

// Observed 2026-12-19 06:15:30 UTC SPYB 250 USDT reference atomic units (§1)
export const REF_RECEIVED_SEC = 1_797_660_930; // 2026-12-19 06:15:30 UTC
export const REF_BEBOP_EXPIRY_SEC = REF_RECEIVED_SEC + 60;
export const REF_FYND_EXPIRY_SEC = REF_RECEIVED_SEC + 300;
export const REF_FYND_BUY = 341_159_288_627_365_290n;
export const REF_FYND_MIN = 337_747_695_741_091_638n;
export const REF_BEBOP_AMOUNT = 340_662_072_212_189_581n;
// Expected deltas switching Fynd -> Bebop:
// Δwrap  = 340662072212189581 - 337747695741091638 = +2914376471097943
// Δquote = 340662072212189581 - 341159288627365290 = -497216415175709
export const REF_EXPECTED_DELTA_WRAP = 2_914_376_471_097_943n;
export const REF_EXPECTED_DELTA_QUOTE = -497_216_415_175_709n;

export const EXAMPLE_NULLIFIER =
  '0xf0d42933a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456e0' as Hex;
export const EXAMPLE_COMMITMENT =
  '0x9343a2c1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456787a' as Hex;
export const EXAMPLE_TX_ID =
  '0xc349f5457ce80f183d634a8ff0d1bc6eb46569f41309e420c98cecc2aea31155' as Hex;
export const EXAMPLE_BLOCK_HASH =
  '0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858' as Hex;
export const EXAMPLE_BLOCK_TS = 1_797_656_914;

// Derive valid synthetic secp256k1 compressed points & 32-byte commitment from a fixed test seed
const SYNTHETIC_FEE_RING = createUserKeyring(new Uint8Array(32).fill(42) as Uint8Array<ArrayBuffer>);
export const SYNTHETIC_FEE_PK_33 = toHex(SYNTHETIC_FEE_RING.authorityKeyPair.publicKey).slice(2);
export const SYNTHETIC_FEE_DISC_33 = toHex(SYNTHETIC_FEE_RING.discoveryKeyPair.publicKey).slice(2);
export const SYNTHETIC_FEE_ENC_33 = toHex(SYNTHETIC_FEE_RING.encryptionKeyPair.publicKey).slice(2);
export const SYNTHETIC_FEE_NKC_32 = toHex(SYNTHETIC_FEE_RING.nullifierKeyPair.cnk).slice(2);

export function makeSyntheticConfigAll(options?: {
  readonly overrides?: Partial<Record<string, unknown>>;
  readonly aaplbProviders?: readonly string[];
  readonly spybProviders?: readonly string[];
  readonly usdtProviders?: readonly string[];
}) {
  const bscRow: Record<string, unknown> = {
    chain: 'bsc',
    chainId: 56,
    caip2ChainId: 'eip155:56',
    enabled: true,
    testnet: false,
    protocolAdapterAddress: PINS.protocolAdapterAddress,
    forwarderAddress: PINS.forwarderAddress,
    genericCallForwarderAddress: PINS.genericCallForwarderAddress,
    transferLogicVerifyingKey: PINS.transferLogicVerifyingKey,
    genericCallLogicVerifyingKey: PINS.genericCallLogicVerifyingKey,
    feeAuthorityPk: SYNTHETIC_FEE_PK_33,
    feeDiscoveryPk: SYNTHETIC_FEE_DISC_33,
    feeEncryptionPk: SYNTHETIC_FEE_ENC_33,
    feeNullifierKeyCommitment: SYNTHETIC_FEE_NKC_32,
    settings: {
      maxResources: 50,
      percentageFee: 0,
    },
    tokens: [
      {
        symbol: 'USDT',
        name: 'Tether USD',
        decimals: 18,
        address: PINS.usdtAddress,
        feeEnabled: true,
        swapProviders: [...(options?.usdtProviders ?? ['fynd', 'bebop'])],
        kind: 'token',
      },
      {
        symbol: 'SPYB',
        name: 'Backed SPYB',
        decimals: 18,
        address: PINS.spybAddress,
        feeEnabled: false,
        swapProviders: [...(options?.spybProviders ?? ['fynd', 'bebop'])],
        kind: 'bstock',
      },
      {
        symbol: 'WBNB',
        name: 'Wrapped BNB',
        decimals: 18,
        address: PINS.wbnbAddress,
        feeEnabled: true,
        swapProviders: ['bebop', 'fynd'],
        kind: 'token',
      },
      {
        symbol: 'NVDAB',
        name: 'Backed NVDAB',
        decimals: 18,
        address: PINS.nvdabAddress,
        feeEnabled: false,
        swapProviders: ['bebop', 'fynd'],
        kind: 'bstock',
      },
      {
        symbol: 'AAPLB',
        name: 'Backed AAPLB',
        decimals: 18,
        address: PINS.aaplbAddress,
        feeEnabled: false,
        swapProviders: [...(options?.aaplbProviders ?? ['fynd'])],
        kind: 'bstock',
      },
    ],
    ...(options?.overrides ?? {}),
  };

  return {
    configurations: [
      {
        chain: 'base',
        chainId: 8453,
        caip2ChainId: 'eip155:8453',
        enabled: true,
        testnet: false,
        protocolAdapterAddress: '0x0000000000000000000000000000000000000001',
        forwarderAddress: '0x0000000000000000000000000000000000000002',
        genericCallForwarderAddress: '0x0000000000000000000000000000000000000003',
        transferLogicVerifyingKey: 'aa'.repeat(32),
        genericCallLogicVerifyingKey: 'bb'.repeat(32),
        feeAuthorityPk: SYNTHETIC_FEE_PK_33,
        feeDiscoveryPk: SYNTHETIC_FEE_DISC_33,
        feeEncryptionPk: SYNTHETIC_FEE_ENC_33,
        feeNullifierKeyCommitment: SYNTHETIC_FEE_NKC_32,
        tokens: [],
      },
      bscRow,
    ],
  };
}

export function encodeSyntheticBebopSwapData(params: {
  exactAmount?: bigint;
  fromAmount?: bigint;
  toAmount: bigint;
  limitAmount?: bigint;
  fromToken?: `0x${string}`;
  toToken: `0x${string}`;
  pmmFromToken?: `0x${string}`;
  pmmToToken?: `0x${string}`;
  tokensOwner?: `0x${string}`;
  receiver?: `0x${string}`;
  expirySec: number;
  unsignedFlags?: bigint;
  hooksCount?: number;
}): Hex {
  const fromToken = params.fromToken ?? PINS.usdtAddress;
  const pmmFromToken = params.pmmFromToken ?? fromToken;
  const pmmToToken = params.pmmToToken ?? params.toToken;
  const tokensOwner = params.tokensOwner ?? PINS.genericCallForwarderAddress;
  const receiver = params.receiver ?? PINS.genericCallForwarderAddress;
  const exactAmount = params.exactAmount ?? presetToSellAmount(250);
  const fromAmount = params.fromAmount ?? exactAmount;
  const info = (BigInt(params.expirySec) << 64n) | 1n;
  const hooksLen = params.hooksCount ?? 1;
  const hooks = Array.from({ length: hooksLen }, () => ({
    targetContract: PINS.bebopRouterAddress,
    data: '0x00' as Hex,
    hookSignature: '0x00' as Hex,
    flags: 0n,
  }));

  return encodeFunctionData({
    abi: BEBOP_ROUTER_SWAP_ABI,
    functionName: 'swap',
    args: [
      exactAmount,
      {
        fromAmount,
        toAmount: params.toAmount,
        limitAmount: params.limitAmount ?? 0n,
        fromToken,
        toToken: params.toToken,
        pmmFromToken,
        pmmToToken,
        tokensOwner,
        receiver,
        originAddress: PINS.genericCallForwarderAddress,
        oracle: '0x0000000000000000000000000000000000000000',
        checker: '0x0000000000000000000000000000000000000000',
        info,
        routerNonce: 1n,
        unsignedFlags: params.unsignedFlags ?? 0n,
      },
      '0x',
      '0x00000000000000000000000000000000',
      '0x0000000000000000',
      hooks,
    ],
  });
}

export function makeSyntheticFyndCalldata(selector: FyndObservedSelector = FYND_OBSERVED_SELECTORS[0]): Hex {
  return `${selector}${'00'.repeat(64)}` as Hex;
}

export function makeSyntheticQuoteResponse(options?: {
  asset?: AssetId;
  preset?: PresetUsdt;
  network?: string;
  includeBebop?: boolean;
  includeFynd?: boolean;
  bebopBuy?: bigint;
  bebopMin?: bigint;
  bebopExpirySec?: number;
  bebopQuoteId?: string;
  bebopApprovalTarget?: string;
  bebopTxTo?: string;
  bebopTxValue?: string;
  bebopTxData?: Hex;
  bebopHooksCount?: number;
  fyndBuy?: bigint;
  fyndMin?: bigint;
  fyndExpirySec?: number;
  fyndQuoteId?: string;
  fyndApprovalTarget?: string;
  fyndTxTo?: string;
  fyndTxValue?: string;
  fyndTxData?: Hex;
  fyndSelector?: FyndObservedSelector;
  sellAmountOverride?: string;
  extraQuotes?: unknown[];
}) {
  const asset = options?.asset ?? 'SPYB';
  const preset = options?.preset ?? 250;
  const buyToken = ASSET_SPECS[asset]!.address;
  const sellAmount = presetToSellAmount(preset);
  const sellAmountStr = options?.sellAmountOverride ?? sellAmount.toString();

  const quotes: unknown[] = [];

  if (options?.includeFynd ?? true) {
    const fBuy = options?.fyndBuy ?? REF_FYND_BUY;
    const fMin = options?.fyndMin ?? REF_FYND_MIN;
    const fExpiry = options?.fyndExpirySec ?? REF_FYND_EXPIRY_SEC;
    quotes.push({
      provider: 'fynd',
      quoteId: options?.fyndQuoteId ?? `synthetic-fynd-${asset}-${preset}`,
      expiry: fExpiry,
      sellToken: PINS.usdtAddress,
      buyToken,
      sellAmount: sellAmountStr,
      buyAmount: fBuy.toString(),
      minBuyAmount: fMin.toString(),
      approvalTarget: options?.fyndApprovalTarget ?? PINS.fyndRouterAddress,
      tx: {
        to: options?.fyndTxTo ?? PINS.fyndRouterAddress,
        value: options?.fyndTxValue ?? '0x0',
        data: options?.fyndTxData ?? makeSyntheticFyndCalldata(options?.fyndSelector ?? '0x0c1a0ee7'),
      },
    });
  }

  if (options?.includeBebop ?? true) {
    const bBuy = options?.bebopBuy ?? REF_BEBOP_AMOUNT;
    const bMin = options?.bebopMin ?? bBuy;
    const bExpiry = options?.bebopExpirySec ?? REF_BEBOP_EXPIRY_SEC;
    const bData =
      options?.bebopTxData ??
      encodeSyntheticBebopSwapData({
        exactAmount: sellAmount,
        fromAmount: sellAmount,
        toAmount: bBuy,
        toToken: buyToken,
        expirySec: bExpiry,
        hooksCount: options?.bebopHooksCount ?? 1,
      });
    quotes.push({
      provider: 'bebop',
      quoteId: options?.bebopQuoteId ?? `synthetic-bebop-${asset}-${preset}`,
      expiry: bExpiry,
      sellToken: PINS.usdtAddress,
      buyToken,
      sellAmount: sellAmountStr,
      buyAmount: bBuy.toString(),
      minBuyAmount: bMin.toString(),
      approvalTarget: options?.bebopApprovalTarget ?? PINS.bebopRouterAddress,
      tx: {
        to: options?.bebopTxTo ?? PINS.bebopRouterAddress,
        value: options?.bebopTxValue ?? '0x0',
        data: bData,
        gas: '300000',
      },
    });
  }

  if (options?.extraQuotes) {
    quotes.push(...options.extraQuotes);
  }

  return {
    network: options?.network ?? 'bsc',
    quotes,
  };
}

export function makeSyntheticBscPinnedBatch(options?: {
  blockNumberHex?: Hex;
  blockHashStart?: Hex;
  blockTimestampSec?: number;
  commitmentCount?: bigint;
  root?: Hex;
  paused?: boolean;
  riscZeroVerifierPaused?: boolean;
  commitmentTreeDepth?: number | null;
  paCode?: Hex;
  reverseOrder?: boolean;
  duplicateId?: boolean;
}) {
  const blockNumberHex = options?.blockNumberHex ?? ('0x85b48f0' as Hex);
  const hashStart = options?.blockHashStart ?? EXAMPLE_BLOCK_HASH;
  const tsHex = `0x${(options?.blockTimestampSec ?? REF_RECEIVED_SEC - 1).toString(16)}`;

  const countHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'commitmentCount',
    result: options?.commitmentCount ?? 11_453n,
  });
  const rootHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'latestCommitmentTreeRoot',
    result:
      options?.root ??
      ('0xd681db67eaab4ffc6c0ed271335e74be9cfbc18ea69fdab4229cd94731ae1689' as Hex),
  });
  const pausedHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'paused',
    result: options?.paused ?? false,
  });
  const riscZeroPausedHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'riscZeroVerifierPaused',
    result: options?.riscZeroVerifierPaused ?? false,
  });
  const depthItem =
    options?.commitmentTreeDepth === null
      ? { jsonrpc: '2.0', id: 18, result: '0x' }
      : {
          jsonrpc: '2.0',
          id: 18,
          result: encodeFunctionResult({
            abi: PROTOCOL_ADAPTER_READ_ABI,
            functionName: 'commitmentTreeDepth',
            result: options?.commitmentTreeDepth ?? 14,
          }),
        };

  const items = [
    { jsonrpc: '2.0', id: 10, result: { number: blockNumberHex, hash: hashStart, timestamp: tsHex } },
    { jsonrpc: '2.0', id: 11, result: options?.paCode ?? ('0x' + '60'.repeat(100)) },
    { jsonrpc: '2.0', id: 12, result: '0x' + '60'.repeat(100) },
    { jsonrpc: '2.0', id: 13, result: '0x' + '60'.repeat(200) },
    { jsonrpc: '2.0', id: 14, result: countHex },
    { jsonrpc: '2.0', id: 15, result: rootHex },
    { jsonrpc: '2.0', id: 16, result: pausedHex },
    { jsonrpc: '2.0', id: options?.duplicateId ? 16 : 17, result: riscZeroPausedHex },
    depthItem,
  ];

  return options?.reverseOrder ? [...items].reverse() : items;
}

export function makeSyntheticBscPostHeaderBatch(options?: {
  id?: number;
  blockNumberHex?: Hex;
  blockHash?: Hex;
  blockTimestampSec?: number;
}) {
  const id = options?.id ?? 20;
  const blockNumberHex = options?.blockNumberHex ?? ('0x85b48f0' as Hex);
  const hash = options?.blockHash ?? EXAMPLE_BLOCK_HASH;
  const tsHex = `0x${(options?.blockTimestampSec ?? REF_RECEIVED_SEC - 1).toString(16)}`;
  return [{ jsonrpc: '2.0', id, result: { number: blockNumberHex, hash, timestamp: tsHex } }];
}

export function makeSyntheticBinding(overrides?: Partial<QuoteBuildBinding>): QuoteBuildBinding {
  const provider = overrides?.provider ?? 'fynd';
  return {
    generation: overrides?.generation ?? 1,
    chainId: 56,
    asset: overrides?.asset ?? 'SPYB',
    provider,
    sellAmount: overrides?.sellAmount ?? presetToSellAmount(250),
    buyAmount: overrides?.buyAmount ?? (provider === 'bebop' ? REF_BEBOP_AMOUNT : REF_FYND_BUY),
    minBuyAmount: overrides?.minBuyAmount ?? (provider === 'bebop' ? REF_BEBOP_AMOUNT : REF_FYND_MIN),
    expirySec: overrides?.expirySec ?? (provider === 'bebop' ? REF_BEBOP_EXPIRY_SEC : REF_FYND_EXPIRY_SEC),
    router: overrides?.router ?? (provider === 'bebop' ? PINS.bebopRouterAddress : PINS.fyndRouterAddress),
    selector: overrides?.selector ?? (provider === 'bebop' ? '0x9586d0e8' : '0x0c1a0ee7'),
    callDigest: overrides?.callDigest ?? (`0x${'ab'.repeat(32)}` as Hex),
    bindingToken: overrides?.bindingToken ?? `binding-token-${provider}-0123456789abcdef`,
  };
}

export function makeSyntheticPublicBsc(overrides?: Partial<PublicBscSummary>): PublicBscSummary {
  const observedAtSec = overrides?.observedAtSec ?? REF_RECEIVED_SEC;
  return {
    blockNumber: overrides?.blockNumber ?? 140_200_176,
    blockHash: overrides?.blockHash ?? EXAMPLE_BLOCK_HASH,
    blockTimestampSec: overrides?.blockTimestampSec ?? observedAtSec - 1,
    commitmentCount: overrides?.commitmentCount ?? 11_453n,
    commitmentTreeDepth: overrides?.commitmentTreeDepth !== undefined ? overrides.commitmentTreeDepth : 14,
    latestCommitmentTreeRoot:
      overrides?.latestCommitmentTreeRoot ??
      '0xd681db67eaab4ffc6c0ed271335e74be9cfbc18ea69fdab4229cd94731ae1689',
    paused: overrides?.paused ?? false,
    riscZeroVerifierPaused: overrides?.riscZeroVerifierPaused ?? false,
    codeSizes: overrides?.codeSizes ?? { protocolAdapter: 100, forwarder: 100, genericCallForwarder: 3829 },
    observedAtSec,
    observedWallMs: overrides?.observedWallMs ?? observedAtSec * 1000,
    observedMonoMs: overrides?.observedMonoMs ?? 100_000,
    rpcEndpoint: overrides?.rpcEndpoint ?? 'https://bsc-dataseed.binance.org/',
  };
}

export function makeSyntheticPublicQuote(
  provider: ProviderId,
  overrides?: Partial<PublicProviderQuoteSummary>,
): PublicProviderQuoteSummary {
  const asset = overrides?.asset ?? 'SPYB';
  const preset = overrides?.preset ?? 250;
  const sellAmount = overrides?.sellAmount ?? presetToSellAmount(preset);
  const buyAmount = overrides?.buyAmount ?? (provider === 'bebop' ? REF_BEBOP_AMOUNT : REF_FYND_BUY);
  const minBuyAmount = overrides?.minBuyAmount ?? (provider === 'bebop' ? REF_BEBOP_AMOUNT : REF_FYND_MIN);
  const receivedAtSec = overrides?.receivedAtSec ?? REF_RECEIVED_SEC;
  const expirySec = overrides?.expirySec ?? (provider === 'bebop' ? REF_BEBOP_EXPIRY_SEC : REF_FYND_EXPIRY_SEC);
  const router = overrides?.router ?? (provider === 'bebop' ? PINS.bebopRouterAddress : PINS.fyndRouterAddress);
  const selector = overrides?.selector ?? (provider === 'bebop' ? '0x9586d0e8' : '0x0c1a0ee7');
  const binding =
    overrides?.binding ??
    makeSyntheticBinding({
      provider,
      asset,
      sellAmount,
      buyAmount,
      minBuyAmount,
      expirySec,
      router,
      selector,
    });

  return {
    provider,
    asset,
    preset,
    pairLabel: `${preset} USDT → ${asset}`,
    sellSymbol: 'USDT',
    buySymbol: asset,
    sellAmount,
    buyAmount,
    minBuyAmount,
    router,
    selector,
    ...(provider === 'bebop' ? { hooksCount: overrides?.hooksCount ?? 1 } : {}),
    verificationScope:
      provider === 'bebop'
        ? 'Bebop order fields checked'
        : 'Fynd router checked · call contents opaque',
    receivedAtSec,
    expirySec,
    receivedWallMs: overrides?.receivedWallMs ?? receivedAtSec * 1000,
    receivedMonoMs: overrides?.receivedMonoMs ?? 100_000,
    binding,
  };
}

export function makeSyntheticPublicBuild(
  quote: PublicProviderQuoteSummary,
  overrides?: Partial<PublicBuildSummary>,
): PublicBuildSummary {
  return {
    provider: quote.provider,
    asset: quote.asset,
    outputM: overrides?.outputM ?? quote.minBuyAmount,
    permit2DeadlineSec: overrides?.permit2DeadlineSec ?? quote.receivedAtSec + 60,
    builtWallMs: overrides?.builtWallMs ?? quote.receivedWallMs,
    builtMonoMs: overrides?.builtMonoMs ?? quote.receivedMonoMs,
    consumedCount: 3,
    createdCount: 2,
    ownedPersistentBCount: 1,
    callCount: 3,
    checksPassed: overrides?.checksPassed ?? true,
    binding: overrides?.binding ?? quote.binding,
    feesExcluded: true,
    sampleOnly: true,
    noOrderSent: true,
    callsSummary: [
      {
        index: 0,
        label: `USDT approve -> ${quote.provider}`,
        target: PINS.usdtAddress,
        selector: '0x095ea7b3',
        amountAtomic: quote.sellAmount,
        verificationNote: 'ERC-20 approve decoded.',
      },
      {
        index: 1,
        label: `${quote.provider} router call`,
        target: quote.router,
        selector: quote.selector,
        verificationNote: quote.verificationScope,
      },
      {
        index: 2,
        label: `${quote.buySymbol} approve -> Permit2`,
        target: ASSET_SPECS[quote.asset]!.address,
        selector: '0x095ea7b3',
        amountAtomic: quote.minBuyAmount,
        verificationNote: 'ERC-20 approve decoded.',
      },
    ],
    steps: [
      { id: 'CU1', title: 'Unwrap', detail: 'Unwrap sample USDT' },
      { id: 'CU2', title: 'Public trade', detail: '3 bound calls' },
      { id: 'CU3', title: 'Wrap', detail: 'Wrap output into shielded note' },
    ],
  };
}

export function makeSyntheticReceiptFixtures(options?: {
  txHash?: Hex;
  to?: string | null;
  status?: Hex;
  blockNumber?: number;
  blockHash?: Hex;
  blockTimestampSec?: number;
  removed?: boolean;
  actions?: ReadonlyArray<{
    readonly logIndexHex: Hex;
    readonly nullifiers: readonly Hex[];
    readonly commitments?: readonly Hex[];
  }>;
  txExecutedLogIndices?: readonly Hex[];
  corruptActionLog?: boolean;
  galileoProcessedBlock?: number;
  galileoRowsOverride?: Array<{ tag: string; block: number; timestamp: number; transaction_hash: string }>;
}) {
  const txHash = options?.txHash ?? PINS.exampleReceiptTxHash;
  const blockNumber = options?.blockNumber ?? PINS.exampleReceiptBlockNumber;
  const blockNumberHex = `0x${blockNumber.toString(16)}` as Hex;
  const blockHash = options?.blockHash ?? EXAMPLE_BLOCK_HASH;
  const blockTimestampSec = options?.blockTimestampSec ?? EXAMPLE_BLOCK_TS;

  const actions = options?.actions ?? [
    {
      logIndexHex: '0x155', // 341
      nullifiers: [EXAMPLE_NULLIFIER],
      commitments: [EXAMPLE_COMMITMENT],
    },
  ];
  const txLogIndices = options?.txExecutedLogIndices ?? ['0x157']; // 343

  const logs: Array<Record<string, unknown>> = [];

  for (const act of actions) {
    const actionTopics = encodeEventTopics({
      abi: PROTOCOL_ADAPTER_EVENT_ABI,
      eventName: 'ActionExecuted',
    });
    const commitments = act.commitments ?? [EXAMPLE_COMMITMENT];
    const actionData = options?.corruptActionLog
      ? ('0x1234' as Hex)
      : encodeAbiParameters(
          [
            { name: 'actionTreeRoot', type: 'bytes32' },
            { name: 'nullifiers', type: 'bytes32[]' },
            { name: 'consumedLogicRefs', type: 'bytes32[]' },
            { name: 'commitments', type: 'bytes32[]' },
            { name: 'createdLogicRefs', type: 'bytes32[]' },
          ],
          [
            ('0x' + '55'.repeat(32)) as Hex,
            [...act.nullifiers],
            act.nullifiers.map(() => `0x${PINS.transferLogicVerifyingKey}` as Hex),
            [...commitments],
            commitments.map(() => `0x${PINS.transferLogicVerifyingKey}` as Hex),
          ],
        );

    logs.push({
      address: PINS.protocolAdapterAddress,
      topics: actionTopics,
      data: actionData,
      blockNumber: blockNumberHex,
      transactionHash: txHash,
      blockHash,
      logIndex: act.logIndexHex,
      removed: options?.removed ?? false,
    });
  }

  for (const txLogIdx of txLogIndices) {
    const txTopics = encodeEventTopics({
      abi: PROTOCOL_ADAPTER_EVENT_ABI,
      eventName: 'TransactionExecuted',
      args: { transactionId: EXAMPLE_TX_ID },
    });
    logs.push({
      address: PINS.protocolAdapterAddress,
      topics: txTopics,
      data: '0x',
      blockNumber: blockNumberHex,
      transactionHash: txHash,
      blockHash,
      logIndex: txLogIdx,
      removed: false,
    });
  }

  const receipt = {
    transactionHash: txHash,
    to: options?.to !== undefined ? options.to : PINS.protocolAdapterAddress,
    status: options?.status ?? '0x1',
    blockNumber: blockNumberHex,
    blockHash,
    logs,
  };

  const block = {
    number: blockNumberHex,
    hash: blockHash,
    timestamp: `0x${blockTimestampSec.toString(16)}`,
  };

  const processed = options?.galileoProcessedBlock ?? blockNumber + 100;
  const galileoHealth = {
    status: 'ok',
    service: 'galileo',
    api_version: 'v2',
    version: '2.1.0',
    indexing_progress: [
      {
        chain_id: 56,
        block_height: processed + 5,
        latest_processed_block: processed,
      },
    ],
  };

  const allNullifiers = actions.flatMap((a) => a.nullifiers);
  const galileoNullifiers = [
    {
      chain_id: 56,
      nullifiers:
        options?.galileoRowsOverride ??
        allNullifiers.map((nf) => ({
          tag: nf.slice(2).toUpperCase(),
          block: blockNumber,
          timestamp: blockTimestampSec,
          transaction_hash: txHash.slice(2).toUpperCase(),
        })),
    },
  ];

  return { receipt, block, galileoHealth, galileoNullifiers };
}

let offlineFetchInstalled = false;

/**
 * Installs a strict offline fetch guard for Node unit tests:
 * - Serves ONLY the local installed ARM WASM file (`file://...index_bg.wasm`) from disk.
 * - Immediately rejects ANY `http://` or `https://` network call (zero network during offline tests).
 */
export function installOfflineWasmOnlyFetch(): void {
  if (offlineFetchInstalled) return;
  offlineFetchInstalled = true;

  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (urlStr.startsWith('file://') && urlStr.endsWith('index_bg.wasm')) {
      const fsPath = fileURLToPath(urlStr);
      const bytes = readFileSync(fsPath);
      return new Response(bytes, {
        status: 200,
        headers: { 'Content-Type': 'application/wasm' },
      });
    }
    throw new Error(`Offline test blocked outbound fetch: ${urlStr}`);
  }) as typeof fetch;
}
