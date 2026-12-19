/**
 * Strict read-only HTTP transport layer for Cutline v2 (§2.2, §3).
 * - Enforces byte caps on actual decoded stream bytes (independent of Content-Length).
 * - Enforces redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store'.
 * - Cancels unread or locked ReadableStream bodies on every error, abort, or oversize path.
 * - Coalesces concurrent identical requests, enforces 429 Retry-After cooldowns across worker recreation,
 *   and never auto-retries or logs raw transaction hashes.
 */

export const BYTE_LIMITS = {
  config: 256 * 1024,
  quote: 128 * 1024,
  rpcBatch: 512 * 1024,
  galileo: 32 * 1024,
  price: 32 * 1024,
} as const;

export const UPSTREAM_TIMEOUT_MS = 4_000;
export const GENERATION_TIMEOUT_MS = 10_000;
export const INSPECTOR_TIMEOUT_MS = 10_000;

export type WireErrorCode =
  | 'redirect_blocked'
  | 'http_error'
  | 'rate_limited'
  | 'forbidden'
  | 'not_json'
  | 'body_too_large'
  | 'timeout'
  | 'aborted'
  | 'network_error';

export type WireResult<T = unknown> =
  | { readonly ok: true; readonly data: T; readonly bytesRead: number; readonly status: 200 }
  | { readonly ok: false; readonly code: WireErrorCode; readonly status?: number; readonly retryAfterSec?: number };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function parseRetryAfterSeconds(headerValue: string | null, nowMs: number = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^[0-9]+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isSafeInteger(secs) && secs >= 0 && Number.isSafeInteger(nowMs + secs * 1000) ? secs : null;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diff = Math.ceil((dateMs - nowMs) / 1000);
    return diff > 0 && Number.isSafeInteger(nowMs + diff * 1000) ? diff : 1;
  }
  return null;
}

/**
 * Exact RFC 9110 media-type check for JSON responses:
 * rejects missing Content-Type, text/html, text/plain, and spoofed types like application/notjson.
 */
export function isJsonMediaType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = contentTypeHeader.split(';')[0]!.trim().toLowerCase();
  return mediaType === 'application/json' || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(mediaType);
}

async function cancelResponseBodySafely(response: Response): Promise<void> {
  try {
    if (response.body && !response.bodyUsed && !response.body.locked) {
      await response.body.cancel();
    }
  } catch {
    // Ignore cancellation errors on already-closed streams
  }
}

export async function readBoundedJson(
  response: Response,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly data: unknown; readonly bytesRead: number }
  | { readonly ok: false; readonly code: 'body_too_large' | 'not_json' | 'aborted' }
> {
  if (!response.body) {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > maxBytes) {
      return { ok: false, code: 'body_too_large' };
    }
    try {
      return { ok: true, data: JSON.parse(text), bytesRead: bytes };
    } catch {
      return { ok: false, code: 'not_json' };
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel('body_too_large').catch(() => {});
          return { ok: false, code: 'body_too_large' };
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel('read_aborted').catch(() => {});
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, code: 'aborted' };
    }
    return { ok: false, code: 'not_json' };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(combined);
    return { ok: true, data: JSON.parse(text), bytesRead: totalBytes };
  } catch {
    return { ok: false, code: 'not_json' };
  }
}

export interface WireRequestOptions {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly body?: string;
  readonly maxBytes: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly dedupeKey?: string;
  readonly rateLimitKey?: string;
}

export class ReadWireClient {
  private readonly fetchFn: FetchLike;
  private readonly nowMs: () => number;
  private readonly inFlight = new Map<string, Promise<WireResult>>();
  private readonly retryBlockedUntilMs = new Map<string, number>();

  constructor(
    fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
    nowMs: () => number = () => Date.now(),
    initialCooldowns?: Readonly<Record<string, number>>,
  ) {
    this.fetchFn = fetchFn;
    this.nowMs = nowMs;
    if (initialCooldowns) {
      this.importCooldowns(initialCooldowns);
    }
  }

