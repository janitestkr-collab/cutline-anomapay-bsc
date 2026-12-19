/**
 * Legacy v1 read-only relay is permanently disabled in Cutline v2 (§2.2, §3).
 * v1 relay stripped Fynd quote data and is never used directly or as a fallback.
 */

export interface RelayEnv {
  readonly ALLOWED_ORIGIN?: string;
}

export async function handleReadonlyRelayRequest(): Promise<Response> {
  return new Response(JSON.stringify({ error: 'v1_relay_disabled' }), {
    status: 410,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export default {
  async fetch(): Promise<Response> {
    return handleReadonlyRelayRequest();
  },
};
