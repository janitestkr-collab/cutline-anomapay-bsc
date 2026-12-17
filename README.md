# Cutline

Check a shielded swap without sharing your target.

Cutline is a single-page, wallet-free browser tool for **AnomaPay on BNB Smart Chain (chainId 56)**. It fetches a fixed public quote for `10 USDT → SPYB`, builds the unsigned shielded swap payload locally inside your browser using Anoma's real WebAssembly ARM bindings, and lets you move a single local target line to see whether the final shielded output meets your minimum—without sending your target to any server, quote venue, or prover.

## 1. Try it in 30 seconds

1. Start Cutline (`npm run dev` or `npm run build && npm run preview`) and open it in a desktop or mobile browser—no wallet, login, or extension is required.
2. Wait for the live BNB Chain read and in-browser ARM WebAssembly build to settle on the initial sample target (**Below target**).
3. Drag the black handle left across the fixed output cut edge (or type an exact 18-decimal amount, or press `ArrowLeft` / `ArrowRight`).
4. Watch the verdict flip to **Above target** while the fixed **Would wrap** output stays anchored and **0 additional network requests** leave the tab.
5. Click **Trace this preview** to inspect the quote minimum, the 3 forwarded calls and 5 sample resources built in WebAssembly, and the separate BNB Chain / Galileo mainnet check.

## 2. Why the last digit matters

AnomaPay swaps on BNB Chain compare three distinct quantities: a venue's expected `buyAmount`, its quoted `minBuyAmount`, and the exact atomic integer written into the persistent shielded output resource (`M`).

- Cutline selects only the pinned **Bebop** route supported by `@anomaorg/anoma-app-sdk@2.0.1`, decodes `BebopRouter.swap` (`0x9586d0e8`) locally, and checks exact atomic equality:
  `quote.minBuyAmount === Permit2 approve amount === CU3 wrap input === CU3 owned shielded output (M)`.
- Every quantity comparison (`M − T`) runs in exact `BigInt` integer math with 18 decimals—no floating-point `Number` round-trips, so even a `0.000000000000000001 SPYB` shortfall still reports **Below target**.
- If **Fynd** is returned alongside Bebop in the quote response, its numbers appear only as a collapsed reference inside **Trace this preview** and are never used to build resources.

## 3. Where your target stays

```text
  [Read-only Network Worker]          [ARM WebAssembly Worker]          [Browser Tab RAM]
  Fixed GET /configuration/all        TransferBuilder.init (WASM)       User target T (BigInt)
  Fixed GET /swap/bsc/quote   ──port─▶ buildSwapCalls (3 calls)  ──M──▶ Exact compare (M - T)
  (4 fields only; no target T)         SwapResolver + PayloadBuilder     SVG ruler + verdict
  Fixed BSC RPC H + Galileo            (unsigned, 5 sample resources)    0 requests on edit/drag
```

- **Fixed quote parameters (4 fields only):** `sell_token` (USDT), `buy_token` (SPYB or WBNB), `sell_amount` (`10000000000000000000`), and `taker_address` (`GenericCallForwarder`). Your target `T` never enters the network worker, ARM worker, URL, storage, cookies, or logs.
- **Document CSP (`public/_headers`):** The page locks `connect-src 'none'`; outbound reads are isolated to `network.worker.js`, and `'wasm-unsafe-eval'` is restricted to `arm.worker.js` loading same-origin `index_bg.wasm`.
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
- **Separate BSC example:** Inside **Trace this preview**, Cutline independently verifies the current single-block BSC `ProtocolAdapter` state (`commitmentCount`, `latestCommitmentTreeRoot`, `paused`, pre/post block hash) and cross-checks one fixed historical public transaction (`0xf22d14aebbfe1e925700e7971ba5dd1e2ae0922b147be7364d5b70fea3ef1b70`, block `139,890,683`) between BSC RPC logs and Anoma's Galileo v2 index. This historical record is strictly isolated from your local preview.

## 5. Reproduce

Requirements: **Node.js 22+** (verified on Node 24) and npm.

```bash
npm ci
npm run typecheck      # Strict TypeScript check (tsc --noEmit)
npm test               # 60 offline tests (T01–T60) with synthetic fixtures + real ARM WASM (0 network)
npm run build          # Production bundle with network.worker.js, arm.worker.js, and index_bg.wasm
npm run test:browser   # Headless Chrome check on dist/ (live quote + real WASM + 0-request drag + viewports)
npm run test:live      # Explicitly gated read-only live mainnet checks (L1–L8)
```

- **Local development:** `npm run dev` (excludes `@anomaorg/arm-bindings` from Vite `optimizeDeps` so `index_bg.wasm` resolves cleanly as real WASM).
- **WASM MIME & cache troubleshooting:** Static hosts must serve `assets/*.wasm` with `Content-Type: application/wasm` (configured in `public/_headers`). If a host falls back to `text/html` 200, Cutline blocks comparison with **Local build unavailable** instead of falling back to quote numbers.
- **Offline test fixtures:** `tests/fixtures/synthetic.ts` contains strictly synthetic non-executable calldata and test seeds—never live quote IDs, live signatures, or private keys.
- **Optional read-only relay:** Default builds connect directly from the browser. `edge/readonly.ts` provides an opt-in, strict allowlisted Cloudflare Worker for origins where direct CORS is unavailable.

## 6. Credits, license & scope

Original Cutline code and documentation are licensed under the **MIT License** (`LICENSE`).
Third-party packages (`@anomaorg/anoma-app-sdk`, `@anomaorg/arm-bindings`, `viem`, `zod`) and pinned contract ABIs retain their upstream licenses and provenance; see `THIRD_PARTY_NOTICES.md`.

### Scope

Cutline compares a local target with a sample AnomaPay swap built from a live quote, before fees.  
It uses no funded balance and submits no order, proof or transaction.
