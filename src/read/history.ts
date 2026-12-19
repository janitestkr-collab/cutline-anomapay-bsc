import { decodeEventLog, encodeAbiParameters, type Hex } from 'viem';
import { z } from './zod-jitless.ts';
import {
  ACTION_EXECUTED_DATA_PARAMS,
  ACTION_EXECUTED_TOPIC_COUNT,
  PROTOCOL_ADAPTER_EVENT_ABI,
  TOPIC_ACTION_EXECUTED,
  TOPIC_TRANSACTION_EXECUTED,
  TRANSACTION_EXECUTED_TOPIC_COUNT,
} from './abi.ts';
import { indexRpcBatchResponse, parseHexQuantityToNumber } from './bsc.ts';
import { ALLOWED_UPSTREAMS, PINS, addressesMatch, isHexNoPrefix } from './registry.ts';
import { BYTE_LIMITS, INSPECTOR_TIMEOUT_MS, ReadWireClient } from './wire.ts';

export const EXAMPLE_RECEIPT_TX_HASH = PINS.exampleReceiptTxHash;
export const MAX_RECEIPT_NULLIFIERS = 32;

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
  removed: z.boolean(),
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

export interface VerifiedDynamicReceipt {
  readonly transactionHash: Hex;
  readonly to: `0x${string}`;
  readonly blockNumber: number;
  readonly blockNumberHex: Hex;
  readonly blockHash: Hex;
  readonly blockTimestampSec: number;
  readonly protocolTransactionId: Hex;
  readonly actionCount: number;
  readonly actionTreeRoots: readonly Hex[];
  readonly nullifiers: readonly Hex[];
  readonly commitments: readonly Hex[];
  readonly txExecutedLogIndex: number;
  readonly actionExecutedLogIndices: readonly number[];
}

export interface GalileoHealthSummary {
  readonly status: 'ok' | 'index_pending';
  readonly apiVersion: string;
  readonly blockHeight: number;
  readonly latestProcessedBlock: number;
  readonly blockLag: number;
}

export type ReceiptInspectionStatus =
  | 'matched'
  | 'index_pending'
  | 'unconfirmed'
  | 'index_unavailable'
  | 'unavailable_or_pending'
  | 'reverted'
  | 'outside_scope'
  | 'unsupported_structure'
  | 'not_queryable'
  | 'rpc_unavailable'
  | 'invalid_hash';

export interface ReceiptInspectionRecord {
  readonly status: ReceiptInspectionStatus;
  readonly label: string;
  readonly receipt: VerifiedDynamicReceipt | null;
  readonly galileoHealth: GalileoHealthSummary | null;
  readonly matchedNullifiers: number;
  readonly totalNullifiers: number;
  readonly observedAtSec: number;
  readonly rpcEndpoint: string | null;
  readonly reason?: string;
  readonly retryAfterSec?: number;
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

/**
 * Validate pasted BSC transaction hash input (§2.3 #1, T54):
 * strips ONLY leading/trailing whitespace, then requires exact ^0x[0-9a-fA-F]{64}$.
 */
export function parseReceiptTxHashInput(
  raw: string,
): { readonly ok: true; readonly txHash: Hex } | { readonly ok: false; readonly code: string; readonly detail: string } {
  const trimmed = raw.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    return {
      ok: false,
      code: 'invalid_tx_hash',
      detail: 'Enter a 66-character 0x BSC transaction hash.',
    };
  }
  return { ok: true, txHash: trimmed.toLowerCase() as Hex };
}

export type DynamicReceiptCheckResult =
  | { readonly ok: true; readonly receipt: VerifiedDynamicReceipt }
  | {
      readonly ok: false;
      readonly status:
        | 'unavailable_or_pending'
        | 'reverted'
        | 'outside_scope'
        | 'unsupported_structure'
        | 'not_queryable'
        | 'rpc_unavailable';
      readonly code: string;
      readonly detail: string;
    };

