/**
 * Optional same-origin read-only Cloudflare Worker relay (§2.7).
 * Default builds fetch directly from the browser; this relay is ONLY for origins where direct CORS is blocked.
 *
 * Security invariants:
 * - Accepts ONLY exact GET paths with zero query string and zero body:
 *     /read/config
 *     /read/quote/spyb
 *     /read/quote/wbnb
 *     /read/state
 *     /read/history
 * - Rejects duplicate slashes, encoded path tricks, arbitrary URLs, queries, POSTs, arbitrary RPC methods, or other origins.
 * - Reconstructs fixed upstream requests to allowlisted HTTPS hosts only with redirect: 'manual'.
 * - Cancels unread or locked streams on error, redirect, or oversize (> caps).
 * - Strips unselected provider tx bytes from quote responses and never forwards raw upstream errors, cookies, or headers.
 */

import { z } from 'zod';
import { ALLOWED_UPSTREAMS, PINS, buildFixedQuoteUrl } from '../src/read/registry.ts';
import { BYTE_LIMITS, ReadWireClient, type FetchLike } from '../src/read/wire.ts';
import { fetchBscLiveState } from '../src/read/bsc.ts';
import { fetchHistoricalExample } from '../src/read/history.ts';

export interface RelayEnv {
  readonly ALLOWED_ORIGIN?: string;
}

const EXACT_ROUTES = new Set([
  '/read/config',
  '/read/quote/spyb',
  '/read/quote/wbnb',
  '/read/state',
  '/read/history',
]);

const RawRelayQuoteSchema = z.object({
  network: z.string(),
  quotes: z.array(
    z.object({
      provider: z.string(),
      quoteId: z.string().optional(),
      expiry: z.number().optional(),
      sellToken: z.string().optional(),
      buyToken: z.string().optional(),
      sellAmount: z.string().optional(),
      buyAmount: z.string().optional(),
      minBuyAmount: z.string().optional(),
      approvalTarget: z.string().optional(),
      tx: z
        .object({
          to: z.string(),
          value: z.string(),
          data: z.string(),
          gas: z.union([z.string(), z.number()]).optional(),
        })
        .optional(),
    }),
  ),
});

function jsonResponse(payload: unknown, status: number, originHeader?: string): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (originHeader) {
    headers['Access-Control-Allow-Origin'] = originHeader;
    headers['Vary'] = 'Origin';
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function errorCodeResponse(code: string, status: number, originHeader?: string): Response {
  return jsonResponse({ error: code }, status, originHeader);
}

/**
 * Extract raw path + query directly from request.url without normalizing duplicate slashes or %2f.
 */
function extractRawPathAndQuery(rawUrl: string): { rawPath: string; hasQuery: boolean } | null {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx === -1) return null;
  const pathStart = rawUrl.indexOf('/', schemeIdx + 3);
  if (pathStart === -1) return { rawPath: '/', hasQuery: false };
  const rest = rawUrl.slice(pathStart);
  const hashIdx = rest.indexOf('#');
  const withoutHash = hashIdx === -1 ? rest : rest.slice(0, hashIdx);
  const qIdx = withoutHash.indexOf('?');
  if (qIdx === -1) {
    return { rawPath: withoutHash, hasQuery: false };
  }
  return { rawPath: withoutHash.slice(0, qIdx), hasQuery: true };
}