  importCooldowns(cooldowns: Readonly<Record<string, number>>): void {
    const now = this.nowMs();
    for (const [key, untilMs] of Object.entries(cooldowns)) {
      if (typeof untilMs === 'number' && Number.isFinite(untilMs) && untilMs > now) {
        const prev = this.retryBlockedUntilMs.get(key) ?? 0;
        if (untilMs > prev) {
          this.retryBlockedUntilMs.set(key, untilMs);
        }
      }
    }
  }

  exportCooldowns(): Record<string, number> {
    const now = this.nowMs();
    const out: Record<string, number> = {};
    for (const [key, untilMs] of this.retryBlockedUntilMs.entries()) {
      if (untilMs > now) {
        out[key] = untilMs;
      } else {
        this.retryBlockedUntilMs.delete(key);
      }
    }
    return out;
  }

  getBlockedUntilMs(rateLimitKey: string): number | null {
    const until = this.retryBlockedUntilMs.get(rateLimitKey);
    if (until === undefined) return null;
    if (this.nowMs() >= until) {
      this.retryBlockedUntilMs.delete(rateLimitKey);
      return null;
    }
    return until;
  }

  async requestJson<T = unknown>(options: WireRequestOptions): Promise<WireResult<T>> {
    const rateKey = options.rateLimitKey ?? options.url;
    const blockedUntil = this.getBlockedUntilMs(rateKey);
    if (blockedUntil !== null) {
      const remainingSec = Math.max(1, Math.ceil((blockedUntil - this.nowMs()) / 1000));
      return { ok: false, code: 'rate_limited', status: 429, retryAfterSec: remainingSec };
    }

    if (options.dedupeKey && this.inFlight.has(options.dedupeKey)) {
      return (await this.inFlight.get(options.dedupeKey)!) as WireResult<T>;
    }

    const promise = this.executeRequest(options, rateKey);
    if (options.dedupeKey) {
      this.inFlight.set(options.dedupeKey, promise);
      promise.finally(() => {
        if (this.inFlight.get(options.dedupeKey!) === promise) {
          this.inFlight.delete(options.dedupeKey!);
        }
      });
    }
    return (await promise) as WireResult<T>;
  }

  private async executeRequest(options: WireRequestOptions, rateKey: string): Promise<WireResult> {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
    let timedOut = false;

    const onParentAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        return { ok: false, code: 'aborted' };
      }
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (options.method === 'POST') {
        headers['Content-Type'] = 'application/json';
      }

      const init: RequestInit = {
        method: options.method,
        headers,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'manual',
        signal: controller.signal,
      };
      if (options.body !== undefined) {
        init.body = options.body;
      }

      const response = await this.fetchFn(options.url, init);

      // Block 3xx and opaque redirects
      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400) ||
        response.status === 0
      ) {
        await cancelResponseBodySafely(response);
        return { ok: false, code: 'redirect_blocked', status: response.status };
      }

      if (response.status === 429) {
        const retrySec = parseRetryAfterSeconds(response.headers.get('retry-after'), this.nowMs()) ?? 30;
        this.retryBlockedUntilMs.set(rateKey, this.nowMs() + retrySec * 1000);
        await cancelResponseBodySafely(response);
        return { ok: false, code: 'rate_limited', status: 429, retryAfterSec: retrySec };
      }

      if (response.status === 401 || response.status === 403) {
        await cancelResponseBodySafely(response);
        return { ok: false, code: 'forbidden', status: response.status };
      }

      if (response.status !== 200) {
        await cancelResponseBodySafely(response);
        return { ok: false, code: 'http_error', status: response.status };
      }

      const contentType = response.headers.get('content-type');
      if (!isJsonMediaType(contentType)) {
        await cancelResponseBodySafely(response);
        return { ok: false, code: 'not_json', status: 200 };
      }

      const decoded = await readBoundedJson(response, options.maxBytes);
      if (!decoded.ok) {
        return { ok: false, code: decoded.code, status: 200 };
      }

      return { ok: true, data: decoded.data, bytesRead: decoded.bytesRead, status: 200 };
    } catch (err) {
      if (timedOut) {
        return { ok: false, code: 'timeout' };
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return { ok: false, code: 'aborted' };
      }
      return { ok: false, code: 'network_error' };
    } finally {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }
}
