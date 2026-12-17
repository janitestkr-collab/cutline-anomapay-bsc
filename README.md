# Cutline

Check a shielded swap without sharing your target.

**Live App (BNB Chain mainnet, read-only, zero wallet):** [https://cutline.quiet-ledger-27a12e8884b5.workers.dev](https://cutline.quiet-ledger-27a12e8884b5.workers.dev)

**Demo Video (1:20, 1080p60):** [https://youtu.be/NybOa6Kin34](https://youtu.be/NybOa6Kin34)

![Cutline live initial Below target view on BNB Chain (10 USDT to SPYB, 2026-12-17 19:49:55 UTC).](docs/evidence/01-below.png)

Cutline is a single-page, wallet-free browser tool for **AnomaPay on BNB Smart Chain (chainId 56)**. It fetches a fixed public quote for `10 USDT → SPYB`, builds the unsigned shielded swap payload locally inside your browser using Anoma's real WebAssembly ARM bindings, and lets you move a single local target line to see whether the final shielded output meets your minimum—without sending your target to any server, quote venue, or prover.

## 1. Try it in 30 seconds

1. Open the live app ([cutline.quiet-ledger-27a12e8884b5.workers.dev](https://cutline.quiet-ledger-27a12e8884b5.workers.dev)) or serve locally (`npm run build && npm run preview`)—no wallet, login, or extension is required.
2. Wait for the live BNB Chain read and in-browser ARM WebAssembly build to settle on the initial sample target (**Below target**).
3. Drag the black handle left across the fixed output cut edge (or click the target number to type an exact 18-decimal amount, or press `ArrowLeft` / `ArrowRight`).
4. Watch the verdict flip to **Above target** while the fixed **Would wrap** output stays anchored and **0 additional network requests** leave the tab.
5. Click **Trace this preview** to inspect the quote minimum, the 3 forwarded calls and 5 sample resources built in WebAssembly, and the separate BNB Chain / Galileo mainnet check.

## 2. Why the last digit matters

AnomaPay swaps on BNB Chain compare three distinct quantities: a venue's expected `buyAmount`, its quoted `minBuyAmount`, and the exact atomic integer written into the persistent shielded output resource (`M`).

### Observed same-quote comparison (`2026-12-17 16:48:56 UTC`, `10 USDT → SPYB`)

All values converted from 18-decimal atomic integers from the same live quote response (never mixed across timestamps):

| Provider | Expected `buyAmount` (SPYB) | Quoted `minBuyAmount` (SPYB) | Against target `0.01393` SPYB |
|---|---:|---:|---|
| **Bebop** (selected) | `0.013923524072230918` | `0.013923524072230918` | If shielded output `M` equals `minBuyAmount`, **Below target** by `0.000006475927769082` SPYB |
| **Fynd** (reference only) | `0.013939600495013449` | `0.013800204490063315` | Expected output exceeds `0.01393`, but `minBuyAmount` is `0.000129795509936685` SPYB short; excluded from SDK build |

- Moving only the local target to **`0.01390`** on that same Bebop quote flips the verdict to **Above target** with `0.000023524072230918 SPYB` to spare (0 outbound requests).
- Holding a fixed target of **`0.013922`** across a subsequent live Bebop quote (`2026-12-17 16:53:06 UTC`, `0.013921617989587783 SPYB`) flips from `+0.000001524072230918` (**Above target**) to `-0.000000382010412217` (**Below target**).
- Cutline selects only the pinned **Bebop** route supported by `@anomaorg/anoma-app-sdk@2.0.1`, decodes `BebopRouter.swap` (`0x9586d0e8`) locally, and enforces exact atomic equality:
  `quote.minBuyAmount === Permit2 approve amount === CU3 wrap input === CU3 owned shielded output (M)`.
- Every quantity comparison (`M − T`) runs in exact `BigInt` integer math with 18 decimals—no floating-point `Number` round-trips, so even a `0.000000000000000001 SPYB` shortfall still reports **Below target**.
- If **Fynd** is returned alongside Bebop in the quote response, its numbers appear only as a collapsed reference inside **Trace this preview** and are never used to build resources.

![Cutline flipped to Above target on the same live 2026-12-17 19:49:55 UTC quote (0.013894065423327111 SPYB) with zero extra requests.](docs/evidence/02-above.png)

## 3. Where your target stays

```text
  [Read-only Network Worker]          [ARM WebAssembly Worker]          [Browser Tab RAM]
  Fixed GET /configuration/all        TransferBuilder.init (WASM)       User target T (BigInt)
  Fixed GET /swap/bsc/quote   ──port─▶ buildSwapCalls (3 calls)  ──M──▶ Exact compare (M - T)
  (4 fields only; no target T)         SwapResolver + PayloadBuilder     SVG ruler + verdict
  Fixed BSC RPC H + Galileo            (unsigned, 5 sample resources)    0 requests on edit/drag
```

- **Fixed quote parameters (4 fields only):** `sell_token` (USDT), `buy_token` (SPYB or WBNB), `sell_amount` (`10000000000000000000`), and `taker_address` (`GenericCallForwarder`). Your target `T` never enters the network worker, ARM worker, URL, storage, cookies, or logs.
- **Separated CSP rules (`public/_headers`):** Document CSP (`connect-src 'none'`) is scoped strictly to `/` and `/index.html`—never on `/*`—while `/assets/network.worker.js` and `/assets/arm.worker.js` each carry their own non-overlapping CSP header so static hosts that append headers across matching rules (such as Cloudflare Pages or Workers Assets) do not merge conflicting policies onto workers. Note that Vite's dev server (`npm run dev`) does not serve `_headers` CSP; production CSP enforcement is verified against `dist/` in `npm run test:browser`.
- **Trust boundaries:**
  - Quote/RPC services see the fixed public sample pair, 10 USDT size, and forwarder address—not your target.
  - During a real AnomaPay shielded swap, the trade pair and size at the forwarder are public, and during proving the operator and Vast.ai infrastructure can temporarily see plaintext witness details while your spending key stays local.
  - **Cutline never submits an order, proof, signature, or transaction** and uses a local sample balance (`Sample balance · Before fees · No order sent`).

## 4. Verify independently

- **Pinned SDK & ARM WASM:** `@anomaorg/anoma-app-sdk@2.0.1`, `@anomaorg/arm-bindings@2.0.0`, `viem@2.53.1`, `zod@4.1.13`.
- **Pinned BNB Chain (chainId `56`, `eip155:56`) contracts:**
  - `ProtocolAdapter`: `0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b`
  - `ERC20Forwarder`: `0x4902fdf89caa9f5957892367fe6ef2fa65daa607`
  - `GenericCallForwarder`: `0xd6809e7fee86a353986ddda268d081559b722bcc`
  - `BebopRouter`: `0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A` (`swap` selector `0x9586d0e8`, verified on Sourcify BSC chain 56, `matchId=61351323`, `runtimeMatch=exact_match`, pinned locally in `src/read/abi.ts`)
  - `Permit2`: `0x000000000022D473030F116dDEE9F6B43aC78BA3`
- **Separate BSC example:** Inside **Trace this preview**, Cutline independently verifies the current single-block BSC `ProtocolAdapter` state (`commitmentCount`, `latestCommitmentTreeRoot`, `paused`, plus a separate sequential post-read of block `H` checking hash, height, and timestamp) and cross-checks one fixed historical public transaction (`0xf22d14aebbfe1e925700e7971ba5dd1e2ae0922b147be7364d5b70fea3ef1b70`, block `139,890,683`) between BSC RPC logs (`removed=false`, pinned log indices `0x5b3` and `0x5b5`) and Anoma's Galileo v2 index. This historical record is strictly isolated from your local preview.

*Note on live evidence capture timestamps:* `01-below.png` and `02-above.png` above were captured from the **same live quote** (`2026-12-17 19:49:55 UTC`, expires `19:50:55 UTC`, `0.013894065423327111 SPYB`, `0` requests while moving target `0.01390 → 0.01386`). `03-trace.png` below was captured after a fresh quote refresh (`2026-12-17 19:52:49 UTC`, expires `19:53:49 UTC`, `0.013885892980039548 SPYB`, BSC block `139,932,476`) so the full expanded trace spans from `Quote minimum output` through `Galileo v2 cross-check: Matched` inside one unedited `1440×900` frame.

![Cutline Preview trace captured live at 2026-12-17 19:52:49 UTC showing quote minimum, in-browser WASM build (CU1-CU3), and separate BSC/Galileo cross-check.](docs/evidence/03-trace.png)

## 5. Reproduce

Requirements: **Node.js 22+** (verified on Node 24) and npm.

```bash
npm ci
npm run typecheck      # Strict TypeScript check (tsc --noEmit)
npm test               # Offline unit & real ARM WASM suite (T01–T60+, 0 outbound network)
npm run build          # Production bundle with network.worker.js, arm.worker.js, and index_bg.wasm
npm run test:browser   # Headless Chrome CDP check on dist/ with appended _headers CSP
npm run test:live      # Explicitly gated read-only live mainnet checks (L1–L8)
```

- **Local development:** `npm run dev` (excludes `@anomaorg/arm-bindings` from Vite `optimizeDeps` so `index_bg.wasm` resolves as real WASM; does not apply `_headers` CSP).
- **WASM MIME & cache conditions:** Static hosts must serve `assets/*.wasm` with exact `Content-Type: application/wasm` (configured in `public/_headers`). Cutline explicitly rejects `application/octet-stream`, `text/html` 200 SPA fallbacks, or cross-origin WASM responses with **Local build unavailable** (allowing at most one manual retry) instead of substituting quote numbers.
- **Browser verification conditions:** `npm run test:browser` requires a local Chromium/Chrome/Edge binary and serves `dist/` from `127.0.0.1` with `_headers` rules appended (matching Cloudflare Pages / Workers Assets header merging). It verifies live reads, real browser WASM loading, zero-network dragging and focus/typing/`Escape` sync, `Trace` assertions, `pagehide`/`pageshow`/expiry/`offline` lifecycle handling, and viewports (`1440×900`, `1366×768`, `390×844`, `360×800`). The live Cloudflare Workers deployment (`https://cutline.quiet-ledger-27a12e8884b5.workers.dev`, `wrangler.toml`) was additionally verified in both headless Chrome and Microsoft Edge (both Chromium-based) with non-overlapping single `Content-Security-Policy` headers on `/`, `/assets/network.worker.js`, and `/assets/arm.worker.js`, `application/wasm` MIME (`536,010 B`), `404` on unknown routes, `0` requests on target edit, and `0` console/page errors. Non-Chromium engines (Firefox/WebKit) were not installed on the verification host and remain unverified.
- **Optional read-only relay conditions:** Default builds connect directly from the browser (`direct` mode, verified working via direct CORS on the live deployment). `edge/readonly.ts` is an opt-in Cloudflare Worker for origins where direct CORS is unavailable; it defaults to strict same-origin enforcement (or explicit `ALLOWED_ORIGIN`), projects allowlisted response schemas on both ends, enforces exact JSON media types, and forwards upstream `429` + `Retry-After`. The relay is verified offline with synthetic upstreams; live relay deployment is not active.
- **Offline test fixtures:** `tests/fixtures/synthetic.ts` contains strictly synthetic non-executable calldata and test seeds—never live quote IDs, live signatures, or private keys.

## 6. Credits, license & scope

- **License:** Original Cutline code and documentation are licensed under the **MIT License** (`LICENSE`). Third-party packages (`@anomaorg/anoma-app-sdk`, `@anomaorg/arm-bindings`, `viem`, `zod`) and pinned contract ABIs retain their upstream licenses and provenance; see `THIRD_PARTY_NOTICES.md`.
- **Prior work & tool disclosure:** Cutline is an original hackathon project built from scratch for the BNB Privacy Hackathon (AnomaPay track), with no pre-existing codebase or paid services. Development, auditing, and verification used Node.js, TypeScript, Vite, headless Chrome CDP, and AI coding assistants alongside direct verification against upstream Anoma SDK/ARM packages, live BSC RPC, Pay v2, Galileo v2, and Sourcify ABI sources.

### Scope

Cutline compares a local target with a sample AnomaPay swap built from a live quote, before fees.  
It uses no funded balance and submits no order, proof or transaction.
