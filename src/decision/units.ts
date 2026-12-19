/**
 * Pure BigInt + ASCII string decimal math for Cutline v2.
 * Zero Number round-trips for token quantities, differences, or exact formatting.
 * Ruler/drag calculations are removed in v2 (§3).
 */

export const MAX_U128 = (1n << 128n) - 1n;
export const MAX_U256 = (1n << 256n) - 1n;
export const DEFAULT_DECIMALS = 18;
export const DEFAULT_DISPLAY_DECIMALS = 6;
export const MAX_DISPLAY_DECIMALS = 8;

/** BSC USDT has 18 decimals. Reject excess precision instead of rounding. */
export function parseUsdt(raw: string): bigint | null {
  if (!/^[1-9]\d{0,5}(?:\.\d{1,18})?$/.test(raw)) return null;
  const [whole, fraction = ''] = raw.split('.');
  const atomic = BigInt(whole + fraction.padEnd(18, '0'));
  return atomic <= 100_000n * 10n ** 18n ? atomic : null;
}

export type IntegerParseResult =
  | { readonly ok: true; readonly value: bigint }
  | { readonly ok: false; readonly reason: string };

/**
 * Parse a strictly positive decimal integer string (no leading zero, sign, whitespace, decimal, or exponent).
 */
export function parsePositiveIntegerString(
  raw: string,
  maxBits: 128 | 256 = 256,
): IntegerParseResult {
  if (!/^[1-9][0-9]{0,77}$/.test(raw)) {
    return { ok: false, reason: 'invalid_integer_format' };
  }
  const value = BigInt(raw);
  const max = maxBits === 128 ? MAX_U128 : MAX_U256;
  if (value < 1n || value > max) {
    return { ok: false, reason: maxBits === 128 ? 'out_of_u128_range' : 'out_of_u256_range' };
  }
  return { ok: true, value };
}

/**
 * Only exact "0" or "0x0" is accepted for native tx.value in supported swaps.
 */
export function parseZeroTxValue(raw: string): 0n | null {
  if (raw === '0' || raw === '0x0') {
    return 0n;
  }
  return null;
}

/**
 * Exact decimal formatting with zero Number round-trips and no trailing fractional zeros.
 * Never produces "-0".
 */
