/**
 * Synthetic offline fixtures for Cutline acceptance tests T01–T60 (§5.1).
 * Contains ZERO live quote IDs, ZERO live signatures, ZERO executable router bytes, and ZERO private keys.
 * All router calldata is synthesized cleanly from the pinned BebopRouter.swap ABI.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createUserKeyring } from '@anomaorg/anoma-app-sdk';
import { toHex } from '@anomaorg/anoma-app-sdk/primitives';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, type Hex } from 'viem';
import {
  BEBOP_ROUTER_SWAP_ABI,
  PROTOCOL_ADAPTER_EVENT_ABI,
  PROTOCOL_ADAPTER_READ_ABI,
} from '../../src/read/abi.ts';
import { PINS, type RouteId } from '../../src/read/registry.ts';
import type { QuoteBuildBinding } from '../../src/decision/state.ts';

export const Q1_RECEIVED_SEC = 1_797_526_136; // 2026-12-17 16:48:56 UTC
export const Q1_EXPIRY_SEC = 1_797_526_196; // 2026-12-17 16:49:56 UTC
export const Q1_BEBOP_AMOUNT = 13_923_524_072_230_918n;
export const Q1_FYND_BUY_AMOUNT = 13_939_600_495_013_449n;
export const Q1_FYND_MIN_BUY_AMOUNT = 13_800_204_490_063_315n;

export const Q2_RECEIVED_SEC = 1_797_526_386; // 2026-12-17 16:53:06 UTC
export const Q2_EXPIRY_SEC = 1_797_526_446;
export const Q2_BEBOP_AMOUNT = 13_921_617_989_587_783n;

export const WBNB_AMOUNT = 22_665_222_093_723_551n;

export function makeSyntheticBinding(overrides?: Partial<QuoteBuildBinding>): QuoteBuildBinding {
  return {
    generation: overrides?.generation ?? 1,
    chainId: 56,
    route: overrides?.route ?? 'spyb',
    sellAmount: overrides?.sellAmount ?? PINS.fixedSellAmount,
    minBuyAmount: overrides?.minBuyAmount ?? Q1_BEBOP_AMOUNT,
    expirySec: overrides?.expirySec ?? Q1_EXPIRY_SEC,
    bindingToken: overrides?.bindingToken ?? 'synthetic-binding-token-0123456789abcdef',
  };
}

// Derive valid synthetic secp256k1 compressed points & 32-byte commitment from a fixed test seed
const SYNTHETIC_FEE_RING = createUserKeyring(new Uint8Array(32).fill(42) as Uint8Array<ArrayBuffer>);
export const SYNTHETIC_FEE_PK_33 = toHex(SYNTHETIC_FEE_RING.authorityKeyPair.publicKey).slice(2);
export const SYNTHETIC_FEE_DISC_33 = toHex(SYNTHETIC_FEE_RING.discoveryKeyPair.publicKey).slice(2);
export const SYNTHETIC_FEE_ENC_33 = toHex(SYNTHETIC_FEE_RING.encryptionKeyPair.publicKey).slice(2);
export const SYNTHETIC_FEE_NKC_32 = toHex(SYNTHETIC_FEE_RING.nullifierKeyPair.cnk).slice(2);

export function makeSyntheticConfigAll(overrides?: Partial<Record<string, unknown>>) {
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
      // Deliberately omit baseFee and resourceFee to mirror live API (§2.3, T18)
    },
    tokens: [
      {
        symbol: 'USDT',
        name: 'Tether USD',
        decimals: 18,
        address: PINS.usdtAddress,
        feeEnabled: true,
        swapProviders: ['fynd', 'bebop'],
        kind: 'token',
      },
      {
        symbol: 'SPYB',
        name: 'Backed SPYB',
        decimals: 18,
        address: PINS.spybAddress,
        feeEnabled: false,
        swapProviders: ['fynd', 'bebop'],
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
    ],
    ...overrides,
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
}): Hex {
  const fromToken = params.fromToken ?? PINS.usdtAddress;
  const pmmFromToken = params.pmmFromToken ?? fromToken;
  const pmmToToken = params.pmmToToken ?? params.toToken;
  const tokensOwner = params.tokensOwner ?? PINS.genericCallForwarderAddress;
  const receiver = params.receiver ?? PINS.genericCallForwarderAddress;
  const exactAmount = params.exactAmount ?? PINS.fixedSellAmount;
  const fromAmount = params.fromAmount ?? PINS.fixedSellAmount;
  // info layout: lower 64 bits = flags/meta, next 64 bits = expirySec
  const info = (BigInt(params.expirySec) << 64n) | 1n;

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
      '0x00000000000000000000000000000000', // synthetic non-executable placeholder
      '0x0000000000000000',
      [
        {
          targetContract: PINS.bebopRouterAddress,
          data: '0x00',
          hookSignature: '0x00',
          flags: 0n,
        },
      ],
    ],
  });
}

export function makeSyntheticQuoteResponse(options?: {
  route?: RouteId;
  buyAmount?: bigint;
  minBuyAmount?: bigint;
  expirySec?: number;
  quoteId?: string;
  includeFynd?: boolean;
  fyndFirst?: boolean;
  network?: string;
  sellAmount?: string;
  approvalTarget?: string;
  txTo?: string;
  txValue?: string;
  txData?: Hex;
}) {
  const route = options?.route ?? 'spyb';
  const buyToken = route === 'spyb' ? PINS.spybAddress : PINS.wbnbAddress;
  const buyAmount = options?.buyAmount ?? (route === 'spyb' ? Q1_BEBOP_AMOUNT : WBNB_AMOUNT);
  const minBuyAmount = options?.minBuyAmount ?? buyAmount;
  const expirySec = options?.expirySec ?? Q1_EXPIRY_SEC;

  const txData =
    options?.txData ??
    encodeSyntheticBebopSwapData({
      toAmount: buyAmount,
      toToken: buyToken,
      expirySec,
    });

  const bebopEntry: {
    provider: string;
    quoteId: string;
    expiry: number;
    sellToken: string;
    buyToken: string;
    sellAmount: string;
    buyAmount: string;
    minBuyAmount: string;
    approvalTarget: string;
    tx: { to: string; value: string; data: Hex; gas: string };
  } = {
    provider: 'bebop',
    quoteId: options?.quoteId ?? `synthetic-${route}-${expirySec}`,
    expiry: expirySec,
    sellToken: PINS.usdtAddress,
    buyToken,
    sellAmount: options?.sellAmount ?? PINS.fixedSellAmountString,
    buyAmount: buyAmount.toString(),
    minBuyAmount: minBuyAmount.toString(),
    approvalTarget: options?.approvalTarget ?? PINS.bebopRouterAddress,
    tx: {
      to: options?.txTo ?? PINS.bebopRouterAddress,
      value: options?.txValue ?? '0x0',
      data: txData,
      gas: '300000',
    },
  };

  const fyndEntry = {
    provider: 'fynd',
    quoteId: 'synthetic-fynd-ref',
    expiry: expirySec,
    sellToken: PINS.usdtAddress,
    buyToken,
    sellAmount: PINS.fixedSellAmountString,
    buyAmount: Q1_FYND_BUY_AMOUNT.toString(),
    minBuyAmount: Q1_FYND_MIN_BUY_AMOUNT.toString(),
    approvalTarget: '0x000000000000000000000000000000000000f1ad',
    tx: {
      to: '0x000000000000000000000000000000000000f1ad',
      value: '0x0',
      data: '0xdeadbeef',
    },
  };

  const includeFynd = options?.includeFynd ?? true;
  const quotes = includeFynd
    ? options?.fyndFirst
      ? [fyndEntry, bebopEntry]
      : [bebopEntry, fyndEntry]
    : [bebopEntry];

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
  paCode?: Hex;
  reverseOrder?: boolean;
}) {
  const blockNumberHex = options?.blockNumberHex ?? ('0x856d4a2' as Hex);
  const hashStart =
    options?.blockHashStart ??
    ('0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858' as Hex);
  const tsHex = `0x${(options?.blockTimestampSec ?? Q1_RECEIVED_SEC - 1).toString(16)}`;
  const countHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'commitmentCount',
    result: options?.commitmentCount ?? 11_416n,
  });
  const rootHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'latestCommitmentTreeRoot',
    result:
      options?.root ??
      ('0x4520a790be0388cf49e9b0e1c6e7050effc3c6cbd87ebbea373683897c7bc27a' as Hex),
  });
  const pausedHex = encodeFunctionResult({
    abi: PROTOCOL_ADAPTER_READ_ABI,
    functionName: 'paused',
    result: options?.paused ?? false,
  });

  const items = [
    { jsonrpc: '2.0', id: 10, result: { number: blockNumberHex, hash: hashStart, timestamp: tsHex } },
    { jsonrpc: '2.0', id: 11, result: options?.paCode ?? ('0x' + '60'.repeat(100)) },
    { jsonrpc: '2.0', id: 12, result: '0x' + '60'.repeat(100) },
    { jsonrpc: '2.0', id: 13, result: '0x' + '60'.repeat(200) },
    { jsonrpc: '2.0', id: 14, result: countHex },
    { jsonrpc: '2.0', id: 15, result: rootHex },
    { jsonrpc: '2.0', id: 16, result: pausedHex },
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
  const blockNumberHex = options?.blockNumberHex ?? ('0x856d4a2' as Hex);
  const hash =
    options?.blockHash ??
    ('0x7b164e01e31253fe660a0cf21dd4f67c9d052f79b641f6efa4470132b7378858' as Hex);
  const tsHex = `0x${(options?.blockTimestampSec ?? Q1_RECEIVED_SEC - 1).toString(16)}`;
  return [{ jsonrpc: '2.0', id, result: { number: blockNumberHex, hash, timestamp: tsHex } }];
}

export function makeSyntheticHistoricalFixtures(options?: {
  txHash?: Hex;
  to?: string;
  status?: Hex;
  blockHash?: Hex;
  removed?: boolean;
  nullifier?: Hex;
  transactionId?: Hex;
  actionLogIssuer?: string;
}) {
  const txHash = options?.txHash ?? PINS.sampleHistoryTxHash;
  const blockHash = options?.blockHash ?? PINS.sampleHistoryBlockHash;
  const blockNumberHex = `0x${PINS.sampleHistoryBlockNumber.toString(16)}` as Hex;
  const nullifier = options?.nullifier ?? PINS.sampleHistoryPublicNullifier;
  const transactionId = options?.transactionId ?? PINS.sampleHistoryTransactionId;

  const txTopics = encodeEventTopics({
    abi: PROTOCOL_ADAPTER_EVENT_ABI,
    eventName: 'TransactionExecuted',
    args: { transactionId },
  });

  const actionTopics = encodeEventTopics({
    abi: PROTOCOL_ADAPTER_EVENT_ABI,
    eventName: 'ActionExecuted',
  });

  const actionData = encodeAbiParameters(
    [
      { name: 'actionTreeRoot', type: 'bytes32' },
      { name: 'nullifiers', type: 'bytes32[]' },
      { name: 'consumedLogicRefs', type: 'bytes32[]' },
      { name: 'commitments', type: 'bytes32[]' },
      { name: 'createdLogicRefs', type: 'bytes32[]' },
    ],
    [
      '0x' + '55'.repeat(32) as Hex,
      [nullifier],
      [`0x${PINS.transferLogicVerifyingKey}` as Hex],
      ['0x' + '66'.repeat(32) as Hex],
      [`0x${PINS.transferLogicVerifyingKey}` as Hex],
    ],
  );

  const receipt = {
    transactionHash: txHash,
    to: options?.to ?? PINS.protocolAdapterAddress,
    status: options?.status ?? '0x1',
    blockNumber: blockNumberHex,
    blockHash,
    logs: [
      {
        address: options?.actionLogIssuer ?? PINS.protocolAdapterAddress,
        topics: actionTopics,
        data: actionData,
        blockNumber: blockNumberHex,
        transactionHash: txHash,
        blockHash,
        logIndex: '0x5b3',
        removed: options?.removed ?? false,
      },
      {
        address: PINS.protocolAdapterAddress,
        topics: txTopics,
        data: '0x',
        blockNumber: blockNumberHex,
        transactionHash: txHash,
        blockHash,
        logIndex: '0x5b5',
        removed: false,
      },
    ],
  };

  const block = {
    number: blockNumberHex,
    hash: PINS.sampleHistoryBlockHash,
    timestamp: `0x${PINS.sampleHistoryTimestamp.toString(16)}`,
  };

  const galileoHealth = {
    status: 'ok',
    service: 'galileo',
    api_version: 'v2',
    version: '2.1.0',
    indexed_chains: [{ chain_id: 56, last_block: PINS.sampleHistoryBlockNumber }],
    indexing_progress: [
      {
        chain_id: 56,
        block_height: 139_908_521,
        latest_processed_block: 139_908_521,
      },
    ],
  };

  const galileoNullifiers: Array<{
    chain_id: number;
    nullifiers: Array<{ tag: string; block: number; timestamp: number; transaction_hash: string }>;
  }> = [
    {
      chain_id: 56,
      nullifiers: [
        {
          // Matches live Galileo format: uppercase 64-char hex without 0x prefix (§2.6, T49)
          tag: PINS.sampleHistoryPublicNullifier.slice(2).toUpperCase(),
          block: PINS.sampleHistoryBlockNumber,
          timestamp: PINS.sampleHistoryTimestamp,
          transaction_hash: PINS.sampleHistoryTxHash.slice(2).toUpperCase(),
        },
      ],
    },
  ];

  return { receipt, block, galileoHealth, galileoNullifiers };
}

let offlineFetchInstalled = false;

/**
 * Installs a strict offline fetch guard for Node tests:
 * - Serves ONLY the local installed ARM WASM file (file://...index_bg.wasm) from disk.
 * - Immediately rejects ANY http:// or https:// network call (0 network during offline tests!).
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
