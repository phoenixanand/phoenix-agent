// Prints shell exports for Foundry tests, driven by config.
// Usage: eval "$(bun run config/export-foundry.ts arc-testnet)" && forge test
import { ConfigError, loadNetwork } from './index'
import { foundryEnv } from './foundry-env'

try {
  const name = process.argv[2] ?? process.env.PHOENIX_NETWORK
  const cfg = loadNetwork({ PHOENIX_NETWORK: name })
  for (const [k, v] of Object.entries(foundryEnv(cfg))) console.log(`export ${k}=${v}`)
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`config error: ${err.message}`)
    process.exit(1)
  }
  throw err
}
