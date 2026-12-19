/// <reference lib="webworker" />
/**
 * Dedicated ARM WASM build worker for Cutline v2 (§2.2, §3, T43–T44, T59).
 * - Strict deep Zod validation on the one-shot MessagePort payload (zero shallow z.custom checks).
 * - Initializes WASM once, then builds 1–2 verified providers sequentially with a fresh keyring per provider.
 * - Isolates per-provider build failures, drops all ephemeral keys/witnesses/payloads, posts ONLY safe summaries,
 *   and terminates itself immediately after posting.
 */

import { z } from '../read/zod-jitless.ts';
import type { Hex } from 'viem';
import { buildSampleSwapLocally, getOrInitTransferBuilder } from './route.ts';
import {
  PINS, AmountSchema, SymbolSchema, presetToSellAmount, addressesMatch,
  type ProjectedBscConfig,
  type ProviderId,
  type VerifiedProviderQuote,
} from '../read/registry.ts';
import { BEBOP_SWAP_SELECTOR, FYND_OBSERVED_SELECTORS } from '../read/abi.ts';
import type { BuildProviderOutcome, QuoteBuildBinding } from '../decision/state.ts';

const EvmAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/) as z.ZodType<`0x${string}`>;
const Bytes32HexSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/) as z.ZodType<Hex>;
const Bytes33HexSchema = z.string().regex(/^0x[0-9a-fA-F]{66}$/) as z.ZodType<`0x${string}`>;
const HexNoPrefix32Schema = z.string().regex(/^[0-9a-fA-F]{64}$/);
const CalldataHexSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]+$/)
  .refine((v) => v.length % 2 === 0 && (v.length - 2) / 2 >= 4 && (v.length - 2) / 2 <= 32_768);
const PositiveBigIntSchema = z.bigint().refine((v) => v > 0n);

const StrictProjectedTokenSchema = z
  .object({
    symbol: z.string().min(1).max(32),
    name: z.string().min(1).max(128),
    decimals: z.int().min(0).max(255),
    address: EvmAddressSchema,
    feeEnabled: z.boolean(),
    network: z.literal('bsc'),
  })
  .strict();

const StrictProjectedTokenMetaSchema = z
  .object({
    kind: z.string().min(1).max(32),
    observedProviders: z.array(z.string().min(1).max(32)).max(16),
  })
  .strict();

const StrictProjectedConfigSchema = z
  .object({
    asset: SymbolSchema,
    network: z.literal('bsc'),
    chainId: z.literal(56),
    caip2ChainId: z.literal('eip155:56'),
    enabled: z.literal(true),
    testnet: z.literal(false),
    protocolAdapterAddress: EvmAddressSchema,
    forwarderAddress: EvmAddressSchema,
    genericCallForwarderAddress: EvmAddressSchema,
    transferLogicVerifyingKey: HexNoPrefix32Schema,
    genericCallLogicVerifyingKey: HexNoPrefix32Schema,
    percentageFee: z.literal(0),
    baseFee: z.literal(0),
    resourceFee: z.literal(0),
    maxResources: z.number().int().positive().max(256),
    feesExcluded: z.literal(true),
    feePublicKeysHex: z
      .object({
        authorityPublicKey: Bytes33HexSchema,
        discoveryPublicKey: Bytes33HexSchema,
        encryptionPublicKey: Bytes33HexSchema,
        nullifierKeyCommitment: Bytes32HexSchema as z.ZodType<`0x${string}`>,
      })
      .strict(),
    tokenA: StrictProjectedTokenSchema,
    tokenB: StrictProjectedTokenSchema,
    tokenAMeta: StrictProjectedTokenMetaSchema,
    tokenBMeta: StrictProjectedTokenMetaSchema,
    supportedProviders: z.array(z.enum(['fynd', 'bebop'])).min(1).max(2),
  })
  .strict();

