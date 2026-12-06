// Shared shape for every network config. Chain values live only in config/*.ts.

export type NetworkName = 'arc-testnet' | 'hedera-testnet' | 'local'

export interface NativeToken {
  symbol: string
  /** Decimals JSON-RPC uses for balances and transaction values (Arc and Hedera: 18). */
  decimals: number
  /**
   * Decimals a contract sees for msg.value and address.balance, which are also the SDK's unit.
   * Equal to `decimals` on Arc. On Hedera it is 8 (tinybar): the JSON-RPC relay scales by 1e10.
   */
  sdkDecimals: number
  /** True when this token pays gas. */
  isGasToken: boolean
}

export interface Stablecoin {
  /** ERC-20 interface address. Null until verified or deployed. */
  address: string | null
  symbol: string
  /** Decimals of the ERC-20 interface (not the native view). */
  decimals: number
  standard: 'ERC-20' | 'HTS'
  /** Hedera token ID (0.0.x) for HTS-backed tokens, else null. */
  htsTokenId: string | null
}

export interface Registries {
  identity: string
  reputation: string
  validation: string
}

export interface Features {
  gatewayNanopayments: boolean
  cctp: boolean
  memo: boolean
  multicallFrom: boolean
}

export interface X402Config {
  kind: 'gateway-nanopayments' | 'hedera-exact'
  /** CAIP-2 network id used in x402 requirements. */
  network: string
  /** Null until verified. The fee payer is read live from the facilitator, never stored here. */
  facilitatorUrl: string | null
}

export interface RpcLimits {
  /** Largest block span one eth_getLogs call may cover. */
  maxLogRange: number
  pollIntervalMs: number
}

export interface NetworkConfig {
  name: NetworkName
  chainId: number
  rpcUrl: string
  /** Null for a local node with no explorer. */
  explorerUrl: string | null
  /** Appended to explorerUrl, then the tx hash. Starts and ends with "/". */
  explorerTxPath: string
  /** Appended to explorerUrl, then the address. Starts and ends with "/". */
  explorerAddressPath: string
  nativeToken: NativeToken
  stablecoin: Stablecoin
  /** Which asset the vault pays in: the ERC-20 stablecoin (Arc) or the native token (Hedera). */
  paymentAsset: 'stablecoin' | 'native'
  registries: Registries | null
  features: Features
  x402: X402Config | null
  rpc: RpcLimits
  faucetUrl: string | null
  /** Hedera mirror node REST address, for networks whose accounts are looked up by id. Null elsewhere. */
  mirrorNodeUrl: string | null
}
