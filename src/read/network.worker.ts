/// <reference lib="webworker" />
/**
 * Dedicated read-only network worker for Cutline v2 (§2.1–§2.3, §3).
 * - Direct reads ONLY (v1 relay disabled).
 * - Strict Zod schemas on `start_compare` and isolated `inspect_receipt` commands.
 * - Computes `callDigest` via pure WebCrypto SHA-256 (zero WASM imports in network.worker).
 * - Sends ONE batch message containing 1–2 verified provider quotes + config over a single-use
 *   MessagePort directly to arm.worker, closes port immediately, and posts ONLY safe summaries to UI.
 * - Never exposes raw txData, quoteId, keys, witnesses, or payloads to the main thread.
 */

import { z } from './zod-jitless.ts';
import {
  ALLOWED_UPSTREAMS,
  IntentSchema, AmountSchema, projectCatalog,
  type CatalogAsset, type ProjectedBscConfig,
  buildQuoteUrl,
  buildTokenPriceUrl,
  computeSwapCallsDigest,
  projectBscConfiguration,
  verifyQuoteBatchResponse,
  verifyTokenPriceResponse,
  type AssetId,
  type Intent,
  type PresetUsdt,
  type ProviderId,
  type VerifiedTokenPrice,
} from './registry.ts';
import {
  BYTE_LIMITS,
  GENERATION_TIMEOUT_MS,
  INSPECTOR_TIMEOUT_MS,
  ReadWireClient,
} from './wire.ts';
import { sizeRow, sizesFor, type SizeRow } from '../decision/ladder.ts';
import { fetchBscLiveState } from './bsc.ts';
import {
  inspectBscReceipt,
  runWithInspectorTimeout,
  type ReceiptInspectionRecord,
} from './history.ts';
import {
  getCommonMonoMs,
  type ProviderAvailabilitySummary,
  type PublicBscSummary,
  type PublicProviderQuoteSummary,
  type QuoteBuildBinding,
} from '../decision/state.ts';

function generateBindingToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const CooldownsSchema = z.record(z.string().max(256), z.number().finite().positive()).optional();

export const StartCompareSchema = z
  .object({
    type: z.literal('start_compare'),
    generation: z.number().int().positive(),
    intent: IntentSchema,
    cooldowns: CooldownsSchema,
  })
  .strict();

const SizesSchema = StartCompareSchema.extend({
  type: z.literal('compare_sizes'),
  custom: AmountSchema.optional(),
});

export const CancelCompareSchema = z
  .object({
    type: z.literal('cancel_compare'),
    generation: z.number().int().positive(),
  })
  .strict();

export const InspectReceiptSchema = z
  .object({
    type: z.literal('inspect_receipt'),
    requestId: z.number().int().positive(),
    txHash: z.string().max(128),
    cooldowns: CooldownsSchema,
  })
  .strict();

export const CancelReceiptSchema = z
  .object({
    type: z.literal('cancel_receipt'),
    requestId: z.number().int().positive(),
  })
  .strict();

export type NetworkWorkerOutMessage =
  | { type: 'catalog'; generation: number; assets: CatalogAsset[] }
  | { type: 'sizes'; generation: number; rows: SizeRow[]; price: VerifiedTokenPrice | null; cooldowns: Readonly<Record<string, number>> }
  | {
      readonly type: 'compare_read_ready';
      readonly generation: number;
      readonly asset: AssetId;
      readonly preset: PresetUsdt;
      readonly bsc: PublicBscSummary;
      readonly price: VerifiedTokenPrice | null;
      readonly supportedProviders: readonly ProviderId[];
      readonly providerStatuses: Readonly<Record<ProviderId, ProviderAvailabilitySummary>>;
      readonly unknownProviders: readonly string[];
      readonly quotes: Partial<Readonly<Record<ProviderId, PublicProviderQuoteSummary>>>;
      readonly cooldowns: Readonly<Record<string, number>>;
    }
  | {
      readonly type: 'compare_read_error';
      readonly generation: number;
      readonly code: string;
      readonly detail: string;
      readonly retryAfterSec?: number;
      readonly bsc?: PublicBscSummary;
      readonly cooldowns: Readonly<Record<string, number>>;
    }
  | {
      readonly type: 'receipt_result';
      readonly requestId: number;
      readonly record: ReceiptInspectionRecord;
      readonly cooldowns: Readonly<Record<string, number>>;
    };

const isWorkerContext =
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' &&
  typeof (self as unknown as { importScripts?: unknown }).importScripts === 'function';