/**
 * Dynamic BSC ProtocolAdapter receipt verifier (§2.3 #2–#3, T55–T57).
 * Does NOT hardcode any example hash/block/logIndex constants.
 */
export function verifyProtocolAdapterReceipt(params: {
  readonly requestedTxHash: Hex;
  readonly chainIdHex: unknown;
  readonly receiptRaw: unknown;
  readonly blockRaw: unknown;
}): DynamicReceiptCheckResult {
  if (typeof params.chainIdHex !== 'string' || parseHexQuantityToNumber(params.chainIdHex) !== PINS.chainId) {
    return {
      ok: false,
      status: 'rpc_unavailable',
      code: 'receipt_chain_mismatch',
      detail: 'BSC RPC chainId is not 56.',
    };
  }

  if (params.receiptRaw === null || params.receiptRaw === undefined) {
    return {
      ok: false,
      status: 'unavailable_or_pending',
      code: 'receipt_not_found',
      detail: 'Receipt unavailable or pending',
    };
  }

  const receiptParsed = RawReceiptSchema.safeParse(params.receiptRaw);
  const blockParsed = RawBlockSchema.safeParse(params.blockRaw);
  if (!receiptParsed.success || !blockParsed.success) {
    return {
      ok: false,
      status: 'rpc_unavailable',
      code: 'receipt_schema_invalid',
      detail: 'BSC receipt or block header malformed.',
    };
  }

  const receipt = receiptParsed.data;
  const block = blockParsed.data;

  if (receipt.transactionHash.toLowerCase() !== params.requestedTxHash.toLowerCase()) {
    return {
      ok: false,
      status: 'rpc_unavailable',
      code: 'receipt_hash_mismatch',
      detail: 'Returned receipt hash disagrees with requested transaction hash.',
    };
  }

  const txStatus = parseHexQuantityToNumber(receipt.status);
  if (txStatus !== 1) {
    return {
      ok: false,
      status: 'reverted',
      code: 'receipt_reverted',
      detail: 'Reverted',
    };
  }

  const receiptBlockNum = parseHexQuantityToNumber(receipt.blockNumber);
  const blockNum = parseHexQuantityToNumber(block.number);
  const blockTimestampSec = parseHexQuantityToNumber(block.timestamp);
  if (
    receiptBlockNum === null ||
    receiptBlockNum <= 0 ||
    blockNum !== receiptBlockNum ||
    blockTimestampSec === null ||
    blockTimestampSec <= 0 ||
    block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
  ) {
    return {
      ok: false,
      status: 'rpc_unavailable',
      code: 'receipt_block_mismatch',
      detail: 'Receipt blockNumber or blockHash disagrees with block header.',
    };
  }

  if (!receipt.to || !addressesMatch(receipt.to, PINS.protocolAdapterAddress)) {
    return {
      ok: false,
      status: 'outside_scope',
      code: 'outside_direct_adapter_scope',
      detail: `Outside direct adapter scope (Cutline verifies direct calls to BSC ProtocolAdapter ${PINS.protocolAdapterAddress.slice(0, 6)}\u2026${PINS.protocolAdapterAddress.slice(-4)}).`,
    };
  }

  // Verify logIndex uniqueness and log context across the receipt, and strictly decode known PA events
  const seenLogIndices = new Set<number>();
  const actionIndices: number[] = [];
  const actionTreeRoots: Hex[] = [];
  const nullifiers: Hex[] = [];
  const nullifierSet = new Set<string>();
  const commitments: Hex[] = [];
  let txExecutedLogIndex: number | null = null;
  let protocolTransactionId: Hex | null = null;

  for (const log of receipt.logs) {
    const logIndex = parseHexQuantityToNumber(log.logIndex);
    if (logIndex === null || seenLogIndices.has(logIndex)) {
      return {
        ok: false,
        status: 'unsupported_structure',
        code: 'receipt_duplicate_log_index',
        detail: 'Unsupported receipt structure',
      };
    }
    seenLogIndices.add(logIndex);

    if (log.removed !== false) {
      return {
        ok: false,
        status: 'rpc_unavailable',
        code: 'receipt_log_removed',
        detail: 'Receipt contains removed log.',
      };
    }

    const logBlockNum = parseHexQuantityToNumber(log.blockNumber);
    if (
      logBlockNum !== receiptBlockNum ||
      log.transactionHash.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
      log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase()
    ) {
      return {
        ok: false,
        status: 'rpc_unavailable',
        code: 'receipt_log_context_mismatch',
        detail: 'Log blockNumber, transactionHash, or blockHash mismatch.',
      };
    }

    if (!addressesMatch(log.address, PINS.protocolAdapterAddress)) {
      continue;
    }

    const topic0 = log.topics[0]!.toLowerCase();
    if (topic0 !== TOPIC_ACTION_EXECUTED && topic0 !== TOPIC_TRANSACTION_EXECUTED) {
      // Unrelated event topic from PA is ignored (§2.3 #3)
      continue;
    }

    // Strict event wire-framing check before decoding (§2.3 #3):
    // TransactionExecuted has exactly 1 indexed bytes32 (2 topics) and empty 0x data.
    // ActionExecuted has 0 indexed args (1 topic) and canonical ABI data with zero trailing bytes.
    if (topic0 === TOPIC_TRANSACTION_EXECUTED) {
      if (log.topics.length !== TRANSACTION_EXECUTED_TOPIC_COUNT || log.data.toLowerCase() !== '0x') {
        return {
          ok: false,
          status: 'unsupported_structure',
          code: 'receipt_corrupt_tx_executed_framing',
          detail: 'Unsupported receipt structure',
        };
      }
    } else if (log.topics.length !== ACTION_EXECUTED_TOPIC_COUNT || log.data.toLowerCase() === '0x') {
      return {
        ok: false,
        status: 'unsupported_structure',
        code: 'receipt_corrupt_action_executed_framing',
        detail: 'Unsupported receipt structure',
      };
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
      return {
        ok: false,
        status: 'unsupported_structure',
        code: 'receipt_corrupt_pa_event',
        detail: 'Unsupported receipt structure',
      };
    }

    if (decoded.eventName === 'TransactionExecuted') {
      if (protocolTransactionId !== null) {
        return {
          ok: false,
          status: 'unsupported_structure',
          code: 'receipt_multiple_tx_executed',
          detail: 'Unsupported receipt structure',
        };
      }
      if (decoded.args.transactionId.toLowerCase() !== log.topics[1]!.toLowerCase()) {
        return {
          ok: false,
          status: 'unsupported_structure',
          code: 'receipt_corrupt_tx_executed_framing',
          detail: 'Unsupported receipt structure',
        };
      }
      protocolTransactionId = decoded.args.transactionId.toLowerCase() as Hex;
      txExecutedLogIndex = logIndex;
    } else if (decoded.eventName === 'ActionExecuted') {
      const canonicalData = encodeAbiParameters(ACTION_EXECUTED_DATA_PARAMS, [
        decoded.args.actionTreeRoot,
        decoded.args.nullifiers,
        decoded.args.consumedLogicRefs,
        decoded.args.commitments,
        decoded.args.createdLogicRefs,
      ]);
      if (canonicalData.toLowerCase() !== log.data.toLowerCase()) {
        return {
          ok: false,
          status: 'unsupported_structure',
          code: 'receipt_noncanonical_action_data',
          detail: 'Unsupported receipt structure',
        };
      }
      actionIndices.push(logIndex);
      actionTreeRoots.push(decoded.args.actionTreeRoot.toLowerCase() as Hex);
      for (const nf of decoded.args.nullifiers) {
        const normNf = nf.toLowerCase() as Hex;
        if (nullifierSet.has(normNf)) {
          return {
            ok: false,
            status: 'unsupported_structure',
            code: 'receipt_duplicate_nullifier',
            detail: 'Unsupported receipt structure',
          };
        }
        nullifierSet.add(normNf);
        nullifiers.push(normNf);
      }
      for (const cm of decoded.args.commitments) {
        commitments.push(cm.toLowerCase() as Hex);
      }
    }
  }

  // Must have >= 1 ActionExecuted strictly BEFORE === 1 TransactionExecuted (§2.3 #3, T57)
  if (
    protocolTransactionId === null ||
    txExecutedLogIndex === null ||
    actionIndices.length === 0
  ) {
    return {
      ok: false,
      status: 'unsupported_structure',
      code: 'receipt_events_missing',
      detail: 'Unsupported receipt structure',
    };
  }

  for (const actIdx of actionIndices) {
    if (actIdx >= txExecutedLogIndex) {
      return {
        ok: false,
        status: 'unsupported_structure',
        code: 'receipt_event_order_invalid',
        detail: 'Unsupported receipt structure',
      };
    }
  }

  // Must not confuse protocolTransactionId with EVM transactionHash
  if (protocolTransactionId === receipt.transactionHash.toLowerCase()) {
    return {
      ok: false,
      status: 'unsupported_structure',
      code: 'receipt_tx_id_equals_evm_hash',
      detail: 'Unsupported receipt structure',
    };
  }

  if (nullifiers.length === 0 || nullifiers.length > MAX_RECEIPT_NULLIFIERS) {
    return {
      ok: false,
      status: 'not_queryable',
      code: nullifiers.length === 0 ? 'receipt_empty_nullifiers' : 'receipt_too_many_nullifiers',
      detail:
        nullifiers.length === 0
          ? 'No public nullifiers to query.'
          : `Nullifier count (${nullifiers.length}) exceeds query cap of ${MAX_RECEIPT_NULLIFIERS}.`,
    };
  }

  return {
    ok: true,
    receipt: {
      transactionHash: receipt.transactionHash.toLowerCase() as Hex,
      to: receipt.to as `0x${string}`,
      blockNumber: receiptBlockNum,
      blockNumberHex: receipt.blockNumber as Hex,
      blockHash: receipt.blockHash.toLowerCase() as Hex,
      blockTimestampSec,
      protocolTransactionId,
      actionCount: actionIndices.length,
      actionTreeRoots,
      nullifiers,
      commitments,
      txExecutedLogIndex,
      actionExecutedLogIndices: actionIndices,
    },
  };
}

