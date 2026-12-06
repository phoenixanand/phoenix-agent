import { loadNetwork, type NetworkConfig } from '@config'
import { parseVaultAmount } from '@phoenix/adapters'
import { envBool, envInt, envString, parsePrivateKey, resolveVault, type Env, type VaultTarget } from '@phoenix/common'
import type { MonitorSettings } from './monitor'

export interface MonitorConfig {
  cfg: NetworkConfig
  target: VaultTarget
  settings: MonitorSettings
  pollMs: number
  host: string
  port: number
  stateFile: string
  freezeToken: string | undefined
  internalSecret: string | undefined
  freezeLimit: { max: number; windowMs: number }
  guardianKey: `0x${string}` | null
  telegram: { token: string; chatId: string } | null
  discordWebhook: string | null
  email: { smtpUrl: string; from: string; to: string } | null
  /** Values that must never reach a log line. */
  secrets: string[]
}

export function loadMonitorConfig(env: Env): MonitorConfig {
  const cfg = loadNetwork(env)
  const target = resolveVault(cfg, env)
  const guardianRaw = envString(env, 'GUARDIAN_PRIVATE_KEY')
  const guardianKey = guardianRaw ? parsePrivateKey(guardianRaw, 'GUARDIAN_PRIVATE_KEY') : null
  const infoMin = parseVaultAmount(cfg, envString(env, 'MONITOR_INFO_MIN') ?? '1')

  const telegramToken = envString(env, 'TELEGRAM_BOT_TOKEN')
  const telegramChat = envString(env, 'TELEGRAM_CHAT_ID')
  const smtp = envString(env, 'SMTP_URL')
  const from = envString(env, 'EMAIL_FROM')
  const to = envString(env, 'EMAIL_TO')
  const discord = envString(env, 'DISCORD_WEBHOOK_URL') ?? null
  const freezeToken = envString(env, 'MONITOR_FREEZE_TOKEN')
  const internalSecret = envString(env, 'MONITOR_INTERNAL_SECRET')

  return {
    cfg,
    target,
    pollMs: envInt(env, 'MONITOR_POLL_MS', cfg.rpc.pollIntervalMs, { min: 100 }),
    host: envString(env, 'MONITOR_HOST') ?? '127.0.0.1',
    port: envInt(env, 'MONITOR_PORT', 8787, { min: 0, max: 65535 }),
    stateFile: envString(env, 'MONITOR_STATE_FILE') ?? `services/monitor/.state/${cfg.name}.json`,
    freezeToken,
    internalSecret,
    freezeLimit: {
      max: envInt(env, 'FREEZE_RATE_LIMIT_MAX', 3, { min: 1 }),
      windowMs: envInt(env, 'FREEZE_RATE_LIMIT_WINDOW_MINUTES', 60, { min: 1 }) * 60_000,
    },
    guardianKey,
    telegram: telegramToken && telegramChat ? { token: telegramToken, chatId: telegramChat } : null,
    discordWebhook: discord,
    email: smtp && from && to ? { smtpUrl: smtp, from, to } : null,
    settings: {
      maxLogRange: envInt(env, 'MONITOR_MAX_LOG_RANGE', cfg.rpc.maxLogRange, { min: 1 }),
      infoMin: infoMin as bigint,
      alertMaxAgeSeconds: envInt(env, 'MONITOR_ALERT_MAX_AGE_SECONDS', 86_400, { min: 1 }),
      autoFreeze: {
        enabled: envBool(env, 'AUTOFREEZE_ENABLED', true),
        n: envInt(env, 'AUTOFREEZE_N', 5, { min: 1 }),
        windowMinutes: envInt(env, 'AUTOFREEZE_M_MINUTES', 10, { min: 1 }),
        onBlocked: envBool(env, 'AUTOFREEZE_ON_BLOCKED', false),
      },
      blocked: {
        n: envInt(env, 'BLOCKED_N', 3, { min: 1 }),
        windowMinutes: envInt(env, 'BLOCKED_M_MINUTES', 10, { min: 1 }),
      },
      coldStartLookback: BigInt(envInt(env, 'MONITOR_COLD_START_LOOKBACK', 5000, { min: 1 })),
      confirmations: BigInt(envInt(env, 'MONITOR_CONFIRMATIONS', 0, { min: 0 })),
      maxChunksPerTick: envInt(env, 'MONITOR_MAX_CHUNKS_PER_TICK', 50, { min: 1 }),
    },
    secrets: [
      guardianRaw,
      freezeToken,
      internalSecret,
      telegramToken,
      discord ?? undefined,
      smtp,
      envString(env, 'PHOENIX_RPC_URL'),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0),
  }
}
