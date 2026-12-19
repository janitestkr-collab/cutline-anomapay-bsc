/**
 * Split Boundary Ledger controller for Cutline v2 (§3–§4, Stage 2.5 Carryover #1–#3).
 * Updates the two-column Public on BSC vs Shielded in AnomaPay ledger rows,
 * detached off-chain quote + live expiry countdown (textContent-only ticks),
 * and restrained 60fps compositor-only motion (240ms transform link trace + 160ms opacity delta).
 */

import {
  evaluateCompareTiming,
  formatUtcTime,
  type CutlineState,
  type DerivedCompareView,
} from '../decision/state.ts';
import { formatDistinctPair, formatTokenDisplay } from '../decision/units.ts';
import type { ProviderId } from '../read/registry.ts';

export interface LedgerElements {
  readonly sellDesktop: HTMLElement;
  readonly sellMobile: HTMLElement;
  readonly inputNote: HTMLElement;
  readonly routerDesktop: HTMLElement;
  readonly routerMobile: HTMLElement;
  readonly ownerNote: HTMLElement;
  readonly amountRow: HTMLElement;
  readonly approvalNum: HTMLElement;
  readonly approvalUnit: HTMLElement;
  readonly wrapNum: HTMLElement;
  readonly wrapUnit: HTMLElement;
  readonly sameLabel: HTMLElement;
  readonly takeawayLine: HTMLElement;
  readonly offchainQuoteLine: HTMLElement;
  readonly offchainExpiryText: HTMLElement;
}

export function shortenHex(hex: string): string {
  if (hex.length <= 12) return hex;
  return `${hex.slice(0, 6)}\u2026${hex.slice(-4)}`;
}

function providerLabel(provider: ProviderId): string {
  return provider === 'bebop' ? 'Bebop' : 'Fynd';
}

