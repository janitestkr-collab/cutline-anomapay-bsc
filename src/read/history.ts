import { decodeEventLog, type Hex } from 'viem';
import { z } from 'zod';
import { PROTOCOL_ADAPTER_EVENT_ABI } from './abi.ts';
import { indexRpcBatchResponse, parseHexQuantityToNumber } from './bsc.ts';
import { ALLOWED_UPSTREAMS, PINS, addressesMatch, isHexNoPrefix } from './registry.ts';
import { BYTE_LIMITS, ReadWireClient } from './wire.ts';

const HexQuantitySchema = z.string().regex(/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/);
const HexBytes32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const HexDataSchema = z.string().regex(/^0x([0-9a-fA-F]{2})*$/);

const RawLogSchema = z.object({
  address: z.string(),
  topics: z.array(HexBytes32Schema).min(1),
  data: HexDataSchema,
  blockNumber: HexQuantitySchema,
  transactionHash: HexBytes32Schema,
  blockHash: HexBytes32Schema,
  logIndex: HexQuantitySchema,
  removed: z.boolean().optional(),
});

const RawReceiptSchema = z.object({
  transactionHash: HexBytes32Schema,
  to: z.string().nullable(),
  status: HexQuantitySchema,
  blockNumber: HexQuantitySchema,
  blockHash: HexBytes32Schema,
  logs: z.array(RawLogSchema),
});

const RawBlockSchema = z.object({
  number: HexQuantitySchema,
  hash: HexBytes32Schema,
  timestamp: HexQuantitySchema,
});

