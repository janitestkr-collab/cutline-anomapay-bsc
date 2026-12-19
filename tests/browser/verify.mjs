/**
 * Headless Chrome CDP verification suite for Cutline v2 (T60, L01, L03, L04, L06, L07, L08).
 * Zero external browser packages — uses Node 24 built-in WebSocket + Chrome DevTools Protocol.
 * Verifies:
 * - Production dist/ served with Cloudflare-style appended public/_headers CSP & application/wasm MIME
 * - Zero .map source maps in dist/
 * - Real live browser reads + real same-origin ARM WASM build (L01)
 * - Ramp Split Boundary Ledger layout, tokens, weight 400, tabular-nums, hidden initial Undo,
 *   detached off-chain quote + live expiry below closing ledger hairline, and 2-sentence Scope footer
 * - Zero-network route switch (Fynd <-> Bebop) within <500ms + no aria-live tick spam + no DOM rebuild on tick (L03, L08)
 * - Single-provider asset (AAPLB) + Undo restoration (L04)
 * - Keyboard-accessible two-tab Proof Inspector (ArrowRight/Left, Escape focus return, Copy public summary,
 *   Use example with 0 requests, Check receipt + Galileo cross-check) (T60, L06)
 * - Responsive 1440x900, 1366x768, 390x844, 360x800 (0px overflow, >=44px targets), 200% zoom vertical pairs,
 *   prefers-reduced-motion instant transitions (T60)
 * - BFCache pagehide/pageshow wipe & recovery, expiry watchdog, offline/online lifecycle (L07)
 * - 0 console errors & 0 uncaught page errors; deletes temp Chrome profile cleanly.
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PINS } from '../../src/read/registry.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const DIST_DIR = join(REPO_ROOT, 'dist');
const QA_DIR = process.env['CUTLINE_QA_DIR'] ? resolve(process.env['CUTLINE_QA_DIR']) : null;

const CHROME_CANDIDATES = [
  process.env['CHROME_PATH'],
  process.env['PROGRAMFILES'] && join(process.env['PROGRAMFILES'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  throw new Error('Could not locate Chrome/Edge binary for headless verification.');
}

function findSourceMaps(dir) {
  const maps = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      maps.push(...findSourceMaps(full));
    } else if (entry.endsWith('.map')) {
      maps.push(full);
    }
  }
  return maps;
}

function parseHeadersFile(filePath) {
  const text = readFileSync(filePath, 'utf8');
  const rules = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      current = { pattern: line.trim(), headers: [] };
      rules.push(current);
    } else if (current) {
      const trimmed = line.trim();
      if (trimmed.startsWith('!')) {
        current.headers.push(['!unset', trimmed.slice(1).trim()]);
        continue;
      }
      const idx = line.indexOf(':');
      if (idx !== -1) {
        current.headers.push([line.slice(0, idx).trim(), line.slice(idx + 1).trim()]);
      }
    }
  }
  return rules;
}

function matchPattern(pattern, pathname) {
  if (pattern === '/*') return true;
  if (pattern.endsWith('*.wasm')) {
    return pathname.startsWith(pattern.slice(0, -6)) && pathname.endsWith('.wasm');
  }
  if (pattern.endsWith('*.html')) {
    return pathname.endsWith('.html');
  }
  return pattern === pathname;
}

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function startStaticServer(distDir = DIST_DIR) {
  const headerRules = parseHeadersFile(join(distDir, '_headers'));
  return new Promise((resolveServer) => {
    const server = http.createServer((req, res) => {
      try {
        const urlPath = (req.url || '/').split('?')[0];
        const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
        const fullPath = resolve(distDir, rel);
        if (!fullPath.startsWith(distDir) || !existsSync(fullPath)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        // Apply Cloudflare Pages / Workers Assets _headers semantics (supports `! Header` unset + append)
        const collected = new Map();
        for (const rule of headerRules) {
          if (matchPattern(rule.pattern, urlPath)) {
            for (const [k, v] of rule.headers) {
              if (k === '!unset') {
                collected.delete(v.toLowerCase());
                continue;
              }
              const lower = k.toLowerCase();
              const prev = collected.get(lower);
              if (!prev) {
                collected.set(lower, { name: k, values: [v] });
              } else {
                prev.values.push(v);
              }
            }
          }
        }

        if (!collected.has('content-type')) {
          collected.set('content-type', {
            name: 'Content-Type',
            values: [MIME_MAP[extname(fullPath)] || 'application/octet-stream'],
          });
        }

        for (const { name, values } of collected.values()) {
          res.setHeader(name, values.length === 1 ? values[0] : values);
        }

        res.writeHead(200);
        res.end(readFileSync(fullPath));
      } catch (err) {
        res.writeHead(500);
        res.end(err instanceof Error ? err.message : 'Server error');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveServer({ server, port: addr.port });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', () => res());
      this.ws.addEventListener('error', (e) => rej(e));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`CDP ${msg.error.message}`));
        else res(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params, msg.sessionId);
      }
    });
  }

  on(method, fn) {
    const list = this.listeners.get(method) || [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}

async function waitForJson(url, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      // retry until Chrome debugger opens
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForActiveState(evalJs, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await evalJs(`(() => ({
      state: document.getElementById('wrap-figure')?.dataset?.state || '',
      wrapFigure: document.getElementById('wrap-figure')?.textContent?.trim() || '',
      provider: document.getElementById('hero-provider')?.textContent?.trim() || '',
      pair: document.getElementById('hero-pair')?.textContent?.trim() || '',
      reason: document.getElementById('delta-reason')?.textContent?.trim() || '',
      ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
      ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
      undoHidden: Boolean(document.getElementById('undo-btn')?.hidden),
      approvalNum: document.getElementById('ledger-approval-num')?.textContent?.trim() || '',
      approvalUnit: document.getElementById('ledger-approval-unit')?.textContent?.trim() || '',
      wrapNum: document.getElementById('ledger-wrap-num')?.textContent?.trim() || '',
      wrapUnit: document.getElementById('ledger-wrap-unit')?.textContent?.trim() || '',
      offchainQuote: document.getElementById('offchain-quote-line')?.textContent?.trim() || '',
      offchainExpiry: document.getElementById('offchain-expiry-text')?.textContent?.trim() || '',
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      scrollH: document.documentElement.scrollHeight,
      innerH: window.innerHeight,
    }))()`);
    if (snap.state === 'dual' || snap.state === 'single') return snap;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`App did not reach active dual/single state. Last snapshot: ${JSON.stringify(snap)}`);
}

async function saveShot(cdp, name, options = {}) {
  if (!QA_DIR) return;
  const res = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    ...(options.full ? { captureBeyondViewport: true } : {}),
  });
  writeFileSync(join(QA_DIR, name), Buffer.from(res.data, 'base64'));
}

async function main() {
  if (!existsSync(join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/index.html missing. Run `npm run build` first.');
  }
  const sourceMaps = findSourceMaps(DIST_DIR);
  if (sourceMaps.length > 0) {
    throw new Error(`Unexpected .map files in dist/: ${sourceMaps.join(', ')}`);
  }
  if (QA_DIR) {
    mkdirSync(QA_DIR, { recursive: true });
  }

  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'cutline-v2-chrome-'));
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  const chromeBin = findChrome();

  // Verify non-overlapping single CSP header per route (L01)
  for (const pathCheck of ['/', '/index.html', '/assets/network.worker.js', '/assets/arm.worker.js']) {
    const resp = await fetch(`http://127.0.0.1:${port}${pathCheck}`);
    if (resp.status !== 200) {
      throw new Error(`Static server failed for ${pathCheck}: HTTP ${resp.status}`);
    }
    const rawCsp = resp.headers.get('content-security-policy') || '';
    if (!rawCsp || rawCsp.includes(',')) {
      throw new Error(`Expected single non-merged CSP header for ${pathCheck}, got: ${rawCsp}`);
    }
    if ((pathCheck === '/' || pathCheck === '/index.html') && !rawCsp.includes("connect-src 'none'")) {
      throw new Error(`Expected connect-src 'none' on ${pathCheck}, got: ${rawCsp}`);
    }
    await resp.arrayBuffer();
  }

  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let cdp = null;
  try {
    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json/list`);
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;

    const consoleErrors = [];
    const pageErrors = [];
    const workerCspViolations = [];
    const cspInstrumentedWorkers = new Set();
    const mainThreadExternalRequests = [];
    const wasmResponses = [];
    let recordingSwitchRequests = false;
    const switchRequests = [];
    let recordingExampleFillRequests = false;
    const exampleFillRequests = [];

    const mainSessionId = undefined;

    cdp.on('Runtime.consoleAPICalled', (p) => {
      const joined = p.args.map((a) => a.value ?? a.description ?? '').join(' ');
      if (joined.startsWith('__CUTLINE_CSP_VIOLATION__')) {
        try {
          workerCspViolations.push(JSON.parse(joined.slice('__CUTLINE_CSP_VIOLATION__'.length)));
        } catch {
          workerCspViolations.push({ raw: joined });
        }
        return;
      }
      if (p.type === 'error') {
        consoleErrors.push(joined);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.text || 'Uncaught exception');
    });
    cdp.on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error') {
        consoleErrors.push(p.entry.text || 'Log error');
      }
    });
    cdp.on('Network.requestWillBeSent', (p, sid) => {
      const url = p.request.url;
      const isExternal = !url.startsWith(baseUrl) && !url.startsWith('data:');
      if (isExternal) {
        const initiatorUrl =
          p.initiator?.url ||
          p.initiator?.stack?.callFrames?.[0]?.url ||
          p.initiator?.stack?.parent?.callFrames?.[0]?.url ||
          '';
        const isPreflight = p.initiator?.type === 'preflight' || p.request.method === 'OPTIONS';
        const isWorkerOrigin =
          sid !== mainSessionId ||
          isPreflight ||
          initiatorUrl.includes('network.worker.js');
        if (!isWorkerOrigin) {
          mainThreadExternalRequests.push({ url, initiatorUrl, initiatorType: p.initiator?.type, type: p.type, sid });
        }
      }
      if (recordingSwitchRequests) {
        switchRequests.push({ url, method: p.request.method });
      }
      if (recordingExampleFillRequests) {
        exampleFillRequests.push({ url, method: p.request.method });
      }
    });
    cdp.on('Network.responseReceived', (p) => {
      if (p.response.url.endsWith('.wasm')) {
        wasmResponses.push({
          url: p.response.url,
          status: p.response.status,
          mimeType: p.response.mimeType,
        });
      }
    });
    cdp.on('Target.attachedToTarget', async (p) => {
      try {
        await cdp.send('Network.enable', {}, p.sessionId);
        await cdp.send('Runtime.enable', {}, p.sessionId);
        await cdp.send('Log.enable', {}, p.sessionId);
        const targetUrl = p.targetInfo?.url || '';
        if (p.targetInfo?.type === 'worker' || targetUrl.includes('worker.js')) {
          await cdp.send(
            'Runtime.evaluate',
            {
              expression: `(() => {
                self.addEventListener('securitypolicyviolation', (e) => {
                  console.warn('__CUTLINE_CSP_VIOLATION__' + JSON.stringify({
                    context: self.location ? self.location.pathname : 'worker',
                    violatedDirective: e.violatedDirective,
                    effectiveDirective: e.effectiveDirective,
                    blockedURI: e.blockedURI,
                    sourceFile: e.sourceFile,
                    lineNumber: e.lineNumber,
                    disposition: e.disposition,
                  }));
                });
              })()`,
            },
            p.sessionId,
          );
          if (targetUrl) {
            cspInstrumentedWorkers.add(targetUrl);
          }
        }
      } catch {
        // ignore short-lived workers
      } finally {
        try {
          await cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId);
        } catch {
          // ignore if worker exited
        }
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push({
            context: 'document',
            violatedDirective: e.violatedDirective,
            effectiveDirective: e.effectiveDirective,
            blockedURI: e.blockedURI,
            sourceFile: e.sourceFile,
            lineNumber: e.lineNumber,
            disposition: e.disposition,
          });
        });
        window.__switchLayoutShifts = [];
        window.__recordSwitchShifts = false;
        if (typeof PerformanceObserver === 'function') {
          try {
            const obs = new PerformanceObserver((list) => {
              if (!window.__recordSwitchShifts) return;
              for (const entry of list.getEntries()) {
                if (entry.value > 0) {
                  window.__switchLayoutShifts.push({
                    value: entry.value,
                    hadRecentInput: Boolean(entry.hadRecentInput),
                  });
                }
              }
            });
            obs.observe({ type: 'layout-shift', buffered: false });
          } catch {
            // ignore unsupported observer
          }
        }
      })()`,
    });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: baseUrl });

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error(`Eval error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      }
      return r.result?.value;
    };

    // 1. Initial 1440x900 live load (250 USDT -> SPYB, Fynd)
    await evalJs(`document.readyState === 'loading' ? new Promise(resolve => document.addEventListener('DOMContentLoaded', () => resolve(true), {once:true})) : true`);
    const initial = await waitForActiveState(evalJs, 25_000);
    await new Promise((r) => setTimeout(r, 220));
    if (!initial.undoHidden) {
      throw new Error('Stage 2.5 Carryover violation: Undo button must be hidden on initial load.');
    }
    if (initial.approvalNum !== initial.wrapNum || initial.approvalUnit !== 'SPYB' || initial.wrapUnit !== 'SPYB') {
      throw new Error(`Ledger approval/wrap mismatch on initial load: ${JSON.stringify(initial)}`);
    }
    if (initial.scrollW > initial.innerW) {
      throw new Error(`1440x900 horizontal overflow: scrollW=${initial.scrollW} > innerW=${initial.innerW}`);
    }
    if (initial.scrollH > 900) {
      throw new Error(`1440x900 collapsed view overflowed vertically: scrollH=${initial.scrollH} > 900`);
    }

    // Verify Ramp tokens, weight 400, tabular-nums, detached off-chain quote, 2-sentence Scope footer
    const craftCheck = await evalJs(`(() => {
      const qStyle = getComputedStyle(document.getElementById('hero-question'));
      const figStyle = getComputedStyle(document.getElementById('wrap-figure'));
      const ctaEl = document.getElementById('primary-cta');
      const ctaStyle = getComputedStyle(ctaEl);
      const ctaRect = ctaEl.getBoundingClientRect();
      const ledgerEl = document.getElementById('ledger-section');
      const offchainEl = document.querySelector('.offchain-meta-row');
      const scopePs = [...document.querySelectorAll('.scope-footer p')].map((p) => p.textContent?.trim() || '');
      const takeaway = document.getElementById('takeaway-line')?.textContent?.trim() || '';
      return {
        qWeight: qStyle.fontWeight,
        qSize: qStyle.fontSize,
        figWeight: figStyle.fontWeight,
        figSize: figStyle.fontSize,
        figTabular: figStyle.fontVariantNumeric,
        ctaBg: ctaStyle.backgroundColor,
        ctaHeight: Math.round(ctaRect.height),
        ctaRadius: ctaStyle.borderRadius,
        ctaShadow: ctaStyle.boxShadow,
        offchainInsideLedger: ledgerEl.contains(offchainEl),
        takeaway,
        scopeCount: scopePs.length,
        scope1: scopePs[0] || '',
        scope2: scopePs[1] || '',
      };
    })()`);

    if (craftCheck.qWeight !== '400' || craftCheck.figWeight !== '400') {
      throw new Error(`Global font-weight 400 violated: ${JSON.stringify(craftCheck)}`);
    }
    if (!craftCheck.figTabular.includes('tabular-nums')) {
      throw new Error(`tabular-nums missing on wrap figure: ${JSON.stringify(craftCheck)}`);
    }
    if (craftCheck.ctaBg !== 'rgb(228, 242, 34)' || craftCheck.ctaHeight !== 52 || craftCheck.ctaRadius !== '8px' || craftCheck.ctaShadow !== 'none') {
      throw new Error(`Ramp CTA token mismatch: ${JSON.stringify(craftCheck)}`);
    }
    if (craftCheck.offchainInsideLedger) {
      throw new Error('Stage 2.5 Carryover #2 violated: Off-chain quote row must stay strictly outside #ledger-section.');
    }
    if (!craftCheck.takeaway.includes('The amount is visible. The owner is not named in these calls.')) {
      throw new Error(`Missing required takeaway line: ${craftCheck.takeaway}`);
    }
    if (craftCheck.scopeCount !== 2) {
      throw new Error(`Expected 2-sentence Scope footer, got ${craftCheck.scopeCount}`);
    }
    if (initial.offchainQuote.includes('UTC') && !initial.offchainQuote.includes('USD ref ')) {
      throw new Error(`Expected "USD ref HH:MM:SS UTC" in off-chain quote line, got: ${initial.offchainQuote}`);
    }

    await saveShot(cdp, '01-desktop-1440-initial.png');

    // 2. Zero-network switch (Fynd -> Bebop) + <500ms latency + 0px x/y CLS + zero tick DOM rebuilds / aria-live spam (L03, L08, T60)
    let switchLatencyMs = null;
    let switchClsPx = null;
    let switchMaxShiftX = null;
    let switchMaxShiftY = null;
    let switchLayoutShiftScore = 0;
    let switchedSnap = null;
    if (initial.state === 'dual') {
      const readLayoutRects = `(() => {
        const pick = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        return {
          heroProvider: pick('#hero-provider'),
          heroPair: pick('#hero-pair'),
          wrapFigure: pick('#wrap-figure'),
          ctaRow: pick('.cta-row'),
          primaryCta: pick('#primary-cta'),
          ledgerSection: pick('#ledger-section'),
          approvalNum: pick('#ledger-approval-num'),
          approvalUnit: pick('#ledger-approval-unit'),
          wrapNum: pick('#ledger-wrap-num'),
          wrapUnit: pick('#ledger-wrap-unit'),
          sameLabel: pick('#ledger-same-label'),
        };
      })()`;
      const rectsBefore = await evalJs(readLayoutRects);
      await evalJs(`(() => { window.__switchLayoutShifts = []; window.__recordSwitchShifts = true; })()`);
      recordingSwitchRequests = true;
      const t0 = Date.now();
      await evalJs(`document.getElementById('primary-cta').click()`);
      switchedSnap = await waitForActiveState(evalJs, 3_000);
      switchLatencyMs = Date.now() - t0;
      recordingSwitchRequests = false;
      await new Promise((r) => setTimeout(r, 80));
      const rectsAfter = await evalJs(readLayoutRects);
      const shiftEntries = await evalJs(`(() => {
        window.__recordSwitchShifts = false;
        return window.__switchLayoutShifts || [];
      })()`);

      switchClsPx = Math.round(Math.abs(rectsAfter.ledgerSection.y - rectsBefore.ledgerSection.y));
      switchMaxShiftX = 0;
      switchMaxShiftY = 0;
      const shiftedKeys = [];
      for (const key of Object.keys(rectsBefore)) {
        const b = rectsBefore[key];
        const a = rectsAfter[key];
        if (!b || !a) continue;
        const dx = Math.abs(a.x - b.x);
        const dy = Math.abs(a.y - b.y);
        switchMaxShiftX = Math.max(switchMaxShiftX, dx);
        switchMaxShiftY = Math.max(switchMaxShiftY, dy);
        if (dx > 0.5 || dy > 0.5) {
          shiftedKeys.push({ key, dx: Number(dx.toFixed(2)), dy: Number(dy.toFixed(2)), before: b, after: a });
        }
      }
      switchLayoutShiftScore = shiftEntries.reduce((sum, e) => sum + (e.value || 0), 0);

      if (shiftedKeys.length > 0) {
        throw new Error(`Expected 0px x/y layout shift on route switch, got: ${JSON.stringify(shiftedKeys)}`);
      }
      if (switchLayoutShiftScore > 0) {
        throw new Error(`Expected 0 PerformanceObserver layout-shift on route switch, got ${switchLayoutShiftScore}: ${JSON.stringify(shiftEntries)}`);
      }

      if (switchRequests.length !== 0) {
        throw new Error(`Expected 0 outbound requests on route switch, got ${switchRequests.length}: ${JSON.stringify(switchRequests)}`);
      }
      if (switchLatencyMs > 500) {
        throw new Error(`Local route switch exceeded 500ms L08 budget: ${switchLatencyMs}ms`);
      }
      if (switchedSnap.provider === initial.provider) {
        throw new Error(`Provider did not switch: stayed ${switchedSnap.provider}`);
      }
      if (switchedSnap.undoHidden) {
        throw new Error('Undo button should become visible after route switch.');
      }
      if (switchedSnap.approvalNum !== switchedSnap.wrapNum) {
        throw new Error(`Switched approval/wrap mismatch: ${JSON.stringify(switchedSnap)}`);
      }

      await saveShot(cdp, '02-desktop-1440-switched.png');

      // Verify 1s ticks update countdown text WITHOUT rebuilding DOM nodes or spamming aria-live
      await evalJs(`(() => {
        window.__amountRowRef = document.getElementById('ledger-amount-row');
        window.__announcerBeforeTick = document.getElementById('live-announcer')?.textContent || '';
        window.__expiryBeforeTick = document.getElementById('offchain-expiry-text')?.textContent || '';
      })()`);
      await new Promise((r) => setTimeout(r, 2200));
      const tickCheck = await evalJs(`(() => ({
        sameNode: document.getElementById('ledger-amount-row') === window.__amountRowRef,
        announcerBefore: window.__announcerBeforeTick,
        announcerAfter: document.getElementById('live-announcer')?.textContent || '',
        expiryBefore: window.__expiryBeforeTick,
        expiryAfter: document.getElementById('offchain-expiry-text')?.textContent || '',
      }))()`);
      if (!tickCheck.sameNode) {
        throw new Error('Per-second tick rebuilt ledger DOM node!');
      }
      if (tickCheck.announcerBefore !== tickCheck.announcerAfter) {
        throw new Error(`1s expiry tick spammed aria-live announcer: "${tickCheck.announcerBefore}" -> "${tickCheck.announcerAfter}"`);
      }
      if (tickCheck.expiryBefore === tickCheck.expiryAfter) {
        throw new Error(`Live expiry countdown did not tick after 2.2s: stayed "${tickCheck.expiryAfter}"`);
      }
    }

    // 3. AAPLB single-provider counterexample + Undo restoration (L04)
    await evalJs(`(() => {
      const inp = document.querySelector('#asset-group input[value="AAPLB"]');
      inp.click();
    })()`);
    const aaplbSnap = await waitForActiveState(evalJs, 25_000);
    await new Promise((r) => setTimeout(r, 220));
    if (!aaplbSnap.pair.includes('AAPLB')) {
      throw new Error(`Expected AAPLB pair after switch, got: ${aaplbSnap.pair}`);
    }
    const aaplbUndoStyle = await evalJs(`(() => {
      const cta = document.getElementById('primary-cta');
      const undo = document.getElementById('undo-btn');
      const uStyle = getComputedStyle(undo);
      const uRect = undo.getBoundingClientRect();
      return {
        ctaHidden: Boolean(cta?.hidden),
        undoHidden: Boolean(undo?.hidden),
        undoText: undo?.textContent?.trim() || '',
        undoVariant: undo?.dataset?.variant || '',
        undoBg: uStyle.backgroundColor,
        undoBorderStyle: uStyle.borderTopStyle,
        undoHeight: Math.round(uRect.height),
      };
    })()`);
    if (
      !aaplbUndoStyle.ctaHidden ||
      aaplbUndoStyle.undoHidden ||
      aaplbUndoStyle.undoVariant !== 'secondary' ||
      aaplbUndoStyle.undoBg !== 'rgb(244, 242, 240)' ||
      aaplbUndoStyle.undoBorderStyle !== 'solid' ||
      aaplbUndoStyle.undoHeight < 44 ||
      !aaplbUndoStyle.undoText.includes('Undo asset change')
    ) {
      throw new Error(`Single-provider AAPLB Undo must use neutral #f4f2f0 secondary style with lime CTA hidden: ${JSON.stringify(aaplbUndoStyle)}`);
    }
    await saveShot(cdp, '03-desktop-1440-aaplb.png');

    // Undo back to previous SPYB + Bebop (or SPYB + Fynd)
    await evalJs(`(() => {
      const cta = document.getElementById('primary-cta');
      if (cta.dataset.action === 'undo') {
        cta.click();
      } else {
        document.getElementById('undo-btn').click();
      }
    })()`);
    const restoredSnap = await waitForActiveState(evalJs, 25_000);
    if (!restoredSnap.pair.includes('SPYB')) {
      throw new Error(`Undo failed to restore SPYB pair: ${JSON.stringify(restoredSnap)}`);
    }

    // 4. Proof Inspector keyboard navigation, Tab 1 copy check, Tab 2 Use example (0 req) + Check receipt (T60, L06)
    await evalJs(`document.getElementById('inspector-toggle').click()`);
    await new Promise((r) => setTimeout(r, 150));

    const tab1Check = await evalJs(`(() => {
      const panel = document.getElementById('inspector-panel');
      const bundle = document.getElementById('panel-bundle');
      const text = bundle?.textContent || '';
      const chips = [...bundle.querySelectorAll('.hex-chip')];
      const minChipH = chips.length ? Math.min(...chips.map((c) => Math.round(c.getBoundingClientRect().height))) : 0;
      const h2Count = bundle.querySelectorAll('h2').length;
      const inlineStyled = bundle.querySelectorAll('[style]').length;
      const segBtns = [...bundle.querySelectorAll('.inspector-seg-btn')];
      const headerExpiry = document.getElementById('offchain-expiry-text')?.textContent?.trim() || '';
      const activeMatch = text.match(/Active \\((\\d+)s remaining\\)/);
      const inspectorRemSec = activeMatch ? Number(activeMatch[1]) : null;
      const permit2Match = headerExpiry.match(/Permit2 (\\d+)s/);
      let headerRemSec = null;
      if (permit2Match) {
        headerRemSec = Number(permit2Match[1]);
      } else {
        const secNums = [...headerExpiry.matchAll(/(\\d+)s/g)].map((m) => Number(m[1]));
        headerRemSec = secNums.length ? Math.min(...secNums) : null;
      }
      return {
        open: !panel.hidden,
        expanded: document.getElementById('inspector-toggle')?.getAttribute('aria-expanded'),
        undoHidden: Boolean(document.getElementById('undo-btn')?.hidden),
        hasWasm: text.includes('Local WASM'),
        hasCu1: text.includes('CU1'),
        hasCu2: text.includes('CU2'),
        hasCu3: text.includes('CU3'),
        hasPermit2: text.includes('Permit2'),
        hasMinBuyNote: text.includes(
          'ARM binds static wrap to minBuyAmount; any fill above minBuyAmount depends on opaque router settlement (not verified).',
        ),
        hasCopyBtn: Boolean(document.getElementById('copy-summary-btn')),
        hasRawTxLeak: text.includes('quoteId') || text.includes('txData'),
        minChipH,
        h2Count,
        inlineStyled,
        segBtnCount: segBtns.length,
        hasDateStamp: /\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC/.test(text),
        headerExpiry,
        headerRemSec,
        inspectorRemSec,
      };
    })()`);
    if (
      !tab1Check.open ||
      tab1Check.expanded !== 'true' ||
      tab1Check.undoHidden ||
      !tab1Check.hasWasm ||
      !tab1Check.hasCu1 ||
      !tab1Check.hasCu2 ||
      !tab1Check.hasCu3 ||
      !tab1Check.hasPermit2 ||
      !tab1Check.hasMinBuyNote ||
      !tab1Check.hasCopyBtn ||
      tab1Check.hasRawTxLeak ||
      tab1Check.minChipH < 44 ||
      tab1Check.h2Count < 3 ||
      tab1Check.inlineStyled > 0 ||
      !tab1Check.hasDateStamp ||
      tab1Check.headerRemSec === null ||
      tab1Check.headerRemSec !== tab1Check.inspectorRemSec
    ) {
      throw new Error(`Proof Inspector Tab 1 check failed: ${JSON.stringify(tab1Check)}`);
    }

    await saveShot(cdp, '04-desktop-1440-inspector-bundle.png', { full: true });

    // Verify inline Fynd calls / Bebop calls toggle switches inspected calls without changing hero
    if (tab1Check.segBtnCount === 2) {
      const toggleTest = await evalJs(`(() => {
        const heroBefore = document.getElementById('hero-provider')?.textContent?.trim() || '';
        const fyndBtn = document.querySelector('.inspector-seg-btn[data-inspect-provider="fynd"]');
        const bebopBtn = document.querySelector('.inspector-seg-btn[data-inspect-provider="bebop"]');
        fyndBtn.click();
        const headingAfterFynd = document.querySelector('#inspector-bundle-stages h2')?.textContent?.trim() || '';
        bebopBtn.click();
        const headingAfterBebop = document.querySelector('#inspector-bundle-stages h2')?.textContent?.trim() || '';
        const heroAfter = document.getElementById('hero-provider')?.textContent?.trim() || '';
        return { heroBefore, heroAfter, headingAfterFynd, headingAfterBebop };
      })()`);
      if (
        toggleTest.heroBefore !== toggleTest.heroAfter ||
        !toggleTest.headingAfterFynd.includes('Fynd') ||
        !toggleTest.headingAfterBebop.includes('Bebop')
      ) {
        throw new Error(`Inline Group 3 calls toggle failed: ${JSON.stringify(toggleTest)}`);
      }
    }

    // Keyboard ArrowRight from Tab 1 -> Tab 2
    await evalJs(`document.getElementById('tab-bundle').focus()`);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'ArrowRight',
      code: 'ArrowRight',
      windowsVirtualKeyCode: 39,
      nativeVirtualKeyCode: 39,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'ArrowRight',
      code: 'ArrowRight',
      windowsVirtualKeyCode: 39,
      nativeVirtualKeyCode: 39,
    });
    await new Promise((r) => setTimeout(r, 120));

    const tab2Focus = await evalJs(`(() => {
      const panelText = document.getElementById('panel-receipt')?.textContent || '';
      return {
        activeId: document.activeElement?.id || '',
        tab2Selected: document.getElementById('tab-receipt')?.getAttribute('aria-selected'),
        panel1Hidden: Boolean(document.getElementById('panel-bundle')?.hidden),
        panel2Hidden: Boolean(document.getElementById('panel-receipt')?.hidden),
        hasPaState: panelText.includes('ProtocolAdapter'),
        hasProxyLabels: /PA \\d+ B \\(proxy\\), ERC20Forwarder \\d+ B \\(proxy\\)/.test(panelText),
      };
    })()`);
    if (
      tab2Focus.activeId !== 'tab-receipt' ||
      tab2Focus.tab2Selected !== 'true' ||
      !tab2Focus.panel1Hidden ||
      tab2Focus.panel2Hidden ||
      !tab2Focus.hasPaState ||
      !tab2Focus.hasProxyLabels
    ) {
      throw new Error(`Keyboard ArrowRight tab navigation / Tab 2 proxy check failed: ${JSON.stringify(tab2Focus)}`);
    }

    // Use example fills input ONLY with 0 outbound requests (T54)
    recordingExampleFillRequests = true;
    await evalJs(`document.getElementById('receipt-use-example').click()`);
    await new Promise((r) => setTimeout(r, 300));
    recordingExampleFillRequests = false;
    if (exampleFillRequests.length !== 0) {
      throw new Error(`Use example fired unexpected network requests: ${JSON.stringify(exampleFillRequests)}`);
    }

    const filledHash = await evalJs(`document.getElementById('receipt-hash-input')?.value || ''`);
    if (filledHash.toLowerCase() !== PINS.exampleReceiptTxHash.toLowerCase()) {
      throw new Error(`Use example did not populate pinned hash: got ${filledHash}`);
    }

    // Click Check receipt and wait for completion (L06)
    await evalJs(`document.getElementById('receipt-check-btn').click()`);
    const receiptDeadline = Date.now() + 20_000;
    let receiptCheck = null;
    while (Date.now() < receiptDeadline) {
      receiptCheck = await evalJs(`(() => {
        const region = document.getElementById('receipt-result-region');
        const btn = document.getElementById('receipt-check-btn');
        return {
          hidden: Boolean(region?.hidden),
          checking: btn?.textContent?.includes('Checking'),
          text: region?.textContent?.trim() || '',
        };
      })()`);
      if (!receiptCheck.hidden && !receiptCheck.checking && receiptCheck.text.length > 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!receiptCheck || receiptCheck.hidden || receiptCheck.checking) {
      throw new Error(`Receipt lookup did not settle: ${JSON.stringify(receiptCheck)}`);
    }
    if (!receiptCheck.text.includes('Galileo matched 1/1')) {
      throw new Error(`Expected Galileo matched 1/1 on pinned example receipt, got: ${receiptCheck.text}`);
    }
    if (!receiptCheck.text.includes('0xf0d4') || !receiptCheck.text.includes('0x9343')) {
      throw new Error(`Expected separate nullifier 0xf0d4 and commitment 0x9343 rows: ${receiptCheck.text}`);
    }
    if (!/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/.test(receiptCheck.text)) {
      throw new Error(`Expected full YYYY-MM-DD HH:MM:SS UTC date in Tab 2 receipt: ${receiptCheck.text}`);
    }
    if (receiptCheck.text.includes('Lookup result')) {
      throw new Error(`Redundant Lookup result row should be pruned from Tab 2: ${receiptCheck.text}`);
    }

    await saveShot(cdp, '05-desktop-1440-inspector-receipt.png', { full: true });

    // Editing #receipt-hash-input to another valid 66-char hash immediately clears the stale receipt verdict (P2-1)
    const afterReceiptEdit = await evalJs(`(() => {
      const input = document.getElementById('receipt-hash-input');
      input.value = '0x' + '1'.repeat(64);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const region = document.getElementById('receipt-result-region');
      return {
        hidden: Boolean(region?.hidden),
        text: region?.textContent?.trim() || '',
      };
    })()`);
    if (!afterReceiptEdit.hidden || afterReceiptEdit.text !== '') {
      throw new Error(`Editing #receipt-hash-input must immediately clear stale receipt verdict: ${JSON.stringify(afterReceiptEdit)}`);
    }

    // Escape closes Proof Inspector and returns focus to #inspector-toggle
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await new Promise((r) => setTimeout(r, 120));

    const afterEscape = await evalJs(`(() => ({
      panelHidden: Boolean(document.getElementById('inspector-panel')?.hidden),
      expanded: document.getElementById('inspector-toggle')?.getAttribute('aria-expanded'),
      activeId: document.activeElement?.id || '',
    }))()`);
    if (!afterEscape.panelHidden || afterEscape.expanded !== 'false' || afterEscape.activeId !== 'inspector-toggle') {
      throw new Error(`Escape failed to close Proof Inspector & restore focus: ${JSON.stringify(afterEscape)}`);
    }

    // Clear keyboard focus ring before resting-state responsive captures
    await evalJs(`document.getElementById('inspector-toggle')?.blur()`);
    await new Promise((r) => setTimeout(r, 80));

    // 5. Responsive viewports: 1366x768, 390x844, 360x800, 200% zoom (720x450 dpr=2) (T60)
    const viewportChecks = [];
    const viewports = [
      { width: 1366, height: 768, dpr: 1, mobile: false, shot: '06-desktop-1366.png', full: false, expectVertical: false },
      { width: 390, height: 844, dpr: 1, mobile: true, shot: '07-mobile-390.png', full: true, expectVertical: false },
      { width: 360, height: 800, dpr: 1, mobile: true, shot: '08-mobile-360.png', full: true, expectVertical: false },
      { width: 720, height: 450, dpr: 2, mobile: false, shot: '09-zoom-200.png', full: true, expectVertical: true },
    ];

    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.dpr,
        mobile: vp.mobile,
      });
      await new Promise((r) => setTimeout(r, 160));

      const metrics = await evalJs(`(() => {
        const targets = [
          ...document.querySelectorAll('.radio-opt, .input-strip button, #custom-usdt'),
          document.getElementById('primary-cta'),
          document.getElementById('inspector-toggle'),
        ].filter(Boolean);
        let minTargetW = Infinity;
        let minTargetH = Infinity;
        for (const t of targets) {
          const r = t.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            minTargetW = Math.min(minTargetW, r.width);
            minTargetH = Math.min(minTargetH, r.height);
          }
        }
        const headEl = document.querySelector('.ledger-head-row');
        const headDisplay = getComputedStyle(headEl).display;
        const headText = headEl?.textContent || '';
        const headVisible = headDisplay !== 'none' && headEl.getBoundingClientRect().height > 0;
        const row1Pub = document.querySelectorAll('.ledger-pair-row')[0].querySelector('.ledger-cell-public').getBoundingClientRect();
        const row1Sh = document.querySelectorAll('.ledger-pair-row')[0].querySelector('.ledger-cell-shielded').getBoundingClientRect();
        const appNumRect = document.getElementById('ledger-approval-num').getBoundingClientRect();
        const wrapNumRect = document.getElementById('ledger-wrap-num').getBoundingClientRect();
        const scopeFooterRect = document.querySelector('.scope-footer').getBoundingClientRect();
        const scopePs = document.querySelectorAll('.scope-footer p').length;
        return {
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          scrollH: document.documentElement.scrollHeight,
          scopeBottomPx: Math.round(scopeFooterRect.bottom),
          minTargetW: Math.round(minTargetW),
          minTargetH: Math.round(minTargetH),
          headDisplay,
          headVisible,
          hasContractNames: headText.includes('GenericCallForwarder') && headText.includes('ProtocolAdapter'),
          stackedVertically: row1Pub.bottom <= row1Sh.top + 4,
          amountTopDeltaPx: Math.round(Math.abs(appNumRect.top - wrapNumRect.top)),
          scopePs,
        };
      })()`);

      viewportChecks.push({ viewport: `${vp.width}x${vp.height}@${vp.dpr}x`, ...metrics });

      if (metrics.overflowPx > 0) {
        throw new Error(`Horizontal overflow ${metrics.overflowPx}px at ${vp.width}x${vp.height}@${vp.dpr}x`);
      }
      if (metrics.minTargetH < 44 || metrics.minTargetW < 44) {
        throw new Error(`Touch target <44px at ${vp.width}x${vp.height}: min=${metrics.minTargetW}x${metrics.minTargetH}`);
      }
      if (vp.width === 1366 && vp.height === 768 && metrics.scrollH > 768) {
        throw new Error(`1366x768 Scope footer overflowed fold: scrollH=${metrics.scrollH} > 768`);
      }
      if (vp.expectVertical && (!metrics.stackedVertically || !metrics.headVisible || !metrics.hasContractNames)) {
        throw new Error(`200% zoom must stack rows vertically while keeping GenericCallForwarder/ProtocolAdapter visible: ${JSON.stringify(metrics)}`);
      }
      if (!vp.expectVertical && !metrics.headVisible) {
        throw new Error(`Unexpected hidden ledger header at ${vp.width}x${vp.height}`);
      }
      if (!vp.expectVertical && metrics.amountTopDeltaPx > 2) {
        throw new Error(`Approval and Wrap amount baselines misaligned by ${metrics.amountTopDeltaPx}px at ${vp.width}x${vp.height}`);
      }
      if (metrics.scopePs !== 2) {
        throw new Error(`Missing 2-sentence Scope footer at ${vp.width}x${vp.height}`);
      }

      await saveShot(cdp, vp.shot, { full: vp.full });
    }

    // 5b. Expanded mobile 390x844 Proof Inspector Tab 1 QA capture (0px overflow, >=44px targets)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await evalJs(`(() => {
      const toggle = document.getElementById('inspector-toggle');
      if (toggle.getAttribute('aria-expanded') !== 'true') {
        toggle.click();
      }
      document.getElementById('tab-bundle').click();
      document.activeElement?.blur();
    })()`);
    await new Promise((r) => setTimeout(r, 180));

    const mobileInspectorCheck = await evalJs(`(() => {
      const panel = document.getElementById('inspector-panel');
      const bundle = document.getElementById('panel-bundle');
      const targets = [
        ...bundle.querySelectorAll('.hex-chip, .inspector-seg-btn, #copy-summary-btn'),
        document.getElementById('inspector-toggle'),
        document.getElementById('tab-bundle'),
        document.getElementById('tab-receipt'),
      ].filter(Boolean);
      let minW = Infinity;
      let minH = Infinity;
      for (const t of targets) {
        const r = t.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          minW = Math.min(minW, r.width);
          minH = Math.min(minH, r.height);
        }
      }
      const tableWrap = bundle.querySelector('.inspector-table-wrap');
      const tableOverflowPx = tableWrap ? Math.max(0, tableWrap.scrollWidth - tableWrap.clientWidth) : 0;
      const text = bundle?.textContent || '';
      return {
        open: !panel.hidden,
        bundleVisible: !bundle.hidden,
        overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        tableOverflowPx,
        scrollH: document.documentElement.scrollHeight,
        minTargetW: Math.round(minW),
        minTargetH: Math.round(minH),
        hasMinBuyNote: text.includes('ARM binds static wrap to minBuyAmount'),
      };
    })()`);
    viewportChecks.push({ viewport: '390x844@1x-inspector-tab1', ...mobileInspectorCheck });

    if (
      !mobileInspectorCheck.open ||
      !mobileInspectorCheck.bundleVisible ||
      mobileInspectorCheck.overflowPx > 0 ||
      mobileInspectorCheck.tableOverflowPx > 0 ||
      mobileInspectorCheck.minTargetH < 44 ||
      mobileInspectorCheck.minTargetW < 44 ||
      !mobileInspectorCheck.hasMinBuyNote
    ) {
      throw new Error(`Expanded mobile 390x844 Tab 1 check failed: ${JSON.stringify(mobileInspectorCheck)}`);
    }

    await saveShot(cdp, '10-mobile-390-inspector.png', { full: true });

    // Close Proof Inspector cleanly before reduced-motion & lifecycle checks
    await evalJs(`(() => {
      const toggle = document.getElementById('inspector-toggle');
      if (toggle.getAttribute('aria-expanded') === 'true') {
        toggle.click();
      }
      toggle.blur();
    })()`);
    await new Promise((r) => setTimeout(r, 120));

    // 6. Reduced motion verification (T60)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await new Promise((r) => setTimeout(r, 120));

    const reducedMotionCheck = await evalJs(`(() => {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const cta = document.getElementById('primary-cta');
      if (cta.dataset.action === 'switch' && !cta.disabled) {
        cta.click();
      }
      const ctaDur = getComputedStyle(cta).transitionDuration;
      const traceActive = document.getElementById('ledger-amount-row').classList.contains('trace-active');
      return { mq, ctaDur, traceActive };
    })()`);
    if (!reducedMotionCheck.mq || reducedMotionCheck.ctaDur !== '0s' || reducedMotionCheck.traceActive) {
      throw new Error(`prefers-reduced-motion check failed: ${JSON.stringify(reducedMotionCheck)}`);
    }
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    // Verify a real custom build, on-demand size reads and catalog selection before lifecycle reset.
    await evalJs(`(() => {
      document.querySelector('#custom-usdt').value = '42.125';
      document.querySelector('#custom-form').requestSubmit();
    })()`);
    const custom = await waitForActiveState(evalJs);
    if (custom.pair !== '42.125 USDT to SPYB' || custom.wrapNum !== custom.approvalNum) {
      throw new Error('Custom preview did not build the selected pair');
    }
    const sizes = await evalJs(`(async () => {
      document.querySelector('#compare-sizes').click();
      const end = Date.now() + 12000;
      while (document.querySelector('#refresh-sizes').disabled && Date.now() < end)
        await new Promise(r => setTimeout(r, 100));
      const rows = [...document.querySelectorAll('#size-rows tr')].map(tr => [...tr.cells].map(td => td.textContent));
      return rows;
    })()`);
    if (sizes.map(r => r[0]).join() !== '10,42.125,50,250' || !sizes.some(r => r[3].includes(' bp '))) {
      const reason = await evalJs("document.querySelector('#size-status').textContent");
      throw new Error('Live size comparison missing: ' + JSON.stringify({ sizes, reason, consoleErrors, pageErrors, workerCspViolations }));
    }
    for (const width of [1440, 1366, 390, 360]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {width, height: 800, deviceScaleFactor: 1, mobile: width < 500});
      await evalJs(`(() => {
        const sheet = document.querySelector('#ladder');
        if (sheet.scrollWidth > sheet.clientWidth || document.documentElement.scrollWidth > innerWidth)
          throw new Error('Comparison overflow at ' + innerWidth);
        for (const button of sheet.querySelectorAll('td button')) {
          const range = document.createRange();
          range.selectNodeContents(button);
          if (range.getClientRects().length !== 1 || button.scrollWidth > button.clientWidth)
            throw new Error('Floor wraps or clips at ' + innerWidth);
        }
      })()`);
    }
    await evalJs(`document.querySelector('#size-rows [aria-current] button[title^="Preview 42.125 · Bebop"]').click()`);
    const picked = await waitForActiveState(evalJs);
    const tableDelta = await evalJs("document.querySelector('#hero-notice').textContent");
    if (picked.pair !== custom.pair || picked.provider !== 'Bebop' || picked.wrapNum !== picked.approvalNum ||
        !tableDelta.includes('table')) throw new Error('Table selection lost: ' + JSON.stringify({ picked, tableDelta }));
    const catalogCount = await evalJs(`(() => {
      document.querySelector('#all-assets').click();
      const count = document.querySelectorAll('#asset-list button').length;
      const dual = document.querySelector('#dual-provider');
      dual.click();
      const matches = [...document.querySelectorAll('#asset-list button')];
      if (!matches.length || matches.length >= count || matches.some(b => !b.lastChild.textContent.includes(' + ')))
        throw new Error('Dual-provider filter did not narrow catalog coverage');
      dual.click();
      const picker = document.querySelector('#catalog');
      if (picker.scrollWidth > picker.clientWidth || document.documentElement.scrollWidth > innerWidth)
        throw new Error('Mobile catalog overflow');
      const filter = document.querySelector('#asset-filter');
      filter.value = 'usdc';
      filter.dispatchEvent(new Event('input'));
      document.querySelector('#asset-list button')?.click();
      return count;
    })()`);
    const catalogPreview = await waitForActiveState(evalJs);
    if (catalogCount <= 4 || catalogPreview.pair !== '42.125 USDT to USDC') throw new Error('Catalog preview missing');
    await evalJs("document.querySelector('#undo-btn').click()");
    if ((await waitForActiveState(evalJs)).pair !== custom.pair) throw new Error('Catalog Undo lost custom amount');
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});

    // 7. Lifecycle: pagehide wipe -> pageshow(persisted=true) recovery -> expiry watchdog -> offline/online (L07)
    const afterPagehide = await evalJs(`(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      return {
        panelHidden: Boolean(document.getElementById('inspector-panel')?.hidden),
        receiptInputVal: document.getElementById('receipt-hash-input')?.value || '',
        announcer: document.getElementById('live-announcer')?.textContent || '',
        state: document.getElementById('wrap-figure')?.dataset?.state || '',
      };
    })()`);
    if (
      !afterPagehide.panelHidden ||
      afterPagehide.receiptInputVal !== '' ||
      afterPagehide.announcer !== '' ||
      afterPagehide.state === 'dual' ||
      afterPagehide.state === 'single'
    ) {
      throw new Error(`BFCache pagehide did not wipe DOM/inspector cleanly: ${JSON.stringify(afterPagehide)}`);
    }

    await evalJs(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
    await waitForActiveState(evalJs, 25_000);

    // Advance Date.now into <=5s refresh_required window, then past expiry
    await evalJs(`(() => {
      window.__origDateNow = Date.now;
      Date.now = () => window.__origDateNow() + 56500;
    })()`);
    await new Promise((r) => setTimeout(r, 1300));
    const refreshReqCheck = await evalJs(`(() => ({
      figure: document.getElementById('wrap-figure')?.textContent?.trim() || '',
      expiry: document.getElementById('offchain-expiry-text')?.textContent?.trim() || '',
      ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
    }))()`);
    if (refreshReqCheck.figure !== 'Refresh required' || !refreshReqCheck.expiry.includes('Expires in')) {
      throw new Error(`Watchdog did not enter refresh_required cleanly: ${JSON.stringify(refreshReqCheck)}`);
    }

    await evalJs(`(() => { Date.now = () => window.__origDateNow() + 65000; })()`);
    await new Promise((r) => setTimeout(r, 1300));
    const expiredCheck = await evalJs(`(() => {
      if (document.getElementById('inspector-panel')?.hidden) {
        document.getElementById('inspector-toggle')?.click();
      }
      const stages = document.getElementById('inspector-bundle-stages');
      return {
        figure: document.getElementById('wrap-figure')?.textContent?.trim() || '',
        lastObservedHidden: Boolean(document.getElementById('last-observed-line')?.hidden),
        lastObservedText: document.getElementById('last-observed-line')?.textContent?.trim() || '',
        group3Visible: Boolean(stages && stages.textContent?.includes('Last observed') && stages.textContent?.includes('CU2')),
      };
    })()`);
    if (
      (!expiredCheck.figure.includes('expired') && !expiredCheck.figure.includes('stale')) ||
      expiredCheck.lastObservedHidden ||
      !expiredCheck.group3Visible
    ) {
      throw new Error(`Watchdog did not enter expired/stale with Last observed & Tab 1 Group 3 preserved: ${JSON.stringify(expiredCheck)}`);
    }

    await evalJs(`(() => { Date.now = window.__origDateNow; })()`);

    // Offline -> Online (must NOT auto-resurrect past comparison)
    const offlineCheck = await evalJs(`(() => {
      window.dispatchEvent(new Event('offline'));
      const off = {
        figure: document.getElementById('wrap-figure')?.textContent?.trim() || '',
        ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
      };
      window.dispatchEvent(new Event('online'));
      const on = {
        figure: document.getElementById('wrap-figure')?.textContent?.trim() || '',
        ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
        ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
      };
      return { off, on };
    })()`);
    if (
      offlineCheck.off.figure !== 'Offline' ||
      !offlineCheck.off.ctaDisabled ||
      offlineCheck.on.figure !== 'Refresh required' ||
      offlineCheck.on.ctaText !== 'Refresh quotes' ||
      offlineCheck.on.ctaDisabled
    ) {
      throw new Error(`Offline/online lifecycle check failed: ${JSON.stringify(offlineCheck)}`);
    }

    // Final invariant checks (L01, 0 errors, 0 CSP violations across document & both workers)
    const documentCspViolations = await evalJs(`window.__cspViolations || []`);
    const instrumentedList = [...cspInstrumentedWorkers];
    const sawNetworkWorkerCsp = instrumentedList.some((u) => u.includes('network.worker.js'));
    const sawArmWorkerCsp = instrumentedList.some((u) => u.includes('arm.worker.js'));
    if (!sawNetworkWorkerCsp || !sawArmWorkerCsp) {
      throw new Error(`CSP listener did not instrument both workers: ${JSON.stringify(instrumentedList)}`);
    }
    if (documentCspViolations.length > 0 || workerCspViolations.length > 0) {
      throw new Error(
        `CSP securitypolicyviolation detected: document=${JSON.stringify(documentCspViolations)} workers=${JSON.stringify(workerCspViolations)}`,
      );
    }

    const validWasm = wasmResponses.filter((w) => w.status === 200 && w.mimeType === 'application/wasm');
    if (validWasm.length === 0) {
      throw new Error(`No HTTP 200 application/wasm response observed: ${JSON.stringify(wasmResponses)}`);
    }
    if (mainThreadExternalRequests.length > 0) {
      throw new Error(`Main thread attempted external requests despite connect-src 'none': ${JSON.stringify(mainThreadExternalRequests)}`);
    }
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Browser errors detected: console=${JSON.stringify(consoleErrors)} page=${JSON.stringify(pageErrors)}`);
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          catalogCount, customPair: custom.pair, catalogPair: catalogPreview.pair, sizeRows: sizes.length,
          tableProvider: picked.provider, tableDelta,
          initialState: initial.state,
          initialProvider: initial.provider,
          initialWrap: initial.wrapFigure,
          switchedProvider: switchedSnap?.provider ?? null,
          switchedWrap: switchedSnap?.wrapFigure ?? null,
          switchLatencyMs,
          switchClsPx,
          switchMaxShiftX: switchMaxShiftX !== null ? Number(switchMaxShiftX.toFixed(2)) : null,
          switchMaxShiftY: switchMaxShiftY !== null ? Number(switchMaxShiftY.toFixed(2)) : null,
          switchLayoutShiftScore,
          aaplbState: aaplbSnap.state,
          receiptStatus: 'Galileo matched 1/1',
          wasmResponses: validWasm.length,
          mainThreadExternalRequests: 0,
          cspViolations: { document: 0, workers: 0, instrumentedWorkers: instrumentedList.length },
          viewports: viewportChecks,
          consoleErrors: 0,
          pageErrors: 0,
          qaDir: QA_DIR,
        },
        null,
        2,
      ),
    );
  } finally {
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // ignore
      }
    }
    chrome.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 400));
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // retry once on Windows file lock release
      await new Promise((r) => setTimeout(r, 500));
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore if Chrome exited slowly
      }
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
