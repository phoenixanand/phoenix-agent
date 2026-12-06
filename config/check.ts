// Prints the active network config and fails if it is invalid.
// Usage: PHOENIX_NETWORK=arc-testnet bun run config:check
import { ConfigError, capabilities, loadNetwork, requirePaymentAsset } from './index'

try {
  const cfg = loadNetwork()
  const asset = requirePaymentAsset(cfg)
  console.log(`network: ${cfg.name} (chain ${cfg.chainId})`)
  console.log(`rpc: ${new URL(cfg.rpcUrl).origin}`)
  console.log(`pays in: ${asset.symbol} (${asset.kind})`)
  console.log('capabilities:', capabilities(cfg))
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`config error: ${err.message}`)
    process.exit(1)
  }
  throw err
}
