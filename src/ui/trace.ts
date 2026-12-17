import { formatUnitsExact } from '../decision/units.ts';
import { formatUtcTime, type CutlineState } from '../decision/state.ts';
import { isStrictlyVerifiedHistory, type HistoricalExampleRecord } from '../read/history.ts';
import { PINS } from '../read/registry.ts';

/**
 * Pure formatting helper for the Galileo v2 cross-check row (P1-2, P1-3).
 * Never defaults missing health/lag to 0; shows Matched ONLY when strictly verified and healthy.
 */
export function formatHistoryStatusSummary(
  history: HistoricalExampleRecord | null,
  historyRetryAfterUntilMs: number | null = null,
):
  | { readonly kind: 'unavailable'; readonly label: string }
  | { readonly kind: 'index_pending'; readonly label: string }
  | { readonly kind: 'verified'; readonly label: string }
  | { readonly kind: 'unconfirmed'; readonly label: string } {
  const isRateLimited =
    historyRetryAfterUntilMs !== null ||
    Boolean(history?.reason && history.reason.includes('rate_limited'));

  if (!history || history.status === 'unavailable') {
    if (isRateLimited) {
      if (historyRetryAfterUntilMs !== null) {
        const untilSec = Math.ceil(historyRetryAfterUntilMs / 1000);
        return {
          kind: 'unavailable',
          label: `Earlier record rate-limited — retry after ${formatUtcTime(untilSec)}`,
        };
      }
      return {
        kind: 'unavailable',
        label: 'Earlier record rate-limited — try again later',
      };
    }
    return { kind: 'unavailable', label: 'Earlier record unavailable' };
  }

  if (history.status === 'index_pending') {
    return { kind: 'index_pending', label: 'Index pending' };
  }

  if (isStrictlyVerifiedHistory(history)) {
    const lag = history.galileoHealth!.blockLag;
    return {
      kind: 'verified',
      label: `Matched (lag ${lag} blocks · checked ${formatUtcTime(history.observedAtSec)})`,
    };
  }

  if (
    history.status === 'unconfirmed' &&
    !history.galileoMatched &&
    history.receipt !== null &&
    history.galileoHealth !== null &&
    history.galileoHealth.status === 'ok' &&
    history.galileoHealth.latestProcessedBlock >= PINS.sampleHistoryBlockNumber &&
    history.galileoHealth.blockHeight >= history.galileoHealth.latestProcessedBlock &&
    history.galileoHealth.blockLag ===
      history.galileoHealth.blockHeight - history.galileoHealth.latestProcessedBlock
  ) {
    return { kind: 'unconfirmed', label: 'Unconfirmed in Galileo index' };
  }

  return { kind: 'unavailable', label: 'Earlier record unavailable' };
}

function shortenHex(hex: string): string {
  if (hex.length <= 18) return hex;
  return `${hex.slice(0, 10)}…${hex.slice(-8)}`;
}

function makeExpandableHex(hex: string): HTMLElement {
  const wrap = document.createElement('span');
  const code = document.createElement('span');
  code.className = 'mono-value';
  code.textContent = shortenHex(hex);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'text-action-btn expand-hex';
  btn.textContent = 'Show full';
  let expanded = false;
  btn.addEventListener('click', () => {
    expanded = !expanded;
    code.textContent = expanded ? hex : shortenHex(hex);
    btn.textContent = expanded ? 'Hide' : 'Show full';
  });

  wrap.append(code, btn);
  return wrap;
}

function addRow(dl: HTMLDListElement, label: string, value: string | HTMLElement): void {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  if (typeof value === 'string') {
    dd.textContent = value;
  } else {
    dd.appendChild(value);
  }
  dl.append(dt, dd);
}

/**
 * Render the progressive-disclosure Trace panel (§3):
 * 1. Live quote
 * 2. Built in this browser
 * 3. Separate BSC example (strictly isolated below a hairline divider)
 * Never surfaces quoteId, txData, keyring, nullifierKey, or witness bytes.
 */
