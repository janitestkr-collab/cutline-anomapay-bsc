import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBytes,
  isAddress,
  isAddressEqual,
  type Hex,
} from 'viem';
import { z } from './zod-jitless.ts';
import {
  BEBOP_ROUTER_SWAP_ABI,
  BEBOP_SWAP_SELECTOR,
  ERC20_APPROVE_ABI,
  FYND_OBSERVED_SELECTORS,
  GENERIC_CALLS_TUPLE_ABI,
  type FyndObservedSelector,
} from './abi.ts';
import { parseUsdt, parsePositiveIntegerString, parseZeroTxValue } from '../decision/units.ts';

export type AssetId = string;
export type PresetUsdt = 10 | 50 | 250 | string;
export type ProviderId = 'fynd' | 'bebop';

export interface Intent {
  readonly token?: { address: string; decimals: number } | undefined;
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly preferredProvider: ProviderId;
}

export const ALLOWED_ASSETS: readonly AssetId[] = ['SPYB', 'WBNB', 'NVDAB', 'AAPLB'] as const;
export const ALLOWED_PRESETS: readonly PresetUsdt[] = [10, 50, 250] as const;
export const ALLOWED_PROVIDERS: readonly ProviderId[] = ['fynd', 'bebop'] as const;

export const DEFAULT_INTENT: Intent = {
  asset: 'SPYB',
  preset: 250,
  preferredProvider: 'fynd',
};

export interface AssetSpec {
  readonly id: AssetId;
  readonly symbol: AssetId;
  readonly address: `0x${string}`;
  readonly decimals: number;
}

export const PINS = {
  chain: 'bsc',
  chainId: 56,
  caip2ChainId: 'eip155:56',
  protocolAdapterAddress: '0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b',
  forwarderAddress: '0x4902fdf89caa9f5957892367fe6ef2fa65daa607',
  genericCallForwarderAddress: '0xd6809e7fee86a353986ddda268d081559b722bcc',
  transferLogicVerifyingKey: 'bcab4a348e091a47923a602d09d79077ff8a31f227355c9acdf628b6900db9f3',
  genericCallLogicVerifyingKey: '3f3c5332e8a24ab34a30884f6761e1cb4eca8293f991e5a3a141b8e5a3ccf09f',
  usdtAddress: '0x55d398326f99059ff775485246999027b3197955',
  spybAddress: '0x7138b48df7d98d7e3cc221bfe7192d0a178182d8',
  wbnbAddress: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  nvdabAddress: '0x02fca66c1d1afb4e2a7884261eb00f63598a7436',
  aaplbAddress: '0x431a3bee82e2ca41e49895cbece5bb0f76a89b7a',
  bebopRouterAddress: '0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A',
  fyndRouterAddress: '0xee7ece626064bda1c6afdb8a281afe44eabd3242',
  permit2Address: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  decimals: 18,
  exampleReceiptTxHash: '0xa27b9c2e305ed9f72028e8a987ef033e5173836f4963e03d48d077823e6f6c19',
  exampleReceiptBlockNumber: 140_198_456,
} as const;

export const ASSET_SPECS: Readonly<Record<AssetId, AssetSpec>> = {
  SPYB: { id: 'SPYB', symbol: 'SPYB', address: PINS.spybAddress, decimals: 18 },
  WBNB: { id: 'WBNB', symbol: 'WBNB', address: PINS.wbnbAddress, decimals: 18 },
  NVDAB: { id: 'NVDAB', symbol: 'NVDAB', address: PINS.nvdabAddress, decimals: 18 },
  AAPLB: { id: 'AAPLB', symbol: 'AAPLB', address: PINS.aaplbAddress, decimals: 18 },
};

export const ALLOWED_UPSTREAMS = {
  payBase: 'https://pay.v2.prod.heliax.app',
  galileoBase: 'https://galileo.v2.prod.heliax.app',
  bscPrimaryRpc: 'https://bsc-dataseed.binance.org/',
  bscSecondaryRpc: 'https://bsc-dataseed.bnbchain.org/',
} as const;

export const MIN_INITIAL_REMAINING_SEC = 15;
export const MAX_INITIAL_REMAINING_SEC: Readonly<Record<ProviderId, number>> = {
  bebop: 120,
  fynd: 360,
};
export const MAX_CALLDATA_BYTES = 32_768;
export const PRICE_FRESHNESS_MAX_SEC = 300; // 5 minutes (§2.1 #7)

export const SymbolSchema = z.string().regex(/^[\p{L}\p{N}$._+-]{1,32}$/u).refine(s => s.toUpperCase() !== 'USDT');
export const AmountSchema = z.union([z.literal(10), z.literal(50), z.literal(250), z.string().refine(s => parseUsdt(s) !== null)]);

export const IntentSchema = z
  .object({
    asset: SymbolSchema,
    token: z.object({ address: z.string().refine(isValidEvmAddress), decimals: z.int().min(0).max(255) }).strict().optional(),
    preset: AmountSchema,
    preferredProvider: z.enum(['fynd', 'bebop']),
  })
  .strict()
  .refine(({asset, token}) => ALLOWED_ASSETS.includes(asset) ? !token : !!token);

export function validateIntent(
  raw: unknown,
): { readonly ok: true; readonly intent: Intent } | { readonly ok: false; readonly code: string; readonly detail: string } {
  const parsed = IntentSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_intent',
      detail: 'Unsupported asset, preset, or provider selection.',
    };
  }
  return { ok: true, intent: parsed.data };
}

