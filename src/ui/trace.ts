/**
 * Minimal Stage 3-A bridge for Proof Inspector helpers (full two-tab Ramp Proof Inspector UI is Stage 3-B).
 */

import type { ReceiptInspectionRecord } from '../read/history.ts';

export function formatReceiptStatusLabel(record: ReceiptInspectionRecord | null): string {
  if (!record) {
    return 'Paste a BSC transaction hash to check.';
  }
  return record.label;
}
