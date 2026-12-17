/// <reference lib="webworker" />
/**
 * Dedicated read-only network worker (§2.1, §2.2, §2.7).
 * - Accepts ONLY { type: 'start', generation, route, transportMode } + one-shot MessagePort to arm.worker.
 * - Strict Zod schema prevents target T from ever entering this worker.
 * - Fetches configuration, pinned BSC live state H, fixed quote, and isolated historical example.
 * - Passes verified config + quote directly to arm.worker over MessagePort (never exposing quoteId/txData to UI).
 */

import { z } from 'zod';
import {
  ALLOWED_UPSTREAMS,
  buildFixedQuoteUrl,
  projectBscConfiguration,
  verifyQuoteResponse,
  type RouteId,
} from './registry.ts';
import { BYTE_LIMITS, GENERATION_TIMEOUT_MS, ReadWireClient, type TransportMode } from './wire.ts';
import { fetchBscLiveState } from './bsc.ts';
import { fetchHistoricalExample, type HistoricalExampleRecord } from './history.ts';
import type { PublicBscSummary, PublicQuoteSummary } from '../decision/state.ts';

const StartReadSchema = z
  .object({
    type: z.literal('start'),
    generation: z.number().int().positive(),
    route: z.enum(['spyb', 'wbnb']),
    transportMode: z.enum(['direct', 'relay']).default('direct'),
  })
  .strict();

const CancelReadSchema = z
  .object({
    type: z.literal('cancel'),
    generation: z.number().int().positive(),
  })
  .strict();

export type NetworkWorkerOutMessage =
  | {
      readonly type: 'read_ready';
      readonly generation: number;
      readonly bsc: PublicBscSummary;
      readonly quote: PublicQuoteSummary;
    }
  | {
      readonly type: 'read_error';
      readonly generation: number;
      readonly code: string;
      readonly detail: string;
      readonly retryAfterSec?: number;
      readonly bsc?: PublicBscSummary;
    }
  | {
      readonly type: 'history_ready';
      readonly generation: number;
      readonly history: HistoricalExampleRecord;
    };

const ctx = self as DedicatedWorkerGlobalScope;
const wire = new ReadWireClient();
let activeController: AbortController | null = null;
let activeGeneration = 0;

function post(msg: NetworkWorkerOutMessage): void {
  ctx.postMessage(msg);
}

