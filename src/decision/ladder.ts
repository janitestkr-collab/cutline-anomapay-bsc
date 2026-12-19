import { ALLOWED_PRESETS, ALLOWED_PROVIDERS, presetToSellAmount, type PresetUsdt, type ProviderId, type QuoteBatchVerificationResult } from '../read/registry.ts';
import { formatUsdEquivalent, roundUnitsHalfUp } from './units.ts';

type Floor = { amount: bigint; expiry: number };
export type SizeRow = { size: PresetUsdt; reasons?: Partial<Record<ProviderId, string>> } & Partial<Record<ProviderId, Floor>>;

export function sizesFor(custom?: string): PresetUsdt[] {
  const sizes = [...ALLOWED_PRESETS];
  if (custom && !sizes.some(s => presetToSellAmount(s) === presetToSellAmount(custom))) sizes.push(custom);
  return sizes.sort((a, b) => {
    const delta = presetToSellAmount(a) - presetToSellAmount(b);
    return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  });
}

// Only verified quote floors leave the network worker. No transaction material.
export function sizeRow(size: PresetUsdt, batch?: QuoteBatchVerificationResult,
  supported = batch?.ok ? batch.supportedProviders : ALLOWED_PROVIDERS): SizeRow {
  const reasons: Partial<Record<ProviderId, string>> = {};
  const row: SizeRow = { size, reasons };
  for (const id of ALLOWED_PROVIDERS) {
    const result = batch?.ok && batch.preset === size ? batch.providers[id] : undefined;
    if (!supported.includes(id) || result?.status === 'unsupported_by_config') {
      reasons[id] = id === 'bebop' ? 'Fynd only' : 'Bebop only';
    } else if (result?.status === 'verified') {
      row[id] = { amount: result.quote.minBuyAmount, expiry: result.quote.expirySec };
    } else {
      const code = result?.status === 'rejected' ? result.code : batch?.ok === false ? batch.code : null;
      reasons[id] = !code ? 'No quote · Retry' : code === 'quote_expired' ? 'Expired' : 'Excluded · ' + code.replaceAll('_', ' ');
    }
  }
  return row;
}

// Extend precision only until both positive floors are distinguishable.
export function floorLabels(a: bigint | null, b: bigint | null, decimals: number) {
  for (let digits = Math.min(6, decimals); ; digits++) {
    const left = a === null ? null : roundUnitsHalfUp(a, decimals, digits);
    const right = b === null ? null : roundUnitsHalfUp(b, decimals, digits);
    if (left?.isTinyNonZero || right?.isTinyNonZero ||
        (a !== b && left?.numericText === right?.numericText)) continue;
    const label = (v: typeof left) => v ? (v.rounded ? '≈' : '') + v.numericText : '';
    return { fynd: label(left), bebop: label(right) };
  }
}

export function compareFloors(row: SizeRow, now: number, decimals: number, price: number | null) {
  const fynd = row.fynd && row.fynd.expiry > now ? row.fynd.amount : null;
  const bebop = row.bebop && row.bebop.expiry > now ? row.bebop.amount : null;
  if (fynd === null || bebop === null) return { fynd, bebop, lead: 'No comparison' };
  const diff = fynd - bebop;
  if (!diff) return { fynd, bebop, lead: 'Equal' };
  const gap = diff < 0n ? -diff : diff;
  const lower = diff > 0n ? bebop : fynd;
  const tenths = (gap * 100_000n + lower / 2n) / lower;
  const bp = tenths ? '+' + tenths / 10n + '.' + tenths % 10n : '<0.1';
  const usd = price && formatUsdEquivalent(gap, price, { decimals });
  return { fynd, bebop, lead: (diff > 0n ? 'Fynd ' : 'Bebop ') + bp + ' bp · ' + (usd || 'USD n/a') };
}
