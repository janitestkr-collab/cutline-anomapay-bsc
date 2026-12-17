import { decodeFunctionData, encodeFunctionData, isAddress, isAddressEqual, type Hex } from 'viem';
import { z } from 'zod';
import { BEBOP_ROUTER_SWAP_ABI, BEBOP_SWAP_SELECTOR } from './abi.ts';
import { parsePositiveIntegerString, parseZeroTxValue } from '../decision/units.ts';

export type RouteId = 'spyb' | 'wbnb';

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
  bebopRouterAddress: '0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A',
  permit2Address: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  fixedSellAmount: 10_000_000_000_000_000_000n,
  fixedSellAmountString: '10000000000000000000',
  decimals: 18,
  sampleHistoryTxHash: '0xf22d14aebbfe1e925700e7971ba5dd1e2ae0922b147be7364d5b70fea3ef1b70',
  sampleHistoryBlockNumber: 139_890_683,
  sampleHistoryBlockHash: '0xbc2968bd5554bf3ca6af0f7aa9bf0c25c4d057a5d714bf51874ed994034506a7',
  sampleHistoryPublicNullifier: '0xaa3f03e13e85b24aec0ed71bc0e4c4f36a18fc41f1ec8bd000681dbbbad73f77',
  sampleHistoryTransactionId: '0xc349f5457ce80f183d634a8ff0d1bc6eb46569f41309e420c98cecc2aea83115',
  sampleHistoryTimestamp: 1_797_518_356,
  sampleHistoryActionExecutedLogIndex: 0x5b3,
  sampleHistoryTxExecutedLogIndex: 0x5b5,
} as const;

export const ALLOWED_UPSTREAMS = {
  payBase: 'https://pay.v2.prod.heliax.app',
  galileoBase: 'https://galileo.v2.prod.heliax.app',
  bscPrimaryRpc: 'https://bsc-dataseed.binance.org/',
  bscSecondaryRpc: 'https://bsc-dataseed.bnbchain.org/',
} as const;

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

export interface ProjectedToken {
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly address: `0x${string}`;
  readonly feeEnabled: boolean;
  readonly network: 'bsc';
  readonly swapProviders: readonly ['bebop'];
}

export interface ProjectedTokenMeta {
  readonly kind: string;
  readonly observedProviders: readonly string[];
}

export interface ProjectedBscConfig {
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

export function projectBscConfiguration(raw: unknown, route: RouteId): ConfigProjectionResult {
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

  const expectedBAddress = route === 'spyb' ? PINS.spybAddress : PINS.wbnbAddress;
  const expectedBSymbol = route === 'spyb' ? 'SPYB' : 'WBNB';

  // Ensure token addresses and symbols for A and B are each unique across the entire list
  const matchingAByAddr = row.tokens.filter((t) => addressesMatch(t.address, PINS.usdtAddress));
  const matchingABySym = row.tokens.filter((t) => t.symbol.toUpperCase() === 'USDT');
  if (matchingAByAddr.length !== 1 || matchingABySym.length !== 1 || matchingAByAddr[0] !== matchingABySym[0]) {
    return { ok: false, code: 'token_a_invalid', detail: 'USDT token entry missing, duplicated, or mismatched.' };
  }

  const matchingBByAddr = row.tokens.filter((t) => addressesMatch(t.address, expectedBAddress));
  const matchingBBySym = row.tokens.filter((t) => t.symbol.toUpperCase() === expectedBSymbol);
  if (matchingBByAddr.length !== 1 || matchingBBySym.length !== 1 || matchingBByAddr[0] !== matchingBBySym[0]) {
    return { ok: false, code: 'token_b_invalid', detail: `${expectedBSymbol} token entry missing, duplicated, or mismatched.` };
  }

  const rawA = matchingAByAddr[0]!;
  const rawB = matchingBByAddr[0]!;
  if (
    rawA.decimals !== PINS.decimals ||
    rawB.decimals !== PINS.decimals ||
    rawA.symbol !== 'USDT' ||
    rawB.symbol !== expectedBSymbol
  ) {
    return { ok: false, code: 'token_metadata_mismatch', detail: 'Token decimals or symbol mismatch.' };
  }

  const providersA = rawA.swapProviders ?? [];
  const providersB = rawB.swapProviders ?? [];
  if (!providersA.includes('bebop') || !providersB.includes('bebop')) {
    return { ok: false, code: 'provider_unsupported', detail: 'Both tokens must list bebop in swapProviders.' };
  }

  const percentageFee = row.settings?.percentageFee ?? row.percentageFee ?? 0;
  const maxResources = row.settings?.maxResources ?? 50;

  return {
    ok: true,
    config: {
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
      percentageFee,
      // Local sample-only adapter pins baseFee and resourceFee to 0 and flags feesExcluded=true (§2.3)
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
        swapProviders: ['bebop'],
      },
      tokenB: {
        symbol: rawB.symbol,
        name: rawB.name,
        decimals: rawB.decimals,
        address: rawB.address as `0x${string}`,
        feeEnabled: rawB.feeEnabled ?? false,
        network: 'bsc',
        swapProviders: ['bebop'],
      },
      tokenAMeta: {
        kind: rawA.kind ?? 'token',
        observedProviders: [...providersA],
      },
      tokenBMeta: {
        kind: rawB.kind ?? (route === 'spyb' ? 'bstock' : 'token'),
        observedProviders: [...providersB],
      },
    },
  };
}