export function presetToSellAmount(preset: PresetUsdt): bigint {
  const atomic = parseUsdt(String(preset));
  if (atomic === null) throw new RangeError('Enter 1 to 100000 USDT with up to 18 decimals.');
  return atomic;
}

export function isValidEvmAddress(raw: string): raw is `0x${string}` {
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    return false;
  }
  const body = raw.slice(2);
  const hasLower = /[a-f]/.test(body);
  const hasUpper = /[A-F]/.test(body);
  if (hasLower && hasUpper) {
    return isAddress(raw, { strict: true });
  }
  return isAddress(raw, { strict: false });
}

export function addressesMatch(a: string, b: string): boolean {
  if (!isValidEvmAddress(a) || !isValidEvmAddress(b)) {
    return false;
  }
  return isAddressEqual(a, b);
}

export function isHexNoPrefix(raw: string, byteLength: number): boolean {
  const expectedLen = byteLength * 2;
  if (raw.length !== expectedLen) {
    return false;
  }
  return /^[0-9a-fA-F]+$/.test(raw);
}

export function hexNoPrefixToBytes(raw: string, expectedBytes: number): Uint8Array | null {
  if (!isHexNoPrefix(raw, expectedBytes)) {
    return null;
  }
  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i++) {
    out[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * SDK-compatible token shape: intentionally OMITS optional `swapProviders` so
 * Fynd routes are never type-cast to Bebop (§1, §3, T29).
 */
export interface ProjectedToken {
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly address: `0x${string}`;
  readonly feeEnabled: boolean;
  readonly network: 'bsc';
}

export interface ProjectedTokenMeta {
  readonly kind: string;
  readonly observedProviders: readonly string[];
}

export interface ProjectedBscConfig {
  readonly asset: AssetId;
  readonly network: 'bsc';
  readonly chainId: 56;
  readonly caip2ChainId: 'eip155:56';
  readonly enabled: true;
  readonly testnet: false;
  readonly protocolAdapterAddress: `0x${string}`;
  readonly forwarderAddress: `0x${string}`;
  readonly genericCallForwarderAddress: `0x${string}`;
  readonly transferLogicVerifyingKey: string;
  readonly genericCallLogicVerifyingKey: string;
  readonly percentageFee: number;
  readonly baseFee: number;
  readonly resourceFee: number;
  readonly maxResources: number;
  readonly feesExcluded: true;
  readonly feePublicKeysHex: {
    readonly authorityPublicKey: `0x${string}`;
    readonly discoveryPublicKey: `0x${string}`;
    readonly encryptionPublicKey: `0x${string}`;
    readonly nullifierKeyCommitment: `0x${string}`;
  };
  readonly tokenA: ProjectedToken;
  readonly tokenB: ProjectedToken;
  readonly tokenAMeta: ProjectedTokenMeta;
  readonly tokenBMeta: ProjectedTokenMeta;
  readonly supportedProviders: readonly ProviderId[];
}

const RawTokenSchema = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  decimals: z.number().int(),
  address: z.string(),
  feeEnabled: z.boolean().optional(),
  swapProviders: z.array(z.string()).optional(),
  kind: z.string().optional(),
});

const RawConfigRowSchema = z.object({
  chain: z.string(),
  chainId: z.number().int(),
  caip2ChainId: z.string().optional(),
  enabled: z.boolean(),
  testnet: z.boolean(),
  protocolAdapterAddress: z.string(),
  forwarderAddress: z.string(),
  genericCallForwarderAddress: z.string(),
  transferLogicVerifyingKey: z.string(),
  genericCallLogicVerifyingKey: z.string(),
  feeAuthorityPk: z.string(),
  feeDiscoveryPk: z.string(),
  feeEncryptionPk: z.string(),
  feeNullifierKeyCommitment: z.string(),
  settings: z
    .object({
      maxResources: z.number().int().positive().optional(),
      percentageFee: z.number().min(0).optional(),
      baseFee: z.number().min(0).optional(),
      resourceFee: z.number().min(0).optional(),
    })
    .optional(),
  percentageFee: z.number().min(0).optional(),
  tokens: z.array(RawTokenSchema),
});

const RawConfigAllSchema = z.object({
  configurations: z.array(RawConfigRowSchema),
});

export type ConfigProjectionResult =
  | { readonly ok: true; readonly config: ProjectedBscConfig }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface CatalogAsset extends AssetSpec {
  readonly name: string;
  readonly providers: readonly ProviderId[];
}

type BscRow = z.infer<typeof RawConfigRowSchema>;
type ConfigError = Extract<ConfigProjectionResult, {ok: false}>;

