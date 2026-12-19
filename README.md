# Cutline · Shielded Swap X-Ray

**What stays public when you make a shielded AnomaPay swap on BNB Smart Chain?**

- **Live app:** [cutline.quiet-ledger-27a12e8884b5.workers.dev](https://cutline.quiet-ledger-27a12e8884b5.workers.dev)
- **Demo video (1:18, 1080p60):** [youtu.be/hgUJC3_Po8A](https://youtu.be/hgUJC3_Po8A)
- **AnomaPay:** [anomapay.app](https://anomapay.app/) · [AnomaPay Introduction](https://docs.anoma.net/anoma-pay-introduction)

Cutline is a single-page, wallet-free browser tool for **AnomaPay on BNB Smart Chain (chainId 56)**. Choose a preset or enter 1 to 100,000 USDT and select a receive token from the live BSC catalog. Cutline reads live quotes and current BSC `ProtocolAdapter` state, builds the unsigned shielded swap bundle locally in your browser with Anoma's real WebAssembly ARM bindings, and shows the exact line between what stays public on BSC and what enters your shielded note.

## 1. Try live quotes in 30 seconds · v2.7

1. Open [Cutline](https://cutline.quiet-ledger-27a12e8884b5.workers.dev) in Chromium. Keep **SPYB**, enter **42.125** USDT and press **Set**. Custom amounts accept up to 18 decimal places.
2. Open **Compare across sizes**. The highlighted row sits between 10 and 50 USDT, followed by 250. Compare the Fynd and Bebop wrap floors. Hover over a floor for the exact token amount and atomic units.
3. Pick a floor, for example **42.125 · Bebop** when available. Cutline requests a fresh quote for that size and builds the unsigned ARM bundle in your browser. Check **Matches table** or the signed change against the selected floor, then compare the public **Permit2 approval** with the shielded **Wrap amount**. If the route disappears, the preview identifies any replacement.
4. Open **All assets** and toggle **Dual-provider** to narrow the catalog by provider support. Turn it off and search for **AAPLB** to see a single-provider example. **Undo** restores the previous selection.

### Reading the comparison

Every size goes to the quote service when you open or refresh the table. Cutline ranks exact atomic floors before rounding. The lead in basis points is `(higher − lower) × 10,000 / lower`. The approximate dollar gap uses a recent token price before fees. A missing price leaves the token ranking intact. Quotes can change between the table and the preview.

**Fynd only** indicates catalog coverage. For **No quote** or **Expired**, try **Refresh sizes**. Excluded quotes show the failed check. Search by symbol, name or contract address in **All assets**. A listed provider may have no liquidity at a particular size.

### Live deployment captures (`cutline.quiet-ledger-27a12e8884b5.workers.dev`)

**42.125 USDT → SPYB** · Pick a floor to rebuild the preview. The green badges show how far the higher floor leads at each size.

[![Fynd and Bebop wrap floors across four trade sizes](docs/evidence/06-compare-sizes-1440.png)](docs/evidence/06-compare-sizes-1440.png)

| Initial live preview (`250 USDT → SPYB`, Fynd) | After 1-click switch to Bebop (`0` extra requests) |
|---|---|
| ![Cutline v2.7 live Fynd preview](docs/evidence/01-fynd-1440.png) | ![Cutline v2.7 live Bebop switch](docs/evidence/02-bebop-1440.png) |

| Proof Inspector · Tab 1 (`Unsigned ARM bundle`) | Proof Inspector · Tab 2 (`BSC receipt · Galileo 1/1`) |
|---|---|
| ![Cutline v2.7 live Proof Inspector Tab 1](docs/evidence/03-inspector-1440.png) | ![Cutline v2.7 live Proof Inspector Tab 2](docs/evidence/04-receipt-1440.png) |

[View the 390 px mobile preview](docs/evidence/05-mobile-390.png)

### Run locally and inspect a preview

To serve the same workflow locally, run the following commands and open the preview URL in Chromium.

```bash
npm ci
npm run build
npm run preview
```

When both routes are built, **Preview Bebop** or **Preview Fynd** switches between them without a network request. Open **Proof Inspector** to explore the preview.

   - **Tab 1 (`Unsigned ARM bundle`)**: inspect exact atomic `buyAmount` / `minBuyAmount` units, toggle between **`Fynd calls`** and **`Bebop calls`** inline, inspect the unified `CU1`/`CU2`/`CU3` stages and 3 forwarded calls inside `CU2`, local Permit2 placeholder deadline, verification limits, and copy a safe public summary.
   - **Tab 2 (`BSC receipt`)**: inspect live BSC `ProtocolAdapter` state (`commitmentCount`, tree depth, root, pause flags) or paste any 66-character `0x` BSC transaction hash (or click **`Use example`**) and click **`Check receipt`** to verify `ActionExecuted` / `TransactionExecuted` events against Anoma's Galileo v2 index.

## 2. Why the same number crosses the boundary

In `@anomaorg/anoma-app-sdk@2.0.1`, a shielded swap on BNB Chain builds three forwarded calls inside `CU2` (`GenericCallForwarder`) followed by the shielded wrap in `CU3` (`ERC20Forwarder` / `ProtocolAdapter`):

1. `USDT.approve(approvalTarget, sellAmount)`
2. Router swap call (`tx.to`, `tx.data`, `tx.value = 0`)
3. `BuyToken.approve(Permit2, minBuyAmount)`

The third call's public `Permit2` approval amount is the **exact same atomic integer** (`minBuyAmount`) written into the shielded note created in `CU3`:

`quote.minBuyAmount === Permit2 approve amount === CU3 wrap input === CU3 owned persistent note`

### Observed same-response example (`2026-12-19 06:15:30 UTC`, `250 USDT → SPYB`)

Values below are exact 18-decimal atomic integers from one live quote response built locally in ARM WebAssembly (illustrative observation; the app always renders live responses):

| Route | Off-chain `buyAmount` (atomic) | `minBuyAmount` / Permit2 / CU3 wrap (atomic) | Middle router check |
|---|---:|---:|---|
| **Fynd** | `341159288627365290` (`≈0.341159 SPYB`) | `337747695741091638` (`≈0.337748 SPYB`) | `Fynd router checked · call contents opaque` (`0x0c1a0ee7`) |
| **Bebop** | `340662072212189581` (`≈0.340662 SPYB`) | `340662072212189581` (`≈0.340662 SPYB`) | `Bebop order fields checked (1 hook, unverified)` (`0x9586d0e8`) |

- Switching from **Fynd** to **Bebop** on that snapshot lowers the off-chain headline quote by `0.000497216415175709 SPYB`, while increasing the verified wrap amount by **`+0.002914376471097943 SPYB`**.
- Token amounts and differences stay in `BigInt` atomic units. USD estimates use the numeric price from the API and round to cents after multiplication.

## 3. Worker isolation and trust boundaries

```text
  [Read-only Network Worker]          [ARM WebAssembly Worker]          [Browser Tab UI]
  GET /configuration/all              TransferBuilder.init (WASM)       Ramp Split Boundary Ledger
  GET /swap/bsc/quote   ──1-shot───▶  buildSwapCalls (3 calls)  ──pub─▶ Instant local route switch
  GET /tokens/prices      port        SwapResolver + PayloadBuilder     Two-tab Proof Inspector
  BSC RPC + Galileo v2                (5 sample resources, unsigned)    Zero network on UI thread
```

- **Strict CSP (`public/_headers`):** Document routes (`/`, `/index.html`, `/*.html`) enforce `connect-src 'none'` and `worker-src 'self'`. Only `/assets/network.worker.js` may connect to the four pinned read-only endpoints (`pay.v2.prod.heliax.app`, `galileo.v2.prod.heliax.app`, `bsc-dataseed.binance.org`, `bsc-dataseed.bnbchain.org`). Only `/assets/arm.worker.js` carries `'wasm-unsafe-eval'` with `connect-src 'self'`.
  - **Local preview note:** `npm run preview` (`vite preview`) serves static files from `dist/` without parsing Cloudflare `public/_headers`. The strict CSP and `application/wasm` rules in `public/_headers` are enforced on the live Cloudflare Workers deployment and verified locally by `npm run test:browser`.
- **One-shot `MessageChannel` binding:** Verified quotes pass from `network.worker.js` directly to `arm.worker.js` over a single-use port before `compare_read_ready` is posted. Raw `txData`, `quoteId`, ephemeral keyrings, witnesses, and unsigned payloads never enter UI state, logs, storage, or copied summaries.
- **Explicit data-disclosure boundaries:**
  - Quote requests reveal the selected pair and USDT amount to the AnomaPay quote service.
  - A receipt check sends the entered transaction hash to BSC RPC and sends only the decoded public `nullifiers` (never `commitments`) to Galileo v2.
  - If a real swap were submitted outside Cutline, the submitter EOA, gas payment, commitments, nullifiers, and timing correlation remain public on BNB Chain.

## 4. What changed from v1 to v2 (`v1-submitted-20261218` → `v2.0.0`)

- **Replaced the v1 local target slider** (`10 USDT`, Bebop-only threshold check) with live dual-route **`Fynd` vs `Bebop`** comparison across `10 / 50 / 250 USDT` and `SPYB / WBNB / NVDAB / AAPLB`, surfacing the real wrap-floor vs headline-quote inversion.
- **Added the Split Boundary Ledger** (`Public on BSC · GenericCallForwarder` vs `Shielded in AnomaPay · ProtocolAdapter`) linked by the **`Same amount`** bridge, plus the live `AAPLB` single-provider counterexample and one-step **`Undo`**.
- **Built a two-tab `Proof Inspector`** with isolated browser ARM WebAssembly verification (`Tab 1`, preserved as `Last observed` across expiry) and an independent dynamic BSC `ProtocolAdapter` + Galileo v2 `n/n` receipt verifier (`Tab 2`).
- **Hardened read-only isolation:** replaced the v1 edge relay (`edge/readonly.ts` now returns HTTP `410`) with direct `network.worker` / `arm.worker` isolation under strict `connect-src 'none'` document CSP.

## 5. Pinned contracts and packages

- **Packages:** `@anomaorg/anoma-app-sdk@2.0.1`, `@anomaorg/arm-bindings@2.0.0`, `viem@2.53.1`, `zod@4.1.13`.
- **BNB Smart Chain (`chainId 56`, `eip155:56`):**
  - `ProtocolAdapter`: `0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b`
  - `ERC20Forwarder`: `0x4902fdf89caa9f5957892367fe6ef2fa65daa607`
  - `GenericCallForwarder`: `0xd6809e7fee86a353986ddda268d081559b722bcc`
  - `Permit2`: `0x000000000022D473030F116dDEE9F6B43aC78BA3`
  - `BebopRouter`: `0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A` (`0x9586d0e8`)
  - `FyndRouter`: `0xee7ece626064bda1c6afdb8a281afe44eabd3242` (`0x0c1a0ee7`, `0x3c226834`, `0xfe745a0f`)
- **Pinned tokens** include BSC USDT and the four receive shortcuts. Additional outputs use their exact symbol, address and decimal count, checked again against each new configuration.
- **Independent example receipt:** `0xa27b9c2e305ed9f72028e8a987ef033e5173836f4963e03d48d077823e6f6c19` (BSC block `140,198,456`, 1 `ActionExecuted` + 1 `TransactionExecuted`, matched `1/1` in Galileo v2). This receipt is strictly independent of the swap preview.

## 6. Verification commands

Requires **Node.js 22+** and npm.

```bash
npm run typecheck      # Strict TypeScript check (tsc --noEmit)
npm test               # Offline unit + real ARM WASM test suite (0 outbound network)
npm run build          # Production build (network.worker.js, arm.worker.js, index_bg.wasm, 0 .map)
npm run test:browser   # Headless Chrome CDP verification against dist/ with _headers CSP
npm run test:live      # Read-only live mainnet integration smoke checks
```

- Static hosts must serve `assets/*.wasm` with `Content-Type: application/wasm` (configured in `public/_headers`).
- Offline fixtures in `tests/fixtures/synthetic.ts` use synthetic calldata and fixed test seeds—never live quote IDs, signatures, or private keys.

## 7. License and scope

Original Cutline source code and documentation are licensed under the **MIT License** (`LICENSE`). Upstream packages and contract ABIs retain their respective licenses (`THIRD_PARTY_NOTICES.md`).

### Scope

Local sample, fees excluded. No wallet, signature or broadcast.  
Quote requests reveal the pair and size to the provider.
