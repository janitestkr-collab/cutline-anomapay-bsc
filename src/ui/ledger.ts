/**
 * Split Boundary Ledger controller for Cutline v2 (§3–§4, Stage 2.5 Carryover #1–#3).
 * Updates the two-column Public on BSC vs Shielded in AnomaPay ledger rows,
 * detached off-chain quote + live expiry countdown (textContent-only ticks),
 * and restrained 60fps compositor-only motion (190ms transform link trace + 160ms opacity delta).
 */

import {
  evaluateCompareTiming,
  formatUtcTime,
  type CutlineState,
  type DerivedCompareView,
} from '../decision/state.ts';
import { formatDistinctPair, formatTokenDisplay, formatUsdEquivalent } from '../decision/units.ts';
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

function stripTrailingPeriod(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

/**
 * Format the hero causal verdict line below the primary wrap figure.
 * Explains minBuyAmount wrap-floor inversion cleanly in both directions:
 * - Lower-wrap active & alt.buy < cur.buy:
 *     `<Alt> wraps <delta> <sym> more (<usd>): lower quote, higher minBuy wrap.`
 * - Higher-wrap active & alt.buy > cur.buy:
 *     `<Alt> quotes higher (<altBuy> vs <curBuy>), but wraps <delta> <sym> less at minBuy (<usd>).`
 */
export function formatHeroReasonText(
  currentState: CutlineState,
  view: DerivedCompareView,
  wallNowMs: number = Date.now(),
): string {
  if (view.mode === 'dual' && view.comparison) {
    const decimals = currentState.intent.token?.decimals ?? 18;
    const usdPrice = currentState.snapshot.price?.usdPrice ?? null;

    if (view.otherProvider && view.activeQuote && view.otherQuote && view.activeBuild && view.otherBuild) {
      const altName = providerLabel(view.otherProvider);
      const deltaText = view.comparison.wrapDeltaFormatted.absDisplay;

      // Case 1: Lower-wrap provider active & alt.buy < cur.buy
      if (view.comparison.deltaWrap > 0n && view.comparison.deltaQuote < 0n) {
        const absUsd = usdPrice !== null ? formatUsdEquivalent(view.comparison.deltaWrap, usdPrice, { decimals }) : null;
        const usdPart = absUsd ? ` (${absUsd})` : '';
        return `${altName} wraps ${deltaText} more${usdPart}: lower quote, higher minBuy wrap.`;
      }

      // Case 2: Higher-wrap provider active & alt.buy > cur.buy
      if (view.comparison.deltaWrap < 0n && view.comparison.deltaQuote > 0n) {
        const qPair = formatDistinctPair(
          view.otherQuote.buyAmount,
          view.activeQuote.buyAmount,
          currentState.intent.asset, decimals,
        );
        const altBuy = splitFormattedAmount(qPair.aText, currentState.intent.asset).num;
        const curBuy = splitFormattedAmount(qPair.bText, currentState.intent.asset).num;
        const absUsd = usdPrice !== null ? formatUsdEquivalent(-view.comparison.deltaWrap, usdPrice, { decimals }) : null;
        const usdPart = absUsd ? ` (${absUsd})` : '';
        return `${altName} quotes higher (${altBuy} vs ${curBuy}), but wraps ${deltaText} less at minBuy${usdPart}.`;
      }
    }

    if (view.baselineLine && currentState.baselineProvider && view.activeBuild) {
      const baseBuild = currentState.snapshot.builds[currentState.baselineProvider];
      const deltaFromBase = baseBuild ? view.activeBuild.outputM - baseBuild.outputM : 0n;
      const baseUsd =
        baseBuild && deltaFromBase !== 0n && usdPrice !== null
          ? formatUsdEquivalent(deltaFromBase, usdPrice, { signed: true, decimals })
          : null;
      const usdPart = baseUsd ? ` (${baseUsd})` : '';
      return `${view.baselineLine}${usdPart}.`;
    }

    const usdPart =
      view.comparison.deltaWrap !== 0n && view.deltaWrapUsdDisplay
        ? ` (${view.deltaWrapUsdDisplay})`
        : '';
    return `${stripTrailingPeriod(view.comparison.headlineReason)}${usdPart}.`;
  }

  if (view.mode === 'single') {
    const title = view.singleProviderTitle ?? 'One quote unavailable';
    const rawDetail = view.unavailableReason ?? '';
    const otherName = view.otherProvider ? providerLabel(view.otherProvider) : 'Second route';
    const detail =
      !rawDetail || rawDetail.trim().toLowerCase() === title.trim().toLowerCase()
        ? `${otherName} is not configured for ${currentState.intent.asset}.`
        : rawDetail;
    return `${title}. ${detail}`;
  }

  switch (currentState.phase) {
    case 'loading':
      return 'Reading BNB Chain state and live swap quotes.';
    case 'building_locally':
      return 'Building unsigned ARM sample resources locally in your browser.';
    case 'refresh_required':
      return 'Quote or local preview deadline is within 5 seconds. Refresh quotes to continue.';
    case 'expired':
      return currentState.expiryReason === 'permit2_expired'
        ? 'Local Permit2 preview deadline expired. Refresh quotes for a new sample.'
        : 'Quote expired. Refresh quotes to compare current routes.';
    case 'stale':
      return 'Observed BNB Chain block state is older than 60 seconds. Refresh quotes.';
    case 'check_device_time':
      return 'Device clock differs from the observed BNB Chain block timestamp by more than 15 seconds.';
    case 'offline':
      return 'You are offline. Reconnect and refresh quotes to inspect current routes.';
    case 'paused':
      return currentState.statusMessage || 'Protocol is paused on BNB Chain.';
    case 'rate_limited': {
      if (currentState.retryAfterUntilMs !== null && currentState.retryAfterUntilMs > wallNowMs) {
        const waitSec = Math.max(1, Math.ceil((currentState.retryAfterUntilMs - wallNowMs) / 1000));
        return `Upstream rate limit active. Try again in ${waitSec}s.`;
      }
      return 'Rate limit elapsed. Refresh quotes to try again.';
    }
    case 'local_preview_unavailable':
      return currentState.wasmRetryUsed
        ? 'Local ARM WebAssembly build failed after retry. Refresh quotes to try again.'
        : 'Local ARM WebAssembly build did not complete. Retry local build once.';
    case 'unsupported':
      return currentState.statusMessage || 'Configuration does not match pinned BNB Chain contracts.';
    default:
      return currentState.statusMessage || 'Quotes are currently unavailable.';
  }
}

export function formatOffchainQuoteLine(state: CutlineState, view: DerivedCompareView): string {
  const asset = state.intent.asset;
  const preset = state.intent.preset;

  if (view.mode !== 'inactive' && view.activeProvider && view.activeQuote && view.activeBuild) {
    const pair = formatDistinctPair(
      view.activeQuote.buyAmount,
      view.activeBuild.outputM,
      asset, state.intent.token?.decimals,
    );
    const quoteSplit = splitFormattedAmount(pair.aText, asset);
    const usdPart =
      view.wrapUsdDisplay && state.snapshot.price
        ? ` (${view.wrapUsdDisplay} USD ref ${formatUtcTime(state.snapshot.price.lastUpdatedAtSec)})`
        : '';
    return `Off-chain quote ${quoteSplit.num} \u2192 Wrap ${pair.bText}${usdPart}`;
  }

  if (
    state.lastObserved &&
    state.lastObserved.asset === asset &&
    state.lastObserved.preset === preset &&
    state.phase !== 'loading' &&
    state.phase !== 'building_locally'
  ) {
    const obs = state.lastObserved;
    const pName = providerLabel(obs.selectedProvider);
    const lastWrap = formatTokenDisplay(obs.minBuyAmount, asset, { decimals: state.intent.token?.decimals ?? 18 });
    const lastQuote = formatTokenDisplay(obs.buyAmount, asset, { decimals: state.intent.token?.decimals ?? 18 });
    const lastQuoteNum = splitFormattedAmount(lastQuote, asset).num;
    return `Last observed (${pName}): Quote ${lastQuoteNum} \u2192 Wrap ${lastWrap}`;
  }

  return state.phase === 'loading' || state.phase === 'building_locally'
    ? 'Off-chain quote loading'
    : 'Off-chain quote unavailable';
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
    const displayFyndSec = fyndSec <= bebopSec ? Math.min(fyndSec, effSec) : fyndSec;
    const displayBebopSec = bebopSec <= fyndSec ? Math.min(bebopSec, effSec) : bebopSec;
    return `Fynd ${displayFyndSec}s, Bebop ${displayBebopSec}s`;
  }

  const singleProvider: ProviderId | null = fyndT ? 'fynd' : bebopT ? 'bebop' : null;
  if (singleProvider) {
    const qSec = Math.max(0, Math.ceil(per[singleProvider]!.quoteRemainingMs / 1000));
    const name = providerLabel(singleProvider);
    if (qSec - effSec >= 5) {
      return `${name} ${qSec}s (Permit2 ${effSec}s)`;
    }
    return `Quote expires ${effSec}s`;
  }

  return `Quote expires ${effSec}s`;
}