export async function handleReadonlyRelayRequest(
  request: Request,
  env: RelayEnv = {},
  fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<Response> {
  const reqOrigin = request.headers.get('origin');
  let allowedOrigin: string | undefined;
  if (env.ALLOWED_ORIGIN) {
    if (reqOrigin && reqOrigin !== env.ALLOWED_ORIGIN) {
      return errorCodeResponse('origin_denied', 403);
    }
    allowedOrigin = env.ALLOWED_ORIGIN;
  }

  if (request.method !== 'GET') {
    return errorCodeResponse('method_not_allowed', 405, allowedOrigin);
  }

  const parsedUrl = extractRawPathAndQuery(request.url);
  if (!parsedUrl || parsedUrl.hasQuery) {
    return errorCodeResponse('invalid_request', 400, allowedOrigin);
  }
  if (!EXACT_ROUTES.has(parsedUrl.rawPath)) {
    return errorCodeResponse('route_not_found', 404, allowedOrigin);
  }

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && contentLength !== '0') {
    return errorCodeResponse('body_not_allowed', 400, allowedOrigin);
  }

  const wire = new ReadWireClient(fetchFn);

  if (parsedUrl.rawPath === '/read/config') {
    const res = await wire.requestJson({
      url: `${ALLOWED_UPSTREAMS.payBase}/configuration/all`,
      method: 'GET',
      maxBytes: BYTE_LIMITS.config,
    });
    if (!res.ok) {
      return errorCodeResponse(res.code, 502, allowedOrigin);
    }
    return jsonResponse(res.data, 200, allowedOrigin);
  }

  if (parsedUrl.rawPath === '/read/quote/spyb' || parsedUrl.rawPath === '/read/quote/wbnb') {
    const route = parsedUrl.rawPath.endsWith('/spyb') ? 'spyb' : 'wbnb';
    const res = await wire.requestJson({
      url: buildFixedQuoteUrl(route, ALLOWED_UPSTREAMS.payBase),
      method: 'GET',
      maxBytes: BYTE_LIMITS.quote,
    });
    if (!res.ok) {
      return errorCodeResponse(res.code, 502, allowedOrigin);
    }
    const parsed = RawRelayQuoteSchema.safeParse(res.data);
    if (!parsed.success || parsed.data.network !== PINS.chain) {
      return errorCodeResponse('upstream_schema_invalid', 502, allowedOrigin);
    }
    // Strip tx bytes and approvalTarget from non-Bebop providers (e.g., Fynd)
    const sanitizedQuotes = parsed.data.quotes.map((entry) => {
      if (entry.provider === 'bebop') {
        return entry;
      }
      return {
        provider: entry.provider,
        sellToken: entry.sellToken,
        buyToken: entry.buyToken,
        sellAmount: entry.sellAmount,
        buyAmount: entry.buyAmount,
        minBuyAmount: entry.minBuyAmount,
      };
    });
    return jsonResponse({ network: parsed.data.network, quotes: sanitizedQuotes }, 200, allowedOrigin);
  }

  if (parsedUrl.rawPath === '/read/state') {
    const stateRes = await fetchBscLiveState(wire, { rpcUrl: ALLOWED_UPSTREAMS.bscPrimaryRpc });
    if (!stateRes.ok) {
      return errorCodeResponse(stateRes.code, 502, allowedOrigin);
    }
    const s = stateRes.state;
    return jsonResponse(
      {
        chainId: s.chainId,
        blockNumber: s.blockNumber,
        blockNumberHex: s.blockNumberHex,
        blockHash: s.blockHash,
        blockTimestampSec: s.blockTimestampSec,
        commitmentCount: s.commitmentCount.toString(),
        latestCommitmentTreeRoot: s.latestCommitmentTreeRoot,
        paused: s.paused,
        codeSizes: s.codeSizes,
        observedAtSec: s.observedAtSec,
      },
      200,
      allowedOrigin,
    );
  }

  if (parsedUrl.rawPath === '/read/history') {
    const historyRes = await fetchHistoricalExample(wire, {
      rpcUrl: ALLOWED_UPSTREAMS.bscPrimaryRpc,
      galileoBaseUrl: ALLOWED_UPSTREAMS.galileoBase,
    });
    return jsonResponse(historyRes, 200, allowedOrigin);
  }

  return errorCodeResponse('route_not_found', 404, allowedOrigin);
}

export default {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    return handleReadonlyRelayRequest(request, env);
  },
};
