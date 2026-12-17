import { decodeFunctionResult, encodeFunctionData, type Hex } from 'viem';
import { z } from 'zod';
import { PROTOCOL_ADAPTER_READ_ABI } from './abi.ts';
import { ALLOWED_UPSTREAMS, PINS, addressesMatch } from './registry.ts';
import { BYTE_LIMITS, ReadWireClient } from './wire.ts';

const HexQuantitySchema = z.string().regex(/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/);
const HexBytes32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const HexDataSchema = z.string().regex(/^0x([0-9a-fA-F]{2})*$/);

const BlockHeaderSchema = z.object({
  number: HexQuantitySchema,
  hash: HexBytes32Schema,
  timestamp: HexQuantitySchema,
});

const RpcResponseItemSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number().int(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
});

export interface BscLiveState {
  readonly chainId: 56;
  readonly blockNumber: number;
  readonly blockNumberHex: Hex;
  readonly blockHash: Hex;
  readonly blockTimestampSec: number;
  readonly commitmentCount: bigint;
  readonly latestCommitmentTreeRoot: Hex;
  readonly paused: boolean;
  readonly codeSizes: {
    readonly protocolAdapter: number;
    readonly forwarder: number;
    readonly genericCallForwarder: number;
  };
  readonly observedAtSec: number;
  readonly rpcEndpoint: string;
}

export type BscStateResult =
  | { readonly ok: true; readonly state: BscLiveState }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export function parseHexQuantityToNumber(hex: string): number | null {
  if (!HexQuantitySchema.safeParse(hex).success) {
    return null;
  }
  const big = BigInt(hex);
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(big);
}

/**
 * Validate and index a JSON-RPC 2.0 batch response strictly by request ID.
 * Rejects HTTP-200 JSON-RPC errors, duplicate IDs, missing IDs, or null results.
 */
export function indexRpcBatchResponse(
  raw: unknown,
  expectedIds: readonly number[],
): { ok: true; byId: Map<number, unknown> } | { ok: false; code: string; detail: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, code: 'rpc_batch_not_array', detail: 'JSON-RPC batch response was not an array.' };
  }
  if (raw.length !== expectedIds.length) {
    return { ok: false, code: 'rpc_batch_length_mismatch', detail: 'JSON-RPC batch length mismatch.' };
  }

  const expectedSet = new Set(expectedIds);
  const byId = new Map<number, unknown>();

  for (const item of raw) {
    const parsed = RpcResponseItemSchema.safeParse(item);
    if (!parsed.success) {
      return { ok: false, code: 'rpc_item_invalid', detail: 'Invalid JSON-RPC response item.' };
    }
    const { id, error, result } = parsed.data;
    if (error !== undefined) {
      return { ok: false, code: 'rpc_upstream_error', detail: 'JSON-RPC endpoint returned an error.' };
    }
    if (!expectedSet.has(id)) {
      return { ok: false, code: 'rpc_unexpected_id', detail: 'Unexpected JSON-RPC response ID.' };
    }
    if (byId.has(id)) {
      return { ok: false, code: 'rpc_duplicate_id', detail: 'Duplicate JSON-RPC response ID.' };
    }
    if (result === null || result === undefined) {
      return { ok: false, code: 'rpc_null_result', detail: 'JSON-RPC returned null result.' };
    }
    byId.set(id, result);
  }

  for (const id of expectedIds) {
    if (!byId.has(id)) {
      return { ok: false, code: 'rpc_missing_id', detail: 'Missing JSON-RPC response ID.' };
    }
  }

  return { ok: true, byId };
}

export const SELECTOR_COMMITMENT_COUNT = encodeFunctionData({
  abi: PROTOCOL_ADAPTER_READ_ABI,
  functionName: 'commitmentCount',
});
export const SELECTOR_LATEST_ROOT = encodeFunctionData({
  abi: PROTOCOL_ADAPTER_READ_ABI,
  functionName: 'latestCommitmentTreeRoot',
});
export const SELECTOR_PAUSED = encodeFunctionData({
  abi: PROTOCOL_ADAPTER_READ_ABI,
  functionName: 'paused',
});

