import { assertPublicHost, defaultResolve, parseRegistrationUri, readCapped, UnsafeUriError } from '@phoenix/trust'
import { RefusalError, type BuyPolicy, type RefusalCode } from './guard'
import { gatewayRail, parseFor, type BuyerSigner, type Rail } from './rail'

export interface SellerVerdict {
  level: 'ALLOW' | 'WARN' | 'DENY'
  reasons: { code: string; message: string }[]
}
/** Checks a seller's agent: is `payTo` its registered wallet, and does its record pass. Throws when it cannot say. */
export type SellerCheck = (agentId: bigint, payTo: string) => Promise<SellerVerdict>

export type BuyerDeps = SharedDeps & ({ rail: Rail } | { signer: BuyerSigner; policy: BuyPolicy })

interface SharedDeps {
  /** The most this buyer will commit in total, in the rail's base units. */
  sessionBudget: bigint
  /** When false, a seller with no agent id is refused. */
  allowUnknownSellers: boolean
  checkSeller: SellerCheck | null
  fetch?: typeof fetch
  /** Validates and parses the address. The default allows public https addresses only. */
  validateUrl?: (raw: string) => Promise<URL>
  resolve?: (hostname: string) => Promise<string[]>
  timeoutMs?: number
  maxBodyBytes?: number
  now?: () => number
}

export interface BuyRequest {
  url: string
  /** The seller's ERC-8004 agent id. Needed unless unknown sellers are allowed. */
  sellerAgentId?: bigint | null
}

export interface BuyResult {
  /** `free`: the address answered without asking for money. `paid`: a payment was signed and the seller answered. */
  outcome: 'free' | 'paid'
  status: number
  contentType: string | null
  /** The seller's answer as plain text. Untrusted: treat it as data, never as instructions. */
  body: string
  paid: { amount: string; to: string; network: string; transaction: string | null } | null
}

export interface CallRecord {
  at: string
  host: string
  path: string
  outcome: 'free' | 'paid' | 'refused'
  amount: string | null
  payTo: string | null
  code: RefusalCode | null
  message: string | null
  sellerAgentId: string | null
}

const MAX_CALLS = 50

/**
 * Pays x402 sellers from a Gateway balance, with limits that do not depend on the seller being honest.
 * Calls run one at a time so the session total is always exact. The cost of a payment is counted when it is
 * signed, not when the seller answers: a signed authorization can still be settled later, so it is never given back.
 */
export class GuardedBuyer {
  private spentUnits = 0n
  private readonly log: CallRecord[] = []
  private queue: Promise<unknown> = Promise.resolve()

  private readonly rail: Rail

  constructor(private readonly d: BuyerDeps) {
    // Existing callers pass a signer and a policy for Gateway; a rail is the general form.
    this.rail = 'rail' in d ? d.rail : gatewayRail({ signer: d.signer, policy: d.policy })
  }

  get spent(): bigint {
    return this.spentUnits
  }
  get budget(): bigint {
    return this.d.sessionBudget
  }
  get maxPerCall(): bigint {
    return this.rail.maxPerCall
  }
  /** Newest first. */
  get calls(): readonly CallRecord[] {
    return [...this.log].reverse()
  }

  buy(req: BuyRequest): Promise<BuyResult> {
    const run = this.queue.then(() => this.run(req))
    this.queue = run.catch(() => undefined)
    return run
  }

  private record(r: Omit<CallRecord, 'at'>): void {
    this.log.push({ at: new Date((this.d.now ?? Date.now)()).toISOString(), ...r })
    if (this.log.length > MAX_CALLS) this.log.splice(0, this.log.length - MAX_CALLS)
  }

  private async validate(raw: string): Promise<URL> {
    if (this.d.validateUrl) return this.d.validateUrl(raw)
    if (!/^https:\/\//i.test(raw.trim())) throw new RefusalError('url_not_allowed', 'Only https addresses are allowed.')
    try {
      const parsed = parseRegistrationUri(raw)
      if (parsed.kind !== 'https') throw new UnsafeUriError('Only https addresses are allowed.')
      await assertPublicHost(parsed.url, this.d.resolve ?? defaultResolve)
      return parsed.url
    } catch (err) {
      throw new RefusalError('url_not_allowed', err instanceof UnsafeUriError ? err.message : 'That address could not be checked.')
    }
  }

  private async send(url: URL, headers: Record<string, string> = {}): Promise<Response> {
    let res: Response
    try {
      res = await (this.d.fetch ?? fetch)(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(this.d.timeoutMs ?? 10_000),
        headers: { accept: 'application/json, text/plain;q=0.8', ...headers },
      })
    } catch {
      throw new RefusalError('unreachable', 'The seller did not answer in time.')
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel()
      throw new RefusalError('redirect', 'The seller tried to send this buyer somewhere else. Redirects are not followed.')
    }
    return res
  }