export function formatUnitsExact(amount: bigint, decimals: number = DEFAULT_DECIMALS): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  if (abs === 0n) {
    return '0';
  }
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = abs % scale;
  if (frac === 0n) {
    return `${negative ? '-' : ''}${whole.toString()}`;
  }
  const fracStr = frac.toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}.${fracStr}`;
}

export interface RoundedUnitsResult {
  readonly numericText: string;
  readonly rounded: boolean;
  readonly isZero: boolean;
  readonly isTinyNonZero: boolean;
  readonly sign: -1 | 0 | 1;
  readonly usedDecimals: number;
}

/**
 * Pure BigInt half-up rounding to `maxDecimals` fractional digits (strips trailing zeros).
 * Never returns "-0". If |amount| > 0 rounds to 0 at `maxDecimals`, flags `isTinyNonZero: true`.
 */
export function roundUnitsHalfUp(
  amount: bigint,
  decimals: number = DEFAULT_DECIMALS,
  maxDecimals: number = DEFAULT_DISPLAY_DECIMALS,
): RoundedUnitsResult {
  if (amount === 0n) {
    return {
      numericText: '0',
      rounded: false,
      isZero: true,
      isTinyNonZero: false,
      sign: 0,
      usedDecimals: 0,
    };
  }

  const sign: -1 | 1 = amount < 0n ? -1 : 1;
  const abs = sign < 0 ? -amount : amount;

  if (decimals <= maxDecimals) {
    return {
      numericText: formatUnitsExact(abs, decimals),
      rounded: false,
      isZero: false,
      isTinyNonZero: false,
      sign,
      usedDecimals: decimals,
    };
  }

  const drop = decimals - maxDecimals;
  const divisor = 10n ** BigInt(drop);
  const quotient = abs / divisor;
  const rem = abs % divisor;
  const roundedUp = rem * 2n >= divisor ? quotient + 1n : quotient;
  const wasRounded = rem !== 0n;

  if (roundedUp === 0n) {
    return {
      numericText: '0',
      rounded: true,
      isZero: false,
      isTinyNonZero: true,
      sign,
      usedDecimals: maxDecimals,
    };
  }

  const displayScale = 10n ** BigInt(maxDecimals);
  const whole = roundedUp / displayScale;
  const frac = roundedUp % displayScale;
  const numericText =
    frac === 0n
      ? whole.toString()
      : `${whole.toString()}.${frac.toString().padStart(maxDecimals, '0').replace(/0+$/, '')}`;

  return {
    numericText,
    rounded: wasRounded,
    isZero: false,
    isTinyNonZero: false,
    sign,
    usedDecimals: maxDecimals,
  };
}

/**
 * Human-readable token amount display (§4):
 * - Default up to 6 fractional digits, trailing zeros stripped, `≈` prefix when rounded.
 * - Escalates up to 8 decimals if a non-zero value rounds to 0 at 6 decimals.
 * - Preserves sign & unit for tiny non-zero values (<0.00000001) and NEVER produces "-0".
 */
export function formatTokenDisplay(
  amount: bigint,
  symbol: string,
  options?: {
    readonly decimals?: number;
    readonly maxDecimals?: number;
    readonly signed?: boolean;
  },
): string {
  const decimals = options?.decimals ?? DEFAULT_DECIMALS;
  const initialMax = Math.min(MAX_DISPLAY_DECIMALS, options?.maxDecimals ?? DEFAULT_DISPLAY_DECIMALS);
  const signed = options?.signed ?? false;

  if (amount === 0n) {
    return `0 ${symbol}`;
  }

  let res = roundUnitsHalfUp(amount, decimals, initialMax);
  if (res.isTinyNonZero && initialMax < MAX_DISPLAY_DECIMALS) {
    res = roundUnitsHalfUp(amount, decimals, MAX_DISPLAY_DECIMALS);
  }

  const signPrefix = res.sign < 0 ? '-' : signed ? '+' : '';
  if (res.isTinyNonZero) {
    const threshold = `0.${'0'.repeat(MAX_DISPLAY_DECIMALS - 1)}1`;
    return `${signPrefix}<${threshold} ${symbol}`;
  }

  const approx = res.rounded ? '≈' : '';
  return `${approx}${signPrefix}${res.numericText} ${symbol}`;
}

export interface FormattedDelta {
  readonly atomic: bigint;
  readonly sign: -1 | 0 | 1;
  readonly exactText: string;
  readonly absDisplay: string;
  readonly signedDisplay: string;
  readonly isTiny: boolean;
  readonly differenceNote: string | null;
}

/**
 * Format a BigInt route difference (Δwrap or Δquote) without losing direction or distorting tiny diffs to 0 (T26).
 */
export function formatComparisonDelta(
  delta: bigint,
  symbol: string,
  decimals: number = DEFAULT_DECIMALS,
): FormattedDelta {
  if (delta === 0n) {
    return {
      atomic: 0n,
      sign: 0,
      exactText: '0',
      absDisplay: `0 ${symbol}`,
      signedDisplay: `0 ${symbol}`,
      isTiny: false,
      differenceNote: null,
    };
  }

  const sign: -1 | 1 = delta < 0n ? -1 : 1;
  const abs = sign < 0 ? -delta : delta;
  const exactText = formatUnitsExact(delta, decimals);

  let res = roundUnitsHalfUp(abs, decimals, DEFAULT_DISPLAY_DECIMALS);
  if (res.isTinyNonZero) {
    res = roundUnitsHalfUp(abs, decimals, MAX_DISPLAY_DECIMALS);
  }

  if (res.isTinyNonZero) {
    const threshold = `0.${'0'.repeat(MAX_DISPLAY_DECIMALS - 1)}1`;
    const prefix = sign > 0 ? '+' : '-';
    return {
      atomic: delta,
      sign,
      exactText,
      absDisplay: `<${threshold} ${symbol}`,
      signedDisplay: `${prefix}<${threshold} ${symbol}`,
      isTiny: true,
      differenceNote: `Difference <${threshold} ${symbol}`,
    };
  }

  const approx = res.rounded ? '≈' : '';
  const prefix = sign > 0 ? '+' : '-';
  return {
    atomic: delta,
    sign,
    exactText,
    absDisplay: `${approx}${res.numericText} ${symbol}`,
    signedDisplay: `${approx}${prefix}${res.numericText} ${symbol}`,
    isTiny: false,
    differenceNote: null,
  };
}

/**
 * Format two distinct amounts for side-by-side display, expanding precision from 6 up to 8 decimals
 * if rounded 6-decimal outputs collide (§4).
 */
export function formatDistinctPair(
  a: bigint,
  b: bigint,
  symbol: string,
  decimals: number = DEFAULT_DECIMALS,
): {
  readonly aText: string;
  readonly bText: string;
  readonly decimalsUsed: number;
  readonly tieNote: string | null;
} {
  if (a === b) {
    const t = formatTokenDisplay(a, symbol, { decimals, maxDecimals: DEFAULT_DISPLAY_DECIMALS });
    return { aText: t, bText: t, decimalsUsed: DEFAULT_DISPLAY_DECIMALS, tieNote: null };
  }

  for (let d = DEFAULT_DISPLAY_DECIMALS; d <= MAX_DISPLAY_DECIMALS; d++) {
    const aRound = roundUnitsHalfUp(a, decimals, d);
    const bRound = roundUnitsHalfUp(b, decimals, d);
    const sameDigits =
      aRound.sign === bRound.sign &&
      aRound.isTinyNonZero === bRound.isTinyNonZero &&
      aRound.numericText === bRound.numericText;
    if (!sameDigits) {
      const aText = formatTokenDisplay(a, symbol, { decimals, maxDecimals: d });
      const bText = formatTokenDisplay(b, symbol, { decimals, maxDecimals: d });
      return { aText, bText, decimalsUsed: d, tieNote: null };
    }
  }

  const aText = formatTokenDisplay(a, symbol, { decimals, maxDecimals: MAX_DISPLAY_DECIMALS });
  const bText = formatTokenDisplay(b, symbol, { decimals, maxDecimals: MAX_DISPLAY_DECIMALS });
  const threshold = `0.${'0'.repeat(MAX_DISPLAY_DECIMALS - 1)}1`;
  return {
    aText,
    bText,
    decimalsUsed: MAX_DISPLAY_DECIMALS,
    tieNote: `Difference <${threshold} ${symbol}`,
  };
}

export type RouteRelation = 'higher' | 'lower' | 'same';

export interface RouteComparisonMetrics {
  readonly deltaWrap: bigint;
  readonly deltaQuote: bigint;
  readonly rankingInverted: boolean;
  readonly otherWrapRelation: RouteRelation;
  readonly otherQuoteRelation: RouteRelation;
  readonly wrapDeltaFormatted: FormattedDelta;
  readonly quoteDeltaFormatted: FormattedDelta;
  readonly headlineReason: string;
}

function providerDisplayName(provider: 'fynd' | 'bebop'): string {
  return provider === 'bebop' ? 'Bebop' : 'Fynd';
}

/**
 * Compute pure BigInt route deltas before any rounding (§2.1 #6, T24–T26):
 *   Δwrap  = other.minBuyAmount - selected.minBuyAmount
 *   Δquote = other.buyAmount    - selected.buyAmount
 * Ranking is inverted strictly when Δwrap and Δquote have opposite signs.
 */
export function computeRouteComparison(params: {
  readonly selectedProvider: 'fynd' | 'bebop';
  readonly otherProvider: 'fynd' | 'bebop';
  readonly selected: { readonly buyAmount: bigint; readonly minBuyAmount: bigint };
  readonly other: { readonly buyAmount: bigint; readonly minBuyAmount: bigint };
  readonly symbol: string;
  readonly decimals?: number;
}): RouteComparisonMetrics {
  const decimals = params.decimals ?? DEFAULT_DECIMALS;
  const deltaWrap = params.other.minBuyAmount - params.selected.minBuyAmount;
  const deltaQuote = params.other.buyAmount - params.selected.buyAmount;

  const rankingInverted =
    (deltaWrap > 0n && deltaQuote < 0n) || (deltaWrap < 0n && deltaQuote > 0n);

  const otherWrapRelation: RouteRelation =
    deltaWrap > 0n ? 'higher' : deltaWrap < 0n ? 'lower' : 'same';
  const otherQuoteRelation: RouteRelation =
    deltaQuote > 0n ? 'higher' : deltaQuote < 0n ? 'lower' : 'same';

  const wrapDeltaFormatted = formatComparisonDelta(deltaWrap, params.symbol, decimals);
  const quoteDeltaFormatted = formatComparisonDelta(deltaQuote, params.symbol, decimals);

  const selectedName = providerDisplayName(params.selectedProvider);
  const otherName = providerDisplayName(params.otherProvider);

  let headlineReason: string;
  if (deltaWrap > 0n && deltaQuote < 0n) {
    headlineReason = `${otherName} wraps ${wrapDeltaFormatted.absDisplay} more, despite a lower quote.`;
  } else if (deltaWrap < 0n && deltaQuote > 0n) {
    headlineReason = `${selectedName} wraps ${wrapDeltaFormatted.absDisplay} more, despite a lower quote.`;
  } else if (deltaWrap > 0n) {
    headlineReason = `${otherName} wraps ${wrapDeltaFormatted.absDisplay} more.`;
  } else if (deltaWrap < 0n) {
    headlineReason = `${selectedName} wraps ${wrapDeltaFormatted.absDisplay} more.`;
  } else if (deltaQuote === 0n) {
    headlineReason = 'Same wrap amount and same quote.';
  } else {
    headlineReason = 'Same wrap amount despite different headline quotes.';
  }

  return {
    deltaWrap,
    deltaQuote,
    rankingInverted,
    otherWrapRelation,
    otherQuoteRelation,
    wrapDeltaFormatted,
    quoteDeltaFormatted,
    headlineReason,
  };
}

/**
 * Format a post-switch delta anchored to the previous provider (§2.1 #6):
 * e.g. "+≈0.002914 SPYB vs Fynd" or "-<0.00000001 SPYB vs Bebop".
 */
export function formatDeltaVsBaseline(
  currentMinBuy: bigint,
  baselineMinBuy: bigint,
  baselineProvider: 'fynd' | 'bebop',
  symbol: string,
  decimals: number = DEFAULT_DECIMALS,
): string {
  const delta = currentMinBuy - baselineMinBuy;
  const formatted = formatComparisonDelta(delta, symbol, decimals);
  const baseName = providerDisplayName(baselineProvider);
  if (delta === 0n) {
    return `Same wrap vs ${baseName}`;
  }
  return `${formatted.signedDisplay} vs ${baseName}`;
}

/**
 * Convert an atomic token quantity (or atomic delta) to an approximate USD display string
 * by applying the unit USD price ONCE directly to the atomic BigInt (T27–T28).
 * Never produces "-$0.00". Returns null if usdPrice is invalid/non-positive.
 */
export function formatUsdEquivalent(
  atomicAmount: bigint,
  usdPrice: number,
  options?: {
    readonly decimals?: number;
    readonly signed?: boolean;
  },
): string | null {
  if (!Number.isFinite(usdPrice) || usdPrice <= 0) {
    return null;
  }
  const decimals = options?.decimals ?? DEFAULT_DECIMALS;
  const signed = options?.signed ?? false;

  if (atomicAmount === 0n) {
    return '≈$0.00';
  }

  // Preserve the price feed's significant digits even for sub-nanodollar tokens.
  const [mantissa, exponent] = usdPrice.toExponential().split('e');
  const digits = mantissa!.replace('.', '');
  const power = Number(exponent) - (digits.length - 1) + 2 - decimals;

  const sign = atomicAmount < 0n ? -1 : 1;
  const abs = sign < 0 ? -atomicAmount : atomicAmount;
  const numerator = abs * BigInt(digits) * 10n ** BigInt(Math.max(0, power));
  const denominator = 10n ** BigInt(Math.max(0, -power));
  const cents = (numerator + denominator / 2n) / denominator;

  const signPrefix = sign < 0 ? '-' : signed ? '+' : '';
  if (cents === 0n) {
    return `≈${signPrefix}<$0.01`;
  }

  const dollars = cents / 100n;
  const remCents = (cents % 100n).toString().padStart(2, '0');
  const dollarsStr = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `≈${signPrefix}$${dollarsStr}.${remCents}`;
}