export function buildBscPinnedBatchRequests(blockNumberHex: Hex, baseId: number = 10) {
  return [
    { jsonrpc: '2.0', id: baseId, method: 'eth_getBlockByNumber', params: [blockNumberHex, false] },
    { jsonrpc: '2.0', id: baseId + 1, method: 'eth_getCode', params: [PINS.protocolAdapterAddress, blockNumberHex] },
    { jsonrpc: '2.0', id: baseId + 2, method: 'eth_getCode', params: [PINS.forwarderAddress, blockNumberHex] },
    { jsonrpc: '2.0', id: baseId + 3, method: 'eth_getCode', params: [PINS.genericCallForwarderAddress, blockNumberHex] },
    {
      jsonrpc: '2.0',
      id: baseId + 4,
      method: 'eth_call',
      params: [{ to: PINS.protocolAdapterAddress, data: SELECTOR_COMMITMENT_COUNT }, blockNumberHex],
    },
    {
      jsonrpc: '2.0',
      id: baseId + 5,
      method: 'eth_call',
      params: [{ to: PINS.protocolAdapterAddress, data: SELECTOR_LATEST_ROOT }, blockNumberHex],
    },
    {
      jsonrpc: '2.0',
      id: baseId + 6,
      method: 'eth_call',
      params: [{ to: PINS.protocolAdapterAddress, data: SELECTOR_PAUSED }, blockNumberHex],
    },
    { jsonrpc: '2.0', id: baseId + 7, method: 'eth_getBlockByNumber', params: [blockNumberHex, false] },
  ] as const;
}

export function parseBscPinnedBatchResults(params: {
  chainIdHex: unknown;
  blockNumberHex: Hex;
  pinnedBatchRaw: unknown;
  baseId?: number;
  observedAtSec: number;
  rpcEndpoint: string;
}): BscStateResult {
  const baseId = params.baseId ?? 10;
  if (typeof params.chainIdHex !== 'string' || parseHexQuantityToNumber(params.chainIdHex) !== PINS.chainId) {
    return { ok: false, code: 'rpc_chain_mismatch', detail: 'BSC RPC returned unexpected chainId.' };
  }

  const blockNumber = parseHexQuantityToNumber(params.blockNumberHex);
  if (blockNumber === null || blockNumber <= 0) {
    return { ok: false, code: 'rpc_block_invalid', detail: 'Invalid BSC block number.' };
  }

  const expectedIds = [baseId, baseId + 1, baseId + 2, baseId + 3, baseId + 4, baseId + 5, baseId + 6, baseId + 7];
  const indexed = indexRpcBatchResponse(params.pinnedBatchRaw, expectedIds);
  if (!indexed.ok) {
    return indexed;
  }

  const headerStartParsed = BlockHeaderSchema.safeParse(indexed.byId.get(baseId));
  const headerEndParsed = BlockHeaderSchema.safeParse(indexed.byId.get(baseId + 7));
  if (!headerStartParsed.success || !headerEndParsed.success) {
    return { ok: false, code: 'rpc_header_invalid', detail: 'BSC block header missing required fields.' };
  }

  // Enforce identical block hash before and after reads (T48)
  if (headerStartParsed.data.hash.toLowerCase() !== headerEndParsed.data.hash.toLowerCase()) {
    return { ok: false, code: 'rpc_reorg_detected', detail: 'Block hash changed during single-block read.' };
  }

  const headerBlockNum = parseHexQuantityToNumber(headerStartParsed.data.number);
  const blockTimestampSec = parseHexQuantityToNumber(headerStartParsed.data.timestamp);
  if (headerBlockNum !== blockNumber || blockTimestampSec === null) {
    return { ok: false, code: 'rpc_header_mismatch', detail: 'Block header number or timestamp mismatch.' };
  }

  const codePa = indexed.byId.get(baseId + 1);
  const codeF = indexed.byId.get(baseId + 2);
  const codeG = indexed.byId.get(baseId + 3);
  if (
    typeof codePa !== 'string' ||
    typeof codeF !== 'string' ||
    typeof codeG !== 'string' ||
    !HexDataSchema.safeParse(codePa).success ||
    !HexDataSchema.safeParse(codeF).success ||
    !HexDataSchema.safeParse(codeG).success
  ) {
    return { ok: false, code: 'rpc_code_invalid', detail: 'Invalid bytecode hex returned by eth_getCode.' };
  }

  const paSize = (codePa.length - 2) / 2;
  const fSize = (codeF.length - 2) / 2;
  const gSize = (codeG.length - 2) / 2;
  if (paSize === 0 || fSize === 0 || gSize === 0) {
    return { ok: false, code: 'rpc_empty_code', detail: 'One or more pinned contracts has empty bytecode.' };
  }

  const countRaw = indexed.byId.get(baseId + 4);
  const rootRaw = indexed.byId.get(baseId + 5);
  const pausedRaw = indexed.byId.get(baseId + 6);
  if (
    typeof countRaw !== 'string' ||
    typeof rootRaw !== 'string' ||
    typeof pausedRaw !== 'string' ||
    !HexDataSchema.safeParse(countRaw).success ||
    !HexDataSchema.safeParse(rootRaw).success ||
    !HexDataSchema.safeParse(pausedRaw).success
  ) {
    return { ok: false, code: 'rpc_call_invalid', detail: 'ProtocolAdapter eth_call returned invalid hex.' };
  }

  let commitmentCount: bigint;
  let latestCommitmentTreeRoot: Hex;
  let paused: boolean;
  try {
    commitmentCount = decodeFunctionResult({
      abi: PROTOCOL_ADAPTER_READ_ABI,
      functionName: 'commitmentCount',
      data: countRaw as Hex,
    });
    latestCommitmentTreeRoot = decodeFunctionResult({
      abi: PROTOCOL_ADAPTER_READ_ABI,
      functionName: 'latestCommitmentTreeRoot',
      data: rootRaw as Hex,
    });
    paused = decodeFunctionResult({
      abi: PROTOCOL_ADAPTER_READ_ABI,
      functionName: 'paused',
      data: pausedRaw as Hex,
    });
  } catch {
    return { ok: false, code: 'rpc_decode_failed', detail: 'Failed to decode ProtocolAdapter state.' };
  }

  if (!HexBytes32Schema.safeParse(latestCommitmentTreeRoot).success) {
    return { ok: false, code: 'rpc_root_invalid', detail: 'Decoded commitment tree root is not 32 bytes.' };
  }

  return {
    ok: true,
    state: {
      chainId: 56,
      blockNumber,
      blockNumberHex: params.blockNumberHex,
      blockHash: headerStartParsed.data.hash as Hex,
      blockTimestampSec,
      commitmentCount,
      latestCommitmentTreeRoot,
      paused,
      codeSizes: {
        protocolAdapter: paSize,
        forwarder: fSize,
        genericCallForwarder: gSize,
      },
      observedAtSec: params.observedAtSec,
      rpcEndpoint: params.rpcEndpoint,
    },
  };
}