export function tableNotice(state: CutlineState, view: DerivedCompareView): string {
  if (state.tableFloor === undefined) return '';
  const selected = providerLabel(state.intent.preferredProvider);
  if (!view.activeBuild || !view.activeProvider) {
    return state.phase === 'loading' || state.phase === 'building_locally'
      ? 'Rechecking ' + selected + '…' : selected + ' preview unavailable · Refresh to retry';
  }
  if (view.activeProvider !== state.intent.preferredProvider) {
    return selected + ' unavailable · Showing ' + providerLabel(view.activeProvider) + ' instead';
  }
  const amount = view.activeBuild.outputM;
  const delta = amount - state.tableFloor;
  const change = delta === 0n ? 'Matches table' :
    formatTokenDisplay(delta, state.intent.asset, { signed: true, decimals: state.intent.token?.decimals ?? 18 }) + ' vs table';
  if (!view.otherBuild || !view.otherProvider) return change + ' · Only ' + selected + ' available';
  const other = view.otherBuild.outputM;
  return change + ' · ' + (amount === other ? 'Equal floors' :
    (amount > other ? selected : providerLabel(view.otherProvider)) + ' leads');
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
        asset, state.intent.token?.decimals,
      );
      const wrapSplit = splitFormattedAmount(pair.bText, asset);
      this.els.approvalNum.textContent = wrapSplit.num;
      this.els.approvalUnit.textContent = wrapSplit.unit;
      this.els.wrapNum.textContent = wrapSplit.num;
      this.els.wrapUnit.textContent = wrapSplit.unit;
      this.els.sameLabel.textContent = 'Same amount';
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
    } else {
      const pName = providerLabel(state.intent.preferredProvider);
      this.els.routerDesktop.textContent = `Router ${pName}`;
      this.els.routerMobile.textContent = pName;
      this.els.approvalNum.textContent = '\u2026';
      this.els.approvalUnit.textContent = asset;
      this.els.wrapNum.textContent = '\u2026';
      this.els.wrapUnit.textContent = asset;
      this.els.sameLabel.textContent = 'Same amount';
    }

    this.els.offchainQuoteLine.textContent = formatOffchainQuoteLine(state, view);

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
   * - 190ms transform: scaleX along the Same amount bridge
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
      }, 210);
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
