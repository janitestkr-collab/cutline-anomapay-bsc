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
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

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

function startStaticServer() {
  const headerRules = parseHeadersFile(join(DIST_DIR, '_headers'));
  return new Promise((resolveServer) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const fullPath = resolve(DIST_DIR, rel);
      if (!fullPath.startsWith(DIST_DIR) || !existsSync(fullPath)) {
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
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      scrollH: document.documentElement.scrollHeight,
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

    recordingLocalEditRequests = false;
    if (localEditRequests.length !== 0) {
      throw new Error(`Expected 0 network requests during drag/focus/type/Escape/exact-match, got ${localEditRequests.length}: ${JSON.stringify(localEditRequests)}`);
    }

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

    // Advance Date.now by +65s after pageshow restore -> watchdog MUST fire Quote expired!
    await evalJs(`(() => {
      window.__origDateNow = Date.now;
      Date.now = () => window.__origDateNow() + 65000;
    })()`);
    await new Promise((r) => setTimeout(r, 1500));

    const afterPostRestoreExpiry = await evalJs(`(() => ({
      verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
      state: document.getElementById('verdict-heading')?.dataset?.state || '',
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
      afterPostRestoreExpiry.wouldWrap !== '—'
    ) {
      throw new Error(`P0-2 regression: expiry watchdog failed after pageshow restore: ${JSON.stringify(afterPostRestoreExpiry)}`);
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
      ctaDisabled: Boolean(document.getElementById('primary-cta')?.disabled),
    }))()`);
    if (afterOnlineBeforeRefresh.state === 'comparable' || afterOnlineBeforeRefresh.ctaDisabled) {
      throw new Error(`Expected non-comparable with Refresh enabled after reconnect: ${JSON.stringify(afterOnlineBeforeRefresh)}`);
    }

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
      exactMatchCheck,
      localEditNetworkRequests: localEditRequests.length,
      wasmLoad: validWasm,
      traceCheck,
      overflowResults,
      lifecycleChecks: {
        afterPagehide,
        afterPageshowVerdict: afterPageshow.verdict,
        afterPostRestoreExpiry,
        afterOffline,
        afterOnlineBeforeRefresh,
      },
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