function readBscRow(raw: unknown): {ok: true; row: BscRow} | ConfigError {
  const parsed = RawConfigAllSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'config_schema_invalid', detail: 'Configuration payload failed schema validation.' };
  }

  const allRows = parsed.data.configurations;
  const bscRows = allRows.filter(
    (row) => row.chain === PINS.chain || row.chainId === PINS.chainId || row.caip2ChainId === PINS.caip2ChainId,
  );
  if (bscRows.length !== 1) {
    return {
      ok: false,
      code: bscRows.length === 0 ? 'bsc_config_missing' : 'bsc_config_duplicate',
      detail: 'Expected exactly one BSC configuration row.',
    };
  }

  const row = bscRows[0]!;
  if (
    row.chain !== PINS.chain ||
    row.chainId !== PINS.chainId ||
    row.caip2ChainId !== PINS.caip2ChainId ||
    row.enabled !== true ||
    row.testnet !== false
  ) {
    return { ok: false, code: 'bsc_config_state_invalid', detail: 'BSC row is not an enabled mainnet eip155:56 entry.' };
  }

  if (
    !addressesMatch(row.protocolAdapterAddress, PINS.protocolAdapterAddress) ||
    !addressesMatch(row.forwarderAddress, PINS.forwarderAddress) ||
    !addressesMatch(row.genericCallForwarderAddress, PINS.genericCallForwarderAddress)
  ) {
    return { ok: false, code: 'pin_mismatch', detail: 'Route changed: contract address pin mismatch.' };
  }

  if (
    !isHexNoPrefix(row.transferLogicVerifyingKey, 32) ||
    !isHexNoPrefix(row.genericCallLogicVerifyingKey, 32) ||
    row.transferLogicVerifyingKey.toLowerCase() !== PINS.transferLogicVerifyingKey ||
    row.genericCallLogicVerifyingKey.toLowerCase() !== PINS.genericCallLogicVerifyingKey
  ) {
    return { ok: false, code: 'verifying_key_mismatch', detail: 'Route changed: verifying key mismatch or invalid format.' };
  }

  // Fee public keys: 33-byte compressed keys (66 hex chars, no 0x), 32-byte commitment (64 hex chars, no 0x)
  if (
    !isHexNoPrefix(row.feeAuthorityPk, 33) ||
    !isHexNoPrefix(row.feeDiscoveryPk, 33) ||
    !isHexNoPrefix(row.feeEncryptionPk, 33) ||
    !isHexNoPrefix(row.feeNullifierKeyCommitment, 32)
  ) {
    return { ok: false, code: 'fee_key_invalid', detail: 'Fee public key lengths or hex encoding invalid.' };
  }

  const percentageFee = row.settings?.percentageFee ?? row.percentageFee ?? 0;
  const rawBaseFee = row.settings?.baseFee ?? 0;
  const rawResourceFee = row.settings?.resourceFee ?? 0;
  if (percentageFee !== 0 || rawBaseFee !== 0 || rawResourceFee !== 0) {
    return {
      ok: false,
      code: 'unexpected_fee_policy',
      detail: 'Non-zero protocol fee policy is outside local zero-fee sample scope.',
    };
  }

  return { ok: true, row };
}

export function projectBscConfiguration(raw: unknown, asset: AssetId, token?: Intent['token']): ConfigProjectionResult {
  const result = readBscRow(raw);
  if (!result.ok) return result;
  return projectPair(result.row, asset, token);
}

function projectPair(row: BscRow, asset: AssetId, token?: Intent['token']): ConfigProjectionResult {
  const spec = ALLOWED_ASSETS.includes(asset) ? ASSET_SPECS[asset] : token && { ...token, symbol: asset };
  if (!spec || !SymbolSchema.safeParse(asset).success || !isValidEvmAddress(spec.address) ||
      !Number.isInteger(spec.decimals) || spec.decimals < 0 || spec.decimals > 255) {
    return { ok: false, code: 'invalid_asset', detail: 'Unsupported asset requested.' };
  }

  // Ensure USDT and selected output asset each appear uniquely by address and by symbol (T07)
  const matchingAByAddr = row.tokens.filter((t) => addressesMatch(t.address, PINS.usdtAddress));
  const matchingABySym = row.tokens.filter((t) => t.symbol.toUpperCase() === 'USDT');
  if (matchingAByAddr.length !== 1 || matchingABySym.length !== 1 || matchingAByAddr[0] !== matchingABySym[0]) {
    return { ok: false, code: 'token_a_invalid', detail: 'USDT token entry missing, duplicated, or mismatched.' };
  }

  const matchingBByAddr = row.tokens.filter((t) => addressesMatch(t.address, spec.address));
  const matchingBBySym = row.tokens.filter((t) => t.symbol.toUpperCase() === spec.symbol.toUpperCase());
  if (matchingBByAddr.length !== 1 || matchingBBySym.length !== 1 || matchingBByAddr[0] !== matchingBBySym[0]) {
    return { ok: false, code: 'token_b_invalid', detail: `${spec.symbol} token entry missing, duplicated, or mismatched.` };
  }

  const rawA = matchingAByAddr[0]!;
  const rawB = matchingBByAddr[0]!;
  if (
    rawA.decimals !== PINS.decimals ||
    rawB.decimals !== spec.decimals ||
    rawA.symbol !== 'USDT' ||
    rawB.symbol !== spec.symbol
  ) {
    return { ok: false, code: 'token_metadata_mismatch', detail: 'Token decimals or symbol mismatch.' };
  }

  const providersA = rawA.swapProviders ?? [];
  const providersB = rawB.swapProviders ?? [];
  const setA = new Set(providersA);
  const setB = new Set(providersB);

  // Intersection of known supported providers (fynd, bebop) from live config (T08)
  const supportedProviders: ProviderId[] = [];
  for (const p of ALLOWED_PROVIDERS) {
    if (setA.has(p) && setB.has(p)) {
      supportedProviders.push(p);
    }
  }
  if (supportedProviders.length === 0) {
    return {
      ok: false,
      code: 'provider_unsupported',
      detail: `No supported swap provider shared by USDT and ${spec.symbol}.`,
    };
  }

  const maxResources = row.settings?.maxResources ?? 50;

  return {
    ok: true,
    config: {
      asset,
      network: 'bsc',
      chainId: 56,
      caip2ChainId: 'eip155:56',
      enabled: true,
      testnet: false,
      protocolAdapterAddress: row.protocolAdapterAddress as `0x${string}`,
      forwarderAddress: row.forwarderAddress as `0x${string}`,
      genericCallForwarderAddress: row.genericCallForwarderAddress as `0x${string}`,
      transferLogicVerifyingKey: row.transferLogicVerifyingKey.toLowerCase(),
      genericCallLogicVerifyingKey: row.genericCallLogicVerifyingKey.toLowerCase(),
      percentageFee: 0,
      baseFee: 0,
      resourceFee: 0,
      maxResources,
      feesExcluded: true,
      feePublicKeysHex: {
        authorityPublicKey: `0x${row.feeAuthorityPk.toLowerCase()}`,
        discoveryPublicKey: `0x${row.feeDiscoveryPk.toLowerCase()}`,
        encryptionPublicKey: `0x${row.feeEncryptionPk.toLowerCase()}`,
        nullifierKeyCommitment: `0x${row.feeNullifierKeyCommitment.toLowerCase()}`,
      },
      tokenA: {
        symbol: rawA.symbol,
        name: rawA.name,
        decimals: rawA.decimals,
        address: rawA.address as `0x${string}`,
        feeEnabled: rawA.feeEnabled ?? false,
        network: 'bsc',
      },
      tokenB: {
        symbol: rawB.symbol,
        name: rawB.name,
        decimals: rawB.decimals,
        address: rawB.address as `0x${string}`,
        feeEnabled: rawB.feeEnabled ?? false,
        network: 'bsc',
      },
      tokenAMeta: {
        kind: rawA.kind ?? 'token',
        observedProviders: [...providersA],
      },
      tokenBMeta: {
        kind: rawB.kind ?? 'token',
        observedProviders: [...providersB],
      },
      supportedProviders,
    },
  };
}