/**
 * Verify Galileo /health response against the receipt's actual block height (§2.3 #4, T58).
 */
export function verifyGalileoHealthForBlock(
  raw: unknown,
  receiptBlockNumber: number,
): { readonly ok: true; readonly health: GalileoHealthSummary } | { readonly ok: false; readonly code: string } {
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
  if (row.block_height < row.latest_processed_block) {
    return { ok: false, code: 'galileo_progress_inconsistent' };
  }
  const blockLag = row.block_height - row.latest_processed_block;
  const caughtUp = status === 'ok' && row.latest_processed_block >= receiptBlockNumber;

  return {
    ok: true,
    health: {
      status: caughtUp ? 'ok' : 'index_pending',
      apiVersion: api_version,
      blockHeight: row.block_height,
      latestProcessedBlock: row.latest_processed_block,
      blockLag,
    },
  };
}

/**
 * Strict 1-to-1 bijection check between receipt nullifiers and Galileo chain-56 rows (§2.3 #4, T56, T58).
 * Rejects missing tags, duplicate rows, extra unexpected tags, or mismatched txHash/block/timestamp.
 */
export function verifyGalileoNullifiersSet(
  raw: unknown,
  receipt: VerifiedDynamicReceipt,
): {
  readonly matched: boolean;
  readonly matchedCount: number;
  readonly totalCount: number;
  readonly reason?: string;
} {
  const totalCount = receipt.nullifiers.length;
  const parsed = GalileoNullifyingResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { matched: false, matchedCount: 0, totalCount, reason: 'galileo_schema_invalid' };
  }

  const expectedSet = new Set<string>(receipt.nullifiers.map((n) => n.toLowerCase()));
  const seenMatched = new Set<string>();
  let totalChain56Rows = 0;

  for (const chainRow of parsed.data) {
    if (chainRow.chain_id !== PINS.chainId) {
      continue;
    }
    for (const item of chainRow.nullifiers) {
      totalChain56Rows++;
      const normTag = normalizeBytes32Hex(item.tag);
      const normTx = normalizeBytes32Hex(item.transaction_hash);
      if (!normTag || !normTx) {
        return { matched: false, matchedCount: seenMatched.size, totalCount, reason: 'galileo_invalid_hex' };
      }
      if (!expectedSet.has(normTag)) {
        return { matched: false, matchedCount: seenMatched.size, totalCount, reason: 'galileo_unexpected_tag' };
      }
      if (seenMatched.has(normTag)) {
        return { matched: false, matchedCount: seenMatched.size, totalCount, reason: 'galileo_duplicate_tag' };
      }
      if (
        normTx !== receipt.transactionHash ||
        item.block !== receipt.blockNumber ||
        item.timestamp !== receipt.blockTimestampSec
      ) {
        return { matched: false, matchedCount: seenMatched.size, totalCount, reason: 'galileo_context_mismatch' };
      }
      seenMatched.add(normTag);
    }
  }

  if (seenMatched.size === totalCount && totalChain56Rows === totalCount) {
    return { matched: true, matchedCount: totalCount, totalCount };
  }

  return {
    matched: false,
    matchedCount: seenMatched.size,
    totalCount,
    reason: 'galileo_partial_or_missing',
  };
}

