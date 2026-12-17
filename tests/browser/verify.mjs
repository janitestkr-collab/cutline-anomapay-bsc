/**
 * Headless Chrome E2E verification for Cutline (zero external browser packages; uses Node 24 WebSocket + CDP).
 * Verifies:
 * - Production dist/ served with APPENDED public/_headers CSP (like Cloudflare Pages/Workers Assets) & application/wasm MIME
 * - Worker auto-attach paused until Network/Runtime/Log enabled (deterministic first-run WASM capture)
 * - Real live quote + real browser ARM WASM build (same-origin 200 application/wasm)
 * - 0 network requests while dragging, focusing, typing, pressing Escape, testing Exact match, and clicking Reset
 * - Strict DOM/slider/verdict sync under focus + paste + Escape (P0-1)
 * - Trace disclosure assertions including Exact atomic match & No order sent (P1-9)
 * - 1440x900 zero vertical scrollbar + 0px horizontal overflow across 1440x900, 1366x768, 390x844, 360x800
 * - Mobile >=44x44 CSS px handle hit target on 390x844 and 360x800 (P2-1)
 * - Lifecycle: pagehide wipe -> pageshow(persisted=true) recovery -> post-restore expiry watchdog -> offline/online (P0-2)
 * - 0 console errors & 0 uncaught page errors
 */

import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';
import { encodeFunctionData } from 'viem';
import { handleReadonlyRelayRequest } from '../../edge/readonly.ts';
import { BEBOP_ROUTER_SWAP_ABI } from '../../src/read/abi.ts';
import { PINS } from '../../src/read/registry.ts';
import {
  Q1_BEBOP_AMOUNT,
  Q2_BEBOP_AMOUNT,
  makeSyntheticBscPinnedBatch,
  makeSyntheticBscPostHeaderBatch,
  makeSyntheticConfigAll,
  makeSyntheticHistoricalFixtures,
  makeSyntheticQuoteResponse,
} from '../fixtures/synthetic.ts';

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

