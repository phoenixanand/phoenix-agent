import type { NetworkConfig } from '@config'
import type { Env } from './env'

// The sandbox-provided RPC proxy knows chains by these names. A chain not listed there uses its public RPC.
const PROXY_NAME: Partial<Record<NetworkConfig['name'], string>> = { 'arc-testnet': 'Arc_Testnet' }

export interface RpcChoice {
  url: string
  /** True when the URL carries a token and must never be logged. */
  secret: boolean
}

/**
 * The RPC URL a backend service should use. PHOENIX_RPC_URL (already applied to `cfg.rpcUrl` by the
 * config loader) wins. Otherwise the provisioned proxy is used for chains it serves, and everything
 * else falls back to the public RPC in config. A deployed service has no proxy and uses its own URL.
 */
export function rpcFor(cfg: NetworkConfig, env: Env): RpcChoice {
  if (env.PHOENIX_RPC_URL?.trim()) return { url: cfg.rpcUrl, secret: true }
  const chain = PROXY_NAME[cfg.name]
  const base = env.RPC_PROXY_BASE_URL?.trim()
  const token = env.RPC_PROXY_TOKEN?.trim()
  const served = (env.RPC_PROXY_CHAINS ?? '').split(',').map((c) => c.trim())
  if (chain && base && token && served.includes(chain)) {
    return { url: `${base.replace(/\/+$/, '')}/api/rpc/${chain}?_rpc_token=${token}`, secret: true }
  }
  return { url: cfg.rpcUrl, secret: false }
}
