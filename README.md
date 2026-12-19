# Cutline · Shielded Swap X-Ray

**What stays public when you make a shielded AnomaPay swap on BNB Smart Chain?**

Cutline is a single-page, wallet-free browser tool for **AnomaPay on BNB Smart Chain (chainId 56)**. Pick an amount of USDT (`10`, `50`, or `250`) and a target asset (`SPYB`, `WBNB`, `NVDAB`, or `AAPLB`). Cutline reads live quotes and current BSC `ProtocolAdapter` state, builds the unsigned shielded swap bundle locally in your browser with Anoma's real WebAssembly ARM bindings, and shows the exact line between what stays public on BSC and what enters your shielded note.

## 1. Try it in 30 seconds

```bash
npm ci
npm run build
npm run preview
```

Open the local URL in a Chromium-based browser—no wallet, login, or extension is required:

1. Start on the default **`250 USDT to SPYB`** preview (`Fynd`). Read the wrap amount (`minBuyAmount`) and the live comparison line against `Bebop`.
2. Click **`Preview Bebop`** (zero additional network requests) and follow the **`Same amount`** hairline linking the public `Permit2 approval` to the shielded `Wrap amount`—even when the off-chain headline quote drops, the wrapped amount can rise.
3. Switch the receive asset to **`AAPLB`** to inspect a single-provider route (`Fynd only for AAPLB`), then click **`Undo asset change`** to restore your previous pair and route.
4. Expand **`Proof Inspector`**:
   - **Tab 1 (`Unsigned ARM bundle`)**: inspect exact atomic `buyAmount` / `minBuyAmount` units, the 3 logical stages (`CU1 Unwrap`, `CU2 Public trade`, `CU3 Wrap`), the 3 forwarded calls inside `CU2`, local Permit2 placeholder deadline, verification limits, and copy a safe public summary.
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
| **Bebop** | `340662072212189581` (`≈0.340662 SPYB`) | `340662072212189581` (`≈0.340662 SPYB`) | `Bebop order fields checked` (`0x9586d0e8`, 1 hook unverified) |

- Switching from **Fynd** to **Bebop** on that snapshot lowers the off-chain headline quote by `0.000497216415175709 SPYB`, while increasing the verified wrap amount by **`+0.002914376471097943 SPYB`**.
- All token amounts, comparisons (`Δwrap`, `Δquote`), rounding (`≈`), and optional USD conversions are computed in exact `BigInt` integer math—no floating-point `Number` round-trips.

## 3. Worker isolation and trust boundaries

```text
  [Read-only Network Worker]          [ARM WebAssembly Worker]          [Browser Tab UI]
  GET /configuration/all              TransferBuilder.init (WASM)       Ramp Split Boundary Ledger
  GET /swap/bsc/quote   ──1-shot───▶  buildSwapCalls (3 calls)  ──pub─▶ Instant local route switch
  GET /tokens/prices      port        SwapResolver + PayloadBuilder     Two-tab Proof Inspector
  BSC RPC + Galileo v2                (5 sample resources, unsigned)    Zero network on UI thread
```

- **Strict CSP (`public/_headers`):** Document routes (`/`, `/index.html`, `/*.html`) enforce `connect-src 'none'` and `worker-src 'self'`. Only `/assets/network.worker.js` may connect to the four pinned read-only endpoints (`pay.v2.prod.heliax.app`, `galileo.v2.prod.heliax.app`, `bsc-dataseed.binance.org`, `bsc-dataseed.bnbchain.org`). Only `/assets/arm.worker.js` carries `'wasm-unsafe-eval'` with `connect-src 'self'`.
- **One-shot `MessageChannel` binding:** Verified quotes pass from `network.worker.js` directly to `arm.worker.js` over a single-use port. Raw `txData`, `quoteId`, ephemeral keyrings, witnesses, and unsigned payloads never enter UI state, logs, storage, or copied summaries.
- **Explicit data-disclosure boundaries:**
  - Quote requests reveal the selected pair and USDT amount to the AnomaPay quote service.
  - A receipt check sends the entered transaction hash to BSC RPC and sends only the decoded public `nullifiers` (never `commitments`) to Galileo v2.
  - If a real swap were submitted outside Cutline, the submitter EOA, gas payment, commitments, nullifiers, and timing correlation remain public on BNB Chain.

## 4. Pinned contracts and packages

- **Packages:** `@anomaorg/anoma-app-sdk@2.0.1`, `@anomaorg/arm-bindings@2.0.0`, `viem@2.53.1`, `zod@4.1.13`.
- **BNB Smart Chain (`chainId 56`, `eip155:56`):**
  - `ProtocolAdapter`: `0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b`
  - `ERC20Forwarder`: `0x4902fdf89caa9f5957892367fe6ef2fa65daa607`
  - `GenericCallForwarder`: `0xd6809e7fee86a353986ddda268d081559b722bcc`
  - `Permit2`: `0x000000000022D473030F116dDEE9F6B43aC78BA3`
  - `BebopRouter`: `0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A` (`0x9586d0e8`)
  - `FyndRouter`: `0xee7ece626064bda1c6afdb8a281afe44eabd3242` (`0x0c1a0ee7`, `0x3c226834`, `0xfe745a0f`)
- **Supported tokens (18 decimals):** `USDT`, `SPYB`, `WBNB`, `NVDAB`, `AAPLB`.
- **Independent example receipt:** `0xa27b9c2e305ed9f72028e8a987ef033e5173836f4963e03d48d077823e6f6c19` (BSC block `140,198,456`, 1 `ActionExecuted` + 1 `TransactionExecuted`, matched `1/1` in Galileo v2). This receipt is strictly independent of the swap preview.

## 5. Verification commands

Requires **Node.js 22+** and npm.

```bash
npm run typecheck      # Strict TypeScript check (tsc --noEmit)
npm test               # Offline unit + real ARM WASM test suite (59 tests, 0 outbound network)
npm run build          # Production build (network.worker.js, arm.worker.js, index_bg.wasm, 0 .map)
npm run test:browser   # Headless Chrome CDP verification against dist/ with _headers CSP
npm run test:live      # Read-only live mainnet integration smoke checks
```

- Static hosts must serve `assets/*.wasm` with `Content-Type: application/wasm` (configured in `public/_headers`).
- Offline fixtures in `tests/fixtures/synthetic.ts` use synthetic calldata and fixed test seeds—never live quote IDs, signatures, or private keys.

## 6. License and scope

Original Cutline source code and documentation are licensed under the **MIT License** (`LICENSE`). Upstream packages and contract ABIs retain their respective licenses (`THIRD_PARTY_NOTICES.md`).

### Scope

Local sample, fees excluded. No wallet, signature or broadcast.  
Quote requests reveal the pair and size to the provider.