function startStaticServer(distDir = DIST_DIR, options = {}) {
  const headerRules = parseHeadersFile(join(distDir, '_headers'));
  return new Promise((resolveServer) => {
    const server = http.createServer(async (req, res) => {
      try {
        const urlPath = (req.url || '/').split('?')[0];
        if (urlPath === '/__bfcache-blank.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><head><title>blank</title></head><body>blank</body></html>');
          return;
        }
        if (options.relayHandler && urlPath.startsWith('/read/')) {
          const addr = server.address();
          const reqUrl = `http://127.0.0.1:${addr.port}${req.url || urlPath}`;
          const webReq = new Request(reqUrl, {
            method: req.method || 'GET',
            headers: Object.entries(req.headers).flatMap(([k, v]) =>
              Array.isArray(v) ? v.map((val) => [k, val]) : v !== undefined ? [[k, v]] : [],
            ),
          });
          const webResp = await options.relayHandler(webReq);
          const hdrs = {};
          webResp.headers.forEach((v, k) => {
            hdrs[k] = v;
          });
          res.writeHead(webResp.status, hdrs);
          res.end(Buffer.from(await webResp.arrayBuffer()));
          return;
        }

        const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
        const fullPath = resolve(distDir, rel);
        if (!fullPath.startsWith(distDir) || !existsSync(fullPath)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        // Append duplicate headers across matching rules exactly like Cloudflare Pages / Workers Assets (P1-6)
        const collected = new Map();
        for (const rule of headerRules) {
          if (matchPattern(rule.pattern, urlPath)) {
            for (const [k, v] of rule.headers) {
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

async function waitForJson(url, timeoutMs = 15000) {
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

async function waitForComparable(evalJs, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    state = await evalJs(`(() => ({
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      state: document.getElementById('verdict-heading')?.dataset?.state || '',
      delta: document.getElementById('delta-line')?.textContent?.trim() || '',
      meta: document.getElementById('meta-line')?.textContent?.trim() || '',
      wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
      targetVal: document.getElementById('cutline-target-input')?.value || '',
      sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
      scrollW: document.documentElement?.scrollWidth || 0,
      innerW: window.innerWidth,
      scrollH: document.documentElement?.scrollHeight || 0,
      innerH: window.innerHeight
    }))()`);
    if (state.state === 'comparable') return state;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`App did not reach comparable state. Last state: ${JSON.stringify(state)}`);
}

async function main() {
  if (!existsSync(join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/index.html missing. Run `npm run build` first.');
  }
  if (QA_DIR) {
    mkdirSync(QA_DIR, { recursive: true });
  }

  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'cutline-chrome-'));
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  const chromeBin = findChrome();

  // Verify non-overlapping single CSP header per route directly against the appending static server (P1-6)
  for (const pathCheck of ['/', '/index.html', '/assets/network.worker.js', '/assets/arm.worker.js']) {
    const resp = await fetch(`http://127.0.0.1:${port}${pathCheck}`);
    if (resp.status !== 200) {
      throw new Error(`Static server failed for ${pathCheck}: HTTP ${resp.status}`);
    }
    const rawCsp = resp.headers.get('content-security-policy') || '';
    if (!rawCsp || rawCsp.includes(',')) {
      throw new Error(`Expected single non-merged CSP header for ${pathCheck}, got: ${rawCsp}`);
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
    const allRequests = [];
    const wasmResponses = [];
    let recordingLocalEditRequests = false;
    const localEditRequests = [];

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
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
    cdp.on('Network.requestWillBeSent', (p) => {
      const entry = { url: p.request.url, method: p.request.method };
      allRequests.push(entry);
      if (recordingLocalEditRequests) {
        localEditRequests.push(entry);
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
    // Pause workers on start, attach Network/Runtime/Log first, then resume (P1-9)
    cdp.on('Target.attachedToTarget', async (p) => {
      try {
        await cdp.send('Network.enable', {}, p.sessionId);
        await cdp.send('Runtime.enable', {}, p.sessionId);
        await cdp.send('Log.enable', {}, p.sessionId);
      } catch {
        // Ignore short-lived targets
      } finally {
        try {
          await cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId);
        } catch {
          // Ignore if target closed
        }
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');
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
        throw new Error(`Eval error: ${r.exceptionDetails.text}`);
      }
      return r.result?.value;
    };

    // 1. Initial live load -> Below target
    const initialState = await waitForComparable(evalJs, 25_000);
    if (initialState.verdict !== 'Below target') {
      throw new Error(`Expected initial Below target, got: ${JSON.stringify(initialState)}`);
    }
    if (initialState.scrollH > initialState.innerH) {
      throw new Error(`Expected collapsed 1440x900 view to fit without vertical scrollbar: scrollH=${initialState.scrollH} > innerH=${initialState.innerH}`);
    }

    // Give isolated history request a moment to settle before starting zero-network interaction test
    await new Promise((r) => setTimeout(r, 1500));

    if (QA_DIR) {
      const shot1 = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(QA_DIR, '01-below-1440.png'), Buffer.from(shot1.data, 'base64'));
    }

    // 2. Zero-network drag + focus/type/Escape + Exact match + Reset (P0-1 + P1-9)
    recordingLocalEditRequests = true;

    const handleBox = await evalJs(`(() => {
      const el = document.querySelector('.ruler-handle-hit');
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (handleBox.w < 44 || handleBox.h < 44) {
      throw new Error(`Desktop handle hit target too small: ${JSON.stringify(handleBox)}`);
    }

    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: handleBox.x,
      y: handleBox.y,
      button: 'left',
      clickCount: 1,
    });
    for (let step = 1; step <= 12; step++) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: handleBox.x - step * 30,
        y: handleBox.y,
        button: 'left',
        buttons: 1,
      });
      await new Promise((r) => setTimeout(r, 16));
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: handleBox.x - 360,
      y: handleBox.y,
      button: 'left',
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 200));

    const afterDragState = await evalJs(`(() => ({
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      delta: document.getElementById('delta-line')?.textContent?.trim() || '',
      deltaVerdict: document.getElementById('delta-line')?.dataset?.verdict || '',
      wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
      targetLabel: document.querySelector('.target-control-label')?.textContent?.trim() || '',
      targetVal: document.getElementById('cutline-target-input')?.value || '',
      sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
      shortOpacity: document.querySelector('.ruler-gap-short')?.getAttribute('opacity'),
      spareOpacity: document.querySelector('.ruler-gap-spare')?.getAttribute('opacity'),
    }))()`);

    if (afterDragState.verdict !== 'Above target' || afterDragState.deltaVerdict !== 'above') {
      throw new Error(`Expected Above target after drag left, got: ${JSON.stringify(afterDragState)}`);
    }
    if (afterDragState.wouldWrap !== initialState.wouldWrap) {
      throw new Error(`Fixed output M changed during drag: ${initialState.wouldWrap} -> ${afterDragState.wouldWrap}`);
    }

    if (QA_DIR) {
      const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(QA_DIR, '02-above-1440.png'), Buffer.from(shot2.data, 'base64'));
    }

    // Focus input -> paste belowM -> paste aboveM -> press Escape while focused -> assert ALL 3 match! (P0-1)
    const exactMText = initialState.wouldWrap.split(' ')[0];
    const [mInt, mFrac = ''] = exactMText.split('.');
    const mAtomic = BigInt(mInt) * 10n ** 18n + BigInt(mFrac.padEnd(18, '0'));
    const belowText = (() => {
      const v = mAtomic - 50_000_000_000_000n; // M - 0.00005
      const s = v.toString().padStart(19, '0');
      return `${s.slice(0, -18)}.${s.slice(-18)}`.replace(/0+$/, '');
    })();
    const aboveText = (() => {
      const v = mAtomic + 50_000_000_000_000n; // M + 0.00005
      const s = v.toString().padStart(19, '0');
      return `${s.slice(0, -18)}.${s.slice(-18)}`.replace(/0+$/, '');
    })();

    const focusTypeResult = await evalJs(`(() => {
      const input = document.getElementById('cutline-target-input');
      input.focus();
      input.value = ${JSON.stringify(belowText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const step1 = {
        focused: document.activeElement === input,
        inputVal: input.value,
        sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      };
      input.value = ${JSON.stringify(aboveText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const step2 = {
        focused: document.activeElement === input,
        inputVal: input.value,
        sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      };
      return { step1, step2 };
    })()`);

    if (!focusTypeResult.step1.focused || focusTypeResult.step1.verdict !== 'Above target') {
      throw new Error(`Step 1 focus/type failed: ${JSON.stringify(focusTypeResult.step1)}`);
    }
    if (!focusTypeResult.step2.focused || focusTypeResult.step2.verdict !== 'Below target') {
      throw new Error(`Step 2 focus/type failed: ${JSON.stringify(focusTypeResult.step2)}`);
    }

    // Dispatch real Escape key via CDP while input keeps focus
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
      focused: document.activeElement === document.getElementById('cutline-target-input'),
      inputVal: document.getElementById('cutline-target-input')?.value || '',
      sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
    }))()`);

    if (
      !afterEscape.focused ||
      afterEscape.inputVal !== belowText ||
      !afterEscape.sliderText.startsWith(belowText) ||
      afterEscape.verdict !== 'Above target'
    ) {
      throw new Error(`P0-1 regression: focused Escape caused DOM/slider/verdict mismatch: expected ${belowText}, got ${JSON.stringify(afterEscape)}`);
    }

    // Test Exact match via direct input, then Reset
    const exactMatchCheck = await evalJs(`(() => {
      const input = document.getElementById('cutline-target-input');
      input.value = ${JSON.stringify(exactMText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
        delta: document.getElementById('delta-line')?.textContent?.trim() || '',
      };
    })()`);
    if (exactMatchCheck.verdict !== 'Exact match' || !exactMatchCheck.delta.startsWith('0 ')) {
      throw new Error(`Expected Exact match for T=M, got: ${JSON.stringify(exactMatchCheck)}`);
    }

    // Click Reset while zero-network tracking is still active -> assert sample target restored cleanly
    const afterReset = await evalJs(`(() => {
      const resetBtn = document.querySelector('.target-control-anchor .text-action-btn');
      resetBtn?.click();
      document.getElementById('cutline-target-input')?.blur();
      return {
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
        targetVal: document.getElementById('cutline-target-input')?.value || '',
        label: document.querySelector('.target-control-label')?.textContent?.trim() || '',
      };
    })()`);
    if (afterReset.verdict !== 'Below target' || afterReset.label !== 'Sample target') {
      throw new Error(`Reset failed to restore sample target: ${JSON.stringify(afterReset)}`);
    }

    // P1-1 browser check: 0.01380 -> Reset -> focus handle -> Escape -> Refresh quote preserves 0.01380 & Your target
    await evalJs(`(() => {
      const input = document.getElementById('cutline-target-input');
      input.focus();
      input.value = '0.01380';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const resetBtn = document.querySelector('.target-control-anchor .text-action-btn');
      resetBtn?.click();
      const handle = document.querySelector('.ruler-handle-hit');
      handle?.focus();
    })()`);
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

    const afterResetEscape = await evalJs(`(() => ({
      targetVal: document.getElementById('cutline-target-input')?.value || '',
      label: document.querySelector('.target-control-label')?.textContent?.trim() || '',
      sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      resetHidden: Boolean(document.querySelector('.target-control-anchor .text-action-btn')?.hidden),
    }))()`);
    if (
      afterResetEscape.targetVal !== '0.01380' ||
      afterResetEscape.label !== 'Your target' ||
      afterResetEscape.resetHidden !== false ||
      !afterResetEscape.sliderText.startsWith('0.0138')
    ) {
      throw new Error(`P1-1 regression after Reset -> Escape: ${JSON.stringify(afterResetEscape)}`);
    }

    recordingLocalEditRequests = false;
    if (localEditRequests.length !== 0) {
      throw new Error(`Expected 0 network requests during drag/focus/type/Escape/exact-match/Reset-Escape, got ${localEditRequests.length}: ${JSON.stringify(localEditRequests)}`);
    }

    // Now click Refresh quote and verify 0.01380 & Your target survive the new generation without being reset to sample
    await evalJs(`(() => {
      const btn = [...document.querySelectorAll('#secondary-actions button')].find((b) => b.textContent?.trim() === 'Refresh quote');
      if (!btn) throw new Error('Refresh quote button not found');
      btn.click();
    })()`);
    const afterRefreshState = await waitForComparable(evalJs, 25_000);
    const afterResetEscapeRefresh = await evalJs(`(() => ({
      targetVal: document.getElementById('cutline-target-input')?.value || '',
      label: document.querySelector('.target-control-label')?.textContent?.trim() || '',
      sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
    }))()`);
    const refreshedMText = afterResetEscapeRefresh.wouldWrap.split(' ')[0];
    const [rmInt, rmFrac = ''] = refreshedMText.split('.');
    const refreshedMAtomic = BigInt(rmInt) * 10n ** 18n + BigInt(rmFrac.padEnd(18, '0'));
    const expectedAfterRefreshVerdict =
      refreshedMAtomic > 13_800_000_000_000_000n
        ? 'Above target'
        : refreshedMAtomic < 13_800_000_000_000_000n
          ? 'Below target'
          : 'Exact match';
    if (
      afterRefreshState.state !== 'comparable' ||
      afterResetEscapeRefresh.targetVal !== '0.01380' ||
      afterResetEscapeRefresh.label !== 'Your target' ||
      afterResetEscapeRefresh.verdict !== expectedAfterRefreshVerdict
    ) {
      throw new Error(`P1-1 regression after Reset -> Escape -> Refresh quote: expected 0.01380 / Your target / ${expectedAfterRefreshVerdict}, got ${JSON.stringify(afterResetEscapeRefresh)}`);
    }

    // Restore sample target before opening trace/viewport screenshots
    await evalJs(`document.querySelector('.target-control-anchor .text-action-btn')?.click()`);
    await new Promise((r) => setTimeout(r, 120));

    // 3. Open Trace this preview and ASSERT all required items including Exact atomic match & No order sent (P1-9)
    await evalJs(`document.getElementById('primary-cta').click()`);
    await new Promise((r) => setTimeout(r, 250));
    const traceCheck = await evalJs(`(() => {
      const text = document.getElementById('trace-region')?.textContent || '';
      return {
        visible: !document.getElementById('trace-region')?.hidden,
        hasLiveQuote: text.includes('Live quote'),
        hasBrowserBuild: text.includes('Built in this browser'),
        hasSeparateBsc: text.includes('Separate BSC example'),
        hasExactMatch: text.includes('Exact atomic match'),
        hasNoOrder: text.includes('No order sent'),
      };
    })()`);

    if (
      !traceCheck.visible ||
      !traceCheck.hasLiveQuote ||
      !traceCheck.hasBrowserBuild ||
      !traceCheck.hasSeparateBsc ||
      !traceCheck.hasExactMatch ||
      !traceCheck.hasNoOrder
    ) {
      throw new Error(`Trace panel assertion failed: ${JSON.stringify(traceCheck)}`);
    }

    if (QA_DIR) {
      const shot3 = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      writeFileSync(join(QA_DIR, '03-trace-1440.png'), Buffer.from(shot3.data, 'base64'));
    }

    // Close trace and check responsive viewports + mobile >=44x44 CSS px handle (P2-1)
    await evalJs(`document.getElementById('primary-cta').click()`);
    await new Promise((r) => setTimeout(r, 150));

    const viewports = [
      { width: 1440, height: 900, mobile: false, shot: null },
      { width: 1366, height: 768, mobile: false, shot: '04-desktop-1366.png' },
      { width: 390, height: 844, mobile: true, shot: '05-mobile-390.png' },
      { width: 360, height: 800, mobile: true, shot: '06-mobile-360.png' },
    ];
    const overflowResults = [];
    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.mobile,
      });
      await new Promise((r) => setTimeout(r, 140));
      const metrics = await evalJs(`(() => {
        const handle = document.querySelector('.ruler-handle-hit');
        const hr = handle ? handle.getBoundingClientRect() : { width: 0, height: 0 };
        const inputStyle = getComputedStyle(document.getElementById('cutline-target-input'));
        return {
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          scrollH: document.documentElement.scrollHeight,
          innerH: window.innerHeight,
          overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          handleW: Math.round(hr.width),
          handleH: Math.round(hr.height),
          targetFontSize: inputStyle.fontSize,
          targetLineHeight: inputStyle.lineHeight,
        };
      })()`);
      overflowResults.push({ viewport: `${vp.width}x${vp.height}`, ...metrics });
      if (metrics.overflowPx > 0) {
        throw new Error(`Horizontal overflow ${metrics.overflowPx}px at ${vp.width}x${vp.height}`);
      }
      if (metrics.handleW < 44 || metrics.handleH < 44) {
        throw new Error(`Handle hit target <44x44px at ${vp.width}x${vp.height}: ${metrics.handleW}x${metrics.handleH}`);
      }
      if (vp.width === 1440 && vp.height === 900) {
        if (metrics.scrollH > 900) {
          throw new Error(`1440x900 collapsed view overflowed vertically: scrollH=${metrics.scrollH}`);
        }
        if (metrics.targetFontSize !== '32px' || metrics.targetLineHeight !== '40px') {
          throw new Error(`Expected 32px/40px desktop target typography, got ${metrics.targetFontSize}/${metrics.targetLineHeight}`);
        }
      }
      if (QA_DIR && vp.shot) {
        const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(QA_DIR, vp.shot), Buffer.from(s.data, 'base64'));
      }
    }

    // 4. Lifecycle: pagehide wipe -> pageshow(persisted=true) recovery -> post-restore expiry watchdog (P0-2 + P1-9)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const afterPagehide = await evalJs(`(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      return {
        inputVal: document.getElementById('cutline-target-input')?.value || '',
        sliderText: document.querySelector('.ruler-handle-hit')?.getAttribute('aria-valuetext') || '',
        announcer: document.getElementById('live-announcer')?.textContent || '',
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
        wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
        traceHidden: Boolean(document.getElementById('trace-region')?.hidden),
      };
    })()`);

    if (
      afterPagehide.inputVal !== '' ||
      afterPagehide.sliderText !== '' ||
      afterPagehide.announcer !== '' ||
      afterPagehide.wouldWrap !== '—' ||
      !afterPagehide.traceHidden ||
      afterPagehide.verdict === 'Above target' ||
      afterPagehide.verdict === 'Below target' ||
      afterPagehide.verdict === 'Exact match'
    ) {
      throw new Error(`P0-2 regression: pagehide did not wipe DOM cleanly: ${JSON.stringify(afterPagehide)}`);
    }

    await evalJs(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
    const afterPageshow = await waitForComparable(evalJs, 25_000);

    // P2-1 check: advance Date.now by +56.5s -> refresh_required MUST show "Expires", NEVER premature "Expired"
    await evalJs(`(() => {
      window.__origDateNow = Date.now;
      Date.now = () => window.__origDateNow() + 56500;
    })()`);
    await new Promise((r) => setTimeout(r, 1300));

    const afterRefreshWindow = await evalJs(`(() => ({
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      state: document.getElementById('verdict-heading')?.dataset?.state || '',
      meta: document.getElementById('meta-line')?.textContent?.trim() || '',
      wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
    }))()`);
    if (
      afterRefreshWindow.verdict !== 'Refresh quote' ||
      afterRefreshWindow.wouldWrap !== '—' ||
      !afterRefreshWindow.meta.includes('Expires ') ||
      afterRefreshWindow.meta.includes('Expired')
    ) {
      throw new Error(`P2-1 regression: premature Expired during refresh_required: ${JSON.stringify(afterRefreshWindow)}`);
    }

    // Now advance Date.now to +65s after pageshow restore -> watchdog MUST fire Quote expired with "Expired"
    await evalJs(`(() => {
      Date.now = () => window.__origDateNow() + 65000;
    })()`);
    await new Promise((r) => setTimeout(r, 1500));

    const afterPostRestoreExpiry = await evalJs(`(() => ({
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      state: document.getElementById('verdict-heading')?.dataset?.state || '',
      meta: document.getElementById('meta-line')?.textContent?.trim() || '',
      wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
    }))()`);

    // Restore Date.now before proceeding
    await evalJs(`(() => {
      if (window.__origDateNow) {
        Date.now = window.__origDateNow;
        delete window.__origDateNow;
      }
    })()`);

    if (
      afterPostRestoreExpiry.verdict !== 'Quote expired' ||
      afterPostRestoreExpiry.state !== 'inactive' ||
      afterPostRestoreExpiry.wouldWrap !== '—' ||
      !afterPostRestoreExpiry.meta.includes('Expired ')
    ) {
      throw new Error(`P0-2/P2-1 regression: expiry watchdog failed after pageshow restore: ${JSON.stringify(afterPostRestoreExpiry)}`);
    }

    // Refresh back to comparable, then test offline/online lifecycle (P0-2 + P1-9)
    await evalJs(`document.getElementById('primary-cta').click()`);
    await waitForComparable(evalJs, 25_000);

    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await new Promise((r) => setTimeout(r, 300));

    const afterOffline = await evalJs(`(() => ({
      onLine: navigator.onLine,
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      state: document.getElementById('verdict-heading')?.dataset?.state || '',
      wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
      ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
      ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
    }))()`);

    if (
      afterOffline.onLine !== false ||
      afterOffline.state === 'comparable' ||
      afterOffline.wouldWrap !== '—' ||
      afterOffline.verdict === 'Below target' ||
      afterOffline.verdict === 'Above target' ||
      afterOffline.verdict === 'Exact match'
    ) {
      throw new Error(`P0-2 regression: offline did not clear active comparison: ${JSON.stringify(afterOffline)}`);
    }

    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await new Promise((r) => setTimeout(r, 250));

    const afterOnlineBeforeRefresh = await evalJs(`(() => ({
      onLine: navigator.onLine,
      state: document.getElementById('verdict-heading')?.dataset?.state || '',
      meta: document.getElementById('meta-line')?.textContent?.trim() || '',
      ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
    }))()`);
    if (
      afterOnlineBeforeRefresh.state === 'comparable' ||
      afterOnlineBeforeRefresh.ctaDisabled ||
      afterOnlineBeforeRefresh.meta.includes('Expired') ||
      !afterOnlineBeforeRefresh.meta.includes('Expires ')
    ) {
      throw new Error(`Expected non-comparable with Refresh enabled and non-Expired meta after reconnect: ${JSON.stringify(afterOnlineBeforeRefresh)}`);
    }

    // 5. Fixed-mock-H browser checks for P1-4 (T58 two-session + T59 canary leaks) and P1-2 (history 429 cooldown)
    const mockedChecks = await runMockedBrowserSuite(debugPort, baseUrl);

    // 5. Validate real same-origin WASM load and zero forbidden endpoints
    const validWasm = wasmResponses.find(
      (w) => w.url.startsWith(baseUrl) && w.status === 200 && w.mimeType === 'application/wasm',
    );
    if (!validWasm) {
      throw new Error(`Expected same-origin application/wasm load on first run, got: ${JSON.stringify(wasmResponses)}`);
    }

    const forbidden = allRequests.filter((r) => r.url.includes('/transfer'));
    if (forbidden.length > 0) {
      throw new Error(`Forbidden request observed: ${JSON.stringify(forbidden)}`);
    }

    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Console/page errors detected: console=${JSON.stringify(consoleErrors)} page=${JSON.stringify(pageErrors)}`);
    }

    const report = {
      ok: true,
      initialState,
      afterDragState,
      afterEscape,
      afterResetEscape,
      afterResetEscapeRefresh,
      exactMatchCheck,
      localEditNetworkRequests: localEditRequests.length,
      wasmLoad: validWasm,
      traceCheck,
      overflowResults,
      lifecycleChecks: {
        afterPagehide,
        afterPageshowVerdict: afterPageshow.verdict,
        afterRefreshWindow,
        afterPostRestoreExpiry,
        afterOffline,
        afterOnlineBeforeRefresh,
      },
      mockedChecks,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL');
    server.close();
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
}

async function openIsolatedPageCdp(debugPort) {
  const createResp = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
  const target = await createResp.json();
  const pageCdp = new CdpClient(target.webSocketDebuggerUrl);
  await pageCdp.ready;
  return {
    targetId: target.id,
    cdp: pageCdp,
    async close() {
      try {
        pageCdp.close();
      } catch {
        // ignore
      }
      try {
        await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`);
      } catch {
        // ignore
      }
    },
  };
}

function buildMockUpstreamResponder({
  mockBaseSec,
  quoteBodies,
  quoteAmounts = [Q1_BEBOP_AMOUNT, Q2_BEBOP_AMOUNT],
  quoteWindowSec = 60,
  historyRpcStatus = 200,
  historyRetryAfter = '7200',
  primaryQuoteStatus = 200,
  primaryRetryAfter = '4',
}) {
  const configBody = JSON.stringify(makeSyntheticConfigAll());
  const bscHeadBody = JSON.stringify([
    { jsonrpc: '2.0', id: 1, result: '0x38' },
    { jsonrpc: '2.0', id: 2, result: '0x856d4a2' },
  ]);
  const fxHist = makeSyntheticHistoricalFixtures();
  const histRpcBody = JSON.stringify([
    { jsonrpc: '2.0', id: 101, result: '0x38' },
    { jsonrpc: '2.0', id: 102, result: fxHist.receipt },
    { jsonrpc: '2.0', id: 103, result: fxHist.block },
  ]);
  const galileoHealthBody = JSON.stringify(fxHist.galileoHealth);
  const galileoTagBody = JSON.stringify(fxHist.galileoNullifiers);

  let quoteIdx = 0;
  let historyRpcCalls = 0;
  let primaryQuoteCalls = 0;
  let clockOffsetSec = 0;
  let currentHistoryRpcStatus = historyRpcStatus;
  let currentPrimaryQuoteStatus = primaryQuoteStatus;

  return {
    getHistoryRpcCalls: () => historyRpcCalls,
    getPrimaryQuoteCalls: () => primaryQuoteCalls,
    setClockOffsetSec: (sec) => {
      clockOffsetSec = sec;
    },
    setHistoryRpcStatus: (status) => {
      currentHistoryRpcStatus = status;
    },
    setPrimaryQuoteStatus: (status) => {
      currentPrimaryQuoteStatus = status;
    },
    respond(url, method, postData) {
      if (method === 'OPTIONS') {
        return {
          status: 204,
          headers: [
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
            { name: 'Access-Control-Allow-Headers', value: 'Content-Type, Accept' },
          ],
          body: '',
        };
      }
      const corsHeaders = [
        { name: 'Access-Control-Allow-Origin', value: '*' },
        { name: 'Access-Control-Expose-Headers', value: 'Retry-After' },
        { name: 'Content-Type', value: 'application/json' },
      ];
      const nowSec = mockBaseSec + clockOffsetSec;
      if (url.includes('/configuration/all')) {
        return { status: 200, headers: corsHeaders, body: configBody };
      }
      if (url.includes('/swap/bsc/quote')) {
        primaryQuoteCalls++;
        if (currentPrimaryQuoteStatus === 429) {
          return {
            status: 429,
            headers: [...corsHeaders, { name: 'Retry-After', value: primaryRetryAfter }],
            body: '',
          };
        }
        const body =
          quoteBodies && clockOffsetSec === 0
            ? quoteBodies[Math.min(quoteIdx, quoteBodies.length - 1)]
            : JSON.stringify(
                makeSyntheticQuoteResponse({
                  buyAmount: quoteAmounts[Math.min(quoteIdx, quoteAmounts.length - 1)],
                  expirySec: nowSec + quoteWindowSec,
                  quoteId: `syn-q-${quoteIdx + 1}-${clockOffsetSec}`,
                }),
              );
        quoteIdx++;
        return { status: 200, headers: corsHeaders, body };
      }
      if (url.includes('/health')) {
        return { status: 200, headers: corsHeaders, body: galileoHealthBody };
      }
      if (url.includes('/nullifying-transactions')) {
        return { status: 200, headers: corsHeaders, body: galileoTagBody };
      }
      const reqs = JSON.parse(postData || '[]');
      if (reqs.some((r) => r.id === 101)) {
        historyRpcCalls++;
        if (currentHistoryRpcStatus === 429) {
          return {
            status: 429,
            headers: [...corsHeaders, { name: 'Retry-After', value: historyRetryAfter }],
            body: '',
          };
        }
        return { status: 200, headers: corsHeaders, body: histRpcBody };
      }
      if (reqs.some((r) => r.id === 1)) {
        return { status: 200, headers: corsHeaders, body: bscHeadBody };
      }
      if (reqs.some((r) => r.id === 10)) {
        return {
          status: 200,
          headers: corsHeaders,
          body: JSON.stringify(makeSyntheticBscPinnedBatch({ blockTimestampSec: nowSec - 1 })),
        };
      }
      return {
        status: 200,
        headers: corsHeaders,
        body: JSON.stringify(makeSyntheticBscPostHeaderBatch({ blockTimestampSec: nowSec - 1 })),
      };
    },
  };
}

async function runSingleMockedSession({
  debugPort,
  baseUrl,
  responder,
  armWorkerCanaryHook = false,
  enableHttpsInterception = true,
  getWorkerClockOffsetMs = () => 0,
  runBody,
}) {
  const handle = await openIsolatedPageCdp(debugPort);
  const pageCdp = handle.cdp;
  const outbound = [];
  const consoleMessages = [];
  const pageExceptions = [];
  const armHookState = {
    attachedCount: 0,
    injectedCount: 0,
    invocations: 0,
    injectionErrors: [],
  };

  try {
    pageCdp.on('Runtime.consoleAPICalled', (p) => {
      consoleMessages.push({
        type: p.type,
        text: p.args.map((a) => a.value ?? a.description ?? '').join(' '),
      });
    });
    pageCdp.on('Runtime.exceptionThrown', (p) => {
      pageExceptions.push(p.exceptionDetails?.text || 'Uncaught exception');
    });
    pageCdp.on('Runtime.bindingCalled', (p) => {
      if (p.name === '__cutlineRngTick') {
        armHookState.invocations++;
      }
    });
    if (enableHttpsInterception) {
      pageCdp.on('Fetch.requestPaused', async (p, sessionId) => {
        try {
          if (p.request.method !== 'OPTIONS') {
            outbound.push({
              url: p.request.url,
              method: p.request.method,
              body: p.request.postData ?? null,
            });
          }
          const reply = responder.respond(p.request.url, p.request.method, p.request.postData ?? null);
          await pageCdp.send(
            'Fetch.fulfillRequest',
            {
              requestId: p.requestId,
              responseCode: reply.status,
              responseHeaders: reply.headers,
              body: Buffer.from(reply.body, 'utf8').toString('base64'),
            },
            sessionId,
          );
        } catch {
          // Ignore if session closed mid-flight
        }
      });
    }
    pageCdp.on('Target.attachedToTarget', async (p) => {
      const isArmWorker = (p.targetInfo?.url || '').includes('arm.worker');
      try {
        await pageCdp.send('Runtime.enable', {}, p.sessionId);
        await pageCdp.send('Log.enable', {}, p.sessionId);
        const workerClockOffsetMs = getWorkerClockOffsetMs();
        if (workerClockOffsetMs > 0) {
          await pageCdp.send(
            'Runtime.evaluate',
            {
              expression: `(() => {
                const origNow = Date.now.bind(Date);
                Date.now = () => origNow() + ${workerClockOffsetMs};
              })();`,
            },
            p.sessionId,
          );
        }
        // Do NOT call unsupported Fetch.enable on DedicatedWorker sessions; page-level Fetch.enable intercepts worker https requests (R3 P1-2)
        if (armWorkerCanaryHook && isArmWorker) {
          armHookState.attachedCount++;
          await pageCdp.send('Runtime.addBinding', { name: '__cutlineRngTick' }, p.sessionId);
          const injectRes = await pageCdp.send(
            'Runtime.evaluate',
            {
              expression: `(() => {
                let callIdx = 0;
                const origGetRandom = crypto.getRandomValues.bind(crypto);
                crypto.getRandomValues = (arr) => {
                  const out = origGetRandom(arr);
                  if (arr instanceof Uint8Array && arr.length === 32) {
                    callIdx++;
                    arr.fill((0x50 + callIdx) & 0xff);
                    if (typeof self.__cutlineRngTick === 'function') {
                      self.__cutlineRngTick(String(callIdx));
                    }
                  }
                  return out;
                };
                return true;
              })();`,
              returnByValue: true,
            },
            p.sessionId,
          );
          if (injectRes.exceptionDetails) {
            armHookState.injectionErrors.push(
              injectRes.exceptionDetails.exception?.description ||
                injectRes.exceptionDetails.text ||
                'ARM RNG injection exception',
            );
          } else if (injectRes.result?.value !== true) {
            armHookState.injectionErrors.push(
              `ARM RNG injection returned unexpected value: ${JSON.stringify(injectRes.result)}`,
            );
          } else {
            armHookState.injectedCount++;
          }
        }
      } catch (err) {
        if (armWorkerCanaryHook && isArmWorker) {
          armHookState.injectionErrors.push(err instanceof Error ? err.message : String(err));
        }
      } finally {
        try {
          await pageCdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId);
        } catch {
          // Ignore
        }
      }
    });

    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Log.enable');
    if (enableHttpsInterception) {
      await pageCdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
    }
    await pageCdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    // Instrument Worker.postMessage (both page -> worker and worker -> page) and pageshow inside test harness only
    await pageCdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const serializeSafe = (v) => JSON.parse(JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? val.toString() : val)));
        window.__workerSent = [];
        window.__workerReceived = [];
        window.__pageshowEvents = [];
        window.addEventListener('pageshow', (ev) => {
          window.__pageshowEvents.push({ persisted: Boolean(ev.persisted) });
        });
        const OrigWorker = window.Worker;
        window.Worker = class InstrumentedWorker extends OrigWorker {
          constructor(url, opts) {
            super(url, opts);
            const name = opts?.name || String(url);
            this.addEventListener('message', (ev) => {
              try {
                window.__workerReceived.push({ name, data: serializeSafe(ev.data) });
              } catch {
                window.__workerReceived.push({ name, data: String(ev.data) });
              }
            });
            const origPost = this.postMessage.bind(this);
            this.postMessage = (msg, transfer) => {
              window.__workerSent.push({
                name,
                msg: serializeSafe(msg),
                transferCount: Array.isArray(transfer) ? transfer.length : 0,
              });
              return origPost(msg, transfer);
            };
          }
        };
      })();`,
    });

    await pageCdp.send('Page.navigate', { url: baseUrl });
    await new Promise((r) => setTimeout(r, 150));
    const evalJs = async (expression) => {
      const r = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
        throw new Error(`Mocked eval error: ${desc}`);
      }
      return r.result?.value;
    };

    const result = await runBody({ pageCdp, evalJs, outbound, consoleMessages, pageExceptions, armHookState });
    if (pageExceptions.length > 0) {
      throw new Error(`Page exceptions in mocked check: ${JSON.stringify(pageExceptions)}`);
    }
    if (armWorkerCanaryHook) {
      if (
        armHookState.attachedCount < 1 ||
        armHookState.injectedCount < 1 ||
        armHookState.injectionErrors.length > 0 ||
        armHookState.invocations <= 0
      ) {
        throw new Error(
          `R3 P1-2 ARM RNG injection hard-assertion failed: ${JSON.stringify(armHookState)}`,
        );
      }
    }
    return { result, outbound, consoleMessages, pageExceptions, armHookState };
  } finally {
    await handle.close();
  }
}

async function waitUntil(predicate, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function runMockedBrowserSuite(debugPort, baseUrl) {
  const mockBaseSec = Math.floor(Date.now() / 1000);
  const mockExpirySec = mockBaseSec + 60;

  // --- (A) T58: Fixed-mock-H two-session browser check with distinct T edited BEFORE Refresh quote ---
  const t58QuoteBodies = [
    JSON.stringify(makeSyntheticQuoteResponse({ buyAmount: Q1_BEBOP_AMOUNT, expirySec: mockExpirySec, quoteId: 't58-q1' })),
    JSON.stringify(makeSyntheticQuoteResponse({ buyAmount: Q2_BEBOP_AMOUNT, expirySec: mockExpirySec, quoteId: 't58-q2' })),
  ];

  async function runT58Session(targetText) {
    const responder = buildMockUpstreamResponder({ mockBaseSec, quoteBodies: t58QuoteBodies });
    return await runSingleMockedSession({
      debugPort,
      baseUrl,
      responder,
      async runBody({ evalJs, outbound }) {
        await waitForComparable(evalJs, 20_000);
        await waitUntil(() => outbound.length >= 8, 10_000, 'T58 gen1 all 8 requests incl history');
        const gen1Snapshot = outbound.slice();
        const preEditWorkerCount = await evalJs(`window.__workerSent.length`);

        // Edit T multiple times and settle on distinct targetText BEFORE Refresh quote
        await evalJs(`(() => {
          const input = document.getElementById('cutline-target-input');
          input.focus();
          for (const val of ['0.01395', '0.01385', ${JSON.stringify(targetText)}]) {
            input.value = val;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          input.blur();
        })()`);
        await new Promise((r) => setTimeout(r, 150));

        const postEditWorkerCount = await evalJs(`window.__workerSent.length`);
        if (outbound.length !== gen1Snapshot.length || postEditWorkerCount !== preEditWorkerCount) {
          throw new Error(`T58 edit leaked outbound/worker traffic: req ${gen1Snapshot.length}->${outbound.length}, worker ${preEditWorkerCount}->${postEditWorkerCount}`);
        }

        // Click Refresh quote (Gen 2) WITH distinct T already set
        await evalJs(`(() => {
          const btn = [...document.querySelectorAll('#secondary-actions button')].find((b) => b.textContent?.trim() === 'Refresh quote');
          if (!btn) throw new Error('Refresh quote button missing in T58');
          btn.click();
        })()`);
        await waitUntil(() => outbound.length >= 16, 15_000, 'T58 gen2 all 8 requests incl history');
        await waitForComparable(evalJs, 20_000);

        const finalState = await evalJs(`(() => ({
          verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
          targetVal: document.getElementById('cutline-target-input')?.value || '',
          wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
          workerSent: window.__workerSent,
        }))()`);
        return { gen1Count: gen1Snapshot.length, finalState };
      },
    });
  }

  const sA = await runT58Session('0.013987654321098765');
  const sB = await runT58Session('0.013812345678901234');

  const canonicalize = (reqs) => {
    const sortKey = (r) => `${r.url}\0${r.method}\0${r.body ?? ''}`;
    const g1 = reqs.slice(0, 8).slice().sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    const g2 = reqs.slice(8).slice().sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    return [...g1, ...g2];
  };
  const canonA = canonicalize(sA.outbound);
  const canonB = canonicalize(sB.outbound);
  if (canonA.length !== 16 || JSON.stringify(canonA) !== JSON.stringify(canonB)) {
    throw new Error(`T58 browser mismatch between distinct-T sessions: A=${JSON.stringify(canonA)} B=${JSON.stringify(canonB)}`);
  }
  if (JSON.stringify(sA.result.finalState.workerSent) !== JSON.stringify(sB.result.finalState.workerSent)) {
    throw new Error(`T58 browser worker postMessage mismatch between distinct-T sessions`);
  }
  if (
    sA.result.finalState.verdict !== 'Below target' ||
    sB.result.finalState.verdict !== 'Above target' ||
    sA.result.finalState.targetVal !== '0.013987654321098765' ||
    sB.result.finalState.targetVal !== '0.013812345678901234'
  ) {
    throw new Error(`T58 browser final state unexpected: A=${JSON.stringify(sA.result.finalState)} B=${JSON.stringify(sB.result.finalState)}`);
  }

  // --- (B) T59: Browser synthetic canary leak check across ALL surfaces ---
  const t59BaseSec = Math.floor(Date.now() / 1000);
  const t59ExpirySec = t59BaseSec + 60;
  const canaryTarget = '0.013977777777777777';
  const canaryQuoteId = 'CANARY-QUOTE-ID-T59';
  const canaryHookHex = 'cafebabe00112233445566778899aabbccddeeff';
  const canaryHookBase64 = Buffer.from(canaryHookHex, 'hex').toString('base64').slice(0, 20);
  const canaryTxData = encodeFunctionData({
    abi: BEBOP_ROUTER_SWAP_ABI,
    functionName: 'swap',
    args: [
      PINS.fixedSellAmount,
      {
        fromAmount: PINS.fixedSellAmount,
        toAmount: Q1_BEBOP_AMOUNT,
        limitAmount: 0n,
        fromToken: PINS.usdtAddress,
        toToken: PINS.spybAddress,
        pmmFromToken: PINS.usdtAddress,
        pmmToToken: PINS.spybAddress,
        tokensOwner: PINS.genericCallForwarderAddress,
        receiver: PINS.genericCallForwarderAddress,
        originAddress: PINS.genericCallForwarderAddress,
        oracle: '0x0000000000000000000000000000000000000000',
        checker: '0x0000000000000000000000000000000000000000',
        info: (BigInt(t59ExpirySec) << 64n) | 1n,
        routerNonce: 1n,
        unsignedFlags: 0n,
      },
      '0x',
      '0x00000000000000000000000000000000',
      '0x0000000000000000',
      [
        {
          targetContract: PINS.bebopRouterAddress,
          data: `0x${canaryHookHex}`,
          hookSignature: '0x00',
          flags: 0n,
        },
      ],
    ],
  });

  // Compute exact deterministic keys derived from arm.worker's canary crypto.getRandomValues hook
  const seedAuth = Buffer.alloc(32, 0x51);
  const seedNull = Buffer.alloc(32, 0x52);
  const seedEnc = Buffer.alloc(32, 0x53);
  const seedDisc = Buffer.alloc(32, 0x54);
  const nkBytes = createHmac('sha256', seedNull).update(Buffer.alloc(0)).digest();
  const cnkBytes = createHash('sha256').update(nkBytes).digest();
  const authPriv = createHmac('sha256', seedAuth).update(Buffer.alloc(0)).digest();
  const encPriv = createHmac('sha256', seedEnc).update(Buffer.alloc(0)).digest();
  const discPriv = createHmac('sha256', seedDisc).update(Buffer.alloc(0)).digest();

  const nonTargetCanaries = [
    canaryQuoteId,
    canaryHookHex,
    canaryHookBase64,
    seedAuth.toString('hex').slice(0, 24),
    seedNull.toString('hex').slice(0, 24),
    seedEnc.toString('hex').slice(0, 24),
    nkBytes.toString('hex'),
    nkBytes.toString('base64'),
    cnkBytes.toString('hex'),
    authPriv.toString('hex'),
    encPriv.toString('hex'),
    discPriv.toString('hex'),
    Buffer.alloc(32, 0x56).toString('base64').slice(0, 24),
  ];
  const targetCanaries = [canaryTarget, '77777777', '13977777777777777'];

  const t59Responder = buildMockUpstreamResponder({
    mockBaseSec: t59BaseSec,
    quoteBodies: [
      JSON.stringify(
        makeSyntheticQuoteResponse({
          buyAmount: Q1_BEBOP_AMOUNT,
          expirySec: t59ExpirySec,
          quoteId: canaryQuoteId,
          txData: canaryTxData,
        }),
      ),
    ],
  });

  const t59Run = await runSingleMockedSession({
    debugPort,
    baseUrl,
    responder: t59Responder,
    armWorkerCanaryHook: true,
    async runBody({ evalJs, outbound, consoleMessages, armHookState }) {
      await waitForComparable(evalJs, 20_000);
      await waitUntil(() => outbound.length >= 8, 10_000, 'T59 all 8 requests');

      // Hard-assert ARM worker attached, RNG injected exception-free, and invocations > 0 (R3 P1-2)
      if (
        armHookState.attachedCount < 1 ||
        armHookState.injectedCount < 1 ||
        armHookState.injectionErrors.length > 0 ||
        armHookState.invocations <= 0
      ) {
        throw new Error(
          `T59 ARM synthetic RNG hook was not exercised: ${JSON.stringify(armHookState)}`,
        );
      }

      // Enter canary T, trigger invalid input, capture inline error WHILE VISIBLE (before Escape), restore, and open Trace
      const inlineErrorCapture = await evalJs(`(() => {
        const input = document.getElementById('cutline-target-input');
        input.focus();
        input.value = ${JSON.stringify(canaryTarget)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.value = ${JSON.stringify(`${canaryTarget}bad`)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const errEl = document.getElementById('target-error');
        const captured = {
          hidden: Boolean(errEl?.hidden),
          text: errEl?.textContent || '',
        };
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        input.blur();
        document.getElementById('primary-cta').click();
        return captured;
      })()`);
      if (inlineErrorCapture.hidden || inlineErrorCapture.text.trim().length === 0) {
        throw new Error(
          `T59 expected visible non-empty inline error before Escape, got: ${JSON.stringify(inlineErrorCapture)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));

      const snapshot = await evalJs(`(() => {
        const clone = document.documentElement.cloneNode(true);
        const cloneInput = clone.querySelector('#cutline-target-input');
        if (cloneInput) {
          cloneInput.value = '';
          cloneInput.removeAttribute('value');
        }
        const cloneHandle = clone.querySelector('.ruler-handle-hit');
        if (cloneHandle) {
          cloneHandle.removeAttribute('aria-valuetext');
        }
        return {
          localStorage: Object.entries(localStorage),
          sessionStorage: Object.entries(sessionStorage),
          cookie: document.cookie,
          href: location.href,
          fullDom: document.documentElement.outerHTML + '\\n' + (document.body.textContent || ''),
          domExcludingAllowedTarget: clone.outerHTML + '\\n' + (clone.textContent || ''),
          workerSent: window.__workerSent,
          workerReceived: window.__workerReceived,
        };
      })()`);

      const surfacesForAllCanaries = {
        localStorage: JSON.stringify(snapshot.localStorage),
        sessionStorage: JSON.stringify(snapshot.sessionStorage),
        cookie: snapshot.cookie,
        url: snapshot.href,
        domExcludingAllowedTarget: snapshot.domExcludingAllowedTarget,
        errors: inlineErrorCapture.text,
        console: JSON.stringify(consoleMessages),
        workerSent: JSON.stringify(snapshot.workerSent),
        workerReceivedAndPublicSummary: JSON.stringify(snapshot.workerReceived),
        outboundRequests: JSON.stringify(outbound),
      };

      for (const [surfaceName, dump] of Object.entries(surfacesForAllCanaries)) {
        for (const canary of [...targetCanaries, ...nonTargetCanaries]) {
          if (dump.includes(canary)) {
            throw new Error(`T59 browser leak detected in ${surfaceName}`);
          }
        }
      }
      // Non-target canaries (keys, nullifierKey, witness, quoteId) MUST NOT appear anywhere in fullDom either
      for (const canary of nonTargetCanaries) {
        if (snapshot.fullDom.includes(canary)) {
          throw new Error(`T59 browser leak detected in fullDom`);
        }
      }
      if (snapshot.localStorage.length !== 0 || snapshot.sessionStorage.length !== 0 || snapshot.cookie !== '') {
        throw new Error(`T59 browser expected empty storage/cookie`);
      }
      return {
        canariesChecked: targetCanaries.length + nonTargetCanaries.length,
        surfacesChecked: Object.keys(surfacesForAllCanaries).length + 1,
        consoleCount: consoleMessages.length,
        armWorkerAttached: armHookState.attachedCount,
        armRngInjected: armHookState.injectedCount,
        armRngInvocations: armHookState.invocations,
        inlineErrorLength: inlineErrorCapture.text.length,
      };
    },
  });

  async function navigateBlankAndHistoryBack(evalJs, pageBaseUrl) {
    const blankUrl = `${pageBaseUrl}__bfcache-blank.html`;
    await evalJs(`(() => { window.location.assign(${JSON.stringify(blankUrl)}); })()`);
    const blankDeadline = Date.now() + 10_000;
    while (Date.now() < blankDeadline) {
      try {
        const path = await evalJs(`location.pathname`);
        if (path === '/__bfcache-blank.html') break;
      } catch {
        // page transitioning
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    const arrivedPath = await evalJs(`location.pathname`);
    if (arrivedPath !== '/__bfcache-blank.html') {
      throw new Error(`Failed to navigate to same-origin blank page, at ${arrivedPath}`);
    }
    await evalJs(`history.back()`);
    const backDeadline = Date.now() + 10_000;
    while (Date.now() < backDeadline) {
      try {
        const info = await evalJs(`({
          path: location.pathname,
          events: window.__pageshowEvents || [],
        })`);
        if (info.path === '/' && info.events.some((e) => e.persisted === true)) {
          return info.events;
        }
      } catch {
        // page transitioning
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    const lastInfo = await evalJs(`({ path: location.pathname, events: window.__pageshowEvents || [] })`);
    throw new Error(`Expected real history.back() BFCache restore with persisted===true, got: ${JSON.stringify(lastInfo)}`);
  }

  async function runHistory429BfcacheFlow({ pageBaseUrl, responder, enableHttpsInterception, expectedTransport }) {
    let workerClockOffsetMs = 0;
    return await runSingleMockedSession({
      debugPort,
      baseUrl: pageBaseUrl,
      responder,
      enableHttpsInterception,
      getWorkerClockOffsetMs: () => workerClockOffsetMs,
      async runBody({ evalJs }) {
        await waitForComparable(evalJs, 20_000);
        await waitUntil(() => responder.getHistoryRpcCalls() === 1, 10_000, 'history 429 first call');

        // Edit T and Refresh quote (Gen 2) -> main succeeds, skipHistory=true, history RPC stays 1
        await evalJs(`(() => {
          const input = document.getElementById('cutline-target-input');
          input.value = '0.01380';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const btn = [...document.querySelectorAll('#secondary-actions button')].find((b) => b.textContent?.trim() === 'Refresh quote');
          if (!btn) throw new Error('Refresh quote button missing in history 429 flow');
          btn.click();
        })()`);
        await waitForComparable(evalJs, 20_000);

        // Real BFCache round-trip: navigate to same-origin blank page, then history.back()
        const pageshowEvents = await navigateBlankAndHistoryBack(evalJs, pageBaseUrl);
        await waitForComparable(evalJs, 20_000);
        await new Promise((r) => setTimeout(r, 600));

        const postBackCheck = await evalJs(`(() => {
          const starts = (window.__workerSent || [])
            .filter((e) => e.name === 'cutline-network' && e.msg?.type === 'start')
            .map((e) => Boolean(e.msg.skipHistory));
          return {
            skipHistorySeq: starts,
            targetLabel: document.querySelector('.target-control-label')?.textContent?.trim() || '',
            targetVal: document.getElementById('cutline-target-input')?.value || '',
            localStorageLen: localStorage.length,
            sessionStorageLen: sessionStorage.length,
            cookie: document.cookie,
          };
        })()`);

        if (JSON.stringify(postBackCheck.skipHistorySeq) !== JSON.stringify([false, true, true])) {
          throw new Error(
            `R3 P1-1 regression: expected skipHistory [false, true, true] across initial/refresh/bfcache, got ${JSON.stringify(postBackCheck)}`,
          );
        }
        if (responder.getHistoryRpcCalls() !== 1) {
          throw new Error(
            `R3 P1-1 regression: expected history RPC count 1 after BFCache restore, got ${responder.getHistoryRpcCalls()}`,
          );
        }
        if (
          postBackCheck.targetLabel !== 'Sample target' ||
          postBackCheck.targetVal === '0.01380' ||
          postBackCheck.localStorageLen !== 0 ||
          postBackCheck.sessionStorageLen !== 0 ||
          postBackCheck.cookie !== ''
        ) {
          throw new Error(`R3 P1-1 BFCache target/storage check failed: ${JSON.stringify(postBackCheck)}`);
        }

        await evalJs(`document.getElementById('primary-cta').click()`);
        await new Promise((r) => setTimeout(r, 200));
        const traceText = await evalJs(`document.getElementById('trace-region')?.textContent || ''`);
        if (!traceText.includes('Earlier record rate-limited')) {
          throw new Error(`Expected honest rate-limited notice in Trace after BFCache restore, got: ${traceText}`);
        }
        if (expectedTransport && !traceText.includes(expectedTransport)) {
          throw new Error(`Expected Trace transport label '${expectedTransport}', got: ${traceText}`);
        }

        // Advance past 7200s Retry-After expiry -> history MUST refetch only after expiry
        responder.setHistoryRpcStatus(200);
        responder.setClockOffsetSec(7205);
        workerClockOffsetMs = 7_205_000;
        await evalJs(`(() => {
          window.__origDateNowP11 = Date.now;
          Date.now = () => window.__origDateNowP11() + 7205000;
        })()`);
        await new Promise((r) => setTimeout(r, 1300));
        await evalJs(`document.getElementById('primary-cta').click()`);
        await waitForComparable(evalJs, 20_000);
        await waitUntil(() => responder.getHistoryRpcCalls() === 2, 10_000, 'history refetch after expiry');

        const afterExpiryStarts = await evalJs(`(() => {
          if (window.__origDateNowP11) {
            Date.now = window.__origDateNowP11;
            delete window.__origDateNowP11;
          }
          return (window.__workerSent || [])
            .filter((e) => e.name === 'cutline-network' && e.msg?.type === 'start')
            .map((e) => Boolean(e.msg.skipHistory));
        })()`);
        if (JSON.stringify(afterExpiryStarts) !== JSON.stringify([false, true, true, false])) {
          throw new Error(
            `R3 P1-1 expected skipHistory [false, true, true, false] after expiry, got ${JSON.stringify(afterExpiryStarts)}`,
          );
        }

        return {
          persistedCount: pageshowEvents.filter((e) => e.persisted).length,
          skipHistoryBeforeExpiry: postBackCheck.skipHistorySeq,
          skipHistoryAfterExpiry: afterExpiryStarts,
          historyRpcCallsBeforeExpiry: 1,
          historyRpcCallsAfterExpiry: responder.getHistoryRpcCalls(),
          hasRateLimitedNotice: true,
        };
      },
    });
  }

  // --- (C1) R3 P1-1 Direct: History 429 cooldown across Refresh + real BFCache history.back() + post-expiry refetch ---
  const p12BaseSec = Math.floor(Date.now() / 1000);
  const p12Responder = buildMockUpstreamResponder({
    mockBaseSec: p12BaseSec,
    quoteAmounts: [Q1_BEBOP_AMOUNT, Q2_BEBOP_AMOUNT, Q1_BEBOP_AMOUNT, Q2_BEBOP_AMOUNT],
    historyRpcStatus: 429,
    historyRetryAfter: '7200',
  });
  const p12DirectRun = await runHistory429BfcacheFlow({
    pageBaseUrl: baseUrl,
    responder: p12Responder,
    enableHttpsInterception: true,
    expectedTransport: 'Direct',
  });

  // --- (C2) R3 P1-1 Direct: Primary 429 cooldown survival across real BFCache history.back() + unlock on expiry ---
  const primary429BaseSec = Math.floor(Date.now() / 1000);
  const primary429Responder = buildMockUpstreamResponder({
    mockBaseSec: primary429BaseSec,
    quoteAmounts: [Q1_BEBOP_AMOUNT, Q2_BEBOP_AMOUNT],
    primaryQuoteStatus: 429,
    primaryRetryAfter: '4',
  });
  const primary429Run = await runSingleMockedSession({
    debugPort,
    baseUrl,
    responder: primary429Responder,
    async runBody({ evalJs }) {
      await waitUntil(() => primary429Responder.getPrimaryQuoteCalls() === 1, 10_000, 'primary 429 first call');
      const rateLimitedDeadline = Date.now() + 10_000;
      while (Date.now() < rateLimitedDeadline) {
        const st = await evalJs(`({
          verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
          ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
        })`);
        if (st.verdict === 'Rate limited — try again shortly' && st.ctaDisabled) break;
        await new Promise((r) => setTimeout(r, 80));
      }

      const pageshowEvents = await navigateBlankAndHistoryBack(evalJs, baseUrl);
      await new Promise((r) => setTimeout(r, 500));

      const afterBack = await evalJs(`({
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
        ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
        ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
        networkStartCount: (window.__workerSent || []).filter((e) => e.name === 'cutline-network' && e.msg?.type === 'start').length,
        localStorageLen: localStorage.length,
        sessionStorageLen: sessionStorage.length,
        cookie: document.cookie,
      })`);
      if (
        afterBack.verdict !== 'Rate limited — try again shortly' ||
        afterBack.ctaText !== 'Refresh quote' ||
        !afterBack.ctaDisabled ||
        afterBack.networkStartCount !== 1 ||
        primary429Responder.getPrimaryQuoteCalls() !== 1 ||
        afterBack.localStorageLen !== 0 ||
        afterBack.sessionStorageLen !== 0 ||
        afterBack.cookie !== ''
      ) {
        throw new Error(
          `R3 P1-1 primary 429 BFCache survival failed: calls=${primary429Responder.getPrimaryQuoteCalls()} state=${JSON.stringify(afterBack)}`,
        );
      }

      // Wait for restarted unlock timer/watchdog to naturally unlock Refresh quote without auto-retrying
      const unlockDeadline = Date.now() + 8_000;
      while (Date.now() < unlockDeadline) {
        const disabled = await evalJs(`Boolean(document.getElementById('primary-cta')?.disabled)`);
        if (!disabled) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const unlockedDisabled = await evalJs(`Boolean(document.getElementById('primary-cta')?.disabled)`);
      if (unlockedDisabled || primary429Responder.getPrimaryQuoteCalls() !== 1) {
        throw new Error(
          `R3 P1-1 primary 429 unlock failed: disabled=${unlockedDisabled}, calls=${primary429Responder.getPrimaryQuoteCalls()}`,
        );
      }

      // Now switch upstream back to 200 and manually click Refresh quote -> must succeed
      primary429Responder.setPrimaryQuoteStatus(200);
      await evalJs(`document.getElementById('primary-cta').click()`);
      const recovered = await waitForComparable(evalJs, 20_000);
      if (primary429Responder.getPrimaryQuoteCalls() !== 2 || recovered.verdict !== 'Below target') {
        throw new Error(
          `R3 P1-1 primary 429 recovery failed: calls=${primary429Responder.getPrimaryQuoteCalls()} state=${JSON.stringify(recovered)}`,
        );
      }
      return {
        persistedCount: pageshowEvents.filter((e) => e.persisted).length,
        blockedDuringCooldownCalls: 1,
        recoveredCalls: primary429Responder.getPrimaryQuoteCalls(),
        recoveredVerdict: recovered.verdict,
      };
    },
  });

  // --- (C3) R3 P1-1 Relay parity: Real Vite relay build + real edge/readonly.ts + real BFCache history.back() ---
  const tmpRelayDist = mkdtempSync(join(tmpdir(), 'cutline-relay-dist-'));
  let relayServer = null;
  let p12RelayRun = null;
  const prevTransportEnv = process.env['VITE_CUTLINE_TRANSPORT'];
  try {
    process.env['VITE_CUTLINE_TRANSPORT'] = 'relay';
    await viteBuild({
      configFile: join(REPO_ROOT, 'vite.config.ts'),
      mode: 'production',
      logLevel: 'silent',
      build: {
        outDir: tmpRelayDist,
        emptyOutDir: true,
      },
    });
    if (prevTransportEnv === undefined) {
      delete process.env['VITE_CUTLINE_TRANSPORT'];
    } else {
      process.env['VITE_CUTLINE_TRANSPORT'] = prevTransportEnv;
    }

    const relayBaseSec = Math.floor(Date.now() / 1000);
    const relayResponder = buildMockUpstreamResponder({
      mockBaseSec: relayBaseSec,
      quoteAmounts: [Q1_BEBOP_AMOUNT, Q2_BEBOP_AMOUNT, Q1_BEBOP_AMOUNT, Q2_BEBOP_AMOUNT],
      historyRpcStatus: 429,
      historyRetryAfter: '7200',
    });
    const syntheticUpstreamFetch = async (url, init) => {
      const method = (init?.method || 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? init.body : null;
      const reply = relayResponder.respond(String(url), method, body);
      const headers = new Headers();
      for (const h of reply.headers) {
        headers.append(h.name, h.value);
      }
      return new Response(reply.body, { status: reply.status, headers });
    };

    const startedRelay = await startStaticServer(tmpRelayDist, {
      relayHandler: (webReq) => handleReadonlyRelayRequest(webReq, {}, syntheticUpstreamFetch),
    });
    relayServer = startedRelay.server;
    const relayBaseUrl = `http://127.0.0.1:${startedRelay.port}/`;

    p12RelayRun = await runHistory429BfcacheFlow({
      pageBaseUrl: relayBaseUrl,
      responder: relayResponder,
      enableHttpsInterception: false,
      expectedTransport: 'Via site relay',
    });
  } finally {
    if (prevTransportEnv === undefined) {
      delete process.env['VITE_CUTLINE_TRANSPORT'];
    } else {
      process.env['VITE_CUTLINE_TRANSPORT'] = prevTransportEnv;
    }
    if (relayServer) relayServer.close();
    rmSync(tmpRelayDist, { recursive: true, force: true });
  }

  // --- (D) R3 P2-1: 90s quote with stale H at +70s (consistent stale-block UI) -> +91s (Quote expired + Expired) ---
  const p21BaseSec = Math.floor(Date.now() / 1000);
  const p21Responder = buildMockUpstreamResponder({
    mockBaseSec: p21BaseSec,
    quoteAmounts: [Q1_BEBOP_AMOUNT],
    quoteWindowSec: 90,
  });
  const p21StaleHRun = await runSingleMockedSession({
    debugPort,
    baseUrl,
    responder: p21Responder,
    async runBody({ evalJs }) {
      await waitForComparable(evalJs, 20_000);

      // Advance Date.now by +70s (H age > 60s, quote remaining = 20s > 0s)
      await evalJs(`(() => {
        window.__origDateNowP21 = Date.now;
        Date.now = () => window.__origDateNowP21() + 70000;
      })()`);
      await new Promise((r) => setTimeout(r, 1400));

      const at70s = await evalJs(`(() => ({
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
        state: document.getElementById('verdict-heading')?.dataset?.state || '',
        meta: document.getElementById('meta-line')?.textContent?.trim() || '',
        wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
        ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
        ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
      }))()`);

      if (
        at70s.verdict !== 'Block state stale' ||
        at70s.verdict.includes('Quote expired') ||
        at70s.state !== 'inactive' ||
        at70s.wouldWrap !== '—' ||
        !at70s.meta.includes('Block checked ') ||
        !at70s.meta.includes('(stale)') ||
        !at70s.meta.includes('Expires ') ||
        at70s.meta.includes('Expired') ||
        at70s.ctaText !== 'Refresh quote' ||
        at70s.ctaDisabled
      ) {
        throw new Error(`R3 P2-1 regression at +70s: ${JSON.stringify(at70s)}`);
      }

      // Advance Date.now to +91s (quote remaining <= 0s) -> watchdog must switch BOTH heading & meta to Quote expired / Expired
      await evalJs(`(() => {
        Date.now = () => window.__origDateNowP21() + 91000;
      })()`);
      await new Promise((r) => setTimeout(r, 1400));

      const at91s = await evalJs(`(() => {
        const res = {
          verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
          state: document.getElementById('verdict-heading')?.dataset?.state || '',
          meta: document.getElementById('meta-line')?.textContent?.trim() || '',
          wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
          ctaText: document.getElementById('primary-cta')?.textContent?.trim() || '',
          ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
        };
        if (window.__origDateNowP21) {
          Date.now = window.__origDateNowP21;
          delete window.__origDateNowP21;
        }
        return res;
      })()`);

      if (
        at91s.verdict !== 'Quote expired' ||
        at91s.state !== 'inactive' ||
        at91s.wouldWrap !== '—' ||
        !at91s.meta.includes('Expired ') ||
        at91s.meta.includes('Expires ') ||
        at91s.ctaText !== 'Refresh quote' ||
        at91s.ctaDisabled
      ) {
        throw new Error(`R3 P2-1 regression at +91s: ${JSON.stringify(at91s)}`);
      }

      return { at70s, at91s };
    },
  });

  return {
    t58Browser: {
      requestsPerSession: canonA.length,
      byteIdenticalRequests: true,
      byteIdenticalWorkerMessages: true,
      verdictA: sA.result.finalState.verdict,
      verdictB: sB.result.finalState.verdict,
    },
    t59Browser: t59Run.result,
    p11History429BfcacheDirect: p12DirectRun.result,
    p11Primary429BfcacheDirect: primary429Run.result,
    p11History429BfcacheRelay: p12RelayRun.result,
    p21StaleH90sBrowser: p21StaleHRun.result,
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