const StrictBebopQuoteSchema = z
  .object({
    provider: z.literal('bebop'),
    asset: SymbolSchema,
    preset: AmountSchema,
    network: z.literal('bsc'),
    quoteId: z.string().min(1).max(256),
    expirySec: z.number().int().positive(),
    receivedAtSec: z.number().int().positive(),
    sellToken: EvmAddressSchema,
    buyToken: EvmAddressSchema,
    sellAmount: PositiveBigIntSchema,
    buyAmount: PositiveBigIntSchema,
    minBuyAmount: PositiveBigIntSchema,
    approvalTarget: EvmAddressSchema,
    txTo: EvmAddressSchema,
    txValue: z.literal(0n),
    txData: CalldataHexSchema as z.ZodType<Hex>,
    selector: z.literal(BEBOP_SWAP_SELECTOR),
    hooksCount: z.number().int().nonnegative().max(64),
    verificationScope: z.literal('Bebop order fields checked'),
  })
  .strict();

const StrictFyndQuoteSchema = z
  .object({
    provider: z.literal('fynd'),
    asset: SymbolSchema,
    preset: AmountSchema,
    network: z.literal('bsc'),
    quoteId: z.string().min(1).max(256),
    expirySec: z.number().int().positive(),
    receivedAtSec: z.number().int().positive(),
    sellToken: EvmAddressSchema,
    buyToken: EvmAddressSchema,
    sellAmount: PositiveBigIntSchema,
    buyAmount: PositiveBigIntSchema,
    minBuyAmount: PositiveBigIntSchema,
    approvalTarget: EvmAddressSchema,
    txTo: EvmAddressSchema,
    txValue: z.literal(0n),
    txData: CalldataHexSchema as z.ZodType<Hex>,
    selector: z.enum(FYND_OBSERVED_SELECTORS),
    verificationScope: z.literal('Fynd router checked · call contents opaque'),
  })
  .strict();

const StrictBuildItemSchema = z
  .object({
    bindingToken: z.string().min(16).max(128),
    callDigest: Bytes32HexSchema,
    quote: z.discriminatedUnion('provider', [StrictBebopQuoteSchema, StrictFyndQuoteSchema]),
  })
  .strict();

export const ArmPortPayloadSchema = z
  .object({
    type: z.literal('build_swap_batch'),
    generation: z.number().int().positive(),
    config: StrictProjectedConfigSchema,
    items: z.array(StrictBuildItemSchema).min(1).max(2),
  })
  .strict();

export type ValidatedArmPortPayload = {
  readonly type: 'build_swap_batch';
  readonly generation: number;
  readonly config: ProjectedBscConfig;
  readonly items: readonly {
    readonly bindingToken: string;
    readonly callDigest: Hex;
    readonly quote: VerifiedProviderQuote;
  }[];
};

export function validateArmPortPayload(
  raw: unknown,
  expectedGeneration: number,
):
  | { readonly ok: true; readonly payload: ValidatedArmPortPayload }
  | { readonly ok: false; readonly code: string; readonly detail: string } {
  const parsed = ArmPortPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'channel_payload_invalid',
      detail: 'Build port payload failed strict schema validation.',
    };
  }
  const data = parsed.data;
  if (data.generation !== expectedGeneration) {
    return {
      ok: false,
      code: 'channel_generation_mismatch',
      detail: 'Build port generation mismatch.',
    };
  }

  const seenProviders = new Set<ProviderId>();
  for (const item of data.items) {
    if (seenProviders.has(item.quote.provider)) {
      return {
        ok: false,
        code: 'channel_duplicate_provider',
        detail: 'Duplicate provider in build batch.',
      };
    }
    if (item.quote.asset !== data.config.asset) {
      return {
        ok: false,
        code: 'channel_asset_mismatch',
        detail: 'Quote asset disagrees with config asset.',
      };
    }
    if (data.config.tokenA.decimals !== 18 || data.config.tokenB.symbol !== data.config.asset ||
        !addressesMatch(item.quote.buyToken, data.config.tokenB.address) ||
        !addressesMatch(item.quote.sellToken, PINS.usdtAddress) ||
        item.quote.sellAmount !== presetToSellAmount(item.quote.preset)) {
      return { ok: false, code: 'channel_pair_mismatch', detail: 'Build pair or amount changed.' };
    }
    seenProviders.add(item.quote.provider);
  }

  return {
    ok: true,
    payload: data as unknown as ValidatedArmPortPayload,
  };
}

