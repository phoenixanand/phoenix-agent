import { parseUnits } from 'viem'
import { createLogger, JsonStore } from '@phoenix/common'
import { mirrorAccount } from '@phoenix/x402'
import { createPaywall, emptySales, type SalesState } from './app'
import { loadPaywallConfig } from './config'
import { gatewayGate, hederaGate } from './gates'

async function main(): Promise<void> {
  const conf = loadPaywallConfig(process.env)
  const logger = createLogger({ secrets: [] })

  // Earnings go to the vault owner unless an address is set. The owner address is public.
  let payTo = conf.payTo
  if (!payTo) {
    const res = await fetch(`${conf.apiUrl}/vault`, { signal: AbortSignal.timeout(15_000) }).catch(() => null)
    const owner = res?.ok ? ((await res.json()) as { owner?: string }).owner : undefined
    if (!owner) throw new Error(`could not read the vault owner from ${conf.apiUrl}. Start the API first, or set PAYWALL_PAY_TO`)
    payTo = owner
    if (conf.kind === 'hedera-exact') {
      // Hedera pays accounts, not EVM addresses. The owner must already have an account.
      const account = await mirrorAccount(conf.cfg.mirrorNodeUrl as string, owner)
      if (!account) throw new Error('the vault owner has no Hedera account yet. Send it some HBAR, or set PAYWALL_PAY_TO')
      payTo = account.account
    }
  }

  const gate =
    conf.kind === 'hedera-exact'
      ? hederaGate({ payTo, network: conf.network, facilitatorUrl: conf.facilitatorUrl, priceTinybar: parseUnits(conf.price, conf.asset.decimals).toString() })
      : gatewayGate({ payTo, network: conf.network, facilitatorUrl: conf.facilitatorUrl, price: conf.price })

  const app = createPaywall({
    apiUrl: conf.apiUrl,
    payTo,
    gate,
    network: conf.network,
    price: conf.price,
    store: new JsonStore<SalesState>(conf.salesFile, emptySales),
    logger,
    rate: conf.rate,
  })
  const server = app.listen(conf.port, conf.host, () => {
    logger.info('paywall started', { network: conf.cfg.name, rail: conf.kind, host: conf.host, port: conf.port, price: `${conf.price} ${conf.asset.symbol}`, payTo, facilitator: conf.facilitatorUrl })
  })
  const stop = () => server.close()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (process.argv[1]?.endsWith('services/paywall/src/index.ts')) {
  main().catch((err: unknown) => {
    console.error('paywall failed to start:', err instanceof Error ? err.message : 'unknown error')
    process.exit(1)
  })
}
