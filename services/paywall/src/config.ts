import { loadNetwork, requireX402, type NetworkConfig } from '@config'
import { EnvError, envInt, envString, type Env } from '@phoenix/common'

export interface PaywallConfig {
  cfg: NetworkConfig
  /** Which way this network gets paid. */
  kind: 'gateway-nanopayments' | 'hedera-exact'
  network: string
  facilitatorUrl: string
  /** Where earnings go: an EVM address (Arc) or a Hedera account id. Null means ask the API for the vault owner at start. */
  payTo: string | null
  /** The price of one check in the network's asset, as a decimal such as "0.01" USDC or "0.1" HBAR. */
  price: string
  asset: { symbol: string; decimals: number }
  apiUrl: string
  host: string
  port: number
  salesFile: string
  rate: { max: number; windowMs: number }
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const HEDERA_ACCOUNT = /^0\.0\.\d{1,12}$/

export function loadPaywallConfig(env: Env): PaywallConfig {
  const cfg = loadNetwork(env)
  // Only networks with an x402 rail can sell this way. Anything else stops here.
  const x402 = requireX402(cfg)
  const hedera = x402.kind === 'hedera-exact'
  const asset = hedera ? { symbol: 'HBAR', decimals: 8 } : { symbol: 'USDC', decimals: 6 }

  const payTo = envString(env, 'PAYWALL_PAY_TO') ?? null
  if (payTo !== null && !(hedera ? HEDERA_ACCOUNT : EVM_ADDRESS).test(payTo)) {
    throw new EnvError(hedera ? 'PAYWALL_PAY_TO must be a Hedera account id such as 0.0.1234' : 'PAYWALL_PAY_TO must be an address')
  }
  const price = envString(env, 'PAYWALL_PRICE') ?? (hedera ? '0.1' : '0.01')
  const shape = new RegExp(`^\\d{1,6}(\\.\\d{1,${asset.decimals}})?$`)
  if (!shape.test(price) || Number(price) <= 0) throw new EnvError(`PAYWALL_PRICE must be an ${asset.symbol} amount such as ${hedera ? '0.1' : '0.01'}`)
  const facilitatorUrl = envString(env, 'PAYWALL_FACILITATOR_URL') ?? x402.facilitatorUrl
  if (!/^https?:\/\//.test(facilitatorUrl)) throw new EnvError('PAYWALL_FACILITATOR_URL must be an http or https address')

  return {
    cfg,
    kind: x402.kind,
    network: x402.network,
    facilitatorUrl,
    payTo,
    price,
    asset,
    apiUrl: envString(env, 'PAYWALL_API_URL') ?? 'http://127.0.0.1:8788',
    host: envString(env, 'PAYWALL_HOST') ?? '127.0.0.1',
    port: envInt(env, 'PAYWALL_PORT', 8789, { min: 0, max: 65535 }),
    salesFile: envString(env, 'PAYWALL_SALES_FILE') ?? `services/paywall/.state/${cfg.name}.sales.json`,
    rate: { max: envInt(env, 'PAYWALL_RATE_MAX', 120, { min: 1 }), windowMs: 60_000 },
  }
}