function splitFormattedAmount(formatted: string, fallbackUnit: string): { num: string; unit: string } {
  const spaceIdx = formatted.lastIndexOf(' ');
  if (spaceIdx === -1) {
    return { num: formatted, unit: fallbackUnit };
  }
  return {
    num: formatted.slice(0, spaceIdx),
    unit: formatted.slice(spaceIdx + 1),
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function formatOffchainExpiryText(
  state: CutlineState,
  wallNowMs: number,
  monoNowMs: number,
): string {
  if (state.phase === 'loading') {
    return 'Reading BNB Chain';
  }
  if (state.phase === 'building_locally') {
    return 'Building locally';
  }
  if (state.phase === 'offline') {
    return 'Offline';
  }
  if (state.phase === 'paused') {
    return 'Paused on BNB Chain';
  }
  if (state.phase === 'unsupported') {
    return 'Unsupported configuration';
  }
  if (state.phase === 'unavailable') {
    return 'Quotes unavailable';
  }
  if (state.phase === 'local_preview_unavailable') {
    return 'Local preview unavailable';
  }
  if (state.phase === 'rate_limited') {
    if (state.retryAfterUntilMs !== null && state.retryAfterUntilMs > wallNowMs) {
      const waitSec = Math.max(1, Math.ceil((state.retryAfterUntilMs - wallNowMs) / 1000));
      return `Rate limited (${waitSec}s)`;
    }
    return 'Ready to refresh';
  }

  const timing = evaluateCompareTiming(state.snapshot, wallNowMs, monoNowMs);
  if (timing.status === 'check_device_time') {
    return 'Check device time';
  }
  if (timing.status === 'stale') {
    return 'Block state stale';
  }
  if (timing.status === 'expired') {
    return timing.reason === 'permit2_expired' ? 'Local deadline expired' : 'Quote expired';
  }
  if (timing.status === 'refresh_required') {
    const remSec = Math.max(1, Math.ceil(timing.remainingMs / 1000));
    return `Expires in ${remSec}s`;
  }

  const per = timing.perProvider;
  const effSec = Math.max(1, Math.ceil(timing.remainingMs / 1000));
  const fyndT = per.fynd;
  const bebopT = per.bebop;

  if (fyndT && bebopT) {
    const fyndSec = Math.max(0, Math.ceil(fyndT.quoteRemainingMs / 1000));
    const bebopSec = Math.max(0, Math.ceil(bebopT.quoteRemainingMs / 1000));
    const minQuoteSec = Math.min(fyndSec, bebopSec);
    if (minQuoteSec - effSec >= 5) {
      return `Fynd ${fyndSec}s, Bebop ${bebopSec}s (Permit2 ${effSec}s)`;
    }
    return `Fynd ${fyndSec}s, Bebop ${bebopSec}s`;
  }

  const singleProvider: ProviderId | null = fyndT ? 'fynd' : bebopT ? 'bebop' : null;
  if (singleProvider) {
    const qSec = Math.max(0, Math.ceil(per[singleProvider]!.quoteRemainingMs / 1000));
    const name = providerLabel(singleProvider);
    if (qSec - effSec >= 5) {
      return `${name} ${qSec}s (Permit2 ${effSec}s)`;
    }
    return `Quote expires ${qSec}s`;
  }

  return `Quote expires ${effSec}s`;
}

export class SplitLedgerController {
  private readonly els: LedgerElements;
  private pulseTimerId: number | null = null;
  private flashTimerId: number | null = null;

  constructor(els: LedgerElements) {
    this.els = els;
  }

  render(
    state: CutlineState,
    view: DerivedCompareView,
    wallNowMs: number,
    monoNowMs: number,
    options?: { readonly animateSwitch?: boolean; readonly flashTargets?: readonly HTMLElement[] },
  ): void {
    const asset = state.intent.asset;
    const preset = state.intent.preset;

    this.els.sellDesktop.textContent = `Sell ${preset} USDT to ${asset}`;
    this.els.sellMobile.textContent = `${preset} USDT`;
    this.els.inputNote.textContent = 'Sample note';
    this.els.ownerNote.textContent = 'Owner in the note';
    this.els.takeawayLine.textContent =
      'The amount is visible. The owner is not named in these calls.';

    if (view.mode !== 'inactive' && view.activeProvider && view.activeQuote && view.activeBuild) {
      const pName = providerLabel(view.activeProvider);
      this.els.routerDesktop.textContent = `Router ${pName} \u00b7 ${shortenHex(view.activeQuote.router)}`;
      this.els.routerMobile.textContent = pName;

      const pair = formatDistinctPair(
        view.activeQuote.buyAmount,
        view.activeBuild.outputM,
        asset,
      );
      const wrapSplit = splitFormattedAmount(pair.bText, asset);
      this.els.approvalNum.textContent = wrapSplit.num;
      this.els.approvalUnit.textContent = wrapSplit.unit;
      this.els.wrapNum.textContent = wrapSplit.num;
      this.els.wrapUnit.textContent = wrapSplit.unit;
      this.els.sameLabel.textContent = 'Same amount';

      const quoteSplit = splitFormattedAmount(pair.aText, asset);
      const usdPart =
        view.wrapUsdDisplay && state.snapshot.price
          ? ` (${view.wrapUsdDisplay} at ${formatUtcTime(state.snapshot.price.lastUpdatedAtSec)})`
          : '';
      this.els.offchainQuoteLine.textContent = `Off-chain quote ${quoteSplit.num} \u2192 Wrap ${pair.bText}${usdPart}`;
    } else if (
      state.lastObserved &&
      state.lastObserved.asset === asset &&
      state.lastObserved.preset === preset &&
      state.phase !== 'loading' &&
      state.phase !== 'building_locally'
    ) {
      const obs = state.lastObserved;
      const pName = providerLabel(obs.selectedProvider);
      this.els.routerDesktop.textContent = `Router ${pName}`;
      this.els.routerMobile.textContent = pName;
      this.els.approvalNum.textContent = '\u2026';
      this.els.approvalUnit.textContent = asset;
      this.els.wrapNum.textContent = '\u2026';
      this.els.wrapUnit.textContent = asset;
      this.els.sameLabel.textContent = 'Same amount';

      const lastWrap = formatTokenDisplay(obs.minBuyAmount, asset);
      const lastQuote = formatTokenDisplay(obs.buyAmount, asset);
      const lastQuoteNum = splitFormattedAmount(lastQuote, asset).num;
      this.els.offchainQuoteLine.textContent = `Last observed (${pName}): Quote ${lastQuoteNum} \u2192 Wrap ${lastWrap}`;
    } else {
      const pName = providerLabel(state.intent.preferredProvider);
      this.els.routerDesktop.textContent = `Router ${pName}`;
      this.els.routerMobile.textContent = pName;
      this.els.approvalNum.textContent = '\u2026';
      this.els.approvalUnit.textContent = asset;
      this.els.wrapNum.textContent = '\u2026';
      this.els.wrapUnit.textContent = asset;
      this.els.sameLabel.textContent = 'Same amount';
      this.els.offchainQuoteLine.textContent =
        state.phase === 'loading' || state.phase === 'building_locally'
          ? 'Off-chain quote loading'
          : 'Off-chain quote unavailable';
    }

    this.updateExpiryTick(state, wallNowMs, monoNowMs);

    if (options?.animateSwitch && view.mode !== 'inactive') {
      this.triggerSwitchMotion(options.flashTargets ?? []);
    }
  }

  /**
   * 1-second countdown text update ONLY — zero DOM node rebuilds (Rule 4).
   */
  updateExpiryTick(state: CutlineState, wallNowMs: number, monoNowMs: number): void {
    this.els.offchainExpiryText.textContent = formatOffchainExpiryText(state, wallNowMs, monoNowMs);
  }

  /**
   * Restrained 60fps compositor-only route-switch trace:
   * - 240ms transform: scaleX along the Same amount bridge
   * - 160ms opacity transition on changed figures
   * Skipped cleanly under prefers-reduced-motion: reduce.
   */
  private triggerSwitchMotion(extraTargets: readonly HTMLElement[]): void {
    if (prefersReducedMotion()) {
      return;
    }

    if (this.pulseTimerId !== null) {
      window.clearTimeout(this.pulseTimerId);
      this.pulseTimerId = null;
    }
    if (this.flashTimerId !== null) {
      window.clearTimeout(this.flashTimerId);
      this.flashTimerId = null;
    }

    const targets: HTMLElement[] = [
      this.els.approvalNum,
      this.els.wrapNum,
      ...extraTargets,
    ];

    this.els.amountRow.classList.remove('trace-active');
    for (const el of targets) {
      el.classList.remove('figure-flash');
    }

    // Batch layout restart cleanly on next animation frame
    window.requestAnimationFrame(() => {
      this.els.amountRow.classList.add('trace-active');
      for (const el of targets) {
        el.classList.add('figure-flash');
      }
      this.pulseTimerId = window.setTimeout(() => {
        this.els.amountRow.classList.remove('trace-active');
        this.pulseTimerId = null;
      }, 260);
      this.flashTimerId = window.setTimeout(() => {
        for (const el of targets) {
          el.classList.remove('figure-flash');
        }
        this.flashTimerId = null;
      }, 180);
    });
  }

  dispose(): void {
    if (this.pulseTimerId !== null) {
      window.clearTimeout(this.pulseTimerId);
      this.pulseTimerId = null;
    }
    if (this.flashTimerId !== null) {
      window.clearTimeout(this.flashTimerId);
      this.flashTimerId = null;
    }
  }
}