export async function fetchBscLiveState(
  wire: ReadWireClient,
  options?: {
    readonly rpcUrl?: string;
    readonly signal?: AbortSignal;
    readonly nowSec?: () => number;
  },
): Promise<BscStateResult> {
  const rpcUrl = options?.rpcUrl ?? ALLOWED_UPSTREAMS.bscPrimaryRpc;
  const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));

  // Step 1: chainId + latest block number
  const headReq = [
    { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
    { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] },
  ];
  const headRes = await wire.requestJson({
    url: rpcUrl,
    method: 'POST',
    body: JSON.stringify(headReq),
    maxBytes: BYTE_LIMITS.rpcBatch,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `bsc-head:${rpcUrl}`,
  });
  if (!headRes.ok) {
    return { ok: false, code: `rpc_${headRes.code}`, detail: 'Failed to reach BSC RPC.' };
  }

  const headIndexed = indexRpcBatchResponse(headRes.data, [1, 2]);
  if (!headIndexed.ok) {
    return headIndexed;
  }

  const chainIdHex = headIndexed.byId.get(1);
  const blockNumberHex = headIndexed.byId.get(2);
  if (typeof chainIdHex !== 'string' || parseHexQuantityToNumber(chainIdHex) !== PINS.chainId) {
    return { ok: false, code: 'rpc_chain_mismatch', detail: 'BSC RPC chainId is not 56.' };
  }
  if (typeof blockNumberHex !== 'string' || !HexQuantitySchema.safeParse(blockNumberHex).success) {
    return { ok: false, code: 'rpc_block_invalid', detail: 'Invalid eth_blockNumber hex.' };
  }

  // Step 2: single-block pinned reads + end-of-batch header re-read
  const pinnedReq = buildBscPinnedBatchRequests(blockNumberHex as Hex, 10);
  const pinnedRes = await wire.requestJson({
    url: rpcUrl,
    method: 'POST',
    body: JSON.stringify(pinnedReq),
    maxBytes: BYTE_LIMITS.rpcBatch,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `bsc-state:${rpcUrl}`,
  });
  if (!pinnedRes.ok) {
    return { ok: false, code: `rpc_${pinnedRes.code}`, detail: 'Failed to read pinned BSC state.' };
  }

  return parseBscPinnedBatchResults({
    chainIdHex,
    blockNumberHex: blockNumberHex as Hex,
    pinnedBatchRaw: pinnedRes.data,
    baseId: 10,
    observedAtSec: nowSec(),
    rpcEndpoint: rpcUrl,
  });
}

export function isSameAddress(a: string, b: string): boolean {
  return addressesMatch(a, b);
}