/**
 * Fixed allowlisted quote URL builder. Only accepts route enum ('spyb' | 'wbnb');
 * never accepts target T, user address, custom sell amount, or extra query params.
 */
export function buildFixedQuoteUrl(route: RouteId, baseUrl: string = ALLOWED_UPSTREAMS.payBase): string {
  const buyToken = route === 'spyb' ? PINS.spybAddress : PINS.wbnbAddress;
  const params = new URLSearchParams({
    sell_token: PINS.usdtAddress,
    buy_token: buyToken,
    sell_amount: PINS.fixedSellAmountString,
    taker_address: PINS.genericCallForwarderAddress,
  });
  return `${baseUrl}/swap/bsc/quote?${params.toString()}`;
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

export interface FyndReferenceAmounts {
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
}

export interface VerifiedBebopQuote {
  readonly route: RouteId;
  readonly network: 'bsc';
  readonly provider: 'bebop';
  readonly quoteId: string; // Ephemeral within generation; never exposed to UI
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
  readonly hooksCount: number;
  readonly fyndReference: FyndReferenceAmounts | null;
}

export type QuoteVerificationResult =
  | { readonly ok: true; readonly quote: VerifiedBebopQuote }
  | { readonly ok: false; readonly code: string; readonly detail: string };

const MAX_CALLDATA_BYTES = 32_768;
const MIN_INITIAL_REMAINING_SEC = 15;
const MAX_INITIAL_REMAINING_SEC = 120;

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

  // Round-trip re-encode exact-byte match (§2.4, T25)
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
    return { ok: false, code: 'router_amount_mismatch', detail: 'Router exactAmount or fromAmount differs from fixed sell amount.' };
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

export function verifyQuoteResponse(
  raw: unknown,
  route: RouteId,
  receivedAtSec: number,
  options?: { readonly skipWindowCheck?: boolean },
): QuoteVerificationResult {
  const parsed = RawQuoteResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'quote_schema_invalid', detail: 'Quote response failed schema validation.' };
  }
  if (parsed.data.network !== PINS.chain) {
    return { ok: false, code: 'quote_network_mismatch', detail: 'Quote network is not bsc.' };
  }

  const expectedBuyToken = route === 'spyb' ? PINS.spybAddress : PINS.wbnbAddress;
  const bebopEntries = parsed.data.quotes.filter((q) => q.provider === 'bebop');
  if (bebopEntries.length === 0) {
    return { ok: false, code: 'no_supported_quote', detail: `No supported ${route.toUpperCase()} quote.` };
  }
  if (bebopEntries.length > 1) {
    return { ok: false, code: 'ambiguous_quote', detail: 'Multiple Bebop quotes returned.' };
  }

  // Extract optional Fynd reference numbers only; immediately discard Fynd tx/destinations
  let fyndReference: FyndReferenceAmounts | null = null;
  const fyndEntries = parsed.data.quotes.filter((q) => q.provider === 'fynd');
  if (fyndEntries.length === 1) {
    const f = fyndEntries[0]!;
    if (
      f.sellToken &&
      f.buyToken &&
      f.sellAmount === PINS.fixedSellAmountString &&
      addressesMatch(f.sellToken, PINS.usdtAddress) &&
      addressesMatch(f.buyToken, expectedBuyToken) &&
      f.buyAmount &&
      f.minBuyAmount
    ) {
      const fBuy = parsePositiveIntegerString(f.buyAmount, 128);
      const fMin = parsePositiveIntegerString(f.minBuyAmount, 128);
      if (fBuy.ok && fMin.ok && fMin.value <= fBuy.value) {
        fyndReference = { buyAmount: fBuy.value, minBuyAmount: fMin.value };
      }
    }
  }

  const entry = bebopEntries[0]!;
  if (!entry.quoteId || entry.quoteId.trim().length === 0) {
    return { ok: false, code: 'quote_id_missing', detail: 'Quote ID missing.' };
  }
  if (
    typeof entry.expiry !== 'number' ||
    !Number.isSafeInteger(entry.expiry) ||
    entry.expiry <= 0 ||
    entry.expiry >= 100_000_000_000
  ) {
    return { ok: false, code: 'quote_expiry_invalid', detail: 'Quote expiry must be safe Unix seconds.' };
  }

  if (!options?.skipWindowCheck) {
    const remainingSec = entry.expiry - receivedAtSec;
    if (remainingSec < MIN_INITIAL_REMAINING_SEC) {
      return { ok: false, code: 'quote_window_too_short', detail: 'Quote has fewer than 15 seconds remaining.' };
    }
    if (remainingSec > MAX_INITIAL_REMAINING_SEC) {
      return { ok: false, code: 'quote_window_too_long', detail: 'Quote expiry exceeds 120-second sample policy.' };
    }
  }

  if (
    !entry.sellToken ||
    !entry.buyToken ||
    !addressesMatch(entry.sellToken, PINS.usdtAddress) ||
    !addressesMatch(entry.buyToken, expectedBuyToken)
  ) {
    return { ok: false, code: 'quote_pair_mismatch', detail: 'Quote token pair does not match request.' };
  }

  const sellAmt = entry.sellAmount ? parsePositiveIntegerString(entry.sellAmount, 128) : { ok: false as const, reason: 'missing' };
  if (!sellAmt.ok || sellAmt.value !== PINS.fixedSellAmount) {
    return { ok: false, code: 'quote_sell_amount_mismatch', detail: 'Quote sellAmount does not match 10 USDT.' };
  }

  const buyAmt = entry.buyAmount ? parsePositiveIntegerString(entry.buyAmount, 128) : { ok: false as const, reason: 'missing' };
  const minBuyAmt = entry.minBuyAmount ? parsePositiveIntegerString(entry.minBuyAmount, 128) : { ok: false as const, reason: 'missing' };
  if (!buyAmt.ok || !minBuyAmt.ok) {
    return { ok: false, code: 'quote_buy_amount_invalid', detail: 'Quote buyAmount or minBuyAmount invalid or outside u128.' };
  }
  if (minBuyAmt.value > buyAmt.value) {
    return { ok: false, code: 'quote_min_exceeds_buy', detail: 'Quote minBuyAmount exceeds buyAmount.' };
  }
  if (minBuyAmt.value !== buyAmt.value) {
    return { ok: false, code: 'quote_bebop_mismatch', detail: 'Supported Bebop sample requires buyAmount === minBuyAmount.' };
  }

  if (
    !entry.approvalTarget ||
    !entry.tx ||
    !addressesMatch(entry.approvalTarget, PINS.bebopRouterAddress) ||
    !addressesMatch(entry.tx.to, PINS.bebopRouterAddress)
  ) {
    return { ok: false, code: 'route_changed', detail: 'Route changed: approvalTarget or tx.to does not match pinned BebopRouter.' };
  }

  const txValue = parseZeroTxValue(entry.tx.value);
  if (txValue === null) {
    return { ok: false, code: 'quote_nonzero_value', detail: 'Quote tx.value must be 0.' };
  }

  const routerCheck = verifyBebopRouterCalldata({
    txData: entry.tx.data,
    expectedSellToken: PINS.usdtAddress,
    expectedBuyToken: expectedBuyToken,
    expectedSellAmount: PINS.fixedSellAmount,
    expectedBuyAmount: buyAmt.value,
    expectedExpirySec: entry.expiry,
    expectedTaker: PINS.genericCallForwarderAddress,
  });
  if (!routerCheck.ok) {
    return routerCheck;
  }

  return {
    ok: true,
    quote: {
      route,
      network: 'bsc',
      provider: 'bebop',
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
      hooksCount: routerCheck.hooksCount,
      fyndReference,
    },
  };
}