const GalileoHealthSchema = z.object({
  status: z.string(),
  service: z.string(),
  api_version: z.string(),
  version: z.string().optional(),
  indexing_progress: z
    .array(
      z.object({
        chain_id: z.number().int(),
        block_height: z.number().int().nonnegative(),
        latest_processed_block: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

const GalileoNullifierRowSchema = z.object({
  tag: z.string(),
  block: z.number().int().positive(),
  timestamp: z.number().int().positive(),
  transaction_hash: z.string(),
});

const GalileoChainEntrySchema = z.object({
  chain_id: z.number().int(),
  nullifiers: z.array(GalileoNullifierRowSchema),
});

const GalileoNullifyingResponseSchema = z.array(GalileoChainEntrySchema);

export interface VerifiedHistoricalReceipt {
  readonly transactionHash: Hex;
  readonly blockNumber: number;
  readonly blockHash: Hex;
  readonly blockTimestampSec: number;
  readonly protocolTransactionId: Hex;
  readonly actionTreeRoot: Hex;
  readonly publicNullifier: Hex;
  readonly txExecutedLogIndex: number;
  readonly actionExecutedLogIndex: number;
}

export interface GalileoHealthSummary {
  readonly status: 'ok' | 'index_pending';
  readonly apiVersion: string;
  readonly blockHeight: number;
  readonly latestProcessedBlock: number;
  readonly blockLag: number;
}

export interface HistoricalExampleRecord {
  readonly status: 'verified' | 'index_pending' | 'unconfirmed' | 'unavailable';
  readonly receipt: VerifiedHistoricalReceipt | null;
  readonly galileoHealth: GalileoHealthSummary | null;
  readonly galileoMatched: boolean;
  readonly observedAtSec: number;
  readonly reason?: string;
}

export function normalizeBytes32Hex(raw: string): Hex | null {
  if (isHexNoPrefix(raw, 32)) {
    return `0x${raw.toLowerCase()}` as Hex;
  }
  if (/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    return raw.toLowerCase() as Hex;
  }
  return null;
}

export function verifyFixedHistoricalReceipt(params: {
  chainIdHex: unknown;
  receiptRaw: unknown;
  blockRaw: unknown;
}): { ok: true; receipt: VerifiedHistoricalReceipt } | { ok: false; code: string; detail: string } {
  if (typeof params.chainIdHex !== 'string' || parseHexQuantityToNumber(params.chainIdHex) !== PINS.chainId) {
    return { ok: false, code: 'history_chain_mismatch', detail: 'Historical RPC chainId mismatch.' };
  }

  const receiptParsed = RawReceiptSchema.safeParse(params.receiptRaw);
  const blockParsed = RawBlockSchema.safeParse(params.blockRaw);
  if (!receiptParsed.success || !blockParsed.success) {
    return { ok: false, code: 'history_receipt_invalid', detail: 'Historical receipt or block malformed.' };
  }

  const receipt = receiptParsed.data;
  const block = blockParsed.data;

  // Guard against substituting ProtocolAdapter transactionId as EVM tx hash (T51)
  if (receipt.transactionHash.toLowerCase() !== PINS.sampleHistoryTxHash.toLowerCase()) {
    return { ok: false, code: 'history_tx_hash_mismatch', detail: 'Receipt hash does not match fixed example.' };
  }
  if (!receipt.to || !addressesMatch(receipt.to, PINS.protocolAdapterAddress)) {
    return { ok: false, code: 'history_issuer_mismatch', detail: 'Receipt target is not ProtocolAdapter.' };
  }
  if (parseHexQuantityToNumber(receipt.status) !== 1) {
    return { ok: false, code: 'history_tx_failed', detail: 'Historical transaction status is not success.' };
  }

  const receiptBlockNum = parseHexQuantityToNumber(receipt.blockNumber);
  const blockNum = parseHexQuantityToNumber(block.number);
  const blockTimestampSec = parseHexQuantityToNumber(block.timestamp);
  if (
    receiptBlockNum !== PINS.sampleHistoryBlockNumber ||
    blockNum !== PINS.sampleHistoryBlockNumber ||
    blockTimestampSec !== PINS.sampleHistoryTimestamp
  ) {
    return { ok: false, code: 'history_block_mismatch', detail: 'Historical block number or timestamp mismatch.' };
  }

  if (
    receipt.blockHash.toLowerCase() !== PINS.sampleHistoryBlockHash.toLowerCase() ||
    block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
  ) {
    return { ok: false, code: 'history_block_hash_mismatch', detail: 'Receipt blockHash disagrees with block header.' };
  }

  let txExecutedLogIndex: number | null = null;
  let protocolTransactionId: Hex | null = null;
  let actionExecutedLogIndex: number | null = null;
  let actionTreeRoot: Hex | null = null;
  let publicNullifier: Hex | null = null;

  for (const log of receipt.logs) {
    if (!addressesMatch(log.address, PINS.protocolAdapterAddress)) {
      continue;
    }
    if (log.removed === true) {
      return { ok: false, code: 'history_log_removed', detail: 'ProtocolAdapter log marked removed.' };
    }
    if (
      log.transactionHash.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
      log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase()
    ) {
      return { ok: false, code: 'history_log_context_mismatch', detail: 'Log transactionHash or blockHash mismatch.' };
    }

    const logIndex = parseHexQuantityToNumber(log.logIndex);
    if (logIndex === null) {
      return { ok: false, code: 'history_log_index_invalid', detail: 'Invalid logIndex.' };
    }

    let decoded: ReturnType<typeof decodeEventLog<typeof PROTOCOL_ADAPTER_EVENT_ABI>>;
    try {
      decoded = decodeEventLog({
        abi: PROTOCOL_ADAPTER_EVENT_ABI,
        data: log.data as Hex,
        topics: log.topics as [Hex, ...Hex[]],
        strict: true,
      });
    } catch {
      continue;
    }

    if (decoded.eventName === 'TransactionExecuted') {
      if (protocolTransactionId !== null) {
        return { ok: false, code: 'history_duplicate_tx_event', detail: 'Multiple TransactionExecuted events found.' };
      }
      protocolTransactionId = decoded.args.transactionId.toLowerCase() as Hex;
      txExecutedLogIndex = logIndex;
    } else if (decoded.eventName === 'ActionExecuted') {
      if (publicNullifier !== null) {
        return { ok: false, code: 'history_duplicate_action_event', detail: 'Multiple ActionExecuted events found.' };
      }
      if (decoded.args.nullifiers.length !== 1) {
        return { ok: false, code: 'history_nullifier_count_mismatch', detail: 'Expected exactly one public nullifier.' };
      }
      actionTreeRoot = decoded.args.actionTreeRoot.toLowerCase() as Hex;
      publicNullifier = decoded.args.nullifiers[0]!.toLowerCase() as Hex;
      actionExecutedLogIndex = logIndex;
    }
  }

  if (
    protocolTransactionId === null ||
    txExecutedLogIndex === null ||
    actionTreeRoot === null ||
    publicNullifier === null ||
    actionExecutedLogIndex === null
  ) {
    return { ok: false, code: 'history_events_missing', detail: 'Required ProtocolAdapter events missing.' };
  }

  // Must not confuse protocolTransactionId with EVM transactionHash (T51)
  if (
    protocolTransactionId === receipt.transactionHash.toLowerCase() ||
    protocolTransactionId !== PINS.sampleHistoryTransactionId.toLowerCase()
  ) {
    return { ok: false, code: 'history_tx_id_mismatch', detail: 'Protocol transactionId mismatch.' };
  }

  // Must match fixed pinned public nullifier before any Galileo call (T51)
  if (publicNullifier !== PINS.sampleHistoryPublicNullifier.toLowerCase()) {
    return { ok: false, code: 'history_nullifier_mismatch', detail: 'Public nullifier does not match pinned example.' };
  }

  return {
    ok: true,
    receipt: {
      transactionHash: receipt.transactionHash.toLowerCase() as Hex,
      blockNumber: receiptBlockNum,
      blockHash: receipt.blockHash.toLowerCase() as Hex,
      blockTimestampSec,
      protocolTransactionId,
      actionTreeRoot,
      publicNullifier,
      txExecutedLogIndex,
      actionExecutedLogIndex,
    },
  };
}

export function verifyGalileoHealth(raw: unknown): { ok: true; health: GalileoHealthSummary } | { ok: false; code: string } {
  const parsed = GalileoHealthSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'galileo_health_invalid' };
  }
  const { status, service, api_version, indexing_progress } = parsed.data;
  if (service !== 'galileo' || api_version !== 'v2' || !indexing_progress) {
    return { ok: false, code: 'galileo_service_mismatch' };
  }

  const bscProgress = indexing_progress.filter((p) => p.chain_id === PINS.chainId);
  if (bscProgress.length !== 1) {
    return { ok: false, code: 'galileo_progress_missing' };
  }

  const row = bscProgress[0]!;
  // Use indexing_progress.block_height - latest_processed_block (never indexed_chains[].last_block, T53)
  const blockLag = Math.max(0, row.block_height - row.latest_processed_block);
  const healthyAndCaughtUp = status === 'ok' && row.latest_processed_block >= PINS.sampleHistoryBlockNumber;

  return {
    ok: true,
    health: {
      status: healthyAndCaughtUp ? 'ok' : 'index_pending',
      apiVersion: api_version,
      blockHeight: row.block_height,
      latestProcessedBlock: row.latest_processed_block,
      blockLag,
    },
  };
}

export function verifyGalileoNullifyingResponse(
  raw: unknown,
  receipt: VerifiedHistoricalReceipt,
): { ok: true; matched: boolean; reason?: string } {
  const parsed = GalileoNullifyingResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: true, matched: false, reason: 'galileo_schema_invalid' };
  }

  let matchCount = 0;
  let totalEntriesForChain = 0;

  for (const chainRow of parsed.data) {
    if (chainRow.chain_id !== PINS.chainId) {
      continue;
    }
    for (const item of chainRow.nullifiers) {
      totalEntriesForChain++;
      const normTag = normalizeBytes32Hex(item.tag);
      const normTx = normalizeBytes32Hex(item.transaction_hash);
      if (
        normTag === receipt.publicNullifier &&
        normTx === receipt.transactionHash &&
        item.block === receipt.blockNumber &&
        item.timestamp === receipt.blockTimestampSec
      ) {
        matchCount++;
      }
    }
  }

  if (matchCount === 1 && totalEntriesForChain === 1) {
    return { ok: true, matched: true };
  }
  if (matchCount === 0) {
    return { ok: true, matched: false, reason: 'galileo_unconfirmed' };
  }
  return { ok: true, matched: false, reason: 'galileo_ambiguous_match' };
}

export async function fetchHistoricalExample(
  wire: ReadWireClient,
  options?: {
    readonly rpcUrl?: string;
    readonly galileoBaseUrl?: string;
    readonly signal?: AbortSignal;
    readonly nowSec?: () => number;
  },
): Promise<HistoricalExampleRecord> {
  const rpcUrl = options?.rpcUrl ?? ALLOWED_UPSTREAMS.bscPrimaryRpc;
  const galileoBase = options?.galileoBaseUrl ?? ALLOWED_UPSTREAMS.galileoBase;
  const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const blockHex = `0x${PINS.sampleHistoryBlockNumber.toString(16)}`;

  const rpcReq = [
    { jsonrpc: '2.0', id: 101, method: 'eth_chainId', params: [] },
    { jsonrpc: '2.0', id: 102, method: 'eth_getTransactionReceipt', params: [PINS.sampleHistoryTxHash] },
    { jsonrpc: '2.0', id: 103, method: 'eth_getBlockByNumber', params: [blockHex, false] },
  ];

  const rpcRes = await wire.requestJson({
    url: rpcUrl,
    method: 'POST',
    body: JSON.stringify(rpcReq),
    maxBytes: BYTE_LIMITS.rpcBatch,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `history-rpc:${rpcUrl}`,
  });
  if (!rpcRes.ok) {
    return {
      status: 'unavailable',
      receipt: null,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: `rpc_${rpcRes.code}`,
    };
  }

  const indexed = indexRpcBatchResponse(rpcRes.data, [101, 102, 103]);
  if (!indexed.ok) {
    return {
      status: 'unavailable',
      receipt: null,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: indexed.code,
    };
  }

  const receiptCheck = verifyFixedHistoricalReceipt({
    chainIdHex: indexed.byId.get(101),
    receiptRaw: indexed.byId.get(102),
    blockRaw: indexed.byId.get(103),
  });
  if (!receiptCheck.ok) {
    return {
      status: 'unavailable',
      receipt: null,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: receiptCheck.code,
    };
  }

  // Only after verifying the fixed public nullifier do we call Galileo
  const healthRes = await wire.requestJson({
    url: `${galileoBase}/health`,
    method: 'GET',
    maxBytes: BYTE_LIMITS.galileo,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `galileo-health:${galileoBase}`,
  });
  if (!healthRes.ok) {
    return {
      status: 'unavailable',
      receipt: receiptCheck.receipt,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: `galileo_health_${healthRes.code}`,
    };
  }

  const healthCheck = verifyGalileoHealth(healthRes.data);
  if (!healthCheck.ok) {
    return {
      status: 'index_pending',
      receipt: receiptCheck.receipt,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: healthCheck.code,
    };
  }

  if (healthCheck.health.status === 'index_pending') {
    return {
      status: 'index_pending',
      receipt: receiptCheck.receipt,
      galileoHealth: healthCheck.health,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: 'index_pending',
    };
  }

  const nullRes = await wire.requestJson({
    url: `${galileoBase}/nullifying-transactions`,
    method: 'POST',
    body: JSON.stringify({ nullifiers: [receiptCheck.receipt.publicNullifier] }),
    maxBytes: BYTE_LIMITS.galileo,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `galileo-tag:${galileoBase}`,
  });
  if (!nullRes.ok) {
    return {
      status: 'unavailable',
      receipt: receiptCheck.receipt,
      galileoHealth: healthCheck.health,
      galileoMatched: false,
      observedAtSec: nowSec(),
      reason: `galileo_query_${nullRes.code}`,
    };
  }

  const matchCheck = verifyGalileoNullifyingResponse(nullRes.data, receiptCheck.receipt);
  return {
    status: matchCheck.matched ? 'verified' : 'unconfirmed',
    receipt: receiptCheck.receipt,
    galileoHealth: healthCheck.health,
    galileoMatched: matchCheck.matched,
    observedAtSec: nowSec(),
    ...(matchCheck.reason ? { reason: matchCheck.reason } : {}),
  };
}