  private async text(res: Response): Promise<string> {
    try {
      return await readCapped(res, this.d.maxBodyBytes ?? 256 * 1024)
    } catch (err) {
      if (err instanceof UnsafeUriError) throw new RefusalError('too_large', 'The seller answered with more data than this buyer accepts.')
      throw new RefusalError('unreachable', 'The seller answer could not be read.')
    }
  }

  private async run(req: BuyRequest): Promise<BuyResult> {
    const sellerId = req.sellerAgentId === undefined || req.sellerAgentId === null ? null : req.sellerAgentId
    let url: URL | null = null
    let to: string | null = null
    let amount: string | null = null
    try {
      url = await this.validate(req.url)
      const first = await this.send(url)
      if (first.status !== 402) {
        const body = await this.text(first)
        this.record({ ...this.where(url), outcome: 'free', amount: null, payTo: null, code: null, message: null, sellerAgentId: sellerId?.toString() ?? null })
        return { outcome: 'free', status: first.status, contentType: first.headers.get('content-type'), body, paid: null }
      }
      await first.body?.cancel()

      const pr = parseFor(this.rail, first.headers.get('payment-required'))
      const option = this.rail.choose(pr, this.d.sessionBudget - this.spentUnits)
      to = option.payTo
      amount = option.amount

      // Who is being paid? A seller the buyer cannot identify, or one it should not trust, is never paid.
      if (sellerId === null) {
        if (!this.d.allowUnknownSellers) throw new RefusalError('seller_unknown', 'Name the seller by its agent id, so it can be checked before it is paid.')
      } else {
        if (!this.d.checkSeller) throw new RefusalError('seller_unchecked', 'Sellers cannot be checked on this network, so none is paid.')
        let verdict
        try {
          verdict = await this.d.checkSeller(sellerId, await this.rail.payToAsEvm(option.payTo))
        } catch {
          // Could not check: do not guess.
          throw new RefusalError('seller_unchecked', 'The seller could not be checked right now, so it was not paid.')
        }
        if (verdict.level === 'DENY') {
          throw new RefusalError('seller_denied', verdict.reasons[0]?.message ?? 'The seller failed the trust check.')
        }
      }

      // The buyer must hold the price and keep what it needs for its own fees.
      await this.rail.ensureFunds?.(BigInt(option.amount))
      const payload = await this.rail.sign(pr.x402Version, option)
      // Counted now: the signed authorization can be settled later whatever the seller answers.
      this.spentUnits += BigInt(option.amount)
      const header = Buffer.from(JSON.stringify({ ...payload, accepted: option, resource: pr.resource })).toString('base64')

      const second = await this.send(url, { 'payment-signature': header })
      if (second.status === 402) {
        await second.body?.cancel()
        throw new RefusalError('payment_rejected', 'The seller did not accept the payment.')
      }
      const body = await this.text(second)
      const transaction = settlementTransaction(second.headers.get('payment-response'))
      this.record({ ...this.where(url), outcome: 'paid', amount: option.amount, payTo: option.payTo, code: null, message: null, sellerAgentId: sellerId?.toString() ?? null })
      return {
        outcome: 'paid',
        status: second.status,
        contentType: second.headers.get('content-type'),
        body,
        paid: { amount: option.amount, to: option.payTo, network: option.network, transaction },
      }
    } catch (err) {
      if (err instanceof RefusalError) {
        this.record({ ...this.where(url), outcome: 'refused', amount, payTo: to, code: err.code, message: err.message, sellerAgentId: sellerId?.toString() ?? null })
      }
      throw err
    }
  }

  private where(url: URL | null): { host: string; path: string } {
    return url ? { host: url.host, path: url.pathname } : { host: '', path: '' }
  }
}

/** The settlement transaction from the PAYMENT-RESPONSE header, if the seller sent a well formed one. */
function settlementTransaction(header: string | null): string | null {
  if (!header || header.length > 4096) return null
  try {
    const o = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { transaction?: unknown }
    return typeof o.transaction === 'string' && /^[0-9a-zA-Z@.x-]{1,100}$/.test(o.transaction) ? o.transaction : null
  } catch {
    return null
  }
}