export function renderTracePanel(
  container: HTMLElement,
  state: CutlineState,
  onClose: () => void,
): void {
  container.textContent = '';

  const header = document.createElement('div');
  header.className = 'trace-header';
  const heading = document.createElement('h2');
  heading.className = 'trace-heading';
  heading.textContent = 'Preview trace';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'text-action-btn';
  closeBtn.textContent = 'Close trace';
  closeBtn.addEventListener('click', onClose);
  header.append(heading, closeBtn);
  container.appendChild(header);

  const { quote, bsc, build } = state.snapshot;
  const isActiveComparable = state.phase === 'comparable';
  const isStalePhase =
    state.phase === 'quote_expired' ||
    state.phase === 'refresh_required' ||
    state.phase === 'check_device_time' ||
    state.phase === 'offline';

  // 1. Live quote
  const secQuote = document.createElement('section');
  secQuote.className = 'trace-section';
  const hQuote = document.createElement('h3');
  hQuote.className = 'trace-section-title';
  hQuote.textContent = isStalePhase && quote ? 'Previous quote (inactive)' : 'Live quote';
  secQuote.appendChild(hQuote);

  const dlQuote = document.createElement('dl');
  dlQuote.className = 'trace-dl';
  if (quote) {
    if (isStalePhase) {
      addRow(dlQuote, 'Status', `${state.statusMessage} — refresh required before comparing`);
    }
    addRow(dlQuote, 'Fixed request', `${quote.pairLabel} · taker ${shortenHex(PINS.genericCallForwarderAddress)}`);
    addRow(dlQuote, 'Selected provider', 'Bebop (pinned BebopRouter)');
    addRow(dlQuote, 'Quote minimum output', `${formatUnitsExact(quote.minBuyAmount)} ${quote.buySymbol}`);
    addRow(dlQuote, 'Observed & expiry', `${formatUtcTime(quote.receivedAtSec)} · Expires ${formatUtcTime(quote.expirySec)}`);
    addRow(dlQuote, 'Transport', quote.transportMode === 'relay' ? 'Via site relay' : 'Direct');
    addRow(dlQuote, 'Router hooks observed', `${quote.hooksCount} (opaque, not executed)`);
    secQuote.appendChild(dlQuote);

    if (quote.fyndReference) {
      const fyndDetails = document.createElement('details');
      fyndDetails.className = 'trace-details';
      const summary = document.createElement('summary');
      summary.textContent = 'Fynd reference quote (excluded from build)';
      const fyndDl = document.createElement('dl');
      fyndDl.className = 'trace-dl';
      addRow(fyndDl, 'Fynd expected buyAmount', `${formatUnitsExact(quote.fyndReference.buyAmount)} ${quote.buySymbol}`);
      addRow(fyndDl, 'Fynd minBuyAmount', `${formatUnitsExact(quote.fyndReference.minBuyAmount)} ${quote.buySymbol}`);
      addRow(fyndDl, 'Why excluded', 'SDK supports Bebop only; reference numbers shown to explain expected vs minimum.');
      fyndDetails.append(summary, fyndDl);
      secQuote.appendChild(fyndDetails);
    }
  } else {
    addRow(dlQuote, 'Status', state.statusMessage || 'No active quote');
    secQuote.appendChild(dlQuote);
  }

  const quoteBoundary = document.createElement('p');
  quoteBoundary.className = 'trace-note';
  quoteBoundary.textContent =
    'Boundary: The quote service receives only the fixed 10 USDT pair and forwarder address. Moving or editing your target sends zero requests.';
  secQuote.appendChild(quoteBoundary);
  container.appendChild(secQuote);

  // 2. Built in this browser
  const secBuild = document.createElement('section');
  secBuild.className = 'trace-section';
  const hBuild = document.createElement('h3');
  hBuild.className = 'trace-section-title';
  hBuild.textContent = 'Built in this browser';
  secBuild.appendChild(hBuild);

  const dlBuild = document.createElement('dl');
  dlBuild.className = 'trace-dl';
  if (isActiveComparable && build && quote) {
    addRow(dlBuild, 'Owned shielded output', `${formatUnitsExact(build.outputM)} ${quote.buySymbol}`);
    addRow(
      dlBuild,
      'Quote to output check',
      build.outputM === quote.minBuyAmount ? 'Exact atomic match (last digit verified)' : 'Output mismatch',
    );
    addRow(
      dlBuild,
      'Action structure',
      `${build.callCount} forwarded calls · ${build.consumedCount + build.createdCount} sample resources (${build.consumedCount} consumed, ${build.createdCount} created)`,
    );
    addRow(dlBuild, 'Preview terms', 'Sample balance · Before fees · Unsigned · No order sent');
    secBuild.appendChild(dlBuild);

    const stepList = document.createElement('ol');
    stepList.className = 'trace-steps';
    for (const step of build.steps) {
      const li = document.createElement('li');
      const strong = document.createElement('span');
      strong.className = 'trace-step-label';
      strong.textContent = `${step.id} · ${step.title}`;
      li.append(strong, document.createTextNode(step.detail));
      stepList.appendChild(li);
    }
    secBuild.appendChild(stepList);
  } else if (isStalePhase && quote) {
    addRow(
      dlBuild,
      'Build status',
      `Inactive (${state.statusMessage} · prior quote observed ${formatUtcTime(quote.receivedAtSec)})`,
    );
    if (build) {
      addRow(
        dlBuild,
        'Previous shielded output',
        `${formatUnitsExact(build.outputM)} ${quote.buySymbol} (inactive — refresh to rebuild)`,
      );
    }
    addRow(dlBuild, 'Preview terms', 'Sample balance · Before fees · Unsigned · No order sent');
    secBuild.appendChild(dlBuild);
  } else if (state.phase === 'local_build_unavailable' && quote) {
    addRow(dlBuild, 'Build status', 'Local build unavailable (Quote only — no target verdict shown)');
    secBuild.appendChild(dlBuild);
  } else {
    addRow(dlBuild, 'Build status', state.statusMessage || 'Waiting for local WebAssembly build');
    secBuild.appendChild(dlBuild);
  }

  const buildBoundary = document.createElement('p');
  buildBoundary.className = 'trace-note';
  buildBoundary.textContent =
    'Trust boundary: During real proving, the AnomaPay operator and Vast.ai infrastructure could see private witness details while your spending key stays local. This preview runs locally in WebAssembly and sends no witness to a prover.';
  secBuild.appendChild(buildBoundary);
  container.appendChild(secBuild);

  // 3. Separate BSC example (strictly isolated)
  const secBsc = document.createElement('section');
  secBsc.className = 'trace-section trace-section--isolated';
  const hBsc = document.createElement('h3');
  hBsc.className = 'trace-section-title';
  hBsc.textContent = 'Separate BSC example';
  secBsc.appendChild(hBsc);

  const isoNote = document.createElement('p');
  isoNote.className = 'trace-note';
  isoNote.textContent =
    'Independent public mainnet checks. Your preview above never went on chain and is not linked to the historical transaction below.';
  secBsc.appendChild(isoNote);

  const dlBsc = document.createElement('dl');
  dlBsc.className = 'trace-dl';
  if (bsc) {
    addRow(
      dlBsc,
      'Current BSC block',
      `${bsc.blockNumber.toLocaleString('en-US')} (block ${formatUtcTime(bsc.blockTimestampSec)} · checked ${formatUtcTime(bsc.observedAtSec)})`,
    );
    addRow(dlBsc, 'Adapter paused', bsc.paused ? 'true (paused)' : 'false');
    addRow(dlBsc, 'Commitment count', bsc.commitmentCount.toLocaleString('en-US'));
    addRow(dlBsc, 'Latest tree root', makeExpandableHex(bsc.latestCommitmentTreeRoot));
    addRow(
      dlBsc,
      'Pinned code sizes',
      `PA ${bsc.codeSizes.protocolAdapter} B · F ${bsc.codeSizes.forwarder} B · G ${bsc.codeSizes.genericCallForwarder} B`,
    );
  } else {
    addRow(dlBsc, 'Current BSC state', 'Unavailable');
  }

  const history = state.history;
  const historySummary = formatHistoryStatusSummary(history, state.historyRetryAfterUntilMs);
  if (historySummary.kind === 'unavailable') {
    addRow(dlBsc, 'Earlier public record', historySummary.label);
  } else if (historySummary.kind === 'index_pending') {
    addRow(dlBsc, 'Earlier public record', historySummary.label);
    if (history?.galileoHealth) {
      addRow(
        dlBsc,
        'Galileo progress',
        `Processed ${history.galileoHealth.latestProcessedBlock.toLocaleString('en-US')} / ${history.galileoHealth.blockHeight.toLocaleString('en-US')}`,
      );
    }
  } else if (history?.receipt) {
    const rec = history.receipt;
    addRow(
      dlBsc,
      'Earlier BSC block',
      `${rec.blockNumber.toLocaleString('en-US')} (${formatUtcTime(rec.blockTimestampSec)})`,
    );
    addRow(dlBsc, 'Public tx hash', makeExpandableHex(rec.transactionHash));
    addRow(dlBsc, 'Public nullifier tag', makeExpandableHex(rec.publicNullifier));
    addRow(dlBsc, 'Galileo v2 cross-check', historySummary.label);
  }

  secBsc.appendChild(dlBsc);
  container.appendChild(secBsc);
}
