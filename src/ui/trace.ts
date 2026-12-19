/**
 * Keyboard-accessible two-tab Proof Inspector for Cutline v2 (§2.3, §3–§4, T54–T60).
 * Strictly safe DOM APIs (textContent only, zero innerHTML, zero inline styles) and zero per-second DOM rebuilds.
 */

import {
  evaluateCompareTiming,
  formatUtcDateTime,
  formatUtcTime,
  getEffectiveProviderStatus,
  getVerifiedJoinedProviders,
  type CutlineState,
  type DerivedCompareView,
  type ProviderAvailabilitySummary,
  type PublicBuildSummary,
  type PublicProviderQuoteSummary,
} from '../decision/state.ts';
import { formatUnitsExact } from '../decision/units.ts';
import { EXAMPLE_RECEIPT_TX_HASH, type ReceiptInspectionRecord } from '../read/history.ts';
import { PINS, type ProviderId } from '../read/registry.ts';
import { shortenHex } from './ledger.ts';

export interface ProofInspectorElements {
  readonly toggleBtn: HTMLButtonElement;
  readonly panel: HTMLElement;
  readonly tabBundle: HTMLButtonElement;
  readonly tabReceipt: HTMLButtonElement;
  readonly panelBundle: HTMLElement;
  readonly panelReceipt: HTMLElement;
}

export interface ProofInspectorCallbacks {
  readonly onToggle: (open: boolean) => void;
  readonly onSelectTab: (tab: 'bundle' | 'receipt') => void;
  readonly onCopySummary: () => Promise<boolean>;
  readonly onRefreshQuotes: () => void;
  readonly onReceiptInput: (value: string) => void;
  readonly onCheckReceipt: (value: string) => void;
  readonly onUseExample: (exampleHash: string) => void;
}

export function formatReceiptStatusLabel(record: ReceiptInspectionRecord | null): string {
  if (!record) {
    return 'Paste a BSC transaction hash to check.';
  }
  return formatReceiptHeading(record);
}

export function formatReceiptHeading(record: ReceiptInspectionRecord): string {
  if (record.retryAfterSec !== undefined && record.retryAfterSec > 0) {
    return `${record.label} (rate limited; retry in ${record.retryAfterSec}s)`;
  }
  return record.label;
}

/**
 * Choose which provider's CU1/CU2/CU3 stages & calls to inspect in Tab 1 Group 3.
 * Preserves forensic evidence on refresh_required / expired / stale (badged Last observed)
 * while keeping hero route switching locked (U-P0-1, U-P2-1).
 */
export function selectInspectedBundleProvider(
  state: CutlineState,
  view: DerivedCompareView,
  userOverride: ProviderId | null,
): { readonly provider: ProviderId | null; readonly isLastObserved: boolean } {
  const available = getVerifiedJoinedProviders(state.snapshot);
  if (available.length === 0) {
    return { provider: null, isLastObserved: false };
  }
  if (view.mode !== 'inactive' && view.activeProvider) {
    if (userOverride && available.includes(userOverride)) {
      return { provider: userOverride, isLastObserved: false };
    }
    return { provider: view.activeProvider, isLastObserved: false };
  }

  const isLastObservedPhase =
    state.phase === 'refresh_required' ||
    state.phase === 'expired' ||
    state.phase === 'stale';
  if (!isLastObservedPhase) {
    return { provider: null, isLastObserved: false };
  }

  if (userOverride && available.includes(userOverride)) {
    return { provider: userOverride, isLastObserved: true };
  }
  if (available.includes(state.intent.preferredProvider)) {
    return { provider: state.intent.preferredProvider, isLastObserved: true };
  }
  return { provider: available[0]!, isLastObserved: true };
}

export type ObservedRouteRowModel =
  | {
      readonly verified: true;
      readonly provider: ProviderId;
      readonly routeLabel: string;
      readonly quote: PublicProviderQuoteSummary;
      readonly build: PublicBuildSummary;
      readonly scopeText: string;
    }
  | {
      readonly verified: false;
      readonly provider: ProviderId;
      readonly routeLabel: string;
      readonly statusLabel: 'Excluded' | 'Unavailable';
      readonly reasonText: string;
    };