/** Reuse the same pin and provider checks for discovery and every fresh quote. */
export function projectCatalog(raw: unknown): CatalogAsset[] {
  const parsed = readBscRow(raw);
  if (!parsed.ok) return [];
  const assets: CatalogAsset[] = [];
  for (const token of parsed.row.tokens) {
    const pair = projectPair(parsed.row, token.symbol, token);
    if (!pair.ok) continue;
    const { tokenB, supportedProviders } = pair.config;
    const { symbol, name, decimals, address } = tokenB;
    assets.push({ id: symbol, symbol, name, decimals, address, providers: supportedProviders });
  }
  return assets;
}

function resolveOutput(asset: AssetId | ProjectedToken) {
  if (typeof asset !== 'string') return asset;
  if (!ALLOWED_ASSETS.includes(asset)) throw new Error('Select a catalog token.');
  return ASSET_SPECS[asset]!;
}

export function buildQuoteUrl(
  asset: AssetId | ProjectedToken,
  preset: PresetUsdt,
  baseUrl: string = ALLOWED_UPSTREAMS.payBase,
): string {
  const spec = resolveOutput(asset);
  const params = new URLSearchParams({
    sell_token: PINS.usdtAddress,
    buy_token: spec.address,
    sell_amount: presetToSellAmount(preset).toString(),
    taker_address: PINS.genericCallForwarderAddress,
  });
  return `${baseUrl}/swap/bsc/quote?${params.toString()}`;
}

/**
 * Strictly allowlisted optional USD price URL builder for the selected output asset (§2.1 #7).
 */
export function buildTokenPriceUrl(
  asset: AssetId | ProjectedToken,
  baseUrl: string = ALLOWED_UPSTREAMS.payBase,
): string {
  const spec = resolveOutput(asset);
  return `${baseUrl}/tokens/prices?tokens=bsc:${spec.address}`;
}

const RawQuoteTxSchema = z.object({
  to: z.string(),
  value: z.string(),
  data: z.string(),
  gas: z.union([z.string(), z.number()]).optional(),
});

const RawQuoteEntrySchema = z.object({
  provider: z.string(),
  quoteId: z.string().optional(),
  expiry: z.number().optional(),
  sellToken: z.string().optional(),
  buyToken: z.string().optional(),
  sellAmount: z.string().optional(),
  buyAmount: z.string().optional(),
  minBuyAmount: z.string().optional(),
  approvalTarget: z.string().optional(),
  tx: RawQuoteTxSchema.optional(),
});

const RawQuoteResponseSchema = z.object({
  network: z.string(),
  quotes: z.array(RawQuoteEntrySchema),
});

export interface VerifiedBebopQuote {
  readonly provider: 'bebop';
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly network: 'bsc';
  readonly quoteId: string; // Ephemeral within worker; never exposed to UI
  readonly expirySec: number;
  readonly receivedAtSec: number;
  readonly sellToken: `0x${string}`;
  readonly buyToken: `0x${string}`;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly approvalTarget: `0x${string}`;
  readonly txTo: `0x${string}`;
  readonly txValue: 0n;
  readonly txData: Hex;
  readonly selector: typeof BEBOP_SWAP_SELECTOR;
  readonly hooksCount: number;
  readonly verificationScope: 'Bebop order fields checked';
}

