/**
 * Separated ABIs for Cutline v2 (§2.1, §3):
 * 1. Read-only BSC ProtocolAdapter state & event ABIs:
 *    - Core getters & events from anoma/pa-evm commit 701a468e592e5673c48bfe45e0d18c41e2af5d39
 *    - Verified against live BSC mainnet proxy 0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b
 *      (implementation 0x94a4615E7A8F06A5276B556Aeaf9af2B5709888B via Sourcify chain 56):
 *      commitmentCount() -> uint256, latestCommitmentTreeRoot() -> bytes32, paused() -> bool,
 *      riscZeroVerifierPaused() -> bool, commitmentTreeDepth() -> uint8.
 * 2. Local decoding ABIs:
 *    - BebopRouter.swap (0x9586d0e8) pinned from Sourcify BSC chain 56 verified contract
 *      0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A (matchId 61351323, runtimeMatch: exact_match).
 *    - Standard ERC-20 approve(address,uint256) for local generic-call verification.
 * 3. Fynd router calldata is NOT ABI-decoded (no guessed Fynd ABI); only observed 4-byte selectors are listed.
 * No ABIs are downloaded at runtime.
 */

export const PROTOCOL_ADAPTER_READ_ABI = [
  {
    type: 'function',
    name: 'commitmentCount',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'count', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'latestCommitmentTreeRoot',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'root', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'paused',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'isPaused', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'riscZeroVerifierPaused',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'isPaused', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'commitmentTreeDepth',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'depth', type: 'uint8' }],
  },
] as const;

export const TRANSACTION_EXECUTED_TOPIC_COUNT = 2 as const;
export const ACTION_EXECUTED_TOPIC_COUNT = 1 as const;

export const ACTION_EXECUTED_DATA_PARAMS = [
  { name: 'actionTreeRoot', type: 'bytes32' },
  { name: 'nullifiers', type: 'bytes32[]' },
  { name: 'consumedLogicRefs', type: 'bytes32[]' },
  { name: 'commitments', type: 'bytes32[]' },
  { name: 'createdLogicRefs', type: 'bytes32[]' },
] as const;

export const PROTOCOL_ADAPTER_EVENT_ABI = [
  {
    type: 'event',
    name: 'TransactionExecuted',
    anonymous: false,
    inputs: [
      {
        name: 'transactionId',
        type: 'bytes32',
        indexed: true,
      },
    ],
  },
  {
    type: 'event',
    name: 'ActionExecuted',
    anonymous: false,
    inputs: [
      { name: 'actionTreeRoot', type: 'bytes32', indexed: false },
      { name: 'nullifiers', type: 'bytes32[]', indexed: false },
      { name: 'consumedLogicRefs', type: 'bytes32[]', indexed: false },
      { name: 'commitments', type: 'bytes32[]', indexed: false },
      { name: 'createdLogicRefs', type: 'bytes32[]', indexed: false },
    ],
  },
] as const;

/**
 * Provenance:
 * - Source: Sourcify v2 API (https://sourcify.dev/server/v2/contract/56/0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A)
 * - Contract: BebopRouter on BNB Smart Chain (chainId 56)
 * - Match: matchId 61351323, runtimeMatch exact_match
 * - Selector: 0x9586d0e8
 */
export const BEBOP_ROUTER_SWAP_ABI = [
  {
    name: 'swap',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      { name: 'exactAmount', type: 'int256', internalType: 'int256' },
      {
        name: 'order',
        type: 'tuple',
        internalType: 'struct BebopRouterOrder',
        components: [
          { name: 'fromAmount', type: 'uint256', internalType: 'uint256' },
          { name: 'toAmount', type: 'uint256', internalType: 'uint256' },
          { name: 'limitAmount', type: 'int256', internalType: 'int256' },
          { name: 'fromToken', type: 'address', internalType: 'address' },
          { name: 'toToken', type: 'address', internalType: 'address' },
          { name: 'pmmFromToken', type: 'address', internalType: 'address' },
          { name: 'pmmToToken', type: 'address', internalType: 'address' },
          { name: 'tokensOwner', type: 'address', internalType: 'address' },
          { name: 'receiver', type: 'address', internalType: 'address' },
          { name: 'originAddress', type: 'address', internalType: 'address' },
          { name: 'oracle', type: 'address', internalType: 'address' },
          { name: 'checker', type: 'address', internalType: 'address' },
          { name: 'info', type: 'uint256', internalType: 'uint256' },
          { name: 'routerNonce', type: 'uint256', internalType: 'uint256' },
          { name: 'unsignedFlags', type: 'uint256', internalType: 'uint256' },
        ],
      },
      { name: 'extraInfo', type: 'bytes', internalType: 'bytes' },
      { name: 'routerSignature', type: 'bytes', internalType: 'bytes' },
      { name: 'bebopPmmCalldata', type: 'bytes', internalType: 'bytes' },
      {
        name: 'hooks',
        type: 'tuple[]',
        internalType: 'struct Hook[]',
        components: [
          { name: 'targetContract', type: 'address', internalType: 'address' },
          { name: 'data', type: 'bytes', internalType: 'bytes' },
          { name: 'hookSignature', type: 'bytes', internalType: 'bytes' },
          { name: 'flags', type: 'uint256', internalType: 'uint256' },
        ],
      },
    ],
    outputs: [],
  },
] as const;

export const ERC20_APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

export const GENERIC_CALLS_TUPLE_ABI = [
  {
    type: 'tuple[]',
    components: [
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
    ],
  },
] as const;

export const BEBOP_SWAP_SELECTOR = '0x9586d0e8' as const;

/**
 * Observed Fynd router selectors on BSC (2026-12-19 Stage 1 & Stage 2 probes).
 * Listed strictly as an allowlist for opaque router forwarding — internal calldata is NOT decoded.
 */
export const FYND_OBSERVED_SELECTORS = [
  '0x0c1a0ee7',
  '0x3c226834',
  '0xfe745a0f',
] as const;

export type FyndObservedSelector = (typeof FYND_OBSERVED_SELECTORS)[number];

export const TOPIC_TRANSACTION_EXECUTED =
  '0x862d83c6c5af275e697bfd4e27c8323c196b44bdd011dd9aaab6db0ec9943dce' as const;
export const TOPIC_ACTION_EXECUTED =
  '0x4ce7c1102060be4f28b229199140fdd5112d4214fe9541bc9b23541e4592cc32' as const;
