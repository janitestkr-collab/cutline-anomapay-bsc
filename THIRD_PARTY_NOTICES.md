# Third-Party Notices

Cutline original application code and documentation are licensed under the MIT License (`LICENSE`).
Third-party packages, ABIs, and protocol specifications retain their original licenses and provenance:

## Runtime & Build Dependencies

- **`@anomaorg/anoma-app-sdk@2.0.1`** — Apache-2.0 License
  - Source: `https://github.com/anoma/anoma-app-sdk` (tag `v2.0.1`, commit `7358d3a0f41797b9e732872fd4b86e54166dd270`)
- **`@anomaorg/arm-bindings@2.0.0`** — Apache-2.0 License
  - Source: `https://github.com/anoma/anoma-app-sdk` (`arm-bindings`, includes compiled `index_bg.wasm`)
- **`viem@2.53.1`** — MIT License
  - Source: `https://github.com/wevm/viem`
- **`zod@4.1.13`** — MIT License
  - Source: `https://github.com/colinhacks/zod`
- **`vite`** — MIT License (build tooling)
- **`typescript`** — Apache-2.0 License (build tooling)

## Pinned Contract ABIs & Protocol References

- **Anoma ProtocolAdapter v2 (`IProtocolAdapter`, `ProtocolAdapter`, `CommitmentTree`)** — Apache-2.0 / MIT per upstream repository
  - Source: `https://github.com/anoma/pa-evm` (commit `701a468e592e5673c48bfe45e0d18c41e2af5d39`)
- **BebopRouter (`0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A`, BNB Smart Chain chainId 56)**
  - `swap` function ABI (`0x9586d0e8`) pinned from Sourcify v2 verification (`matchId=61351323`, `runtimeMatch=exact_match`) for local calldata decoding only.
  - Order field semantics reference: `https://github.com/bebop-dex/bebop-rfqa`

## Typography

Cutline uses system UI fonts (`system-ui`, `-apple-system`, `Segoe UI`, `Helvetica Neue`, `Arial`, `sans-serif`) with `font-variant-numeric: tabular-nums`. No third-party font files are bundled or loaded over the network.