export interface VerifiedFyndQuote {
  readonly provider: 'fynd';
  readonly asset: AssetId;
  readonly preset: PresetUsdt;
  readonly network: 'bsc';
  readonly quoteId: string; // Ephemeral within worker; never exposed to UI
  readonly expirySec: number;
  readonly receivedAtSec: number;
  readonly sellToken: `0x${string}`;
  readonly buyToken: `0x${string}`;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly approvalTarget: `0x${string}`;
  readonly txTo: `0x${string}`;
  readonly txValue: 0n;
  readonly txData: Hex;
  readonly selector: FyndObservedSelector;
  readonly verificationScope: 'Fynd router checked · call contents opaque';
}

export type VerifiedProviderQuote = VerifiedBebopQuote | VerifiedFyndQuote;

export type ProviderQuoteOutcome =
  | { readonly status: 'verified'; readonly quote: VerifiedProviderQuote }
  | { readonly status: 'unsupported_by_config'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly code: string; readonly detail: string }
  | { readonly status: 'rejected'; readonly code: string; readonly detail: string; readonly selector?: string };

export type QuoteBatchVerificationResult =
  | {
      readonly ok: true;
      readonly network: 'bsc';
      readonly asset: AssetId;
      readonly preset: PresetUsdt;
      readonly receivedAtSec: number;
      readonly supportedProviders: readonly ProviderId[];
      readonly providers: Readonly<Record<ProviderId, ProviderQuoteOutcome>>;
      readonly unknownProviders: readonly string[];
      readonly verifiedQuotes: readonly VerifiedProviderQuote[];
    }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export function verifyBebopRouterCalldata(params: {
  txData: string;
  expectedSellToken: `0x${string}`;
  expectedBuyToken: `0x${string}`;
  expectedSellAmount: bigint;
  expectedBuyAmount: bigint;
  expectedExpirySec: number;
  expectedTaker: `0x${string}`;
}): { ok: true; hooksCount: number; canonicalHex: Hex } | { ok: false; code: string; detail: string } {
  const { txData } = params;
  if (!/^0x[0-9a-fA-F]+$/.test(txData) || txData.length % 2 !== 0) {
    return { ok: false, code: 'router_calldata_invalid_hex', detail: 'Router calldata must be even-length hex.' };
  }
  const byteLen = (txData.length - 2) / 2;
  if (byteLen < 4 || byteLen > MAX_CALLDATA_BYTES) {
    return { ok: false, code: 'router_calldata_length', detail: 'Router calldata length out of bounds.' };
  }
  if (txData.slice(0, 10).toLowerCase() !== BEBOP_SWAP_SELECTOR) {
    return { ok: false, code: 'router_selector_unsupported', detail: 'Unsupported router selector.' };
  }

  let decoded: ReturnType<typeof decodeFunctionData<typeof BEBOP_ROUTER_SWAP_ABI>>;
  try {
    decoded = decodeFunctionData({
      abi: BEBOP_ROUTER_SWAP_ABI,
      data: txData as Hex,
    });
  } catch {
    return { ok: false, code: 'router_decode_failed', detail: 'Failed to decode BebopRouter.swap calldata.' };
  }

  if (decoded.functionName !== 'swap') {
    return { ok: false, code: 'router_selector_unsupported', detail: 'Decoded function is not swap.' };
  }

  // Round-trip re-encode exact-byte match (T16, T17)
  let reencoded: Hex;
  try {
    reencoded = encodeFunctionData({
      abi: BEBOP_ROUTER_SWAP_ABI,
      functionName: 'swap',
      args: decoded.args,
    });
  } catch {
    return { ok: false, code: 'router_reencode_failed', detail: 'Failed to re-encode BebopRouter.swap calldata.' };
  }

  if (reencoded.toLowerCase() !== txData.toLowerCase()) {
    return { ok: false, code: 'router_reencode_mismatch', detail: 'Re-encoded calldata bytes differ from quote.' };
  }

  const [exactAmount, order, , , , hooks] = decoded.args;
  if (exactAmount !== params.expectedSellAmount || order.fromAmount !== params.expectedSellAmount) {
    return { ok: false, code: 'router_amount_mismatch', detail: 'Router exactAmount or fromAmount differs from sell amount.' };
  }
  if (order.toAmount !== params.expectedBuyAmount) {
    return { ok: false, code: 'router_to_amount_mismatch', detail: 'Router toAmount differs from quote buyAmount.' };
  }
  if (
    !addressesMatch(order.fromToken, params.expectedSellToken) ||
    !addressesMatch(order.pmmFromToken, params.expectedSellToken) ||
    !addressesMatch(order.toToken, params.expectedBuyToken) ||
    !addressesMatch(order.pmmToToken, params.expectedBuyToken)
  ) {
    return { ok: false, code: 'router_token_mismatch', detail: 'Router token fields do not match requested pair.' };
  }
  if (
    !addressesMatch(order.tokensOwner, params.expectedTaker) ||
    !addressesMatch(order.receiver, params.expectedTaker)
  ) {
    return { ok: false, code: 'router_receiver_mismatch', detail: 'Router tokensOwner or receiver does not match generic call forwarder.' };
  }

  const orderExpiry = (order.info >> 64n) & ((1n << 64n) - 1n);
  if (orderExpiry !== BigInt(params.expectedExpirySec)) {
    return { ok: false, code: 'router_expiry_mismatch', detail: 'Router order.info expiry disagrees with quote expiry.' };
  }

  if (order.limitAmount !== 0n || order.unsignedFlags !== 0n) {
    return { ok: false, code: 'router_order_flags_unsupported', detail: 'Unsupported router limitAmount or unsignedFlags.' };
  }

  return { ok: true, hooksCount: hooks.length, canonicalHex: reencoded };
}

