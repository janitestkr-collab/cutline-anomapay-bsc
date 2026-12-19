import type { CutlineState } from '../decision/state.ts';
import { compareFloors, floorLabels } from '../decision/ladder.ts';
import { formatUnitsExact, parseUsdt } from '../decision/units.ts';
import { ALLOWED_ASSETS, ALLOWED_PRESETS, PRICE_FRESHNESS_MAX_SEC, type CatalogAsset, type Intent, type PresetUsdt } from '../read/registry.ts';
import type { NetworkWorkerOutMessage } from '../read/network.worker.ts';
import { GENERATION_TIMEOUT_MS } from '../read/wire.ts';

export function mountTradeControls(
  read: () => CutlineState,
  change: (intent: Intent, tableFloor?: bigint) => void,
  refresh: () => void,
  mergeCooldowns: (values: Readonly<Record<string, number>>) => void,
) {
  const input = document.querySelector<HTMLInputElement>('#custom-usdt')!;
  const picker = document.querySelector<HTMLDialogElement>('#catalog')!;
  const all = document.querySelector<HTMLButtonElement>('#all-assets')!;
  const search = document.querySelector<HTMLInputElement>('#asset-filter')!;
  const dual = document.querySelector<HTMLInputElement>('#dual-provider')!;
  const list = document.querySelector<HTMLElement>('#asset-list')!;
  const count = document.querySelector<HTMLElement>('#catalog-count')!;
  const ladder = document.querySelector<HTMLDialogElement>('#ladder')!;
  const status = document.querySelector<HTMLElement>('#size-status')!;
  const body = document.querySelector<HTMLTableSectionElement>('#size-rows')!;
  const reload = document.querySelector<HTMLButtonElement>('#refresh-sizes')!;
  let assets: CatalogAsset[] = [];
  let custom: string | undefined;
  let current: PresetUsdt | undefined;

  function apply(size: PresetUsdt) {
    if (size === read().intent.preset) refresh();
    else change({ ...read().intent, preset: size });
  }
  input.oninput = () => input.setCustomValidity('');
  document.querySelector<HTMLFormElement>('#custom-form')!.onsubmit = event => {
    event.preventDefault();
    const atomic = parseUsdt(input.value.trim());
    if (atomic === null) {
      input.setCustomValidity('Enter 1 to 100000 USDT with up to 18 decimal places.');
      input.reportValidity();
      return;
    }
    const amount = formatUnitsExact(atomic);
    current = undefined;
    apply(ALLOWED_PRESETS.find(p => String(p) === amount) ?? amount);
  };

  function renderAssets() {
    const query = search.value.trim().toLowerCase();
    const matches = assets.filter(a => (!dual.checked || a.providers.length === 2) &&
      [a.symbol, a.name, a.address].some(v => v.toLowerCase().includes(query)));
    count.textContent = assets.length ? (matches.length ? matches.length + ' assets on BNB Chain' : 'No matches. Try another symbol.')
      : 'Catalog unavailable. Refresh the preview to retry.';
    list.replaceChildren();
    for (const a of matches) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(read().intent.asset === a.symbol));
      const label = document.createElement('span');
      label.textContent = a.symbol;
      const meta = document.createElement('small');
      meta.textContent = a.name + ' · ' + a.decimals + ' decimals ';
      const address = document.createElement('span');
      address.className = 'asset-address';
      address.textContent = a.address.slice(0, 6) + '…' + a.address.slice(-4);
      meta.append(address);
      button.title = a.address;
      label.append(meta);
      const badge = document.createElement('span');
      badge.className = a.providers.length === 2 ? 'badge dual' : 'badge';
      badge.textContent = a.providers.map(p => p === 'fynd' ? 'Fynd' : 'Bebop').join(' + ');
      button.append(label, badge);
      button.onclick = () => {
        picker.close();
        const { preset, preferredProvider } = read().intent;
        const token = ALLOWED_ASSETS.includes(a.symbol) ? undefined : { address: a.address, decimals: a.decimals };
        if (a.symbol !== read().intent.asset) change({ asset: a.symbol, token, preset, preferredProvider });
      };
      list.append(button);
    }
  }
  search.oninput = renderAssets;
  dual.onchange = renderAssets;
  all.onclick = () => {
    search.value = '';
    renderAssets();
    picker.showModal();
  };
  for (const sheet of [picker, ladder]) sheet.querySelector('header button')!.addEventListener('click', () => sheet.close());

  let worker: Worker | undefined;
  let timer: number | undefined;
  function stop() {
    worker?.terminate();
    worker = undefined;
    window.clearTimeout(timer);
    reload.disabled = false;
  }
  function loadSizes() {
    stop();
    const { intent, generation, cooldowns } = read();
    body.replaceChildren();
    status.textContent = 'Reading live ' + intent.asset + ' floors…';
    reload.disabled = true;
    const net = new Worker(new URL('../read/network.worker.ts', import.meta.url), { type: 'module', name: 'cutline-sizes' });
    worker = net;
    function fail(message: string) {
      if (worker !== net) return;
      stop();
      status.textContent = message;
    }
    timer = window.setTimeout(() => fail('Quote request timed out.'), GENERATION_TIMEOUT_MS + 500);
    net.onerror = () => fail('Could not load sizes.');
    net.onmessage = ({ data }: MessageEvent<NetworkWorkerOutMessage>) => {
      if (worker !== net || !ladder.open || data.type === 'receipt_result' || data.generation !== generation) return;
      if (data.type !== 'sizes' && data.type !== 'compare_read_error') return;
      mergeCooldowns(data.cooldowns);
      if (data.type === 'compare_read_error') return fail(data.detail);
      stop();
      const decimals = intent.token?.decimals ?? 18;
      const price = data.price;
      const priceUntil = price ? price.lastUpdatedAtSec + PRICE_FRESHNESS_MAX_SEC : 0;
      const rows = data.rows.map(row => {
        const tr = body.insertRow();
        if (row.size === intent.preset) tr.setAttribute('aria-current', 'true');
        tr.insertCell().textContent = String(row.size);
        return { row, f: tr.insertCell(), b: tr.insertCell(), lead: tr.insertCell() };
      });
      function update() {
        const now = Math.floor(Date.now() / 1000);
        let next = Infinity;
        const usd = now < priceUntil ? price?.usdPrice ?? null : null;
        if (usd) next = priceUntil;
        for (const {row, f, b, lead} of rows) {
          const result = compareFloors(row, now, decimals, usd);
          const labels = floorLabels(result.fynd, result.bebop, decimals);
          for (const [id, cell] of [['fynd', f], ['bebop', b]] as const) {
            const floor = row[id];
            if (!floor || floor.expiry <= now) {
              const unavailable = document.createElement('span');
              unavailable.className = 'badge missing';
              unavailable.textContent = floor ? 'Expired' : row.reasons?.[id] ?? 'No quote · Retry';
              cell.replaceChildren(unavailable);
              continue;
            }
            if (cell.firstElementChild) continue;
            const name = id === 'fynd' ? 'Fynd' : 'Bebop';
            const action = 'Preview ' + row.size + ' · ' + name;
            const pick = document.createElement('button');
            pick.textContent = labels[id];
            pick.title = action + ' · ' + formatUnitsExact(floor.amount, decimals) + ' ' + intent.asset +
              ' (' + floor.amount + ' atomic units)';
            pick.setAttribute('aria-label', pick.title);
            pick.onclick = () => {
              if (Date.now() >= floor.expiry * 1000) { update(); return; }
              ladder.close();
              change({ ...intent, preset: row.size, preferredProvider: id }, floor.amount);
            };
            cell.append(pick);
          }
          const advantage = document.createElement('span');
          const split = result.lead.indexOf(' ');
          const hasLead = result.fynd !== null && result.bebop !== null && result.fynd !== result.bebop;
          advantage.className = hasLead ? 'badge advantage' : 'badge';
          advantage.textContent = hasLead ? result.lead.slice(split + 1) : result.lead;
          lead.replaceChildren(hasLead ? result.lead.slice(0, split + 1) : '', advantage);
          for (const floor of [row.fynd, row.bebop]) {
            if (floor && floor.expiry > now) next = Math.min(next, floor.expiry);
          }
        }
        status.textContent = intent.asset + ' · Quoted wrap floors · ' + (rows.some(({row}) =>
          (row.fynd?.expiry ?? 0) > now || (row.bebop?.expiry ?? 0) > now)
          ? 'Before local build' : 'No live routes. Refresh to retry.');
        if (Number.isFinite(next)) timer = window.setTimeout(update, Math.max(1, next * 1000 - Date.now()));
      }
      update();
    };
    net.postMessage({ type: 'compare_sizes', generation, intent, custom, cooldowns });
  }
  ladder.onclose = () => {
    if (!ladder.open) { stop(); body.replaceChildren(); }
  };
  reload.onclick = loadSizes;
  document.querySelector<HTMLButtonElement>('#compare-sizes')!.onclick = () => {
    ladder.showModal();
    loadSizes();
  };

  return {
    catalog(items: CatalogAsset[]) {
      assets = items;
      all.textContent = 'All assets (' + items.length + ')';
      if (picker.open) renderAssets();
    },
    sync(intent: Intent) {
      all.classList.toggle('selected', !!intent.token);
      if (current === intent.preset) return;
      current = intent.preset;
      custom = typeof current === 'string' ? current : undefined;
      input.value = typeof current === 'string' ? current : '';
      input.setCustomValidity('');
    },
    close() { stop(); ladder.close(); picker.close(); body.replaceChildren(); },
    reset() {
      current = custom = undefined;
      assets = [];
      dual.checked = false;
      search.value = '';
      all.textContent = 'All assets';
      list.replaceChildren();
    },
  };
}
