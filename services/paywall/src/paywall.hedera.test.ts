// The paid trust-check on Hedera: HBAR, the x402 facilitator's flow (verify, answer, then settle), the real
// guarded Hedera buyer, and stand-ins for the facilitator, the lookup API and the mirror node.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePrivateKey } from 'viem/accounts'
import { JsonStore, silentLogger } from '@phoenix/common'
import { GuardedBuyer, RefusalError, createHederaSigner, hederaRail } from '@phoenix/x402'
import { createPaywall, emptySales, type SalesState } from './app'
import { hederaGate } from './gates'

const NETWORK = 'hedera:testnet'
const PAY_TO = '0.0.11759180'
const BUYER = '0.0.11763505'
const FEE_PAYER = '0.0.9185802'
const key = generatePrivateKey()
const PRICE = '10000000' // 0.1 HBAR in tinybar

const listen = (handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ server: Server; url: string }> =>
  new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString()))
      req.on('end', () => handler(req, res, body))
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }))
  })
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

let facilitator: { server: Server; url: string }
let api: { server: Server; url: string }
let apiUp = true
let settleOk = true
const verified: { payTo: string; amount: string; asset: string }[] = []
const settled: { amount: string }[] = []

const passport = (id: string) =>
  id === '22'
    ? { agentId: '22', agentRegistry: 'eip155:296:0x8004', exists: true, owner: null, agentWallet: '0x549748fa715a6639c143f33d94f335ebfb8ba19f', reputation: { status: 'ok', result: { version: 1, score: 710, confidence: 'high', tagsRead: ['starred'] } } }
    : { agentId: id, agentRegistry: 'eip155:296:0x8004', exists: false, owner: null, agentWallet: null, reputation: { status: 'none' } }

before(async () => {
  facilitator = await listen((req, res, body) => {
    if (req.url?.endsWith('/supported')) {
      json(res, 200, { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { 'hedera:*': [FEE_PAYER] } })
      return
    }
    const parsed = body ? (JSON.parse(body) as { paymentRequirements?: { payTo: string; amount: string; asset: string } }) : {}
    if (req.url?.endsWith('/verify')) {
      if (parsed.paymentRequirements) verified.push(parsed.paymentRequirements)
      json(res, 200, { isValid: true, payer: BUYER })
      return
    }
    if (req.url?.endsWith('/settle')) {
      if (!settleOk) {
        json(res, 200, { success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK })
        return
      }
      settled.push({ amount: parsed.paymentRequirements?.amount ?? '' })
      json(res, 200, { success: true, transaction: `0.0.9185802@170000000${settled.length}.000000001`, network: NETWORK, payer: BUYER, amount: parsed.paymentRequirements?.amount })
      return
    }
    json(res, 404, {})
  })
  api = await listen((req, res) => {
    if (req.url === '/health') return apiUp ? json(res, 200, { ok: true }) : json(res, 503, { ok: false })
    const m = /^\/agents\/(\d+)$/.exec(req.url ?? '')
    if (m && apiUp) return json(res, 200, passport(m[1] ?? ''))
    json(res, 404, { error: 'not_found' })
  })
})
after(() => {
  facilitator.server.close()
  api.server.close()
})

async function seller() {
  const store = new JsonStore<SalesState>(join(mkdtempSync(join(tmpdir(), 'phoenix-paywall-h-')), 'sales.json'), emptySales)
  const gate = hederaGate({ payTo: PAY_TO, network: NETWORK, facilitatorUrl: facilitator.url, priceTinybar: PRICE })
  const app = createPaywall({ apiUrl: api.url, payTo: PAY_TO, gate, network: NETWORK, price: '0.1', store, logger: silentLogger })
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, close: () => server.close() }
}

const buyer = () =>
  new GuardedBuyer({
    rail: hederaRail({
      signer: createHederaSigner({ accountId: BUYER, privateKeyHex: key, network: NETWORK }),
      policy: { network: NETWORK, asset: '0.0.0', maxPerCall: 50_000_000n },
      balance: () => Promise.resolve(1_000_000_000n),
      reserve: 100_000_000n,
      mirrorUrl: 'https://mirror.invalid',
    }),
    sessionBudget: 500_000_000n,
    allowUnknownSellers: true,
    checkSeller: null,
    validateUrl: (raw) => Promise.resolve(new URL(raw)),
  })