/**
 * Strict allowlist check for Fynd router calldata (§2.1 #5, T21–T23).
 * Never decodes or claims to verify internal swap recipients or min-output enforcement inside Fynd calldata.
 */
export function verifyFyndRouterCalldata(txData: string):
  | { readonly ok: true; readonly selector: FyndObservedSelector; readonly canonicalHex: Hex }
  | { readonly ok: false; readonly code: string; readonly detail: string; readonly selector?: string } {
  if (!/^0x[0-9a-fA-F]+$/.test(txData) || txData.length % 2 !== 0) {
    return { ok: false, code: 'router_calldata_invalid_hex', detail: 'Fynd calldata must be even-length hex.' };
  }
  const byteLen = (txData.length - 2) / 2;
  if (byteLen < 4 || byteLen > MAX_CALLDATA_BYTES) {
    return { ok: false, code: 'router_calldata_length', detail: 'Fynd calldata length out of bounds.' };
  }
  const selector = txData.slice(0, 10).toLowerCase();
  if (!(FYND_OBSERVED_SELECTORS as readonly string[]).includes(selector)) {
    return {
      ok: false,
      code: 'unknown_route_format',
      detail: `Unknown route format (${selector})`,
      selector,
    };
  }
  return {
    ok: true,
    selector: selector as FyndObservedSelector,
    canonicalHex: txData as Hex,
  };
}