const AttachChannelSchema = z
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

export type ArmWorkerOutMessage =
  | { readonly type: 'warmup_ready' }
  | { readonly type: 'warmup_failed'; readonly code: string }
  | {
      readonly type: 'build_batch_result';
      readonly generation: number;
      readonly results: Partial<Readonly<Record<ProviderId, BuildProviderOutcome>>>;
    }
  | {
      readonly type: 'build_error';
      readonly generation: number;
      readonly code: string;
      readonly detail: string;
    };

// Only wire DedicatedWorkerGlobalScope listener when executing inside an actual Web Worker
const isWorkerContext =
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' &&
  typeof (self as unknown as { importScripts?: unknown }).importScripts === 'function';

if (isWorkerContext) {
  const ctx = self as unknown as DedicatedWorkerGlobalScope;
  let channelAttached = false;

  const post = (msg: ArmWorkerOutMessage): void => {
    ctx.postMessage(msg);
  };

  ctx.addEventListener('message', (event: MessageEvent) => {
    const warmup = WarmupControlSchema.safeParse(event.data);
    if (warmup.success) {
      getOrInitTransferBuilder(PINS.transferLogicVerifyingKey)
        .then(() => post({ type: 'warmup_ready' }))
        .catch(() => post({ type: 'warmup_failed', code: 'local_build_unavailable' }));
      return;
    }

    const attach = AttachChannelSchema.safeParse(event.data);
    if (!attach.success) {
      return;
    }

    if (channelAttached) {
      event.ports[0]?.close();
      return;
    }
    channelAttached = true;

    const port = event.ports[0];
    if (!port) {
      post({
        type: 'build_error',
        generation: attach.data.generation,
        code: 'missing_channel',
        detail: 'Build worker did not receive a direct message port.',
      });
      ctx.close();
      return;
    }

    const expectedGeneration = attach.data.generation;
    let portConsumed = false;

    port.onmessage = async (portEvent: MessageEvent) => {
      if (portConsumed) {
        port.close();
        return;
      }
      portConsumed = true;
      port.close();

      const validated = validateArmPortPayload(portEvent.data, expectedGeneration);
      if (!validated.ok) {
        post({
          type: 'build_error',
          generation: expectedGeneration,
          code: validated.code,
          detail: validated.detail,
        });
        ctx.close();
        return;
      }

      const { generation, config, items } = validated.payload;

      let builder;
      try {
        builder = await getOrInitTransferBuilder(config.transferLogicVerifyingKey);
      } catch {
        post({
          type: 'build_error',
          generation,
          code: 'local_build_unavailable',
          detail: 'Local ARM WebAssembly initialization failed.',
        });
        ctx.close();
        return;
      }

      const results: Partial<Record<ProviderId, BuildProviderOutcome>> = {};

      // Sequential per-provider build with fresh keyring each (§2.2)
      for (const item of items) {
        const binding: QuoteBuildBinding = {
          generation,
          chainId: config.chainId,
          asset: item.quote.asset,
          provider: item.quote.provider,
          sellAmount: item.quote.sellAmount,
          buyAmount: item.quote.buyAmount,
          minBuyAmount: item.quote.minBuyAmount,
          expirySec: item.quote.expirySec,
          router: item.quote.txTo,
          selector: item.quote.selector,
          callDigest: item.callDigest,
          bindingToken: item.bindingToken,
        };

        try {
          const built = await buildSampleSwapLocally({
            config,
            quote: item.quote,
            binding,
            builderOverride: builder,
          });
          if (built.ok) {
            // Keep ONLY safe public summary; drop keyring, witness, and payload references immediately
            results[item.quote.provider] = { ok: true, summary: built.artifacts.summary };
          } else {
            results[item.quote.provider] = { ok: false, code: built.code, detail: built.detail };
          }
        } catch {
          results[item.quote.provider] = {
            ok: false,
            code: 'local_build_unavailable',
            detail: 'Local ARM WebAssembly build failed for provider.',
          };
        }
      }

      post({
        type: 'build_batch_result',
        generation,
        results,
      });

      // Terminate worker immediately after posting safe summary (§2.2)
      ctx.close();
    };
  });
}
