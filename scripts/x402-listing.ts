// Writes docs/x402/openapi.json: the description of the paid trust-check that a marketplace listing needs.
//
//   bun run x402:listing           write it
//   bun run x402:listing --check   CI: fail if the file is out of date; nothing is written
//
// The price, network and pay-to address come from the same place the live service reads them, so the
// listing cannot drift from what the service actually asks for. Pay-to is the vault owner from the Arc
// deployment record (a public address), unless PAYWALL_PAY_TO is set.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { loadPaywallConfig } from '../services/paywall/src/config'
import { openApi } from '../services/paywall/src/app'

const FILE = new URL('../docs/x402/openapi.json', import.meta.url)
const check = process.argv.includes('--check')

const env = { ...process.env, PHOENIX_NETWORK: 'arc-testnet' }
const conf = loadPaywallConfig(env)
const deployment = JSON.parse(readFileSync(new URL('../deployments/arc-testnet.json', import.meta.url), 'utf8')) as { owner: string }
const payTo = conf.payTo ?? deployment.owner

const doc = `${JSON.stringify(openApi({ price: conf.price, network: conf.network, payTo, asset: conf.asset.symbol }), null, 2)}\n`
if (check) {
  const current = existsSync(FILE) ? readFileSync(FILE, 'utf8') : ''
  if (current !== doc) {
    console.error('docs/x402/openapi.json is out of date. Run: bun run x402:listing')
    process.exit(1)
  }
  console.log('docs/x402/openapi.json is up to date')
} else {
  mkdirSync(new URL('../docs/x402/', import.meta.url), { recursive: true })
  writeFileSync(FILE, doc)
  console.log('wrote docs/x402/openapi.json')
}
