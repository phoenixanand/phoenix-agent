import nodemailer from 'nodemailer'
import { createPublicClient, createWalletClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { chainFor } from '@phoenix/adapters'
import { createLogger, JsonStore } from '@phoenix/common'
import { DiscordChannel, EmailChannel, LogChannel, TelegramChannel } from './channels'
import { loadMonitorConfig } from './config'
import { AlertDispatcher } from './dispatcher'
import { Freezer } from './freezer'
import { Monitor } from './monitor'
import { startServer } from './server'
import { emptyState, type Channel } from './types'

async function main(): Promise<void> {
  const conf = loadMonitorConfig(process.env)
  const logger = createLogger({ secrets: conf.secrets })
  const chain = chainFor(conf.cfg)
  const transport = http(conf.cfg.rpcUrl)
  const publicClient = createPublicClient({ chain, transport })

  const chainId = await publicClient.getChainId()
  if (chainId !== conf.cfg.chainId) throw new Error(`RPC is on chain ${chainId}, config says ${conf.cfg.chainId}`)

  // Only the guardian key is ever loaded here. No owner key, no operator key.
  let freezer: Freezer | null = null
  if (conf.guardianKey) {
    const account = privateKeyToAccount(conf.guardianKey)
    const wallet = createWalletClient({ account, chain, transport })
    freezer = new Freezer({ publicClient, wallet, account, vault: conf.target.vault, logger })
    if (conf.target.guardian && conf.target.guardian.toLowerCase() !== account.address.toLowerCase()) {
      logger.warn('GUARDIAN_PRIVATE_KEY does not match the guardian recorded for this vault; freezes will fail')
    }
  } else {
    logger.warn('GUARDIAN_PRIVATE_KEY is not set: auto-freeze and POST /freeze are disabled')
  }

  const channels: Channel[] = [new LogChannel((line) => logger.info('alert', { alert: line }))]
  if (conf.telegram) channels.push(new TelegramChannel(conf.telegram))
  if (conf.discordWebhook) channels.push(new DiscordChannel({ webhookUrl: conf.discordWebhook }))
  if (conf.email) {
    channels.push(
      new EmailChannel({ transport: nodemailer.createTransport(conf.email.smtpUrl), from: conf.email.from, to: conf.email.to }),
    )
  }

  const store = new JsonStore(conf.stateFile, emptyState)
  const dispatcher = new AlertDispatcher(channels, () => store.data, logger)
  const monitor = new Monitor({
    cfg: conf.cfg,
    vault: conf.target.vault,
    startBlock: conf.target.startBlock,
    publicClient,
    store,
    dispatcher,
    freezer,
    logger,
    settings: conf.settings,
  })

  const server = await startServer({
    cfg: conf.cfg,
    vault: conf.target.vault,
    monitor,
    freezer,
    freezeToken: conf.freezeToken,
    internalSecret: conf.internalSecret,
    freezeLimit: conf.freezeLimit,
    host: conf.host,
    port: conf.port,
    logger,
  })
  logger.info('monitor started', {
    network: conf.cfg.name,
    vault: conf.target.vault,
    port: server.port,
    channels: dispatcher.channelNames,
    pollMs: conf.pollMs,
    maxLogRange: conf.settings.maxLogRange,
  })

  const stop = new AbortController()
  const shutdown = () => {
    stop.abort()
    void server.close()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  await monitor.run(stop.signal, conf.pollMs)
}

if (process.argv[1]?.endsWith('services/monitor/src/index.ts')) {
  main().catch((err: unknown) => {
    // Print the message only: never the config, never the environment.
    console.error('monitor failed to start:', err instanceof Error ? err.message : 'unknown error')
    process.exit(1)
  })
}