async function runGeneration(
  generation: number,
  route: RouteId,
  transportMode: TransportMode,
  armPort: MessagePort | undefined,
): Promise<void> {
  if (activeController) {
    activeController.abort();
  }
  activeGeneration = generation;
  const controller = new AbortController();
  activeController = controller;

  const genTimer = setTimeout(() => controller.abort(), GENERATION_TIMEOUT_MS);

  const isCurrent = () => activeGeneration === generation && !controller.signal.aborted;

  // Launch isolated historical check in parallel (never blocks live decision)
  const historyPromise = (async () => {
    const history =
      transportMode === 'relay'
        ? await fetchRelayHistory(controller.signal)
        : await fetchHistoricalExample(wire, { signal: controller.signal });
    if (isCurrent()) {
      post({ type: 'history_ready', generation, history });
    }
  })();

  try {
    // 1. Fetch configuration + BSC live state in parallel
    const configUrl =
      transportMode === 'relay' ? '/read/config' : `${ALLOWED_UPSTREAMS.payBase}/configuration/all`;

    const [configRes, bscRes] = await Promise.all([
      wire.requestJson({
        url: configUrl,
        method: 'GET',
        maxBytes: BYTE_LIMITS.config,
        signal: controller.signal,
        dedupeKey: `config:${configUrl}`,
        rateLimitKey: `config:${configUrl}`,
      }),
      transportMode === 'relay'
        ? fetchRelayBscState(controller.signal)
        : fetchBscLiveState(wire, { signal: controller.signal }),
    ]);

    if (!isCurrent()) {
      armPort?.close();
      return;
    }

    if (!configRes.ok) {
      armPort?.close();
      post({
        type: 'read_error',
        generation,
        code: configRes.code === 'rate_limited' ? 'rate_limited' : 'network_error',
        detail: configRes.code === 'rate_limited' ? 'Rate limited by configuration endpoint.' : 'Could not read AnomaPay configuration.',
        ...(configRes.retryAfterSec !== undefined ? { retryAfterSec: configRes.retryAfterSec } : {}),
      });
      return;
    }

    const projected = projectBscConfiguration(configRes.data, route);
    if (!projected.ok) {
      armPort?.close();
      post({
        type: 'read_error',
        generation,
        code: 'route_changed',
        detail: projected.detail,
      });
      return;
    }

    if (!bscRes.ok) {
      armPort?.close();
      post({
        type: 'read_error',
        generation,
        code: bscRes.code === 'rpc_rate_limited' ? 'rate_limited' : 'network_error',
        detail: bscRes.detail,
      });
      return;
    }

    const bscWallMs = Date.now();
    const bscMonoMs = performance.now();
    const bscSummary: PublicBscSummary = {
      blockNumber: bscRes.state.blockNumber,
      blockHash: bscRes.state.blockHash,
      blockTimestampSec: bscRes.state.blockTimestampSec,
      commitmentCount: bscRes.state.commitmentCount,
      latestCommitmentTreeRoot: bscRes.state.latestCommitmentTreeRoot,
      paused: bscRes.state.paused,
      codeSizes: bscRes.state.codeSizes,
      observedAtSec: bscRes.state.observedAtSec,
      observedWallMs: bscWallMs,
      observedMonoMs: bscMonoMs,
    };

    if (bscSummary.paused) {
      armPort?.close();
      post({
        type: 'read_error',
        generation,
        code: 'adapter_paused',
        detail: 'Adapter paused',
        bsc: bscSummary,
      });
      return;
    }

    // 2. Only after configuration pins & BSC state pass, request fixed 10 USDT quote
    const quoteUrl =
      transportMode === 'relay'
        ? `/read/quote/${route}`
        : buildFixedQuoteUrl(route, ALLOWED_UPSTREAMS.payBase);

    const quoteRes = await wire.requestJson({
      url: quoteUrl,
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
      signal: controller.signal,
      rateLimitKey: `quote:${route}`,
    });

    if (!isCurrent()) {
      armPort?.close();
      return;
    }

    if (!quoteRes.ok) {
      armPort?.close();
      post({
        type: 'read_error',
        generation,
        code: quoteRes.code === 'rate_limited' ? 'rate_limited' : 'network_error',
        detail: quoteRes.code === 'rate_limited' ? 'Rate limited by quote endpoint.' : 'Could not fetch live swap quote.',
        ...(quoteRes.retryAfterSec !== undefined ? { retryAfterSec: quoteRes.retryAfterSec } : {}),
        bsc: bscSummary,
      });
      return;
    }

    const receivedWallMs = Date.now();
    const receivedMonoMs = performance.now();
    const receivedAtSec = Math.floor(receivedWallMs / 1000);

    const verified = verifyQuoteResponse(quoteRes.data, route, receivedAtSec);
    if (!verified.ok) {
      armPort?.close();
      const mappedCode =
        verified.code === 'no_supported_quote'
          ? 'no_supported_quote'
          : verified.code === 'quote_window_too_short' || verified.code === 'quote_window_too_long'
            ? 'quote_expired'
            : 'route_changed';
      post({
        type: 'read_error',
        generation,
        code: mappedCode,
        detail: verified.detail,
        bsc: bscSummary,
      });
      return;
    }

    const quote = verified.quote;
    const buySymbol = route === 'spyb' ? 'SPYB' : 'WBNB';
    const publicQuote: PublicQuoteSummary = {
      route,
      pairLabel: `10 USDT → ${buySymbol}`,
      sellSymbol: 'USDT',
      buySymbol,
      sellAmount: quote.sellAmount,
      buyAmount: quote.buyAmount,
      minBuyAmount: quote.minBuyAmount,
      provider: 'bebop',
      receivedAtSec: quote.receivedAtSec,
      expirySec: quote.expirySec,
      receivedWallMs,
      receivedMonoMs,
      transportMode,
      hooksCount: quote.hooksCount,
      fyndReference: quote.fyndReference,
    };

    // Send verified config + quote directly to ARM worker (bypassing UI)
    if (armPort) {
      armPort.postMessage({
        type: 'build_swap',
        generation,
        config: projected.config,
        quote,
      });
      armPort.close();
    }

    post({
      type: 'read_ready',
      generation,
      bsc: bscSummary,
      quote: publicQuote,
    });
  } finally {
    clearTimeout(genTimer);
    await historyPromise.catch(() => {});
  }
}