const RPC_FALLBACK_CODES = new Set<string>([
  'rpc_network_error',
  'rpc_timeout',
  'rpc_http_error',
  'rpc_not_json',
  'rpc_body_too_large',
  'rpc_redirect_blocked',
  'rpc_forbidden',
  'rpc_upstream_error',
  'rpc_batch_not_array',
]);

async function fetchReceiptAndBlockFromRpc(
  wire: ReadWireClient,
  rpcUrl: string,
  txHash: Hex,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly receipt: VerifiedDynamicReceipt; readonly rpcEndpoint: string }
  | {
      readonly ok: false;
      readonly status:
        | 'unavailable_or_pending'
        | 'reverted'
        | 'outside_scope'
        | 'unsupported_structure'
        | 'not_queryable'
        | 'rpc_unavailable';
      readonly code: string;
      readonly detail: string;
      readonly retryAfterSec?: number;
    }
> {
  // Step 1: chainId + eth_getTransactionReceipt(txHash)
  const step1Req = [
    { jsonrpc: '2.0', id: 201, method: 'eth_chainId', params: [] },
    { jsonrpc: '2.0', id: 202, method: 'eth_getTransactionReceipt', params: [txHash] },
  ];
  const step1Res = await wire.requestJson({
    url: rpcUrl,
    method: 'POST',
    body: JSON.stringify(step1Req),
    maxBytes: BYTE_LIMITS.rpcBatch,
    ...(signal ? { signal } : {}),
    rateLimitKey: `inspector-rpc:${rpcUrl}`,
  });
  if (!step1Res.ok) {
    return {
      ok: false,
      status: 'rpc_unavailable',
      code: `rpc_${step1Res.code}`,
      detail: 'Could not reach BSC RPC for receipt lookup.',
      ...(step1Res.retryAfterSec !== undefined ? { retryAfterSec: step1Res.retryAfterSec } : {}),
    };
  }

  const indexed1 = indexRpcBatchResponse(step1Res.data, [201, 202], { allowNullIds: [202] });
  if (!indexed1.ok) {
    return { ok: false, status: 'rpc_unavailable', code: indexed1.code, detail: indexed1.detail };
  }

  const chainIdHex = indexed1.byId.get(201);
  const receiptRaw = indexed1.byId.get(202);
  if (typeof chainIdHex !== 'string' || parseHexQuantityToNumber(chainIdHex) !== PINS.chainId) {
    return { ok: false, status: 'rpc_unavailable', code: 'receipt_chain_mismatch', detail: 'BSC RPC chainId is not 56.' };
  }
  if (receiptRaw === null) {
    return {
      ok: false,
      status: 'unavailable_or_pending',
      code: 'receipt_not_found',
      detail: 'Receipt unavailable or pending',
    };
  }

  const receiptPre = RawReceiptSchema.safeParse(receiptRaw);
  if (!receiptPre.success) {
    return { ok: false, status: 'rpc_unavailable', code: 'receipt_schema_invalid', detail: 'Receipt schema invalid.' };
  }

  // Step 2: eth_getBlockByNumber(receipt.blockNumber, false)
  const step2Req = [
    { jsonrpc: '2.0', id: 203, method: 'eth_getBlockByNumber', params: [receiptPre.data.blockNumber, false] },
  ];
  const step2Res = await wire.requestJson({
    url: rpcUrl,
    method: 'POST',
    body: JSON.stringify(step2Req),
    maxBytes: BYTE_LIMITS.rpcBatch,
    ...(signal ? { signal } : {}),
    rateLimitKey: `inspector-rpc:${rpcUrl}`,
  });
  if (!step2Res.ok) {
    return {
      ok: false,
      status: 'rpc_unavailable',
      code: `rpc_${step2Res.code}`,
      detail: 'Could not read block header for receipt.',
      ...(step2Res.retryAfterSec !== undefined ? { retryAfterSec: step2Res.retryAfterSec } : {}),
    };
  }

  const indexed2 = indexRpcBatchResponse(step2Res.data, [203]);
  if (!indexed2.ok) {
    return { ok: false, status: 'rpc_unavailable', code: indexed2.code, detail: indexed2.detail };
  }

  const checked = verifyProtocolAdapterReceipt({
    requestedTxHash: txHash,
    chainIdHex,
    receiptRaw,
    blockRaw: indexed2.byId.get(203),
  });
  if (!checked.ok) {
    return checked;
  }

  return { ok: true, receipt: checked.receipt, rpcEndpoint: rpcUrl };
}

