// The paid trust-check, end to end: the real payment gate, the real guarded buyer, and stand-ins for
// the two services outside this repo (Circle's Gateway facilitator and the lookup API).
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { JsonStore, silentLogger } from '@phoenix/common'
import { GuardedBuyer, RefusalError } from '@phoenix/x402'
import { createPaywall, emptySales, openApi, type SalesState } from './app'
import { gatewayGate } from './gates'

const USDC = '0x3600000000000000000000000000000000000000'
const GATEWAY = '0x0077777d7eba4688bdef3e311b846f25870a19b9'
const NETWORK = 'eip155:5042002'
const PAY_TO = privateKeyToAccount(generatePrivateKey()).address
const buyerAccount = privateKeyToAccount(generatePrivateKey())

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
const settled: { to: string; value: string }[] = []

const passport = (id: string) =>
  id === '22'
    ? { agentId: '22', agentRegistry: `${NETWORK}:0x8004A818BFB912233c491871b3d84c89A494BD9e`, exists: true, owner: PAY_TO, agentWallet: PAY_TO, reputation: { status: 'ok', result: { version: 1, score: 710, confidence: 'high', tagsRead: ['starred'], components: {}, counted: {}, reasons: [] } } }
    : { agentId: id, agentRegistry: `${NETWORK}:0x8004A818BFB912233c491871b3d84c89A494BD9e`, exists: false, owner: null, agentWallet: null, reputation: { status: 'none' } }

before(async () => {
  facilitator = await listen((req, res, body) => {
    if (req.url?.endsWith('/supported')) {
      json(res, 200, { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GATEWAY, minValiditySeconds: 604800, assets: [{ symbol: 'USDC', address: USDC, decimals: 6, authorizationVersions: ['1', '2'] }] } }], extensions: [], signers: { 'eip155:*': [] } })
      return
    }
    if (req.url?.endsWith('/settle')) {
      const { paymentPayload } = JSON.parse(body) as { paymentPayload: { payload: { authorization: { to: string; value: string; from: string } } } }
      const a = paymentPayload.payload.authorization
      if (!settleOk || a.to.toLowerCase() !== PAY_TO.toLowerCase()) {
        json(res, 200, { success: false, errorReason: 'insufficient_balance', transaction: '', network: NETWORK })
        return
      }
      settled.push({ to: a.to, value: a.value })
      json(res, 200, { success: true, transaction: `tx-${settled.length}`, network: NETWORK, payer: a.from })
      return
    }
    json(res, 200, { isValid: true })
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

async function seller(over: { rate?: { max: number; windowMs: number } } = {}) {
  const store = new JsonStore<SalesState>(join(mkdtempSync(join(tmpdir(), 'phoenix-paywall-')), 'sales.json'), emptySales)
  const gate = gatewayGate({ payTo: PAY_TO, network: NETWORK, facilitatorUrl: facilitator.url, price: '0.01' })
  const app = createPaywall({ apiUrl: api.url, payTo: PAY_TO, gate, network: NETWORK, price: '0.01', store, logger: silentLogger, ...over })
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, store, close: () => server.close() }
}

const buyer = () =>
  new GuardedBuyer({
    signer: buyerAccount,
    policy: { network: NETWORK, usdc: USDC, gatewayWallet: GATEWAY, maxPerCall: 50_000n },
    sessionBudget: 500_000n,
    allowUnknownSellers: true,
    checkSeller: null,
    validateUrl: (raw) => Promise.resolve(new URL(raw)),
  })

