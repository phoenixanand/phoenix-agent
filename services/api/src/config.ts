import { loadNetwork, type NetworkConfig } from '@config'
import { envInt, envString, parsePrivateKey, resolveVault, type Env, type VaultTarget } from '@phoenix/common'

export interface ApiConfig {
  cfg: NetworkConfig
  target: VaultTarget
  host: string
  port: number
  operatorKey: `0x${string}` | null
  agentToken: string | undefined
  monitorUrl: string | null
  internalSecret: string | undefined
  payRate: { max: number; windowMs: number }
  idempotencyFile: string
  secrets: string[]
}

export function loadApiConfig(env: Env): ApiConfig {
  const cfg = loadNetwork(env)
  const target = resolveVault(cfg, env)
  const operatorRaw = envString(env, 'OPERATOR_PRIVATE_KEY')
  const agentToken = envString(env, 'API_AGENT_TOKEN')
  const internalSecret = envString(env, 'MONITOR_INTERNAL_SECRET')
  const monitorUrl = envString(env, 'MONITOR_URL') ?? 'http://127.0.0.1:8787'
  return {
    cfg,
    target,
    host: envString(env, 'API_HOST') ?? '127.0.0.1',
    port: envInt(env, 'API_PORT', 8788, { min: 0, max: 65535 }),
    operatorKey: operatorRaw ? parsePrivateKey(operatorRaw, 'OPERATOR_PRIVATE_KEY') : null,
    agentToken,
    monitorUrl,
    internalSecret,
    payRate: {
      max: envInt(env, 'API_PAY_RATE_MAX', 30, { min: 1 }),
      windowMs: envInt(env, 'API_PAY_RATE_WINDOW_MINUTES', 1, { min: 1 }) * 60_000,
    },
    idempotencyFile: envString(env, 'API_STATE_FILE') ?? `services/api/.state/${cfg.name}.json`,
    secrets: [operatorRaw, agentToken, internalSecret, envString(env, 'PHOENIX_RPC_URL')].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    ),
  }
}