/**
 * End-to-end dynamic BSC ProtocolAdapter receipt + Galileo n/n verifier (§2.3, T54–T58, L06).
 * Performs final block header re-check before ever reporting "Galileo matched n/n".
 */
export async function inspectBscReceipt(
  wire: ReadWireClient,
  rawTxHash: string,
  options?: {
    readonly rpcUrl?: string;
    readonly fallbackRpcUrl?: string;
    readonly disableFallback?: boolean;
    readonly galileoBaseUrl?: string;
    readonly signal?: AbortSignal;
    readonly nowSec?: () => number;
  },
): Promise<ReceiptInspectionRecord> {
  const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const parsedHash = parseReceiptTxHashInput(rawTxHash);
  if (!parsedHash.ok) {
    return {
      status: 'invalid_hash',
      label: parsedHash.detail,
      receipt: null,
      galileoHealth: null,
      matchedNullifiers: 0,
      totalNullifiers: 0,
      observedAtSec: nowSec(),
      rpcEndpoint: null,
      reason: parsedHash.code,
    };
  }

  const primaryRpc = options?.rpcUrl ?? ALLOWED_UPSTREAMS.bscPrimaryRpc;
  const fallbackRpc = options?.fallbackRpcUrl ?? ALLOWED_UPSTREAMS.bscSecondaryRpc;
  const galileoBase = options?.galileoBaseUrl ?? ALLOWED_UPSTREAMS.galileoBase;

  let rpcResult = await fetchReceiptAndBlockFromRpc(wire, primaryRpc, parsedHash.txHash, options?.signal);
  if (
    !rpcResult.ok &&
    !options?.disableFallback &&
    primaryRpc !== fallbackRpc &&
    !(options?.signal?.aborted) &&
    RPC_FALLBACK_CODES.has(rpcResult.code)
  ) {
    rpcResult = await fetchReceiptAndBlockFromRpc(wire, fallbackRpc, parsedHash.txHash, options?.signal);
  }

  if (!rpcResult.ok) {
    return {
      status: rpcResult.status,
      label: rpcResult.detail,
      receipt: null,
      galileoHealth: null,
      matchedNullifiers: 0,
      totalNullifiers: 0,
      observedAtSec: nowSec(),
      rpcEndpoint: null,
      reason: rpcResult.code,
      ...(rpcResult.retryAfterSec !== undefined ? { retryAfterSec: rpcResult.retryAfterSec } : {}),
    };
  }

  const { receipt, rpcEndpoint } = rpcResult;
  const totalNullifiers = receipt.nullifiers.length;

  // Step 3: Galileo /health
  const healthRes = await wire.requestJson({
    url: `${galileoBase}/health`,
    method: 'GET',
    maxBytes: BYTE_LIMITS.galileo,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `galileo-health:${galileoBase}`,
  });
  if (!healthRes.ok) {
    return {
      status: 'index_unavailable',
      label: 'Index unavailable',
      receipt,
      galileoHealth: null,
      matchedNullifiers: 0,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      reason: `galileo_health_${healthRes.code}`,
      ...(healthRes.retryAfterSec !== undefined ? { retryAfterSec: healthRes.retryAfterSec } : {}),
    };
  }

  const healthCheck = verifyGalileoHealthForBlock(healthRes.data, receipt.blockNumber);
  if (!healthCheck.ok) {
    return {
      status: 'index_unavailable',
      label: 'Index unavailable',
      receipt,
      galileoHealth: null,
      matchedNullifiers: 0,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      reason: healthCheck.code,
    };
  }

  if (healthCheck.health.status === 'index_pending') {
    return {
      status: 'index_pending',
      label: 'Index pending',
      receipt,
      galileoHealth: healthCheck.health,
      matchedNullifiers: 0,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      reason: 'index_pending',
    };
  }

  // Step 4: Galileo POST /nullifying-transactions with ONLY public nullifiers (never commitments)
  const nullRes = await wire.requestJson({
    url: `${galileoBase}/nullifying-transactions`,
    method: 'POST',
    body: JSON.stringify({ nullifiers: receipt.nullifiers }),
    maxBytes: BYTE_LIMITS.galileo,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `galileo-tag:${galileoBase}`,
  });
  if (!nullRes.ok) {
    return {
      status: 'index_unavailable',
      label: 'Index unavailable',
      receipt,
      galileoHealth: healthCheck.health,
      matchedNullifiers: 0,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      reason: `galileo_query_${nullRes.code}`,
      ...(nullRes.retryAfterSec !== undefined ? { retryAfterSec: nullRes.retryAfterSec } : {}),
    };
  }

  const matchCheck = verifyGalileoNullifiersSet(nullRes.data, receipt);
  if (!matchCheck.matched) {
    return {
      status: 'unconfirmed',
      label: 'Unconfirmed',
      receipt,
      galileoHealth: healthCheck.health,
      matchedNullifiers: matchCheck.matchedCount,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      ...(matchCheck.reason ? { reason: matchCheck.reason } : {}),
    };
  }

  // Step 5: Final block header re-check before declaring "Galileo matched n/n" (§2.3 #4)
  const postHeaderReq = [
    { jsonrpc: '2.0', id: 204, method: 'eth_getBlockByNumber', params: [receipt.blockNumberHex, false] },
  ];
  const postHeaderRes = await wire.requestJson({
    url: rpcEndpoint,
    method: 'POST',
    body: JSON.stringify(postHeaderReq),
    maxBytes: BYTE_LIMITS.rpcBatch,
    ...(options?.signal ? { signal: options.signal } : {}),
    rateLimitKey: `inspector-rpc:${rpcEndpoint}`,
  });
  if (!postHeaderRes.ok) {
    return {
      status: 'unconfirmed',
      label: 'Unconfirmed',
      receipt,
      galileoHealth: healthCheck.health,
      matchedNullifiers: 0,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      reason: `post_header_${postHeaderRes.code}`,
      ...(postHeaderRes.retryAfterSec !== undefined ? { retryAfterSec: postHeaderRes.retryAfterSec } : {}),
    };
  }

  const postIndexed = indexRpcBatchResponse(postHeaderRes.data, [204]);
  const postBlockParsed = postIndexed.ok ? RawBlockSchema.safeParse(postIndexed.byId.get(204)) : null;
  if (
    !postBlockParsed ||
    !postBlockParsed.success ||
    postBlockParsed.data.hash.toLowerCase() !== receipt.blockHash ||
    parseHexQuantityToNumber(postBlockParsed.data.number) !== receipt.blockNumber ||
    parseHexQuantityToNumber(postBlockParsed.data.timestamp) !== receipt.blockTimestampSec
  ) {
    return {
      status: 'unconfirmed',
      label: 'Unconfirmed',
      receipt,
      galileoHealth: healthCheck.health,
      matchedNullifiers: 0,
      totalNullifiers,
      observedAtSec: nowSec(),
      rpcEndpoint,
      reason: 'receipt_reorg_detected',
    };
  }

  return {
    status: 'matched',
    label: `Galileo matched ${matchCheck.matchedCount}/${totalNullifiers}`,
    receipt,
    galileoHealth: healthCheck.health,
    matchedNullifiers: matchCheck.matchedCount,
    totalNullifiers,
    observedAtSec: nowSec(),
    rpcEndpoint,
  };
}

