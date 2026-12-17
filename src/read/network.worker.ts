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
import { fetchBscLiveState, parseRelayBscStatePayload } from './bsc.ts';
import { fetchHistoricalExample, parseRelayHistoryPayload, type HistoricalExampleRecord } from './history.ts';
import {
  getCommonMonoMs,
  type PublicBscSummary,
  type PublicQuoteSummary,
  type QuoteBuildBinding,
} from '../decision/state.ts';

function generateBindingToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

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
  let timedOut = false;

  const genTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, GENERATION_TIMEOUT_MS);

  const isCurrent = () => activeGeneration === generation && !controller.signal.aborted;

  const emitTimeoutIfActive = () => {
    armPort?.close();
    if (timedOut && activeGeneration === generation) {
      post({
        type: 'read_error',
        generation,
        code: 'timeout',
        detail: 'Timed out reading BNB Chain.',
      });
    }
  };

  // Launch isolated historical check in parallel (never blocks live decision)
  const historyPromise = (async () => {
    const history =
      transportMode === 'relay'
        ? await fetchRelayHistory(controller.signal)
        : await fetchHistoricalExample(wire, { signal: controller.signal });
    if (activeGeneration === generation) {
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
      emitTimeoutIfActive();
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
        ...(bscRes.retryAfterSec !== undefined ? { retryAfterSec: bscRes.retryAfterSec } : {}),
      });
      return;
    }

    // Use H timestamps stamped immediately when the H RPC returned (P1-3)
    const bscSummary: PublicBscSummary = {
      blockNumber: bscRes.state.blockNumber,
      blockHash: bscRes.state.blockHash,
      blockTimestampSec: bscRes.state.blockTimestampSec,
      commitmentCount: bscRes.state.commitmentCount,
      latestCommitmentTreeRoot: bscRes.state.latestCommitmentTreeRoot,
      paused: bscRes.state.paused,
      codeSizes: bscRes.state.codeSizes,
      observedAtSec: bscRes.state.observedAtSec,
      observedWallMs: bscRes.state.observedWallMs,
      observedMonoMs: bscRes.state.observedMonoMs,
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
      emitTimeoutIfActive();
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
    const receivedMonoMs = getCommonMonoMs();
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
    const bindingToken = generateBindingToken();
    const binding: QuoteBuildBinding = {
      generation,
      chainId: projected.config.chainId,
      route,
      sellAmount: quote.sellAmount,
      minBuyAmount: quote.minBuyAmount,
      expirySec: quote.expirySec,
      bindingToken,
    };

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
      binding,
      fyndReference: quote.fyndReference,
    };

    // Emit read_ready first, then dispatch verified config + quote + bindingToken directly to ARM worker
    post({
      type: 'read_ready',
      generation,
      bsc: bscSummary,
      quote: publicQuote,
    });

    if (armPort) {
      armPort.postMessage({
        type: 'build_swap',
        generation,
        bindingToken,
        config: projected.config,
        quote,
      });
      armPort.close();
    }
  } finally {
    clearTimeout(genTimer);
    await historyPromise.catch(() => {});
  }
}

async function fetchRelayBscState(signal: AbortSignal) {
  const res = await wire.requestJson<unknown>({
    url: '/read/state',
    method: 'GET',
    maxBytes: BYTE_LIMITS.rpcBatch,
    signal,
    rateLimitKey: 'relay-state',
  });
  if (!res.ok) {
    return {
      ok: false as const,
      code: `rpc_${res.code}`,
      detail: 'Could not read BSC state via site relay.',
      ...(res.retryAfterSec !== undefined ? { retryAfterSec: res.retryAfterSec } : {}),
    };
  }
  return parseRelayBscStatePayload(res.data, Date.now(), getCommonMonoMs());
}

async function fetchRelayHistory(signal: AbortSignal): Promise<HistoricalExampleRecord> {
  const res = await wire.requestJson<unknown>({
    url: '/read/history',
    method: 'GET',
    maxBytes: BYTE_LIMITS.galileo,
    signal,
    rateLimitKey: 'relay-history',
  });
  const nowSec = Math.floor(Date.now() / 1000);
  if (!res.ok) {
    return {
      status: 'unavailable',
      receipt: null,
      galileoHealth: null,
      galileoMatched: false,
      observedAtSec: nowSec,
      reason: `relay_${res.code}`,
    };
  }
  return parseRelayHistoryPayload(res.data, nowSec);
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