describe('the paid trust-check', () => {
  test('without a payment it answers 402 with the price and where to pay, and gives nothing away', async () => {
    const s = await seller()
    try {
      const res = await fetch(`${s.url}/trust-check/22`)
      assert.equal(res.status, 402)
      const header = res.headers.get('payment-required') ?? ''
      const pr = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { x402Version: number; accepts: { amount: string; payTo: string; network: string; asset: string; extra: { name: string; verifyingContract: string } }[] }
      assert.equal(pr.x402Version, 2)
      const a = pr.accepts[0]
      assert.equal(a?.amount, '10000')
      assert.equal(a?.payTo.toLowerCase(), PAY_TO.toLowerCase())
      assert.equal(a?.network, NETWORK)
      assert.equal(a?.asset.toLowerCase(), USDC)
      assert.equal(a?.extra.name, 'GatewayWalletBatched')
      assert.ok(!(await res.text()).includes('710'), 'the score must not appear before payment')
    } finally {
      s.close()
    }
  })

  test('with a valid payment it answers 200 with the verdict and score, and records the sale', async () => {
    const s = await seller()
    try {
      const r = await buyer().buy({ url: `${s.url}/trust-check/22` })
      assert.equal(r.outcome, 'paid')
      assert.equal(r.status, 200)
      const body = JSON.parse(r.body) as { agentId: string; verdict: { level: string }; score: number; registered: boolean }
      assert.equal(body.agentId, '22')
      assert.equal(body.score, 710)
      assert.equal(body.verdict.level, 'ALLOW')
      assert.equal(body.registered, true)
      assert.equal(settled[settled.length - 1]?.value, '10000')

      const stats = (await (await fetch(`${s.url}/stats`)).json()) as { count: number; total: string; recent: { payer: string; amount: string; agentId: string }[] }
      assert.equal(stats.count, 1)
      assert.equal(stats.total, '10000')
      assert.equal(stats.recent[0]?.payer.toLowerCase(), buyerAccount.address.toLowerCase())
      assert.equal(stats.recent[0]?.agentId, '22')
    } finally {
      s.close()
    }
  })

  test('an unregistered agent still costs the price and the answer is DENY', async () => {
    const s = await seller()
    try {
      const r = await buyer().buy({ url: `${s.url}/trust-check/9999` })
      const body = JSON.parse(r.body) as { verdict: { level: string; reasons: { code: string }[] }; registered: boolean }
      assert.equal(body.registered, false)
      assert.equal(body.verdict.level, 'DENY')
      assert.equal(body.verdict.reasons[0]?.code, 'unregistered')
    } finally {
      s.close()
    }
  })

  test('a bad id is a 400 and never asks for money', async () => {
    const s = await seller()
    try {
      for (const id of ['abc', '1.5', '-1', '1234567890123456789012']) {
        const res = await fetch(`${s.url}/trust-check/${id}`)
        assert.equal(res.status, 400, id)
        assert.equal(res.headers.get('payment-required'), null)
      }
    } finally {
      s.close()
    }
  })

  test('when the lookup service is down it answers 503 before asking for money', async () => {
    const s = await seller()
    apiUp = false
    try {
      const res = await fetch(`${s.url}/trust-check/22`)
      assert.equal(res.status, 503)
      assert.equal(res.headers.get('payment-required'), null)
    } finally {
      apiUp = true
      s.close()
    }
  })

  test('a payment the facilitator refuses gets no answer and records no sale', async () => {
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

  test('requests are rate limited', async () => {
    const s = await seller({ rate: { max: 3, windowMs: 60_000 } })
    try {
      const codes: number[] = []
      for (let i = 0; i < 5; i++) codes.push((await fetch(`${s.url}/health`)).status)
      assert.deepEqual(codes, [200, 200, 200, 429, 429])
    } finally {
      s.close()
    }
  })

  test('the listing description carries the live price, network and pay-to address', () => {
    const doc = openApi({ price: '0.01', network: NETWORK, payTo: PAY_TO, asset: 'USDC' })
    const op = doc.paths['/trust-check/{agentId}'].get
    assert.equal(op['x-price'], '0.01')
    assert.equal(op['x-asset'], 'USDC')
    assert.equal(op['x-network'], NETWORK)
    assert.equal(op['x-pay-to'], PAY_TO)
  })
})
