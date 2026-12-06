import express, { type NextFunction, type Request, type Response } from 'express'
import { RateLimiter, type JsonStore, type Logger } from '@phoenix/common'
import { agentVerdict, type Passport } from '@phoenix/trust'
import { PAID_ROUTE, type PaymentGate, type SaleInfo } from './gates'

export interface Sale {
  at: string
  payer: string
  /** USDC base units. */
  amount: string
  network: string
  transaction: string | null
  agentId: string
}

export interface SalesState {
  version: 1
  count: number
  /** Total earned, USDC base units, as a decimal string. */
  total: string
  recent: Sale[]
}
export const emptySales = (): SalesState => ({ version: 1, count: 0, total: '0', recent: [] })

export interface PaywallOptions {
  /** The API that knows how to look an agent up. */
  apiUrl: string
  /** Where the money goes. Public: no key for it lives on any server. */
  payTo: string
  /** How a payment is asked for and taken: Circle Gateway on Arc, or HBAR on Hedera. */
  gate: PaymentGate
  /** CAIP-2 id, for example eip155:5042002 or hedera:testnet. */
  network: string
  /** Per check in the gate's asset, like "0.01" USDC or "0.1" HBAR. */
  price: string
  store: JsonStore<SalesState>
  logger: Logger
  fetch?: typeof fetch
  now?: () => number
  rate?: { max: number; windowMs: number }
}

const MAX_RECENT = 50
const idOf = (req: Request): string => {
  const v = req.params.agentId
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '')
}

/** The OpenAPI description a marketplace listing needs. Built from the live settings so it cannot drift. */
export function openApi(o: Pick<PaywallOptions, 'price' | 'network' | 'payTo'> & { asset: string }) {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Phoenix agent trust-check',
      version: '1.0.0',
      description: 'Pay per call for a verdict (ALLOW, WARN or DENY) and a 0 to 1000 reputation score for an ERC-8004 agent, with the reasons. Payment is an x402 micropayment: a gasless USDC nanopayment through Circle Gateway on Arc, or HBAR on Hedera.',
    },
    paths: {
      '/trust-check/{agentId}': {
        get: {
          summary: 'Check one agent',
          'x-price': o.price,
          'x-asset': o.asset,
          'x-network': o.network,
          'x-pay-to': o.payTo,
          parameters: [{ name: 'agentId', in: 'path', required: true, schema: { type: 'string', pattern: '^[0-9]{1,18}$' }, description: 'The ERC-8004 agent id.' }],
          responses: {
            '200': { description: 'The verdict and score.' },
            '400': { description: 'The agent id is not a whole number. Nothing was charged.' },
            '402': { description: 'Payment required. The PAYMENT-REQUIRED header lists the price and where to pay.' },
            '503': { description: 'The lookup service is not reachable. Nothing was charged.' },
          },
        },
      },
    },
  }
}