function verifySingleProviderEntry(
  entry: z.infer<typeof RawQuoteEntrySchema>,
  provider: ProviderId,
  config: ProjectedBscConfig,
  preset: PresetUsdt,
  receivedAtSec: number,
  options?: { readonly skipWindowCheck?: boolean },
): ProviderQuoteOutcome {
  const expectedSellAmount = presetToSellAmount(preset);
  const { asset } = config;
  const expectedBuyToken = config.tokenB.address;

  if (!entry.quoteId || entry.quoteId.trim().length === 0) {
    return { status: 'rejected', code: 'quote_id_missing', detail: 'Quote ID missing.' };
  }
  if (
    typeof entry.expiry !== 'number' ||
    !Number.isSafeInteger(entry.expiry) ||
    entry.expiry <= 0 ||
    entry.expiry >= 100_000_000_000
  ) {
    return { status: 'rejected', code: 'quote_expiry_invalid', detail: 'Quote expiry must be safe Unix seconds.' };
  }

  if (!options?.skipWindowCheck) {
    const remainingSec = entry.expiry - receivedAtSec;
    if (remainingSec <= 0) {
      return { status: 'rejected', code: 'quote_expired', detail: 'Expired' };
    }
    if (remainingSec < MIN_INITIAL_REMAINING_SEC) {
      return {
        status: 'rejected',
        code: 'quote_window_too_short',
        detail: `Quote has fewer than ${MIN_INITIAL_REMAINING_SEC} seconds remaining.`,
      };
    }
    const maxSec = MAX_INITIAL_REMAINING_SEC[provider];
    if (remainingSec > maxSec) {
      return {
        status: 'rejected',
        code: 'quote_window_too_long',
        detail: `Quote expiry exceeds ${maxSec}-second ${provider} policy cap.`,
      };
    }
  }

  if (
    !entry.sellToken ||
    !entry.buyToken ||
    !addressesMatch(entry.sellToken, PINS.usdtAddress) ||
    !addressesMatch(entry.buyToken, expectedBuyToken)
  ) {
    return { status: 'rejected', code: 'quote_pair_mismatch', detail: 'Quote token pair does not match request.' };
  }

  const sellAmt = entry.sellAmount ? parsePositiveIntegerString(entry.sellAmount, 128) : { ok: false as const, reason: 'missing' };
  if (!sellAmt.ok || sellAmt.value !== expectedSellAmount) {
    return { status: 'rejected', code: 'quote_sell_amount_mismatch', detail: `Quote sellAmount does not match ${preset} USDT.` };
  }

  const buyAmt = entry.buyAmount ? parsePositiveIntegerString(entry.buyAmount, 128) : { ok: false as const, reason: 'missing' };
  const minBuyAmt = entry.minBuyAmount ? parsePositiveIntegerString(entry.minBuyAmount, 128) : { ok: false as const, reason: 'missing' };
  if (!buyAmt.ok || !minBuyAmt.ok) {
    return { status: 'rejected', code: 'quote_buy_amount_invalid', detail: 'Quote buyAmount or minBuyAmount invalid or outside u128.' };
  }
  if (minBuyAmt.value > buyAmt.value) {
    return { status: 'rejected', code: 'quote_min_exceeds_buy', detail: 'Quote minBuyAmount exceeds buyAmount.' };
  }

  if (!entry.approvalTarget || !entry.tx) {
    return { status: 'rejected', code: 'quote_tx_missing', detail: 'Quote missing approvalTarget or tx.' };
  }

  const txValue = parseZeroTxValue(entry.tx.value);
  if (txValue === null) {
    return { status: 'rejected', code: 'quote_nonzero_value', detail: 'Quote tx.value must be 0.' };
  }

  if (provider === 'bebop') {
    if (minBuyAmt.value !== buyAmt.value) {
      return { status: 'rejected', code: 'quote_bebop_mismatch', detail: 'Supported Bebop quote requires buyAmount === minBuyAmount.' };
    }
    if (
      !addressesMatch(entry.approvalTarget, PINS.bebopRouterAddress) ||
      !addressesMatch(entry.tx.to, PINS.bebopRouterAddress)
    ) {
      return { status: 'rejected', code: 'route_changed', detail: 'Bebop approvalTarget or tx.to does not match pinned BebopRouter.' };
    }
    const routerCheck = verifyBebopRouterCalldata({
      txData: entry.tx.data,
      expectedSellToken: PINS.usdtAddress,
      expectedBuyToken,
      expectedSellAmount,
      expectedBuyAmount: buyAmt.value,
      expectedExpirySec: entry.expiry,
      expectedTaker: PINS.genericCallForwarderAddress,
    });
    if (!routerCheck.ok) {
      return { status: 'rejected', code: routerCheck.code, detail: routerCheck.detail };
    }

    return {
      status: 'verified',
      quote: {
        provider: 'bebop',
        asset,
        preset,
        network: 'bsc',
        quoteId: entry.quoteId,
        expirySec: entry.expiry,
        receivedAtSec,
        sellToken: entry.sellToken as `0x${string}`,
        buyToken: entry.buyToken as `0x${string}`,
        sellAmount: sellAmt.value,
        buyAmount: buyAmt.value,
        minBuyAmount: minBuyAmt.value,
        approvalTarget: entry.approvalTarget as `0x${string}`,
        txTo: entry.tx.to as `0x${string}`,
        txValue: 0n,
        txData: routerCheck.canonicalHex,
        selector: BEBOP_SWAP_SELECTOR,
        hooksCount: routerCheck.hooksCount,
        verificationScope: 'Bebop order fields checked',
      },
    };
  }

  // Fynd strict allowlist verification (T21–T23)
  if (
    !addressesMatch(entry.approvalTarget, PINS.fyndRouterAddress) ||
    !addressesMatch(entry.tx.to, PINS.fyndRouterAddress)
  ) {
    return { status: 'rejected', code: 'route_changed', detail: 'Fynd approvalTarget or tx.to does not match pinned Fynd router.' };
  }

  const fyndCheck = verifyFyndRouterCalldata(entry.tx.data);
  if (!fyndCheck.ok) {
    return {
      status: 'rejected',
      code: fyndCheck.code,
      detail: fyndCheck.detail,
      ...(fyndCheck.selector ? { selector: fyndCheck.selector } : {}),
    };
  }

  return {
    status: 'verified',
    quote: {
      provider: 'fynd',
      asset,
      preset,
      network: 'bsc',
      quoteId: entry.quoteId,
      expirySec: entry.expiry,
      receivedAtSec,
      sellToken: entry.sellToken as `0x${string}`,
      buyToken: entry.buyToken as `0x${string}`,
      sellAmount: sellAmt.value,
      buyAmount: buyAmt.value,
      minBuyAmount: minBuyAmt.value,
      approvalTarget: entry.approvalTarget as `0x${string}`,
      txTo: entry.tx.to as `0x${string}`,
      txValue: 0n,
      txData: fyndCheck.canonicalHex,
      selector: fyndCheck.selector,
      verificationScope: 'Fynd router checked · call contents opaque',
    },
  };
}

/**
 * Verify a dual-provider quote batch response against projected BSC configuration (§2.1 #3–#5, T09–T23, T48).
 * Distinguishes config-unsupported vs temporarily unavailable vs rejected, isolates unknown providers,
 * and rejects duplicate entries per provider.
 */
export function verifyQuoteBatchResponse(
  raw: unknown,
  config: ProjectedBscConfig,
  preset: PresetUsdt,
  receivedAtSec: number,
  options?: { readonly skipWindowCheck?: boolean },
): QuoteBatchVerificationResult {
  const parsed = RawQuoteResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'quote_schema_invalid', detail: 'Quote response failed schema validation.' };
  }
  if (parsed.data.network !== PINS.chain) {
    return { ok: false, code: 'quote_network_mismatch', detail: 'Quote network is not bsc.' };
  }

  const unknownProviders: string[] = [];
  const entriesByProvider: Record<ProviderId, z.infer<typeof RawQuoteEntrySchema>[]> = {
    fynd: [],
    bebop: [],
  };

  for (const q of parsed.data.quotes) {
    if (q.provider === 'fynd' || q.provider === 'bebop') {
      entriesByProvider[q.provider].push(q);
    } else {
      unknownProviders.push(q.provider);
    }
  }

  const supportedSet = new Set<ProviderId>(config.supportedProviders);
  const outcomes: Record<ProviderId, ProviderQuoteOutcome> = {
    fynd: { status: 'unavailable', code: 'quote_missing', detail: 'One quote unavailable' },
    bebop: { status: 'unavailable', code: 'quote_missing', detail: 'One quote unavailable' },
  };
  const verifiedQuotes: VerifiedProviderQuote[] = [];

  for (const provider of ALLOWED_PROVIDERS) {
    if (!supportedSet.has(provider)) {
      const otherProvider = provider === 'bebop' ? 'Fynd' : 'Bebop';
      outcomes[provider] = {
        status: 'unsupported_by_config',
        reason: `${otherProvider} only for ${config.asset}`,
      };
      continue;
    }

    const list = entriesByProvider[provider];
    if (list.length === 0) {
      outcomes[provider] = {
        status: 'unavailable',
        code: 'quote_missing',
        detail: 'One quote unavailable',
      };
      continue;
    }
    if (list.length > 1) {
      outcomes[provider] = {
        status: 'rejected',
        code: 'ambiguous_quote',
        detail: `Multiple ${provider} quotes returned.`,
      };
      continue;
    }

    const result = verifySingleProviderEntry(list[0]!, provider, config, preset, receivedAtSec, options);
    outcomes[provider] = result;
    if (result.status === 'verified') {
      verifiedQuotes.push(result.quote);
    }
  }

  return {
    ok: true,
    network: 'bsc',
    asset: config.asset,
    preset,
    receivedAtSec,
    supportedProviders: config.supportedProviders,
    providers: outcomes,
    unknownProviders,
    verifiedQuotes,
  };
}