/**
 * Strictly project Pay /configuration/all for the optional relay:
 * validates BSC pins for both SPYB and WBNB, strips all other chains and all unknown fields (P1-8).
 */
export function projectRelayConfigResponse(
  raw: unknown,
): { readonly ok: true; readonly payload: Record<string, unknown> } | { readonly ok: false; readonly code: string } {
  const spyb = projectBscConfiguration(raw, 'spyb');
  if (!spyb.ok) {
    return { ok: false, code: spyb.code };
  }
  const wbnb = projectBscConfiguration(raw, 'wbnb');
  const parsed = RawConfigAllSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'config_schema_invalid' };
  }
  const bscRow = parsed.data.configurations.find(
    (r) => r.chain === PINS.chain && r.chainId === PINS.chainId && r.caip2ChainId === PINS.caip2ChainId,
  );
  if (!bscRow) {
    return { ok: false, code: 'bsc_config_missing' };
  }

  const allowedAddresses = new Set<string>([
    PINS.usdtAddress.toLowerCase(),
    PINS.spybAddress.toLowerCase(),
    ...(wbnb.ok ? [PINS.wbnbAddress.toLowerCase()] : []),
  ]);

  const projectedTokens = bscRow.tokens
    .filter((t) => isValidEvmAddress(t.address) && allowedAddresses.has(t.address.toLowerCase()))
    .map((t) => ({
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      address: t.address,
      feeEnabled: t.feeEnabled ?? false,
      swapProviders: [...(t.swapProviders ?? [])],
      ...(t.kind !== undefined ? { kind: t.kind } : {}),
    }));

  return {
    ok: true,
    payload: {
      configurations: [
        {
          chain: spyb.config.network,
          chainId: spyb.config.chainId,
          caip2ChainId: spyb.config.caip2ChainId,
          enabled: spyb.config.enabled,
          testnet: spyb.config.testnet,
          protocolAdapterAddress: spyb.config.protocolAdapterAddress,
          forwarderAddress: spyb.config.forwarderAddress,
          genericCallForwarderAddress: spyb.config.genericCallForwarderAddress,
          transferLogicVerifyingKey: spyb.config.transferLogicVerifyingKey,
          genericCallLogicVerifyingKey: spyb.config.genericCallLogicVerifyingKey,
          feeAuthorityPk: spyb.config.feePublicKeysHex.authorityPublicKey.slice(2),
          feeDiscoveryPk: spyb.config.feePublicKeysHex.discoveryPublicKey.slice(2),
          feeEncryptionPk: spyb.config.feePublicKeysHex.encryptionPublicKey.slice(2),
          feeNullifierKeyCommitment: spyb.config.feePublicKeysHex.nullifierKeyCommitment.slice(2),
          settings: {
            maxResources: spyb.config.maxResources,
            percentageFee: spyb.config.percentageFee,
          },
          tokens: projectedTokens,
        },
      ],
    },
  };
}

