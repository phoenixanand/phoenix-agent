import type { NetworkConfig } from './types'

// Local Anvil node (default port, chain ID 31337). No registries, no explorer, no x402.
export const local: NetworkConfig = {
  name: 'local',
  chainId: 31337,
  rpcUrl: 'http://127.0.0.1:8545',
  explorerUrl: null,
  explorerTxPath: '/tx/',
  explorerAddressPath: '/address/',
  nativeToken: { symbol: 'ETH', decimals: 18, sdkDecimals: 18, isGasToken: true },
  stablecoin: {
    // A test token is deployed per run. Set PHOENIX_STABLECOIN_ADDRESS to use it.
    address: null,
    symbol: 'USDC',
    decimals: 6,
    standard: 'ERC-20',
    htsTokenId: null,
  },
  paymentAsset: 'stablecoin',
  registries: null,
  features: { gatewayNanopayments: false, cctp: false, memo: false, multicallFrom: false },
  x402: null,
  rpc: { maxLogRange: 10_000, pollIntervalMs: 1000 },
  faucetUrl: null,
  mirrorNodeUrl: null,
}