describe('the paid trust-check on Hedera', () => {
  test('without a payment it answers 402 naming HBAR, the price, the seller account and the fee payer', async () => {
    const s = await seller()
    try {
      const res = await fetch(`${s.url}/trust-check/22`)
      assert.equal(res.status, 402)
      const header = res.headers.get('payment-required') ?? ''
      const pr = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { x402Version: number; accepts: { scheme: string; network: string; asset: string; amount: string; payTo: string; extra: { feePayer: string } }[] }
      assert.equal(pr.x402Version, 2)
      const a = pr.accepts[0]
      assert.equal(a?.scheme, 'exact')
      assert.equal(a?.network, NETWORK)
      assert.equal(a?.asset, '0.0.0')
      assert.equal(a?.amount, PRICE)
      assert.equal(a?.payTo, PAY_TO)
      assert.equal(a?.extra.feePayer, FEE_PAYER)
      assert.ok(!(await res.text()).includes('710'))
    } finally {
      s.close()
    }
  })

  test('with a valid signed transfer it answers 200, settles after the answer, and records the sale in tinybar', async () => {
    const s = await seller()
    try {
      const before = settled.length
      const r = await buyer().buy({ url: `${s.url}/trust-check/22` })
      assert.equal(r.outcome, 'paid')
      assert.equal(r.status, 200)
      const body = JSON.parse(r.body) as { agentId: string; score: number; verdict: { level: string } }
      assert.equal(body.agentId, '22')
      assert.equal(body.score, 710)
      assert.equal(body.verdict.level, 'ALLOW')
      assert.equal(settled.length, before + 1)
      assert.equal(settled[settled.length - 1]?.amount, PRICE)
      assert.match(r.paid?.transaction ?? '', /^0\.0\.\d+@/)

      const stats = (await (await fetch(`${s.url}/stats`)).json()) as { count: number; total: string; asset: { symbol: string; decimals: number }; recent: { agentId: string; amount: string; transaction: string | null }[] }
      assert.equal(stats.count, 1)
      assert.equal(stats.total, PRICE)
      assert.deepEqual(stats.asset, { symbol: 'HBAR', decimals: 8 })
      assert.equal(stats.recent[0]?.agentId, '22')
    } finally {
      s.close()
    }
  })

  test('a bad id and a dead lookup service both answer before any money is asked for', async () => {
    const s = await seller()
    try {
      const bad = await fetch(`${s.url}/trust-check/abc`)
      assert.equal(bad.status, 400)
      assert.equal(bad.headers.get('payment-required'), null)
      apiUp = false
      const down = await fetch(`${s.url}/trust-check/22`)
      assert.equal(down.status, 503)
      assert.equal(down.headers.get('payment-required'), null)
    } finally {
      apiUp = true
      s.close()
    }
  })

  test('a lookup that fails after a payment was verified costs nothing: no settlement, no sale', async () => {
    const s = await seller()
    try {
      // The lookup service answers /health but fails the lookup itself.
      const broken = await listen((req, res) => (req.url === '/health' ? json(res, 200, { ok: true }) : json(res, 500, { error: 'boom' })))
      const store = new JsonStore<SalesState>(join(mkdtempSync(join(tmpdir(), 'phoenix-paywall-h-')), 'sales.json'), emptySales)
      const gate = hederaGate({ payTo: PAY_TO, network: NETWORK, facilitatorUrl: facilitator.url, priceTinybar: PRICE })
      const app = createPaywall({ apiUrl: broken.url, payTo: PAY_TO, gate, network: NETWORK, price: '0.1', store, logger: silentLogger })
      const server = await new Promise<Server>((resolve) => {
        const x = app.listen(0, '127.0.0.1', () => resolve(x))
      })
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const before = settled.length
      const r = await buyer().buy({ url: `${url}/trust-check/22` })
      assert.equal(r.status, 502)
      assert.match(r.body, /Nothing was charged/)
      assert.equal(settled.length, before, 'nothing was settled')
      assert.equal(store.data.count, 0)
      server.close()
      broken.server.close()
    } finally {
      s.close()
    }
  })

  test('a settlement the facilitator refuses gives the buyer no answer and records no sale', async () => {
    const s = await seller()
    settleOk = false
    try {
      await assert.rejects(buyer().buy({ url: `${s.url}/trust-check/22` }), (err: unknown) => err instanceof RefusalError && err.code === 'payment_rejected')
      assert.equal(s.store.data.count, 0)
    } finally {
      settleOk = true
      s.close()
    }
  })

  test('the facilitator is asked to verify exactly the quoted price, asset and account', async () => {
    const s = await seller()
    try {
      const before = verified.length
      await buyer().buy({ url: `${s.url}/trust-check/9999` })
      const last = verified[verified.length - 1]
      assert.ok(verified.length > before)
      assert.deepEqual({ payTo: last?.payTo, amount: last?.amount, asset: last?.asset }, { payTo: PAY_TO, amount: PRICE, asset: '0.0.0' })
    } finally {
      s.close()
    }
  })
})
