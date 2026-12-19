import { ALLOWED_PRESETS, presetToSellAmount, type PresetUsdt, type ProviderId, type QuoteBatchVerificationResult } from '../read/registry.ts';
import { formatUsdEquivalent } from './units.ts';

type Floor = { amount: bigint; expiry: number };
export type SizeRow = { size: PresetUsdt } & Partial<Record<ProviderId, Floor>>;

export function sizesFor(custom?: string): PresetUsdt[] {
  const sizes = [...ALLOWED_PRESETS];
  if (custom && !sizes.some(s => presetToSellAmount(s) === presetToSellAmount(custom))) sizes.push(custom);
  return sizes;
}

// Only verified quote floors leave the network worker. No transaction material.
export function sizeRow(size: PresetUsdt, batch?: QuoteBatchVerificationResult): SizeRow {
  const row: SizeRow = { size };
  if (batch?.ok && batch.preset === size) {
    for (const q of batch.verifiedQuotes) row[q.provider] = { amount: q.minBuyAmount, expiry: q.expirySec };
  }
  return row;
}

export function compareFloors(row: SizeRow, now: number, decimals: number, price: number | null) {
  const fynd = row.fynd && row.fynd.expiry > now ? row.fynd.amount : null;
  const bebop = row.bebop && row.bebop.expiry > now ? row.bebop.amount : null;
  if (fynd === null || bebop === null) return { fynd, bebop, lead: '—' };
  const diff = fynd - bebop;
  if (!diff) return { fynd, bebop, lead: 'Equal' };
  const usd = price && formatUsdEquivalent(diff < 0n ? -diff : diff, price, { decimals });
  return { fynd, bebop, lead: (diff > 0n ? 'Fynd' : 'Bebop') + (usd ? ' ' + usd : ' · USD n/a') };
}