async function fetchRelayBscState(signal: AbortSignal) {
  const res = await wire.requestJson<Record<string, unknown>>({
    url: '/read/state',
    method: 'GET',
    maxBytes: BYTE_LIMITS.rpcBatch,
    signal,
    rateLimitKey: 'relay-state',
  });
  if (!res.ok) {
    return { ok: false as const, code: `rpc_${res.code}`, detail: 'Could not read BSC state via site relay.' };
  }
  const d = res.data;
  if (
    typeof d !== 'object' ||
    d === null ||
    typeof d['blockNumber'] !== 'number' ||
    typeof d['blockNumberHex'] !== 'string' ||
    typeof d['blockHash'] !== 'string' ||
    typeof d['blockTimestampSec'] !== 'number' ||
    typeof d['commitmentCount'] !== 'string' ||
    typeof d['latestCommitmentTreeRoot'] !== 'string' ||
    typeof d['paused'] !== 'boolean' ||
    typeof d['observedAtSec'] !== 'number'
  ) {
    return { ok: false as const, code: 'rpc_relay_invalid', detail: 'Relay state payload malformed.' };
  }
  const sizes = d['codeSizes'] as Record<string, unknown> | undefined;
  return {
    ok: true as const,
    state: {
      chainId: 56 as const,
      blockNumber: d['blockNumber'],
      blockNumberHex: d['blockNumberHex'] as `0x${string}`,
      blockHash: d['blockHash'] as `0x${string}`,
      blockTimestampSec: d['blockTimestampSec'],
      commitmentCount: BigInt(d['commitmentCount']),
      latestCommitmentTreeRoot: d['latestCommitmentTreeRoot'] as `0x${string}`,
      paused: d['paused'],
      codeSizes: {
        protocolAdapter: Number(sizes?.['protocolAdapter'] ?? 0),
        forwarder: Number(sizes?.['forwarder'] ?? 0),
        genericCallForwarder: Number(sizes?.['genericCallForwarder'] ?? 0),
      },
      observedAtSec: d['observedAtSec'],
      rpcEndpoint: 'Via site relay',
    },
  };
}

async function fetchRelayHistory(signal: AbortSignal): Promise<HistoricalExampleRecord> {
  const res = await wire.requestJson<HistoricalExampleRecord>({
    url: '/read/history',
    method: 'GET',
    maxBytes: BYTE_LIMITS.galileo,
    signal,
    rateLimitKey: 'relay-history',
  });
  if (!res.ok) {
    return {
      status: 'unavailable',
      receipt: null,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: Math.floor(Date.now() / 1000),
      reason: `relay_${res.code}`,
    };
  }
  return res.data;
}

ctx.addEventListener('message', (event: MessageEvent) => {
  const cancel = CancelReadSchema.safeParse(event.data);
  if (cancel.success) {
    if (cancel.data.generation >= activeGeneration && activeController) {
      activeController.abort();
    }
    return;
  }

  const start = StartReadSchema.safeParse(event.data);
  if (!start.success) {
    return;
  }

  const armPort = event.ports[0];
  void runGeneration(start.data.generation, start.data.route, start.data.transportMode, armPort);
});
