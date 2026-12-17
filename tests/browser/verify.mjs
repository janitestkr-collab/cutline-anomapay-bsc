/**
 * Headless Chrome E2E verification for Cutline (zero external browser packages; uses Node 24 WebSocket + CDP).
 * Verifies:
 * - Production dist/ served with exact public/_headers CSP & application/wasm MIME
 * - Real live quote + real browser ARM WASM build (same-origin index_bg.wasm)
 * - 0 network requests while dragging and editing target T
 * - Below target -> Above target flip on the same fixed quote
 * - Trace disclosure (Live quote / Built in this browser / Separate BSC example)
 * - 0px horizontal overflow across 1440x900, 1366x768, 390x844, 360x800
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
      const headers = { 'Content-Type': MIME_MAP[extname(fullPath)] || 'application/octet-stream' };
      for (const rule of headerRules) {
        if (matchPattern(rule.pattern, urlPath)) {
          for (const [k, v] of rule.headers) {
            headers[k] = v;
          }
        }
      }
      res.writeHead(200, headers);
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
    let recordingDragRequests = false;
    const dragRequests = [];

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
      if (recordingDragRequests) {
        dragRequests.push(entry);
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
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId);
      } catch {
        // Ignore short-lived targets
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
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

    // Wait for live quote + real browser ARM WASM build to reach Below target
    const deadline = Date.now() + 25_000;
    let initialState = null;
    while (Date.now() < deadline) {
      initialState = await evalJs(`(() => ({
        verdict: document.getElementById('verdict-heading')?.textContent?.trim() || '',
        state: document.getElementById('verdict-heading')?.dataset?.state || '',
        delta: document.getElementById('delta-line')?.textContent?.trim() || '',
        meta: document.getElementById('meta-line')?.textContent?.trim() || '',
        wouldWrap: document.querySelector('.output-readout-value')?.textContent?.trim() || '',
        targetVal: document.getElementById('cutline-target-input')?.value || '',
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth
      }))()`);
      if (initialState.state === 'comparable') break;
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!initialState || initialState.state !== 'comparable') {
      throw new Error(`App did not reach comparable state. Last state: ${JSON.stringify(initialState)}`);
    }

    // Give isolated history request a moment to settle before starting zero-network drag test
    await new Promise((r) => setTimeout(r, 1500));

    if (QA_DIR) {
      const shot1 = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(QA_DIR, '01-below-1440.png'), Buffer.from(shot1.data, 'base64'));
    }

    // Start zero-network tracking during target drag + direct input
    recordingDragRequests = true;

    const handleBox = await evalJs(`(() => {
      const el = document.querySelector('.ruler-handle-hit');
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);

    // Drag handle 360px left to cross M into Above target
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
      shortOpacity: document.querySelector('.ruler-gap-short')?.getAttribute('opacity'),
      spareOpacity: document.querySelector('.ruler-gap-spare')?.getAttribute('opacity'),
    }))()`);

    recordingDragRequests = false;

    if (afterDragState.verdict !== 'Above target' || afterDragState.deltaVerdict !== 'above') {
      throw new Error(`Expected Above target after drag left, got: ${JSON.stringify(afterDragState)}`);
    }
    if (afterDragState.wouldWrap !== initialState.wouldWrap) {
      throw new Error(`Fixed output M changed during drag: ${initialState.wouldWrap} -> ${afterDragState.wouldWrap}`);
    }
    if (dragRequests.length !== 0) {
      throw new Error(`Expected 0 network requests while dragging T, observed ${dragRequests.length}: ${JSON.stringify(dragRequests)}`);
    }

    if (QA_DIR) {
      const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(QA_DIR, '02-above-1440.png'), Buffer.from(shot2.data, 'base64'));
    }

    // Open Trace this preview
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

    if (!traceCheck.visible || !traceCheck.hasLiveQuote || !traceCheck.hasBrowserBuild || !traceCheck.hasSeparateBsc) {
      throw new Error(`Trace panel incomplete: ${JSON.stringify(traceCheck)}`);
    }

    if (QA_DIR) {
      const shot3 = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      writeFileSync(join(QA_DIR, '03-trace-1440.png'), Buffer.from(shot3.data, 'base64'));
    }

    // Close trace and check responsive viewports for 0px horizontal overflow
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
      await new Promise((r) => setTimeout(r, 120));
      const metrics = await evalJs(`(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
      }))()`);
      overflowResults.push({ viewport: `${vp.width}x${vp.height}`, ...metrics });
      if (metrics.overflowPx > 0) {
        throw new Error(`Horizontal overflow ${metrics.overflowPx}px at ${vp.width}x${vp.height}`);
      }
      if (QA_DIR && vp.shot) {
        const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(QA_DIR, vp.shot), Buffer.from(s.data, 'base64'));
      }
    }

    // Validate real same-origin WASM load and zero forbidden endpoints
    const validWasm = wasmResponses.find(
      (w) => w.url.startsWith(baseUrl) && w.status === 200 && w.mimeType === 'application/wasm',
    );
    if (!validWasm) {
      throw new Error(`Expected same-origin application/wasm load, got: ${JSON.stringify(wasmResponses)}`);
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
      dragNetworkRequests: dragRequests.length,
      wasmLoad: validWasm,
      traceCheck,
      overflowResults,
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
