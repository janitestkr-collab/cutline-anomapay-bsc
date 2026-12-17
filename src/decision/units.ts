/**
 * Pure BigInt + ASCII string decimal math for Cutline.
 * Zero Number round-trips for token quantities, differences, or formatting.
 */

export const MAX_U128 = (1n << 128n) - 1n;
export const MAX_U256 = (1n << 256n) - 1n;
export const DEFAULT_DECIMALS = 18;
export const TARGET_ERROR_MESSAGE = 'Enter a positive amount with up to 18 decimals.';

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
export function parseZeroTxValue(raw: string): bigint | null {
  if (raw === '0' || raw === '0x0') {
    return 0n;
  }
  return null;
}

export type TargetInputParseResult =
  | { readonly kind: 'editing' }
  | { readonly kind: 'invalid'; readonly reason: 'format' | 'zero' | 'precision' | 'overflow'; readonly message: string }
  | { readonly kind: 'valid'; readonly value: bigint; readonly canonical: string };

/**
 * Parse a user-entered target quantity T in decimal ASCII (integer part required, 0..18 fractional digits, 1..2^128-1).
 * Empty string or trailing dot after valid integer part returns 'editing' so UI waits without a verdict.
 */
export function parseTargetInput(raw: string, decimals: number = DEFAULT_DECIMALS): TargetInputParseResult {
  if (raw === '') {
    return { kind: 'editing' };
  }
  // Trailing dot with valid integer part (e.g., "0." or "12.")
  if (/^(0|[1-9][0-9]*)\.$/.test(raw)) {
    return { kind: 'editing' };
  }
  // Check strict ASCII decimal with required integer part, no spaces/commas/signs/exponents
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(raw);
  if (!match) {
    return { kind: 'invalid', reason: 'format', message: TARGET_ERROR_MESSAGE };
  }
  const intPart = match[1]!;
  const fracPart = match[2] ?? '';
  if (fracPart.length > decimals) {
    return { kind: 'invalid', reason: 'precision', message: TARGET_ERROR_MESSAGE };
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const scale = 10n ** BigInt(decimals);
  const value = BigInt(intPart) * scale + BigInt(paddedFrac || '0');
  if (value === 0n) {
    return { kind: 'invalid', reason: 'zero', message: TARGET_ERROR_MESSAGE };
  }
  if (value > MAX_U128) {
    return { kind: 'invalid', reason: 'overflow', message: TARGET_ERROR_MESSAGE };
  }
  return { kind: 'valid', value, canonical: formatUnitsExact(value, decimals) };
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

/**
 * Format a unit quantity to a fixed minimum number of fractional digits (for ruler tick alignment).
 * Never truncates significant digits beyond minFracDigits.
 */
export function formatUnitsPadded(
  amount: bigint,
  decimals: number = DEFAULT_DECIMALS,
  minFracDigits: number = 0,
): string {
  const exact = formatUnitsExact(amount, decimals);
  if (minFracDigits <= 0) {
    return exact;
  }
  const dotIdx = exact.indexOf('.');
  if (dotIdx === -1) {
    return `${exact}.${'0'.repeat(minFracDigits)}`;
  }
  const currentFrac = exact.length - dotIdx - 1;
  if (currentFrac >= minFracDigits) {
    return exact;
  }
  return `${exact}${'0'.repeat(minFracDigits - currentFrac)}`;
}

export type VerdictKind = 'below' | 'above' | 'exact';

export interface TargetComparison {
  readonly verdict: VerdictKind;
  readonly headline: 'Below target' | 'Above target' | 'Exact match';
  readonly signedDelta: bigint;
  readonly absDelta: bigint;
  readonly exactDeltaText: string;
}

export function compareTarget(outputM: bigint, targetT: bigint, decimals: number = DEFAULT_DECIMALS): TargetComparison {
  const signedDelta = outputM - targetT;
  if (signedDelta < 0n) {
    const absDelta = -signedDelta;
    return {
      verdict: 'below',
      headline: 'Below target',
      signedDelta,
      absDelta,
      exactDeltaText: formatUnitsExact(absDelta, decimals),
    };
  }
  if (signedDelta > 0n) {
    return {
      verdict: 'above',
      headline: 'Above target',
      signedDelta,
      absDelta: signedDelta,
      exactDeltaText: formatUnitsExact(signedDelta, decimals),
    };
  }
  return {
    verdict: 'exact',
    headline: 'Exact match',
    signedDelta: 0n,
    absDelta: 0n,
    exactDeltaText: '0',
  };
}

export interface RulerScale {
  readonly rulerEnabled: boolean;
  readonly baseStepQ: bigint;
  readonly stepQ: bigint;
  readonly expansionMultiplier: bigint;
  readonly centerC: bigint;
  readonly min: bigint;
  readonly max: bigint;
  readonly defaultSampleTarget: bigint;
  readonly tickFracDigits: number;
}

function decimalDigitCount(value: bigint): number {
  return value.toString().length;
}

function fractionDigitsForStep(step: bigint, decimals: number): number {
  const str = formatUnitsExact(step, decimals);
  const dot = str.indexOf('.');
  return dot === -1 ? 0 : str.length - dot - 1;
}

/**
 * Compute linear zoomed ruler parameters strictly in BigInt.
 * Spec §2.9:
 * - d = decimal digits of M
 * - Q = 10^max(0, d - 4) atomic units
 * - C = floor(M / Q) * Q
 * - Initial sample T = C + Q
 * - Default bounds [C - 4Q, C + 4Q]
 * - Out-of-range valid target expands symmetrically by integer multiplier k >= 1 while keeping C fixed.
 * - If C - 4*step <= 0 or C + 4*step > MAX_U128, rulerEnabled = false (input-only fallback).
 */
export function computeRulerScale(
  outputM: bigint,
  targetT?: bigint | null,
  decimals: number = DEFAULT_DECIMALS,
): RulerScale {
  const d = decimalDigitCount(outputM);
  const exp = Math.max(0, d - 4);
  const baseStepQ = 10n ** BigInt(exp);
  const centerC = (outputM / baseStepQ) * baseStepQ;
  const defaultSampleTarget = centerC + baseStepQ <= MAX_U128 ? centerC + baseStepQ : outputM;

  let multiplier = 1n;
  if (targetT !== undefined && targetT !== null && targetT > 0n) {
    const dist = targetT >= centerC ? targetT - centerC : centerC - targetT;
    const baseHalfSpan = 4n * baseStepQ;
    if (dist > baseHalfSpan) {
      multiplier = (dist + baseHalfSpan - 1n) / baseHalfSpan;
    }
  }

  const stepQ = baseStepQ * multiplier;
  const halfSpan = 4n * stepQ;
  const min = centerC - halfSpan;
  const max = centerC + halfSpan;
  const rulerEnabled = min > 0n && max <= MAX_U128 && max > min;
  const tickFracDigits = fractionDigitsForStep(baseStepQ, decimals);

  return {
    rulerEnabled,
    baseStepQ,
    stepQ,
    expansionMultiplier: multiplier,
    centerC,
    min,
    max,
    defaultSampleTarget,
    tickFracDigits,
  };
}

/**
 * Convert a BigInt quantity to a linear [0, 1] fraction on [min, max] without BigInt->Number overflow.
 */
export function valueToRatio(value: bigint, min: bigint, max: bigint): number {
  if (max <= min) {
    return 0.5;
  }
  const clamped = value < min ? min : value > max ? max : value;
  const PRECISION = 10_000_000n;
  const scaled = ((clamped - min) * PRECISION) / (max - min);
  return Number(scaled) / Number(PRECISION);
}

/**
 * Exact x-coordinate in SVG user space [leftX, rightX] (default 240..1200 for 1440×900).
 */
export function valueToSvgX(
  value: bigint,
  min: bigint,
  max: bigint,
  leftX: number = 240,
  rightX: number = 1200,
): number {
  return leftX + valueToRatio(value, min, max) * (rightX - leftX);
}

/**
 * Snap a linear [0, 1] pointer ratio to a fine integer subdivision on the ruler (40 subdivisions = 0.2 * stepQ, or 1 atomic unit minimum).
 */
export function ratioToSnappedValue(ratio: number, scale: RulerScale): bigint {
  const clampedRatio = Math.max(0, Math.min(1, ratio));
  const subDivisions = 40n; // 8 major Q intervals * 5 minor ticks per Q = 40 ticks across the ruler
  const fineStep = scale.stepQ >= 5n ? scale.stepQ / 5n : 1n;
  const totalSteps = (scale.max - scale.min) / fineStep;
  const index = BigInt(Math.round(clampedRatio * Number(totalSteps > 0n ? totalSteps : subDivisions)));
  const candidate = scale.min + index * fineStep;
  if (candidate < scale.min) return scale.min;
  if (candidate > scale.max) return scale.max;
  return candidate;
}

/**
 * Compute one keyboard arrow nudge step (1 minor tick = Q/5, or shift = Q).
 */
export function keyboardStepAmount(scale: RulerScale, shiftKey: boolean): bigint {
  if (shiftKey) {
    return scale.stepQ;
  }
  return scale.stepQ >= 5n ? scale.stepQ / 5n : 1n;
}