/**
 * Pure WebCrypto + viem computation of the exact SDK `calculateGenericCallValueRef(calls)` digest
 * (`SHA-256(abi.encode(Call[]))`) without importing `@anomaorg/arm-bindings` WASM into network.worker (§2.2).
 */
export async function computeSwapCallsDigest(
  config: ProjectedBscConfig,
  quote: VerifiedProviderQuote,
): Promise<Hex> {
  const approveAData = encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: 'approve',
    args: [quote.approvalTarget, quote.sellAmount],
  });
  const approveBData = encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: 'approve',
    args: [PINS.permit2Address, quote.minBuyAmount],
  });

  const encodedCallsHex = encodeAbiParameters(GENERIC_CALLS_TUPLE_ABI, [
    [
      { to: config.tokenA.address, value: 0n, data: approveAData },
      { to: quote.txTo, value: quote.txValue, data: quote.txData },
      { to: config.tokenB.address, value: 0n, data: approveBData },
    ],
  ]);

  const bytes = hexToBytes(encodedCallsHex);
  const digestBuf = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  const digestBytes = new Uint8Array(digestBuf);
  const hex = Array.from(digestBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `0x${hex}` as Hex;
}

const RawTokenPriceItemSchema = z.object({
  network: z.string(),
  address: z.string(),
  usdPrice: z.number(),
  lastUpdatedAt: z.string(),
});

const RawTokenPricesResponseSchema = z.object({
  prices: z.array(RawTokenPriceItemSchema),
});

export interface VerifiedTokenPrice {
  readonly asset: AssetId;
  readonly address: `0x${string}`;
  readonly usdPrice: number;
  readonly lastUpdatedAt: string;
  readonly lastUpdatedAtSec: number;
}

export type TokenPriceVerificationResult =
  | { readonly ok: true; readonly price: VerifiedTokenPrice }
  | { readonly ok: false; readonly code: string; readonly detail: string };

/**
 * Verify optional Pay /tokens/prices response (§2.1 #7, T27–T28).
 * Accepts only a single positive finite USD price matching `bsc:<selectedAssetAddress>`
 * with a non-future timestamp updated within the last 5 minutes (300s).
 */
export function verifyTokenPriceResponse(
  raw: unknown,
  output: AssetId | ProjectedToken,
  nowSec: number,
): TokenPriceVerificationResult {
  if (typeof output === 'string' && !ALLOWED_ASSETS.includes(output)) {
    return { ok: false, code: 'price_invalid_asset', detail: 'Unsupported asset.' };
  }
  const parsed = RawTokenPricesResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'price_schema_invalid', detail: 'Token price response failed schema validation.' };
  }

  const { symbol: asset, address: expectedAddress } = resolveOutput(output);
  const matching = parsed.data.prices.filter(
    (item) => item.network === PINS.chain && addressesMatch(item.address, expectedAddress),
  );
  if (parsed.data.prices.length !== 1 || matching.length !== 1) {
    return { ok: false, code: 'price_token_mismatch', detail: 'Expected a single BSC price row for the selected asset.' };
  }

  const item = matching[0]!;
  if (!Number.isFinite(item.usdPrice) || item.usdPrice <= 0) {
    return { ok: false, code: 'price_nonpositive', detail: 'USD price must be a positive finite number.' };
  }

  const updatedMs = Date.parse(item.lastUpdatedAt);
  if (Number.isNaN(updatedMs)) {
    return { ok: false, code: 'price_timestamp_invalid', detail: 'Price lastUpdatedAt is not a valid timestamp.' };
  }
  const updatedSec = Math.floor(updatedMs / 1000);
  const ageSec = nowSec - updatedSec;
  if (ageSec < 0) {
    return { ok: false, code: 'price_future_timestamp', detail: 'Price timestamp is in the future.' };
  }
  if (ageSec > PRICE_FRESHNESS_MAX_SEC) {
    return { ok: false, code: 'price_stale', detail: 'Price timestamp is older than 5 minutes.' };
  }

  return {
    ok: true,
    price: {
      asset,
      address: item.address as `0x${string}`,
      usdPrice: item.usdPrice,
      lastUpdatedAt: item.lastUpdatedAt,
      lastUpdatedAtSec: updatedSec,
    },
  };
}