export function createPaywall(o: PaywallOptions) {
  const now = o.now ?? Date.now
  const doFetch = o.fetch ?? fetch
  const limiter = new RateLimiter(o.rate?.max ?? 120, o.rate?.windowMs ?? 60_000, now)
  const app = express()
  app.disable('x-powered-by')

  app.use((req: Request, res: Response, next: NextFunction) => {
    const limited = limiter.hit(req.ip ?? 'unknown')
    if (limited) {
      res.setHeader('retry-after', String(Math.ceil(limited.retryAfterMs / 1000)))
      res.status(429).json({ error: 'rate_limited', message: 'too many requests, slow down' })
      return
    }
    next()
  })

  app.get('/health', (_req, res) => {
    res.json({ ok: true, network: o.network, price: o.price, asset: o.gate.asset.symbol, payTo: o.payTo })
  })
  app.get('/openapi.json', (_req, res) => {
    res.json(openApi({ price: o.price, network: o.network, payTo: o.payTo, asset: o.gate.asset.symbol }))
  })
  app.get('/stats', (_req, res) => {
    const s = o.store.data
    res.json({ network: o.network, price: o.price, asset: o.gate.asset, payTo: o.payTo, count: s.count, total: s.total, recent: s.recent.slice(-20).reverse() })
  })

  // Before any money is asked for: a bad id and a dead lookup service must cost nothing.
  const beforePayment = async (req: Request, res: Response, next: NextFunction) => {
    const id = idOf(req)
    if (!/^\d{1,18}$/.test(id)) {
      res.status(400).json({ error: 'invalid_request', message: 'agentId must be a whole number. Nothing was charged.' })
      return
    }
    try {
      const up = await doFetch(`${o.apiUrl}/health`, { signal: AbortSignal.timeout(2000) })
      await up.body?.cancel()
      if (!up.ok) throw new Error(`HTTP ${up.status}`)
    } catch {
      res.status(503).json({ error: 'unavailable', message: 'The lookup service is not reachable right now. Nothing was charged.' })
      return
    }
    next()
  }

  app.get(PAID_ROUTE, beforePayment, o.gate.require(), async (req: Request, res: Response) => {
    const agentId = idOf(req)
    const payment = (req as Request & { payment?: { payer: string; amount: string; network: string; transaction?: string } }).payment
    try {
      const r = await doFetch(`${o.apiUrl}/agents/${agentId}`, { signal: AbortSignal.timeout(30_000), headers: { accept: 'application/json' } })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const passport = (await r.json()) as Passport
      const verdict = agentVerdict({ exists: passport.exists, agentWallet: passport.agentWallet, reputation: passport.reputation })
      if (payment && !o.gate.settlesAfterAnswer) record({ payer: payment.payer, amount: payment.amount, network: payment.network, transaction: payment.transaction ?? null, agentId })
      res.json({
        agentId,
        registry: passport.agentRegistry,
        registered: passport.exists,
        agentWallet: passport.agentWallet,
        verdict: { level: verdict.level, reasons: verdict.reasons },
        score: verdict.score,
        confidence: passport.reputation.status === 'ok' ? passport.reputation.result.confidence : null,
        method: passport.reputation.status === 'ok' ? { version: passport.reputation.result.version, tagsRead: passport.reputation.result.tagsRead } : null,
        checkedAt: new Date(now()).toISOString(),
      })
    } catch (err) {
      o.logger.error('paid check failed', { agentId, payer: payment?.payer, transaction: payment?.transaction, error: err instanceof Error ? err.message : 'unknown' })
      if (o.gate.settlesAfterAnswer) {
        // The payment is only submitted when the answer is a success, so nothing was charged.
        res.status(502).json({ error: 'lookup_failed', message: 'The lookup failed. Nothing was charged.' })
        return
      }
      // This gate settled first. Say so plainly and keep a record, so it can be sorted out.
      if (payment) record({ payer: payment.payer, amount: payment.amount, network: payment.network, transaction: payment.transaction ?? null, agentId })
      res.status(502).json({ error: 'lookup_failed', message: 'The payment was taken but the lookup failed. Ask the seller to refund it, quoting the transaction.', transaction: payment?.transaction ?? null })
    }
  })

  const record = (p: SaleInfo) => {
    const s = o.store.data
    s.count += 1
    s.total = (BigInt(s.total) + BigInt(p.amount)).toString()
    s.recent.push({ at: new Date(now()).toISOString(), payer: p.payer, amount: p.amount, network: p.network, transaction: p.transaction, agentId: p.agentId })
    if (s.recent.length > MAX_RECENT) s.recent.splice(0, s.recent.length - MAX_RECENT)
    o.store.save()
    o.logger.info('check sold', { agentId: p.agentId, payer: p.payer, amount: p.amount, transaction: p.transaction })
  }
  // A gate that settles after the answer reports its sales here.
  o.gate.onSale(record)

  // Anything unexpected is a plain 500, never a stack trace.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    o.logger.error('paywall error', { error: err instanceof Error ? err.message : 'unknown' })
    if (!res.headersSent) res.status(500).json({ error: 'internal', message: 'something went wrong' })
  })

  return app
}
