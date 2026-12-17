/// <reference lib="webworker" />
/**
 * Dedicated ARM WASM build worker (§2.1, §2.2, §2.5).
 * - Never receives user target T (strict Zod message validation rejects unknown keys).
 * - Receives verified config + quote directly from network.worker over a one-shot MessagePort.
 * - Runs TransferBuilder.init + SwapResolver + PayloadBuilder.build (unsigned) in WASM.
 * - Verifies all 5-resource / 3-call / nonce / owned-output invariants.
 * - Drops ephemeral keyring and payload references before posting ONLY PublicBuildSummary to UI.
 */

import { z } from 'zod';
import { buildSampleSwapLocally, getOrInitTransferBuilder } from './route.ts';
import { PINS, type ProjectedBscConfig, type VerifiedBebopQuote } from '../read/registry.ts';
import type { PublicBuildSummary, QuoteBuildBinding } from '../decision/state.ts';

const InitControlSchema = z
  .object({
    type: z.literal('attach_channel'),
    generation: z.number().int().positive(),
  })
  .strict();

const WarmupControlSchema = z
  .object({
    type: z.literal('warmup'),
  })
  .strict();

const PortPayloadSchema = z
  .object({
    type: z.literal('build_swap'),
    generation: z.number().int().positive(),
    bindingToken: z.string().min(16).max(128),
    config: z.custom<ProjectedBscConfig>((val) => typeof val === 'object' && val !== null),
    quote: z.custom<VerifiedBebopQuote>((val) => typeof val === 'object' && val !== null),
  })
  .strict();

export type ArmWorkerOutMessage =
  | { readonly type: 'warmup_ready' }
  | { readonly type: 'warmup_failed'; readonly code: string }
  | { readonly type: 'build_ok'; readonly generation: number; readonly summary: PublicBuildSummary }
  | { readonly type: 'build_error'; readonly generation: number; readonly code: string; readonly detail: string };

const ctx = self as DedicatedWorkerGlobalScope;

function post(msg: ArmWorkerOutMessage): void {
  ctx.postMessage(msg);
}

ctx.addEventListener('message', (event: MessageEvent) => {
  const warmup = WarmupControlSchema.safeParse(event.data);
  if (warmup.success) {
    getOrInitTransferBuilder(PINS.transferLogicVerifyingKey)
      .then(() => post({ type: 'warmup_ready' }))
      .catch(() => post({ type: 'warmup_failed', code: 'local_build_unavailable' }));
    return;
  }

  const attach = InitControlSchema.safeParse(event.data);
  if (!attach.success) {
    return;
  }

  const port = event.ports[0];
  if (!port) {
    post({
      type: 'build_error',
      generation: attach.data.generation,
      code: 'missing_channel',
      detail: 'Build worker did not receive a direct message port.',
    });
    return;
  }

  const expectedGeneration = attach.data.generation;

  port.onmessage = async (portEvent: MessageEvent) => {
    port.close();
    const parsed = PortPayloadSchema.safeParse(portEvent.data);
    if (!parsed.success || parsed.data.generation !== expectedGeneration) {
      post({
        type: 'build_error',
        generation: expectedGeneration,
        code: 'channel_payload_invalid',
        detail: 'Generation or payload mismatch on build port.',
      });
      return;
    }

    const { generation, bindingToken, config, quote } = parsed.data;
    const binding: QuoteBuildBinding = {
      generation,
      chainId: config.chainId,
      route: quote.route,
      sellAmount: quote.sellAmount,
      minBuyAmount: quote.minBuyAmount,
      expirySec: quote.expirySec,
      bindingToken,
    };
    try {
      const result = await buildSampleSwapLocally({ config, quote, binding });
      if (!result.ok) {
        post({
          type: 'build_error',
          generation,
          code: result.code,
          detail: result.detail,
        });
        return;
      }

      // Extract only the sanitized public summary; drop keyring, witness, and payload immediately
      const summary: PublicBuildSummary = result.artifacts.summary;
      post({ type: 'build_ok', generation, summary });
    } catch {
      post({
        type: 'build_error',
        generation,
        code: 'local_build_unavailable',
        detail: 'Local ARM WebAssembly build failed.',
      });
    }
  };
});