export function getObservedRouteRowModel(
  state: CutlineState,
  view: DerivedCompareView,
  provider: ProviderId,
): ObservedRouteRowModel {
  const name = provider === 'bebop' ? 'Bebop' : 'Fynd';
  const verifiedProviders = getVerifiedJoinedProviders(state.snapshot);
  const isVerified = verifiedProviders.includes(provider);
  const isSelected = isVerified && view.activeProvider === provider;
  const routeLabel = isSelected ? `${name} (previewed)` : name;

  const q = state.snapshot.quotes[provider];
  const b = state.snapshot.builds[provider];
  if (isVerified && q && b) {
    const scopeText =
      q.provider === 'bebop' && q.hooksCount !== undefined
        ? `${q.verificationScope} (${q.hooksCount} hook${q.hooksCount === 1 ? '' : 's'}, unverified)`
        : q.verificationScope;
    return {
      verified: true,
      provider,
      routeLabel,
      quote: q,
      build: b,
      scopeText,
    };
  }

  const eff = getEffectiveProviderStatus(state.snapshot, provider);
  const isExcluded = eff.status === 'rejected' || eff.status === 'build_failed';
  return {
    verified: false,
    provider,
    routeLabel,
    statusLabel: isExcluded ? 'Excluded' : 'Unavailable',
    reasonText: formatProviderStatusSummary(eff),
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createExpandableHex(fullHex: string, labelForButton: string): HTMLElement {
  if (fullHex.length <= 12) {
    return el('span', 'mono-value', fullHex);
  }

  let expanded = false;
  const btn = el('button', 'hex-chip');
  btn.type = 'button';
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', `Expand full ${labelForButton}`);

  const code = el('span', 'mono-value', shortenHex(fullHex));
  const cue = el('span', 'hex-chip-cue', 'Expand');
  cue.setAttribute('aria-hidden', 'true');
  btn.appendChild(code);
  btn.appendChild(cue);

  btn.addEventListener('click', () => {
    expanded = !expanded;
    code.textContent = expanded ? fullHex : shortenHex(fullHex);
    cue.textContent = expanded ? 'Collapse' : 'Expand';
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    btn.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} full ${labelForButton}`);
  });

  return btn;
}

function appendDlRow(dl: HTMLDListElement, term: string, value: string | Node): void {
  const dt = el('dt', undefined, term);
  const dd = el('dd');
  if (typeof value === 'string') {
    dd.textContent = value;
  } else {
    dd.appendChild(value);
  }
  dl.appendChild(dt);
  dl.appendChild(dd);
}

function formatProviderStatusSummary(status: ProviderAvailabilitySummary): string {
  switch (status.status) {
    case 'verified':
      return 'Verified';
    case 'unsupported_by_config':
      return status.reason;
    case 'unavailable':
      return status.detail;
    case 'rejected':
      return status.selector ? `${status.detail} (${status.selector})` : status.detail;
    case 'build_failed':
      return status.detail;
  }
}

export const ARM_STATIC_WRAP_NOTE =
  'ARM binds static wrap to minBuyAmount; any fill above minBuyAmount depends on opaque router settlement (not verified).';

export function formatContractBytecodeSummary(codeSizes: {
  readonly protocolAdapter: number;
  readonly forwarder: number;
  readonly genericCallForwarder: number;
}): string {
  const fmtProxyable = (label: string, bytes: number): string =>
    bytes >= 1 && bytes <= 200 ? `${label} ${bytes} B (proxy)` : `${label} ${bytes} B`;
  return `${fmtProxyable('PA', codeSizes.protocolAdapter)}, ${fmtProxyable('ERC20Forwarder', codeSizes.forwarder)}, GenericCallForwarder ${codeSizes.genericCallForwarder} B`;
}

export function formatBundleExpiryStatus(state: CutlineState, wallNowMs: number, monoNowMs: number): string {
  if (state.phase === 'loading') return 'Reading BNB Chain';
  if (state.phase === 'building_locally') return 'Building locally in browser';
  if (state.phase === 'offline') return 'Offline';
  if (state.phase === 'paused') return state.statusMessage || 'Paused on BNB Chain';
  if (state.phase === 'rate_limited') {
    if (state.retryAfterUntilMs !== null && state.retryAfterUntilMs > wallNowMs) {
      return `Rate limited (${Math.max(1, Math.ceil((state.retryAfterUntilMs - wallNowMs) / 1000))}s)`;
    }
    return 'Rate limit elapsed; ready to refresh';
  }
  const timing = evaluateCompareTiming(state.snapshot, wallNowMs, monoNowMs);
  if (timing.status === 'ok') {
    return `Active (${Math.max(1, Math.ceil(timing.remainingMs / 1000))}s remaining)`;
  }
  if (timing.status === 'refresh_required') {
    return `Refresh required (${Math.max(1, Math.ceil(timing.remainingMs / 1000))}s remaining)`;
  }
  if (timing.status === 'expired') {
    return timing.reason === 'permit2_expired' ? 'Local Permit2 deadline expired' : 'Quote expired';
  }
  if (timing.status === 'stale') {
    return 'Block state stale (60s limit reached)';
  }
  return 'Check device time';
}

export class ProofInspectorController {
  private readonly els: ProofInspectorElements;
  private readonly cbs: ProofInspectorCallbacks;

  // Live-updated node inside Tab 1 (updated on 1s ticks without rebuilding DOM)
  private bundleExpiryDd: HTMLElement | null = null;
  private copyFeedbackEl: HTMLElement | null = null;

  // Persistent Tab 2 DOM nodes so typing/focus in the receipt hash input is NEVER lost
  private bscStateContainer: HTMLElement;
  private receiptInput: HTMLInputElement;
  private receiptUseExampleBtn: HTMLButtonElement;
  private receiptCheckBtn: HTMLButtonElement;
  private receiptErrorEl: HTMLElement;
  private receiptResultContainer: HTMLElement;

  // Track last rendered signatures and Tab 1 inspected route toggle
  private lastBundleKey = '';
  private lastBscKey = '';
  private lastReceiptKey = '';
  private inspectedBundleProvider: ProviderId | null = null;
  private lastHeroSyncKey = '';
  private latestRender: {
    state: CutlineState;
    view: DerivedCompareView;
    wallNowMs: number;
    monoNowMs: number;
  } | null = null;

  constructor(els: ProofInspectorElements, cbs: ProofInspectorCallbacks) {
    this.els = els;
    this.cbs = cbs;

    // Build static Tab 2 scaffold once (strict h1 -> h2 -> h3 hierarchy)
    this.bscStateContainer = el('div', 'inspector-group');
    const lookupGroup = el('div', 'inspector-group');
    lookupGroup.appendChild(el('h2', 'inspector-heading', 'Independent BSC receipt check'));

    const form = el('form', 'receipt-form');
    form.setAttribute('novalidate', '');

    const label = el('label', 'receipt-label', 'BSC transaction hash');
    label.htmlFor = 'receipt-hash-input';
    form.appendChild(label);

    const disclosure = el(
      'p',
      'receipt-disclosure',
      'RPC receives this hash. Galileo receives public nullifiers from the receipt. Do not paste private keys or personal data.',
    );
    disclosure.id = 'receipt-disclosure-note';
    form.appendChild(disclosure);

    const inputRow = el('div', 'receipt-input-row');
    this.receiptInput = el('input', 'receipt-input');
    this.receiptInput.id = 'receipt-hash-input';
    this.receiptInput.type = 'text';
    this.receiptInput.autocomplete = 'off';
    this.receiptInput.spellcheck = false;
    this.receiptInput.placeholder = '0x\u2026 (66-character BSC transaction hash)';
    this.receiptInput.setAttribute('aria-describedby', 'receipt-disclosure-note receipt-error-msg');
    inputRow.appendChild(this.receiptInput);

    this.receiptUseExampleBtn = el('button', 'secondary-btn', 'Use example');
    this.receiptUseExampleBtn.id = 'receipt-use-example';
    this.receiptUseExampleBtn.type = 'button';
    inputRow.appendChild(this.receiptUseExampleBtn);

    this.receiptCheckBtn = el('button', 'charcoal-btn', 'Check receipt');
    this.receiptCheckBtn.id = 'receipt-check-btn';
    this.receiptCheckBtn.type = 'submit';
    inputRow.appendChild(this.receiptCheckBtn);

    form.appendChild(inputRow);

    this.receiptErrorEl = el('p', 'receipt-error');
    this.receiptErrorEl.id = 'receipt-error-msg';
    this.receiptErrorEl.setAttribute('role', 'alert');
    this.receiptErrorEl.hidden = true;
    form.appendChild(this.receiptErrorEl);

    lookupGroup.appendChild(form);

    this.receiptResultContainer = el('div', 'receipt-result');
    this.receiptResultContainer.id = 'receipt-result-region';
    this.receiptResultContainer.hidden = true;
    lookupGroup.appendChild(this.receiptResultContainer);

    this.els.panelReceipt.appendChild(this.bscStateContainer);
    this.els.panelReceipt.appendChild(lookupGroup);

    // Wire events
    this.els.toggleBtn.addEventListener('click', () => {
      const nextOpen = this.els.toggleBtn.getAttribute('aria-expanded') !== 'true';
      this.cbs.onToggle(nextOpen);
    });

    this.els.panel.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.cbs.onToggle(false);
        this.els.toggleBtn.focus();
      }
    });

    const tabs: readonly HTMLButtonElement[] = [this.els.tabBundle, this.els.tabReceipt];
    const selectByIndex = (idx: number, focusIt: boolean) => {
      const safe = (idx + tabs.length) % tabs.length;
      const tabId: 'bundle' | 'receipt' = safe === 0 ? 'bundle' : 'receipt';
      this.cbs.onSelectTab(tabId);
      if (focusIt) {
        tabs[safe]!.focus();
      }
    };

    tabs.forEach((tabBtn, idx) => {
      tabBtn.addEventListener('click', () => {
        selectByIndex(idx, false);
      });
      tabBtn.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          selectByIndex(idx + 1, true);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          selectByIndex(idx - 1, true);
        } else if (event.key === 'Home') {
          event.preventDefault();
          selectByIndex(0, true);
        } else if (event.key === 'End') {
          event.preventDefault();
          selectByIndex(tabs.length - 1, true);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectByIndex(idx, true);
        }
      });
    });

    this.receiptInput.addEventListener('input', () => {
      this.cbs.onReceiptInput(this.receiptInput.value);
    });

    this.receiptUseExampleBtn.addEventListener('click', () => {
      this.receiptInput.value = EXAMPLE_RECEIPT_TX_HASH;
      this.cbs.onUseExample(EXAMPLE_RECEIPT_TX_HASH);
      this.receiptInput.focus();
    });

    form.addEventListener('submit', (event: SubmitEvent) => {
      event.preventDefault();
      this.cbs.onCheckReceipt(this.receiptInput.value);
    });
  }

  render(
    state: CutlineState,
    view: DerivedCompareView,
    wallNowMs: number,
    monoNowMs: number,
  ): void {
    this.latestRender = { state, view, wallNowMs, monoNowMs };

    // Sync inline Group 3 provider whenever generation or active hero provider changes
    if (view.mode !== 'inactive' && view.activeProvider) {
      const heroSyncKey = `${state.generation}|${view.activeProvider}`;
      if (heroSyncKey !== this.lastHeroSyncKey) {
        this.lastHeroSyncKey = heroSyncKey;
        this.inspectedBundleProvider = view.activeProvider;
      }
    } else if (state.phase === 'loading') {
      this.lastHeroSyncKey = '';
      this.inspectedBundleProvider = null;
    }

    // 1. Disclosure open/closed & tab selection state
    this.els.toggleBtn.setAttribute('aria-expanded', state.inspectorOpen ? 'true' : 'false');
    this.els.panel.hidden = !state.inspectorOpen;

    const isBundle = state.inspectorTab === 'bundle';
    this.els.tabBundle.setAttribute('aria-selected', isBundle ? 'true' : 'false');
    this.els.tabBundle.tabIndex = isBundle ? 0 : -1;
    this.els.tabReceipt.setAttribute('aria-selected', isBundle ? 'false' : 'true');
    this.els.tabReceipt.tabIndex = isBundle ? -1 : 0;
    this.els.panelBundle.hidden = !isBundle;
    this.els.panelReceipt.hidden = isBundle;

    // 2. Tab 1: Unsigned ARM bundle (only rebuild when underlying snapshot/phase/provider changes)
    const verifiedJoined = getVerifiedJoinedProviders(state.snapshot);
    const inspected = selectInspectedBundleProvider(state, view, this.inspectedBundleProvider);
    const bundleKey = [
      state.generation,
      state.phase,
      state.intent.asset,
      state.intent.preset,
      state.intent.preferredProvider,
      view.activeProvider ?? 'none',
      verifiedJoined.join(','),
      inspected.provider ?? 'none',
      inspected.isLastObserved ? 'lo1' : 'lo0',
      state.snapshot.readReceived ? 'r1' : 'r0',
      state.snapshot.buildReceived ? 'b1' : 'b0',
      state.snapshot.bsc?.blockNumber ?? '0',
      state.snapshot.quotes.fynd?.minBuyAmount.toString() ?? '',
      state.snapshot.quotes.bebop?.minBuyAmount.toString() ?? '',
      state.snapshot.builds.fynd?.outputM.toString() ?? '',
      state.snapshot.builds.bebop?.outputM.toString() ?? '',
    ].join('|');

    if (bundleKey !== this.lastBundleKey) {
      this.lastBundleKey = bundleKey;
      this.rebuildBundlePanel(state, view, wallNowMs, monoNowMs);
    } else {
      this.updateExpiryTick(state, wallNowMs, monoNowMs);
    }

    // 3. Tab 2: Live BSC ProtocolAdapter state (only rebuild when BSC block changes)
    const bsc = state.snapshot.bsc;
    const bscKey = bsc
      ? `${bsc.blockNumber}|${bsc.blockHash}|${bsc.commitmentCount.toString()}|${bsc.commitmentTreeDepth ?? 'null'}|${bsc.paused}|${bsc.riscZeroVerifierPaused}`
      : 'empty';
    if (bscKey !== this.lastBscKey) {
      this.lastBscKey = bscKey;
      this.rebuildBscStateSection(state);
    }

    // 4. Tab 2: Receipt input & lookup result (preserve input focus cleanly)
    if (document.activeElement !== this.receiptInput && this.receiptInput.value !== state.inspector.inputText) {
      this.receiptInput.value = state.inspector.inputText;
    }

    const isChecking = state.inspector.phase === 'checking';
    this.receiptCheckBtn.disabled = isChecking || state.phase === 'offline';
    this.receiptCheckBtn.textContent = isChecking ? 'Checking receipt\u2026' : 'Check receipt';
    this.receiptUseExampleBtn.disabled = isChecking;

    if (state.inspector.validationError) {
      this.receiptErrorEl.textContent = state.inspector.validationError;
      this.receiptErrorEl.hidden = false;
      this.receiptInput.setAttribute('aria-invalid', 'true');
    } else {
      this.receiptErrorEl.textContent = '';
      this.receiptErrorEl.hidden = true;
      this.receiptInput.removeAttribute('aria-invalid');
    }

    const receiptKey = [
      state.inspector.requestId,
      state.inspector.phase,
      state.inspector.record?.status ?? 'none',
      state.inspector.record?.label ?? '',
      state.inspector.record?.matchedNullifiers ?? 0,
      state.inspector.record?.retryAfterSec ?? '',
    ].join('|');

    if (receiptKey !== this.lastReceiptKey) {
      this.lastReceiptKey = receiptKey;
      this.rebuildReceiptResult(state);
    }
  }

  /**
   * 1-second expiry text update ONLY — zero DOM rebuilds (Rule 4).
   */
  updateExpiryTick(state: CutlineState, wallNowMs: number, monoNowMs: number): void {
    if (this.latestRender) {
      this.latestRender = { ...this.latestRender, state, wallNowMs, monoNowMs };
    }
    if (this.bundleExpiryDd) {
      this.bundleExpiryDd.textContent = formatBundleExpiryStatus(state, wallNowMs, monoNowMs);
    }
  }

  private rebuildBundlePanel(
    state: CutlineState,
    view: DerivedCompareView,
    wallNowMs: number,
    monoNowMs: number,
  ): void {
    this.els.panelBundle.textContent = '';
    this.bundleExpiryDd = null;
    this.copyFeedbackEl = null;

    // Group 1: Local build overview (pruned: Scope & Pair already shown in topbar/hero/footer)
    const overviewGroup = el('div', 'inspector-group');
    overviewGroup.appendChild(el('h2', 'inspector-heading', 'Local browser build'));
    const ovDl = el('dl', 'inspector-dl');
    appendDlRow(ovDl, 'Execution', 'Local WASM (@anomaorg/arm-bindings) in isolated worker');
    if (state.snapshot.bsc) {
      appendDlRow(
        ovDl,
        'BSC observed',
        `Block ${state.snapshot.bsc.blockNumber.toLocaleString('en-US')} at ${formatUtcDateTime(state.snapshot.bsc.observedAtSec)}`,
      );
    }
    const expirySpan = el('span', undefined, formatBundleExpiryStatus(state, wallNowMs, monoNowMs));
    this.bundleExpiryDd = expirySpan;
    appendDlRow(ovDl, 'Preview lifetime', expirySpan);
    overviewGroup.appendChild(ovDl);
    this.els.panelBundle.appendChild(overviewGroup);

    // Group 2: Provider quotes & exact atomic figures (mobile-stackable via data-label)
    const quotesGroup = el('div', 'inspector-group');
    quotesGroup.appendChild(el('h2', 'inspector-heading', 'Observed routes (exact units)'));
    const tableWrap = el('div', 'inspector-table-wrap');
    const table = el('table', 'inspector-table');
    const thead = el('thead');
    const hRow = el('tr');
    const headers = [
      'Route',
      'Off-chain quote (buyAmount)',
      'Wrap / Permit2 (minBuyAmount)',
      'Expires (UTC)',
      'Verification scope',
    ] as const;
    for (const [index, heading] of headers.entries()) {
      const th = el('th', index === 1 || index === 2 ? 'quantity' : undefined, heading);
      th.scope = 'col';
      hRow.appendChild(th);
    }
    thead.appendChild(hRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const p of ['fynd', 'bebop'] as const) {
      const tr = el('tr');
      const row = getObservedRouteRowModel(state, view, p);
      const routeTd = el('td', undefined, row.routeLabel);
      routeTd.dataset['label'] = 'Route';
      tr.appendChild(routeTd);

      if (row.verified) {
        const { quote: q, build: b } = row;
        const buyCell = el('td', 'quantity');
        buyCell.dataset['label'] = 'Off-chain quote';
        buyCell.appendChild(el('div', undefined, `${formatUnitsExact(q.buyAmount, state.intent.token?.decimals)} ${q.buySymbol}`));
        buyCell.appendChild(el('div', 'mono-value', `${q.buyAmount.toString()} atomic`));
        tr.appendChild(buyCell);

        const minCell = el('td', 'quantity');
        minCell.dataset['label'] = 'Wrap / Permit2';
        minCell.appendChild(el('div', undefined, `${formatUnitsExact(b.outputM, state.intent.token?.decimals)} ${q.buySymbol}`));
        minCell.appendChild(el('div', 'mono-value', `${b.outputM.toString()} atomic`));
        tr.appendChild(minCell);

        const expCell = el('td', undefined, formatUtcTime(q.expirySec));
        expCell.dataset['label'] = 'Expires (UTC)';
        tr.appendChild(expCell);

        const scopeCell = el('td', undefined, row.scopeText);
        scopeCell.dataset['label'] = 'Verification scope';
        tr.appendChild(scopeCell);
      } else {
        const c1 = el('td', undefined, row.statusLabel);
        c1.dataset['label'] = 'Off-chain quote';
        const c2 = el('td', undefined, row.statusLabel);
        c2.dataset['label'] = 'Wrap / Permit2';
        const c3 = el('td', undefined, 'Not active');
        c3.dataset['label'] = 'Expires (UTC)';
        const c4 = el('td', undefined, row.reasonText);
        c4.dataset['label'] = 'Verification scope';
        tr.appendChild(c1);
        tr.appendChild(c2);
        tr.appendChild(c3);
        tr.appendChild(c4);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    quotesGroup.appendChild(tableWrap);
    quotesGroup.appendChild(el('p', 'inspector-note', ARM_STATIC_WRAP_NOTE));
    this.els.panelBundle.appendChild(quotesGroup);

    // Group 3: Unified 3-stage CU1/CU2/CU3 + forwarded calls (preserved on refresh_required/expired/stale, U-P0-1)
    const verifiedJoined = getVerifiedJoinedProviders(state.snapshot);
    const inspected = selectInspectedBundleProvider(state, view, this.inspectedBundleProvider);
    const inspectedProvider = inspected.provider;
    const activeBuild =
      inspectedProvider && verifiedJoined.includes(inspectedProvider)
        ? state.snapshot.builds[inspectedProvider]
        : undefined;
    const activeQuote =
      inspectedProvider && verifiedJoined.includes(inspectedProvider)
        ? state.snapshot.quotes[inspectedProvider]
        : undefined;

    if (inspectedProvider && activeBuild && activeQuote) {
      const stagesGroup = el('div', 'inspector-group');
      stagesGroup.id = 'inspector-bundle-stages';
      const activeName = activeBuild.provider === 'bebop' ? 'Bebop' : 'Fynd';

      const headBar = el('div', 'inspector-group-head');
      const headingText = inspected.isLastObserved
        ? `${activeName} stages and calls \u00b7 Last observed`
        : `${activeName} stages and calls`;
      headBar.appendChild(el('h2', 'inspector-heading', headingText));

      const hasBothBuilds = verifiedJoined.length === 2;
      if (hasBothBuilds) {
        const seg = el('div', 'inspector-seg');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', 'Inspect route calls');
        for (const p of ['fynd', 'bebop'] as const) {
          const btn = el('button', 'inspector-seg-btn', p === 'fynd' ? 'Fynd calls' : 'Bebop calls');
          btn.type = 'button';
          btn.dataset['inspectProvider'] = p;
          const isActive = inspectedProvider === p;
          btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
          btn.addEventListener('click', () => {
            if (this.inspectedBundleProvider === p) return;
            this.inspectedBundleProvider = p;
            this.lastBundleKey = '';
            if (this.latestRender) {
              this.rebuildBundlePanel(
                this.latestRender.state,
                this.latestRender.view,
                this.latestRender.wallNowMs,
                this.latestRender.monoNowMs,
              );
            }
          });
          seg.appendChild(btn);
        }
        headBar.appendChild(seg);
      }

      stagesGroup.appendChild(headBar);

      if (inspected.isLastObserved) {
        stagesGroup.appendChild(
          el(
            'p',
            'inspector-note',
            'Last observed snapshot (route switching locked). Refresh quotes to inspect live values.',
          ),
        );
      }

      const unifiedDl = el('dl', 'inspector-dl');
      const [cu1, , cu3] = activeBuild.steps;
      appendDlRow(unifiedDl, `${cu1.id} ${cu1.title}`, cu1.detail);

      // Unified CU2: 3 verified calls forwarded via GenericCallForwarder (zero duplicate call listing)
      const cu2Frag = el('div', 'cu2-calls-wrap');
      cu2Frag.appendChild(
        el('div', 'cu2-calls-lead', '3 calls forwarded via GenericCallForwarder (value 0):'),
      );
      const callsList = el('ol', 'cu2-calls-list');
      for (const call of activeBuild.callsSummary) {
        const li = el('li', 'cu2-call-item');
        const topLine = el('div', 'cu2-call-line');
        topLine.appendChild(el('span', 'cu2-call-title', `${call.index + 1}. ${call.label} \u00b7 Target `));
        topLine.appendChild(createExpandableHex(call.target, `call ${call.index + 1} target`));
        li.appendChild(topLine);

        const amtPart =
          call.amountAtomic !== undefined
            ? `, amount ${call.amountAtomic.toString()} atomic`
            : '';
        li.appendChild(
          el('div', 'cu2-call-detail', `Selector ${call.selector}${amtPart}. ${call.verificationNote}`),
        );
        callsList.appendChild(li);
      }
      cu2Frag.appendChild(callsList);
      appendDlRow(unifiedDl, 'CU2 Public trade', cu2Frag);

      appendDlRow(unifiedDl, `${cu3.id} ${cu3.title}`, cu3.detail);
      appendDlRow(
        unifiedDl,
        'Calls digest',
        createExpandableHex(activeBuild.binding.callDigest, 'calls digest'),
      );
      appendDlRow(
        unifiedDl,
        'Local Permit2 deadline',
        `${formatUtcDateTime(activeBuild.permit2DeadlineSec)} (placeholder 65-byte signature, empty sender authorization)`,
      );
      appendDlRow(
        unifiedDl,
        'Invariants verified',
        `Exact atomic match: Permit2 approval = CU3 consumed = CU3 created = minBuyAmount (${activeBuild.consumedCount} consumed, ${activeBuild.createdCount} created, ${activeBuild.callCount} calls).`,
      );
      stagesGroup.appendChild(unifiedDl);
      this.els.panelBundle.appendChild(stagesGroup);
    }

    // Group 4: Privacy & unverified scope + Copy public summary (Refresh quotes only when inactive)
    const boundaryGroup = el('div', 'inspector-group');
    boundaryGroup.appendChild(el('h2', 'inspector-heading', 'What stays visible and what is unverified'));
    boundaryGroup.appendChild(
      el(
        'p',
        'inspector-note',
        'If submitted to the protocol, the submitter EOA, gas payment, public commitments, spent nullifiers, and timing correlation remain visible on BNB Smart Chain. Cutline does not execute swaps, prove transactions, or verify router hook internals or Fynd call contents.',
      ),
    );

    const actions = el('div', 'inspector-actions');
    const copyBtn = el('button', 'secondary-btn', 'Copy public summary');
    copyBtn.id = 'copy-summary-btn';
    copyBtn.type = 'button';

    const feedback = el('span', 'copy-feedback');
    feedback.id = 'copy-summary-feedback';
    feedback.setAttribute('role', 'status');
    this.copyFeedbackEl = feedback;

    copyBtn.addEventListener('click', async () => {
      const ok = await this.cbs.onCopySummary();
      if (this.copyFeedbackEl) {
        this.copyFeedbackEl.textContent = ok
          ? 'Public summary copied (no raw calldata or receipt hashes).'
          : 'Could not access clipboard.';
      }
    });
    actions.appendChild(copyBtn);

    if (view.mode === 'inactive') {
      const refreshBtn = el('button', 'secondary-btn', 'Refresh quotes');
      refreshBtn.id = 'inspector-refresh-btn';
      refreshBtn.type = 'button';
      refreshBtn.disabled =
        state.phase === 'loading' || state.phase === 'building_locally' || state.phase === 'offline';
      refreshBtn.addEventListener('click', () => {
        this.cbs.onRefreshQuotes();
      });
      actions.appendChild(refreshBtn);
    }
    actions.appendChild(feedback);

    boundaryGroup.appendChild(actions);
    this.els.panelBundle.appendChild(boundaryGroup);
  }

  private rebuildBscStateSection(state: CutlineState): void {
    this.bscStateContainer.textContent = '';
    this.bscStateContainer.appendChild(
      el('h2', 'inspector-heading', 'BNB Smart Chain ProtocolAdapter state'),
    );

    const dl = el('dl', 'inspector-dl');
    appendDlRow(dl, 'ProtocolAdapter', createExpandableHex(PINS.protocolAdapterAddress, 'ProtocolAdapter address'));

    const bsc = state.snapshot.bsc;
    if (!bsc) {
      appendDlRow(dl, 'Status', 'Waiting for single-block BSC read.');
      this.bscStateContainer.appendChild(dl);
      return;
    }

    appendDlRow(
      dl,
      'Observed block',
      `${bsc.blockNumber.toLocaleString('en-US')} at ${formatUtcDateTime(bsc.blockTimestampSec)}`,
    );
    appendDlRow(dl, 'RPC host', bsc.rpcEndpoint);

    // Hide denominator whenever commitmentTreeDepth is unavailable (§2.1 #2, T53)
    const countText =
      bsc.commitmentTreeDepth !== null
        ? `${bsc.commitmentCount.toLocaleString('en-US')} / 2^${bsc.commitmentTreeDepth}`
        : bsc.commitmentCount.toLocaleString('en-US');
    appendDlRow(dl, 'Commitment count', countText);
    appendDlRow(dl, 'Latest commitment root', createExpandableHex(bsc.latestCommitmentTreeRoot, 'commitment root'));
    appendDlRow(dl, 'ProtocolAdapter paused', bsc.paused ? 'Yes (paused)' : 'No');
    appendDlRow(dl, 'RISC Zero verifier paused', bsc.riscZeroVerifierPaused ? 'Yes (paused)' : 'No');
    appendDlRow(
      dl,
      'Contract bytecode present',
      formatContractBytecodeSummary(bsc.codeSizes),
    );
    this.bscStateContainer.appendChild(dl);
  }

  private rebuildReceiptResult(state: CutlineState): void {
    this.receiptResultContainer.textContent = '';
    const { phase, record } = state.inspector;

    if (phase === 'idle' || phase === 'invalid') {
      this.receiptResultContainer.hidden = true;
      return;
    }

    this.receiptResultContainer.hidden = false;

    if (phase === 'checking') {
      this.receiptResultContainer.appendChild(
        el('p', 'inspector-note', 'Reading BSC receipt and checking Galileo v2 index\u2026'),
      );
      return;
    }

    if (!record) {
      this.receiptResultContainer.hidden = true;
      return;
    }

    this.receiptResultContainer.appendChild(el('h3', 'inspector-subheading', formatReceiptHeading(record)));

    const dl = el('dl', 'inspector-dl');
    appendDlRow(dl, 'Checked at', formatUtcDateTime(record.observedAtSec));
    if (record.rpcEndpoint) {
      appendDlRow(dl, 'RPC source', record.rpcEndpoint);
    }

    if (record.receipt) {
      const r = record.receipt;
      appendDlRow(dl, 'BSC transaction hash', createExpandableHex(r.transactionHash, 'BSC transaction hash'));
      appendDlRow(
        dl,
        'Block',
        `${r.blockNumber.toLocaleString('en-US')} at ${formatUtcDateTime(r.blockTimestampSec)}`,
      );
      appendDlRow(dl, 'ActionExecuted events', String(r.actionCount));

      const nfList = el('ul', 'inspector-list');
      for (const nf of r.nullifiers) {
        const li = el('li');
        li.appendChild(createExpandableHex(nf, 'nullifier'));
        nfList.appendChild(li);
      }
      appendDlRow(dl, `Public nullifiers sent to Galileo (${r.nullifiers.length})`, nfList);

      const cmList = el('ul', 'inspector-list');
      for (const cm of r.commitments) {
        const li = el('li');
        li.appendChild(createExpandableHex(cm, 'commitment'));
        cmList.appendChild(li);
      }
      appendDlRow(dl, `Public commitments, not sent (${r.commitments.length})`, cmList);

      appendDlRow(
        dl,
        'Protocol transactionId',
        createExpandableHex(r.protocolTransactionId, 'protocol transactionId'),
      );
    }

    if (record.galileoHealth) {
      const gh = record.galileoHealth;
      appendDlRow(
        dl,
        'Galileo v2 index',
        `Processed block ${gh.latestProcessedBlock.toLocaleString('en-US')} of ${gh.blockHeight.toLocaleString('en-US')} (lag ${gh.blockLag})`,
      );
    }

    this.receiptResultContainer.appendChild(dl);
    this.receiptResultContainer.appendChild(
      el(
        'p',
        'inspector-note',
        'This receipt is independent of the swap preview. Match confirms RPC and Galileo index agreement only, not ownership, finality, or cryptographic proof.',
      ),
    );
  }
}
