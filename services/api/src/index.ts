import { createPublicClient, createWalletClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { chainFor, createAdapter } from '@phoenix/adapters'
import { createLogger, JsonStore } from '@phoenix/common'
import { startApi, type BlockedNotice, type IdempotencyState } from './app'
import { loadApiConfig } from './config'
import { VaultIndex } from './indexer'

async function main(): Promise<void> {
  const conf = loadApiConfig(process.env)
  const logger = createLogger({ secrets: conf.secrets })
  const chain = chainFor(conf.cfg)
  const transport = http(conf.cfg.rpcUrl)
  const publicClient = createPublicClient({ chain, transport })

  // Only the operator key is loaded here. No owner key, no guardian key.
  let adapter = null
  if (conf.operatorKey && conf.agentToken) {
    const account = privateKeyToAccount(conf.operatorKey)
    if (conf.target.operator && conf.target.operator.toLowerCase() !== account.address.toLowerCase()) {
      throw new Error('OPERATOR_PRIVATE_KEY does not match the operator recorded for this vault')
    }
    adapter = createAdapter({
      cfg: conf.cfg,
      vault: conf.target.vault,
      publicClient,
      operatorClient: createWalletClient({ account, chain, transport }),
    })
  } else {
    logger.warn('OPERATOR_PRIVATE_KEY or API_AGENT_TOKEN is not set: POST /pay is disabled')
  }

  const reportBlocked = async (notice: BlockedNotice): Promise<void> => {
    if (!conf.monitorUrl || !conf.internalSecret) return
    const res = await fetch(`${conf.monitorUrl}/internal/blocked`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${conf.internalSecret}` },
      body: JSON.stringify(notice),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw new Error(`monitor answered HTTP ${res.status}`)
  }

  const index = new VaultIndex({
    publicClient,
    vault: conf.target.vault,
    startBlock: conf.target.startBlock,
    maxLogRange: conf.cfg.rpc.maxLogRange,
    lookback: 5000n,
    minIntervalMs: 3000,
    logger,
  })
  const server = await startApi({
    cfg: conf.cfg,
    vault: conf.target.vault,
    publicClient,
    index,
    adapter,
    agentToken: conf.agentToken,
    reportBlocked,
    idempotency: new JsonStore<IdempotencyState>(conf.idempotencyFile, () => ({ entries: {} })),
    payRate: conf.payRate,
    host: conf.host,
    port: conf.port,
    logger,
  })
  logger.info('api started', { network: conf.cfg.name, vault: conf.target.vault, port: server.port, payEnabled: adapter !== null })
  process.once('SIGINT', () => void server.close())
  process.once('SIGTERM', () => void server.close())
}

if (process.argv[1]?.endsWith('services/api/src/index.ts')) {
  main().catch((err: unknown) => {
    console.error('api failed to start:', err instanceof Error ? err.message : 'unknown error')
    process.exit(1)
  })
}
