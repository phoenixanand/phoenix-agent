import type { NetworkConfig } from './types'

// Verified 2026-12-06 against the live Hashio RPC and the Hedera testnet mirror node
// unless a comment says otherwise.
export const hederaTestnet: NetworkConfig = {
  name: 'hedera-testnet',
  chainId: 296, // eth_chainId returned 0x128
  rpcUrl: 'https://testnet.hashio.io/api',
  // TODO-VERIFY: HashScan is a single-page app and answers curl with 404, so these paths
  // could not be checked by machine. Open one transaction link in the dashboard to confirm.
  explorerUrl: 'https://hashscan.io/testnet',
  explorerTxPath: '/transaction/',
  explorerAddressPath: '/contract/',
  nativeToken: {
    symbol: 'HBAR',
    decimals: 18, // weibar: what JSON-RPC uses (eth_getBalance, transaction value)
    sdkDecimals: 8, // tinybar: what contracts see (msg.value, balance), and the SDK and x402 use. Found live.
    isGasToken: true,
  },
  stablecoin: {
    // Long-zero EVM form of HTS 0.0.429274. decimals()=6 and symbol()=USDC read live.
    // The vault pays native HBAR, so no code path depends on this address.
    address: '0x0000000000000000000000000000000000068cda',
    symbol: 'USDC',
    decimals: 6,
    standard: 'HTS',
    // 0.0.429274 matches Circle's published testnet USDC and the mirror node.
    // 0.0.6001 was suggested but does not exist on the mirror node, so it is not used.
    htsTokenId: '0.0.429274',
  },
  paymentAsset: 'native',
  // Same proxies and same implementations as Arc (version 2.0.0). Each has an admin key,
  // so an upgrade is possible. The scoring method documents this trust assumption.
  registries: {
    identity: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputation: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    validation: '0x8004Cb1BF31DAf7788923b405b754f57acEB4272',
  },
  features: {
    gatewayNanopayments: false,
    cctp: false,
    memo: false,
    multicallFrom: false,
  },
  x402: {
    kind: 'hedera-exact',
    network: 'hedera:testnet',
    // Its /supported response lists scheme "exact" on hedera:testnet (checked 2026-12-06).
    // The fee payer is read from /supported at runtime, never stored here.
    facilitatorUrl: 'https://x402.org/facilitator',
  },
  rpc: {
    // Unfiltered eth_getLogs is capped at 1,000 blocks (a 1,001 span was rejected).
    // Address-filtered queries accepted wider spans, but the monitor stays under the cap.
    maxLogRange: 999,
    pollIntervalMs: 12_000,
  },
  // TODO-VERIFY: portal.hedera.com blocks scripted requests, so this link was not fetched.
  // It is the faucet named in the @x402/hedera package README.
  faucetUrl: 'https://portal.hedera.com/faucet',
  // Account lookups by id or EVM address. Checked 2026-12-06: the operator, owner and fee payer accounts all resolve.
  mirrorNodeUrl: 'https://testnet.mirrornode.hedera.com',
}