/**
 * Bound a receipt inspection with its own independent timeout linked to an optional parent AbortSignal (§2.2).
 */
export async function runWithInspectorTimeout(
  task: (signal: AbortSignal) => Promise<ReceiptInspectionRecord>,
  options?: {
    readonly parentSignal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly nowSec?: () => number;
  },
): Promise<ReceiptInspectionRecord> {
  const timeoutMs = options?.timeoutMs ?? INSPECTOR_TIMEOUT_MS;
  const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => controller.abort();
  if (options?.parentSignal) {
    if (options.parentSignal.aborted) {
      return {
        status: 'rpc_unavailable',
        label: 'Receipt lookup cancelled',
        receipt: null,
        galileoHealth: null,
        matchedNullifiers: 0,
        totalNullifiers: 0,
        observedAtSec: nowSec(),
        rpcEndpoint: null,
        reason: 'inspector_aborted',
      };
    }
    options.parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const result = await task(controller.signal);
    if (timedOut && result.status === 'rpc_unavailable' && result.retryAfterSec === undefined) {
      return {
        ...result,
        label: 'Receipt lookup timed out',
        reason: 'inspector_timeout',
      };
    }
    return result;
  } catch {
    return {
      status: 'rpc_unavailable',
      label: timedOut ? 'Receipt lookup timed out' : 'Receipt lookup unavailable',
      receipt: null,
      galileoHealth: null,
      matchedNullifiers: 0,
      totalNullifiers: 0,
      observedAtSec: nowSec(),
      rpcEndpoint: null,
      reason: timedOut ? 'inspector_timeout' : 'inspector_error',
    };
  } finally {
    clearTimeout(timer);
    if (options?.parentSignal) {
      options.parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}
