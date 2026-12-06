import type { NetworkConfig } from './types'

// Verified 2026-12-06 against docs.arc.io and the live RPC unless a comment says otherwise.
export const arcTestnet: NetworkConfig = {
  name: 'arc-testnet',
  chainId: 5042002, // eth_chainId returned 0x4cef52
  rpcUrl: 'https://rpc.testnet.arc.io',
  explorerUrl: 'https://explorer.testnet.arc.io', // Blockscout; /tx/ and /address/ return 200
  explorerTxPath: '/tx/',
  explorerAddressPath: '/address/',
  nativeToken: {
    symbol: 'USDC', // native gas token IS USDC: one balance, two views
    decimals: 18, // native view (gas, msg.value only)
    sdkDecimals: 18,
    isGasToken: true,
  },
  stablecoin: {
    address: '0x3600000000000000000000000000000000000000', // decimals()=6, symbol()=USDC read live
    symbol: 'USDC',
    decimals: 6, // ERC-20 view: use this for all balances, transfers and display
    standard: 'ERC-20',
    htsTokenId: null,
  },
  paymentAsset: 'stablecoin',
  // ERC-8004 proxies: live code, version 2.0.0, Reputation/Validation point at Identity.
  registries: {
    identity: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputation: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    validation: '0x8004Cb1BF31DAf7788923b405b754f57acEB4272',
  },
  features: {
    gatewayNanopayments: true, // Gateway testnet contracts are in docs.arc.io contract addresses
    cctp: true, // CCTP domain 26
    memo: true, // Memo contract documented at docs.arc.io/arc/concepts/transaction-memos
    multicallFrom: true, // Multicall3From documented at docs.arc.io/arc/concepts/batched-transactions
  },
  x402: {
    kind: 'gateway-nanopayments',
    network: 'eip155:5042002',
    facilitatorUrl: 'https://gateway-api-testnet.circle.com', // GET /v1/x402/supported lists eip155:5042002 (checked 2026-12-06)
  },
  rpc: {
    // Docs say 10,000. An explicit toBlock span of 8,000 passed; 9,999 plus "latest" drift failed.
    maxLogRange: 8000,
    pollIntervalMs: 12_000,
  },
  faucetUrl: 'https://faucet.circle.com',
  mirrorNodeUrl: null,
}