/**
 * Strictly project Pay /swap/bsc/quote for the optional relay:
 * strips all unknown fields, strips unselected provider tx/approvalTarget/quoteId, and validates Bebop schema (P1-8).
 */
export function projectRelayQuoteResponse(
  raw: unknown,
  route: RouteId,
): { readonly ok: true; readonly payload: Record<string, unknown> } | { readonly ok: false; readonly code: string } {
  const parsed = RawQuoteResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.network !== PINS.chain) {
    return { ok: false, code: 'upstream_schema_invalid' };
  }
  const expectedBuyToken = route === 'spyb' ? PINS.spybAddress : PINS.wbnbAddress;
  const projectedQuotes: Array<Record<string, unknown>> = [];

  for (const entry of parsed.data.quotes) {
    if (entry.provider === 'bebop') {
      if (
        !entry.quoteId ||
        typeof entry.expiry !== 'number' ||
        !entry.sellToken ||
        !entry.buyToken ||
        !entry.sellAmount ||
        !entry.buyAmount ||
        !entry.minBuyAmount ||
        !entry.approvalTarget ||
        !entry.tx
      ) {
        return { ok: false, code: 'upstream_schema_invalid' };
      }
      projectedQuotes.push({
        provider: 'bebop',
        quoteId: entry.quoteId,
        expiry: entry.expiry,
        sellToken: entry.sellToken,
        buyToken: entry.buyToken,
        sellAmount: entry.sellAmount,
        buyAmount: entry.buyAmount,
        minBuyAmount: entry.minBuyAmount,
        approvalTarget: entry.approvalTarget,
        tx: {
          to: entry.tx.to,
          value: entry.tx.value,
          data: entry.tx.data,
        },
      });
    } else if (
      entry.provider === 'fynd' &&
      entry.sellToken &&
      entry.buyToken &&
      entry.sellAmount === PINS.fixedSellAmountString &&
      addressesMatch(entry.sellToken, PINS.usdtAddress) &&
      addressesMatch(entry.buyToken, expectedBuyToken) &&
      entry.buyAmount &&
      entry.minBuyAmount
    ) {
      projectedQuotes.push({
        provider: 'fynd',
        sellToken: entry.sellToken,
        buyToken: entry.buyToken,
        sellAmount: entry.sellAmount,
        buyAmount: entry.buyAmount,
        minBuyAmount: entry.minBuyAmount,
      });
    }
  }

  return {
    ok: true,
    payload: {
      network: PINS.chain,
      quotes: projectedQuotes,
    },
  };
}