if (isWorkerContext) {
  const ctx = self as unknown as DedicatedWorkerGlobalScope;
  const wire = new ReadWireClient();

  let activeCompareController: AbortController | null = null;
  let activeCompareGeneration = 0;

  let activeInspectorController: AbortController | null = null;
  let activeInspectorRequestId = 0;

  const post = (msg: NetworkWorkerOutMessage): void => {
    ctx.postMessage(msg);
  };

  function readQuote(config: ProjectedBscConfig, preset: PresetUsdt, signal: AbortSignal) {
    const key = `quote:${config.asset}:${preset}`;
    return wire.requestJson({
      url: buildQuoteUrl(config.tokenB, preset), method: 'GET', maxBytes: BYTE_LIMITS.quote,
      signal, dedupeKey: key, rateLimitKey: key,
    });
  }

  async function runCompareGeneration(
    generation: number,
    intent: Intent,
    armPort: MessagePort | undefined,
    sizes?: PresetUsdt[],
  ): Promise<void> {
    if (activeCompareController) {
      activeCompareController.abort();
    }
    activeCompareGeneration = generation;
    const controller = new AbortController();
    activeCompareController = controller;
    let timedOut = false;

    const genTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, GENERATION_TIMEOUT_MS);

    const isCurrent = () => activeCompareGeneration === generation && !controller.signal.aborted;

    const emitTimeoutIfActive = () => {
      armPort?.close();
      if (timedOut && activeCompareGeneration === generation) {
        post({
          type: 'compare_read_error',
          generation,
          code: 'timeout',
          detail: 'Timed out reading BNB Chain and quotes.',
          cooldowns: wire.exportCooldowns(),
        });
      }
    };

    try {
      const configUrl = `${ALLOWED_UPSTREAMS.payBase}/configuration/all`;
      const bscRead = fetchBscLiveState(wire, { signal: controller.signal });
      const configRes = await wire.requestJson({
        url: configUrl, method: 'GET', maxBytes: BYTE_LIMITS.config, signal: controller.signal,
        dedupeKey: `config:${configUrl}`, rateLimitKey: `config:${configUrl}`,
      });

      if (!isCurrent()) {
        emitTimeoutIfActive();
        return;
      }

      if (!configRes.ok) {
        armPort?.close();
        post({
          type: 'compare_read_error',
          generation,
          code: configRes.code === 'rate_limited' ? 'rate_limited' : 'unavailable',
          detail:
            configRes.code === 'rate_limited'
              ? 'Rate limited by configuration endpoint.'
              : 'Could not read AnomaPay configuration.',
          ...(configRes.retryAfterSec !== undefined ? { retryAfterSec: configRes.retryAfterSec } : {}),
          cooldowns: wire.exportCooldowns(),
        });
        return;
      }

      if (!sizes) post({ type: 'catalog', generation, assets: projectCatalog(configRes.data) });
      const projected = projectBscConfiguration(configRes.data, intent.asset, intent.token);
      if (!projected.ok) {
        armPort?.close();
        post({
          type: 'compare_read_error',
          generation,
          code: 'unsupported',
          detail: projected.detail,
          cooldowns: wire.exportCooldowns(),
        });
        return;
      }

      const output = projected.config.tokenB;
      const priceRead = wire.requestJson({
        url: buildTokenPriceUrl(output), method: 'GET', maxBytes: BYTE_LIMITS.price,
        signal: controller.signal, dedupeKey: `price:${intent.asset}`, rateLimitKey: `price:${intent.asset}`,
      });
      const bscRes = await bscRead;
      if (!isCurrent()) return emitTimeoutIfActive();
      if (!bscRes.ok) {
        armPort?.close();
        post({
          type: 'compare_read_error',
          generation,
          code: bscRes.code === 'rpc_rate_limited' ? 'rate_limited' : 'unavailable',
          detail: bscRes.detail,
          ...(bscRes.retryAfterSec !== undefined ? { retryAfterSec: bscRes.retryAfterSec } : {}),
          cooldowns: wire.exportCooldowns(),
        });
        return;
      }

      const bscSummary: PublicBscSummary = {
        blockNumber: bscRes.state.blockNumber,
        blockHash: bscRes.state.blockHash,
        blockTimestampSec: bscRes.state.blockTimestampSec,
        commitmentCount: bscRes.state.commitmentCount,
        commitmentTreeDepth: bscRes.state.commitmentTreeDepth,
        latestCommitmentTreeRoot: bscRes.state.latestCommitmentTreeRoot,
        paused: bscRes.state.paused,
        riscZeroVerifierPaused: bscRes.state.riscZeroVerifierPaused,
        codeSizes: bscRes.state.codeSizes,
        observedAtSec: bscRes.state.observedAtSec,
        observedWallMs: bscRes.state.observedWallMs,
        observedMonoMs: bscRes.state.observedMonoMs,
        rpcEndpoint: bscRes.state.rpcEndpoint,
      };

      if (bscSummary.paused || bscSummary.riscZeroVerifierPaused) {
        armPort?.close();
        post({
          type: 'compare_read_error',
          generation,
          code: 'paused',
          detail: bscSummary.paused
            ? 'ProtocolAdapter is paused on BNB Chain.'
            : 'RISC Zero verifier is paused on BNB Chain.',
          bsc: bscSummary,
          cooldowns: wire.exportCooldowns(),
        });
        return;
      }

      const quoteReads = (sizes ?? [intent.preset]).map(size =>
        readQuote(projected.config, size, controller.signal).then(result => ({
          size, result, wall: Date.now(), mono: getCommonMonoMs(),
        })));
      const [priceRes, reads] = await Promise.all([priceRead, Promise.all(quoteReads)]);
      if (!isCurrent()) return emitTimeoutIfActive();
      const checkedPrice = priceRes.ok && verifyTokenPriceResponse(priceRes.data, output, Math.floor(Date.now() / 1000));
      const verifiedPrice = checkedPrice && checkedPrice.ok ? checkedPrice.price : null;
      if (sizes) {
        const rows = reads.map(({ size, result, wall }) => sizeRow(size, result.ok
          ? verifyQuoteBatchResponse(result.data, projected.config, size, Math.floor(wall / 1000))
          : undefined, projected.config.supportedProviders));
        post({ type: 'sizes', generation, rows, price: verifiedPrice, cooldowns: wire.exportCooldowns() });
        return;
      }

      const { result: quoteRes, wall: receivedWallMs, mono: receivedMonoMs } = reads[0]!;

      if (!quoteRes.ok) {
        armPort?.close();
        post({
          type: 'compare_read_error',
          generation,
          code: quoteRes.code === 'rate_limited' ? 'rate_limited' : 'unavailable',
          detail:
            quoteRes.code === 'rate_limited'
              ? 'Rate limited by quote endpoint.'
              : 'Could not fetch live swap quotes.',
          ...(quoteRes.retryAfterSec !== undefined ? { retryAfterSec: quoteRes.retryAfterSec } : {}),
          bsc: bscSummary,
          cooldowns: wire.exportCooldowns(),
        });
        return;
      }

      const receivedAtSec = Math.floor(receivedWallMs / 1000);

      const batch = verifyQuoteBatchResponse(
        quoteRes.data,
        projected.config,
        intent.preset,
        receivedAtSec,
      );
      if (!batch.ok) {
        armPort?.close();
        post({
          type: 'compare_read_error',
          generation,
          code: 'unsupported',
          detail: batch.detail,
          bsc: bscSummary,
          cooldowns: wire.exportCooldowns(),
        });
        return;
      }

      const providerStatuses: Record<ProviderId, ProviderAvailabilitySummary> = {
        fynd: { status: 'unavailable', code: 'quote_missing', detail: 'One quote unavailable' },
        bebop: { status: 'unavailable', code: 'quote_missing', detail: 'One quote unavailable' },
      };
      const publicQuotes: Partial<Record<ProviderId, PublicProviderQuoteSummary>> = {};
      const portItems: Array<{
        readonly bindingToken: string;
        readonly callDigest: `0x${string}`;
        readonly quote: (typeof batch.verifiedQuotes)[number];
      }> = [];

      for (const p of ['fynd', 'bebop'] as const) {
        const outcome = batch.providers[p];
        if (outcome.status === 'verified') {
          const q = outcome.quote;
          const callDigest = await computeSwapCallsDigest(projected.config, q);
          const bindingToken = generateBindingToken();
          const binding: QuoteBuildBinding = {
            generation,
            chainId: projected.config.chainId,
            asset: q.asset,
            provider: q.provider,
            sellAmount: q.sellAmount,
            buyAmount: q.buyAmount,
            minBuyAmount: q.minBuyAmount,
            expirySec: q.expirySec,
            router: q.txTo,
            selector: q.selector,
            callDigest,
            bindingToken,
          };

          providerStatuses[p] = { status: 'verified' };
          publicQuotes[p] = {
            provider: q.provider,
            asset: q.asset,
            preset: q.preset,
            pairLabel: `${q.preset} USDT → ${q.asset}`,
            sellSymbol: 'USDT',
            buySymbol: q.asset,
            sellAmount: q.sellAmount,
            buyAmount: q.buyAmount,
            minBuyAmount: q.minBuyAmount,
            router: q.txTo,
            selector: q.selector,
            ...(q.provider === 'bebop' ? { hooksCount: q.hooksCount } : {}),
            verificationScope: q.verificationScope,
            receivedAtSec: q.receivedAtSec,
            expirySec: q.expirySec,
            receivedWallMs,
            receivedMonoMs,
            binding,
          };

          portItems.push({ bindingToken, callDigest, quote: q });
        } else if (outcome.status === 'unsupported_by_config') {
          providerStatuses[p] = { status: 'unsupported_by_config', reason: outcome.reason };
        } else if (outcome.status === 'unavailable') {
          providerStatuses[p] = { status: 'unavailable', code: outcome.code, detail: outcome.detail };
        } else {
          providerStatuses[p] = {
            status: 'rejected',
            code: outcome.code,
            detail: outcome.detail,
            ...(outcome.selector ? { selector: outcome.selector } : {}),
          };
        }
      }

      if (!isCurrent()) {
        emitTimeoutIfActive();
        return;
      }

      if (armPort) {
        if (portItems.length > 0) {
          armPort.postMessage({
            type: 'build_swap_batch',
            generation,
            config: projected.config,
            items: portItems,
          });
        }
        armPort.close();
      }

      post({
        type: 'compare_read_ready',
        generation,
        asset: intent.asset,
        preset: intent.preset,
        bsc: bscSummary,
        price: verifiedPrice,
        supportedProviders: batch.supportedProviders,
        providerStatuses,
        unknownProviders: batch.unknownProviders,
        quotes: publicQuotes,
        cooldowns: wire.exportCooldowns(),
      });
    } finally {
      clearTimeout(genTimer);
    }
  }

  async function runReceiptInspection(requestId: number, txHash: string): Promise<void> {
    if (activeInspectorController) {
      activeInspectorController.abort();
    }
    activeInspectorRequestId = requestId;
    const controller = new AbortController();
    activeInspectorController = controller;

    const record = await runWithInspectorTimeout(
      (signal) => inspectBscReceipt(wire, txHash, { signal }),
      {
        parentSignal: controller.signal,
        timeoutMs: INSPECTOR_TIMEOUT_MS,
      },
    );

    if (activeInspectorRequestId === requestId && !controller.signal.aborted) {
      post({
        type: 'receipt_result',
        requestId,
        record,
        cooldowns: wire.exportCooldowns(),
      });
    }
  }

  ctx.addEventListener('message', (event: MessageEvent) => {
    const cancelCmp = CancelCompareSchema.safeParse(event.data);
    if (cancelCmp.success) {
      if (cancelCmp.data.generation >= activeCompareGeneration && activeCompareController) {
        activeCompareController.abort();
      }
      return;
    }

    const cancelRec = CancelReceiptSchema.safeParse(event.data);
    if (cancelRec.success) {
      if (cancelRec.data.requestId >= activeInspectorRequestId && activeInspectorController) {
        activeInspectorController.abort();
      }
      return;
    }

    const ladder = SizesSchema.safeParse(event.data);
    if (ladder.success) {
      const { generation, intent, custom, cooldowns } = ladder.data;
      if (cooldowns) wire.importCooldowns(cooldowns);
      void runCompareGeneration(generation, intent, undefined, sizesFor(typeof custom === 'string' ? custom : undefined));
      return;
    }
    const startCmp = StartCompareSchema.safeParse(event.data);
    if (startCmp.success) {
      if (startCmp.data.cooldowns) {
        wire.importCooldowns(startCmp.data.cooldowns);
      }
      const armPort = event.ports[0];
      void runCompareGeneration(startCmp.data.generation, startCmp.data.intent, armPort);
      return;
    }

    const inspectRec = InspectReceiptSchema.safeParse(event.data);
    if (inspectRec.success) {
      if (inspectRec.data.cooldowns) {
        wire.importCooldowns(inspectRec.data.cooldowns);
      }
      void runReceiptInspection(inspectRec.data.requestId, inspectRec.data.txHash);
    }
  });
}
