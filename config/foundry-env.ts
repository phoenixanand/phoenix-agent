import type { NetworkConfig } from './types'

/**
 * Per-network parameters for Foundry tests and deploy scripts, derived from config.
 * `unitScale` is how many JSON-RPC value units make one contract-side unit (Hedera: 1e18 weibar / 1e8
 * tinybar = 1e10). The contract's own unit-multiple check is exercised with it in tests; deployments
 * pass 1, because the vault already counts in the unit the EVM reports.
 */
export function foundryEnv(cfg: NetworkConfig): Record<string, string> {
  const scale = 10n ** BigInt(cfg.nativeToken.decimals - cfg.nativeToken.sdkDecimals)
  return {
    PHOENIX_NETWORK: cfg.name,
    PHOENIX_PAYMENT_ASSET: cfg.paymentAsset,
    PHOENIX_STABLECOIN_DECIMALS: String(cfg.stablecoin.decimals),
    PHOENIX_NATIVE_DECIMALS: String(cfg.nativeToken.decimals),
    PHOENIX_SDK_DECIMALS: String(cfg.nativeToken.sdkDecimals),
    PHOENIX_UNIT_SCALE: scale.toString(),
  }
}
