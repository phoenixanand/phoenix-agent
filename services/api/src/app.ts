import { randomUUID } from 'node:crypto'
import { parseUnits, type Address, type PublicClient } from 'viem'
import { addressUrl, capabilities, txUrl, type NetworkConfig } from '@config'
import {
  AdapterError,
  approvalTypedData,
  categoryId,
  erc20VaultAbi,
  formatVaultAmount,
  jsonTypedData,
  parseVaultAmount,
  readVaultState,
  rejectionTypedData,
  vaultDecimals,
  vaultUnits,
  type PaymentAdapter,
  type VaultRevert,
  type WindowState,
} from '@phoenix/adapters'
import {
  bearerMatches,
  HttpError,
  RateLimiter,
  startJsonServer,
  type JsonStore,
  type Logger,
  type RunningServer,
} from '@phoenix/common'
import type { Passport, Verdict } from '@phoenix/trust'
import { RefusalError } from '@phoenix/x402'
import { TooManyPendingError, type ApprovalBook, type ApprovalReason, type ApprovalRecord } from './approvals'
import type { VaultIndex } from './indexer'
import type { TrustGate } from './trustGate'
import type { X402Service } from './x402'

export interface IdempotencyState {
  entries: Record<string, { at: number; status: 'pending' | 'done'; response?: { status: number; body: unknown } }>
}

export interface BlockedNotice {
  id: string
  to: string
  amount: string
  category: string
  reason: string
  message: string
}

/** What the monitor is told when a payment is waiting for the owner. */
export interface ApprovalNotice {
  id: string
  to: string
  amount: string
  category: string
  reasons: string[]
  expiresAt: string
}

export interface ApiOptions {
  cfg: NetworkConfig
  vault: Address
  publicClient: PublicClient
  index: VaultIndex
  /** Null when no operator key is set: /pay then refuses everything. */
  adapter: PaymentAdapter | null
  agentToken: string | undefined
  /** Tells the monitor about a refused payment. Failure here never changes the answer to the agent. */
  reportBlocked: (notice: BlockedNotice) => Promise<void>
  idempotency: JsonStore<IdempotencyState>
  /** Looks an agent up in the identity registry. Null when this network has no registry. */
  passports?: ((agentId: bigint) => Promise<Passport>) | null
  /** The agent id this vault's operator is registered as, when the owner has set one. */
  agentId?: string | null
  /** The check in front of every payment. Leave it out only in tests: a real server always has one. */
  trust?: TrustGate | null
  /** The thresholds the check uses, so the dashboard can draw them. */
  trustPolicy?: { requireAgent: boolean; denyBelow: number; allowAbove: number }
  /** The agent's way to pay other x402 APIs from a Gateway balance. Null when this network or key setup cannot. */
  x402?: X402Service | null
  /** Why x402 is off, shown to the owner. */
  x402Off?: string
  /** Where payments that need the owner wait. Leave it out and those payments are refused instead. */
  approvals?: ApprovalBook | null
  /** Tells the monitor a payment is waiting for the owner. Failure here never changes the answer to the agent. */
  reportApproval?: (notice: ApprovalNotice) => Promise<void>
  payRate: { max: number; windowMs: number }
  host: string
  port: number
  logger: Logger
  now?: () => number
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const ID = /^[A-Za-z0-9_.:-]{1,80}$/

const revertBody = (revert: VaultRevert) => ({
  name: revert.name ?? 'UnknownRevert',
  message: revert.message,
  args: revert.args.map((a) => (typeof a === 'bigint' ? a.toString() : a)),
})

export interface VerdictRecord {
  at: string
  requestId: string
  to: string
  amount: string
  category: string
  payeeAgentId: string | null
  level: Verdict['level']
  score: number | null
  reasons: Verdict['reasons']
}

export function startApi(o: ApiOptions): Promise<RunningServer> {
  const now = o.now ?? Date.now
  const payLimiter = new RateLimiter(o.payRate.max, o.payRate.windowMs, now)
  const badAuth = new RateLimiter(20, 10 * 60_000, now)
  // A lookup can make the API fetch a file from a URL an agent chose, so it is rate limited and cached.
  const agentLimiter = new RateLimiter(30, 60_000, now)
  const passportCache = new Map<string, { at: number; passport: Passport }>()
  const PASSPORT_TTL_MS = 5 * 60_000
  // The last payment checks, newest last. Held in memory: it is a recent-activity view, not a record.
  const verdicts: VerdictRecord[] = []
  const symbol = o.cfg.paymentAsset === 'native' ? o.cfg.nativeToken.symbol : o.cfg.stablecoin.symbol
  const display = (units: bigint) => `${formatVaultAmount(o.cfg, vaultUnits(units))} ${symbol}`
  let queue: Promise<unknown> = Promise.resolve()
  // One payment at a time: a single operator key must never race its own nonce.
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job, job)
    queue = run.catch(() => undefined)
    return run
  }

  // Signatures are checked against the vault's owner, which never changes (the contract has no transfer).
  let ownerCache: Address | null = null
  const vaultOwner = async (): Promise<Address> => {
    ownerCache ??= await o.publicClient.readContract({ address: o.vault, abi: erc20VaultAbi, functionName: 'owner' })
    return ownerCache
  }
  const approvalLimiter = new RateLimiter(20, 60_000, now)
  const badSignature = new RateLimiter(10, 10 * 60_000, now)
  const typedFor = (a: ApprovalRecord) => ({
    approve: approvalTypedData({
      chainId: o.cfg.chainId,
      vault: o.vault,
      operator: a.operator,
      to: a.to,
      amount: BigInt(a.amount),
      category: a.category,
      nonce: BigInt(a.nonce),
      deadline: BigInt(a.deadline),
    }),
    reject: rejectionTypedData({ chainId: o.cfg.chainId, vault: o.vault, approvalId: a.id, nonce: BigInt(a.nonce) }),
  })
  const approvalView = (a: ApprovalRecord) => {
    const typed = typedFor(a)
    return {
      id: a.id,
      requestId: a.requestId,
      status: a.status,
      to: a.to,
      amount: a.amount,
      amountText: display(BigInt(a.amount)),
      category: a.category,
      payeeAgentId: a.payeeAgentId,
      reasons: a.reasons,
      verdict: a.verdict,
      operator: a.operator,
      nonce: a.nonce,
      deadline: a.deadline,
      createdAt: new Date(a.createdAt).toISOString(),
      expiresAt: new Date(a.expiresAt).toISOString(),
      decidedAt: a.decidedAt === null ? null : new Date(a.decidedAt).toISOString(),
      txHash: a.txHash,
      explorerUrl: a.txHash ? txUrl(o.cfg, a.txHash) : null,
      failure: a.failure,
      // Only an open request can still be signed.
      ...(a.status === 'pending' ? { approve: jsonTypedData(typed.approve), reject: jsonTypedData(typed.reject) } : {}),
    }
  }
  const requireBook = (): ApprovalBook => {
    if (!o.approvals) throw new HttpError(404, 'approvals_unavailable', 'owner approvals are not enabled on this server')
    return o.approvals
  }
  const readSignature = (body: unknown): `0x${string}` => {
    const sig = (body as { signature?: unknown } | null)?.signature
    if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130,4000}$/.test(sig) || sig.length % 2 !== 0) {
      throw new HttpError(400, 'invalid_request', '"signature" must be the owner wallet signature as a hex string')
    }
    return sig as `0x${string}`
  }
  const openApproval = (id: string): ApprovalRecord => {
    const a = requireBook().get(id)
    if (!a) throw new HttpError(404, 'not_found', 'no such request')
    if (a.status === 'expired') throw new HttpError(410, 'expired', 'this request has expired and can no longer be approved')
    if (a.status !== 'pending') throw new HttpError(409, 'not_pending', `this request is already ${a.status}`)
    return a
  }
  const checkSigner = async (ip: string, ok: () => Promise<boolean>): Promise<void> => {
    const limited = approvalLimiter.hit(ip)
    if (limited) throw new HttpError(429, 'rate_limited', 'too many attempts, slow down', { 'retry-after': String(Math.ceil(limited.retryAfterMs / 1000)) })
    let valid = false
    try {
      valid = await ok()
    } catch {
      valid = false
    }
    if (!valid) {
      if (badSignature.hit(ip)) throw new HttpError(429, 'too_many_attempts', 'too many bad signatures, try later')
      throw new HttpError(401, 'invalid_signature', 'that signature is not from the vault owner')
    }
  }
  // Even with the owner's approval these would fail, so there is no point asking the owner.
  const approvalWouldFail = async (amount: bigint, category: string): Promise<string | null> => {
    await o.index.sync().catch(() => undefined)
    const state = await readVaultState(o.publicClient, o.vault, [...o.index.categoryIds])
    const room = (w: WindowState) => (w.cap > w.spent ? w.cap - w.spent : 0n)
    if (amount > state.balance) return 'The vault does not hold enough to pay this, even with an approval.'
    if (amount > room(state.hourly)) return 'This is more than the hourly budget has left, and an approval does not lift budgets.'
    if (amount > room(state.daily)) return 'This is more than the daily budget has left, and an approval does not lift budgets.'
    const id = categoryId(category).toLowerCase()
    const cat = state.categories.find((c) => c.categoryId?.toLowerCase() === id)
    if (!cat) return 'This category is not set up in the vault.'
    if (amount > room(cat)) return 'This is more than the category budget has left, and an approval does not lift budgets.'
    return null
  }

  const x402Limiter = new RateLimiter(30, 60_000, now)
  // The same door as POST /pay: a token, and repeated wrong guesses are cut off.
  const authAgent = (ctx: { ip: string; headers: Record<string, string | string[] | undefined> }) => {
    if (!o.agentToken) throw new HttpError(503, 'pay_disabled', 'this door is not enabled on this server')
    if (badAuth.hit(ctx.ip) && !bearerMatches(ctx.headers, o.agentToken)) throw new HttpError(429, 'too_many_attempts', 'too many failed attempts, try later')
    if (!bearerMatches(ctx.headers, o.agentToken)) throw new HttpError(401, 'unauthorized', 'missing or wrong token')
    const limited = x402Limiter.hit('x402')
    if (limited) throw new HttpError(429, 'rate_limited', 'too many requests, slow down', { 'retry-after': String(Math.ceil(limited.retryAfterMs / 1000)) })
  }
  const requireX402 = (): X402Service => {
    if (!o.x402) throw new HttpError(404, 'x402_unavailable', o.x402Off ?? 'x402 payments are not available here')
    return o.x402
  }
  // Has the owner made the vault able to fund the buyer? The operator must be an allowed payee and "x402" a category.
  const floatSetup = async (buyer: Address) => {
    try {
      const [allowed, category] = await Promise.all([
        o.publicClient.readContract({ address: o.vault, abi: erc20VaultAbi, functionName: 'allowed', args: [buyer] }),
        o.publicClient.readContract({ address: o.vault, abi: erc20VaultAbi, functionName: 'categories', args: [categoryId('x402')] }),
      ])
      return { category: 'x402', buyerAllowed: allowed, categorySet: category[0] }
    } catch {
      return { category: 'x402', buyerAllowed: null, categorySet: null }
    }
  }

  return startJsonServer({
    host: o.host,
    port: o.port,
    logger: o.logger,
    maxBodyBytes: 4 * 1024,
    routes: {
      'GET /health': () => ({
        status: 200,
        body: { ok: true, network: o.cfg.name, vault: o.vault, indexedTo: o.index.lastBlock, head: o.index.head, payEnabled: o.adapter !== null && !!o.agentToken, trustGate: o.trust != null },
      }),

      'GET /config': () => ({
        status: 200,
        body: {
          network: { name: o.cfg.name, chainId: o.cfg.chainId, explorerUrl: o.cfg.explorerUrl, faucetUrl: o.cfg.faucetUrl, nativeSymbol: o.cfg.nativeToken.symbol },
          vault: o.vault,
          vaultUrl: addressUrl(o.cfg, o.vault),
          paymentAsset: o.cfg.paymentAsset,
          units: { decimals: vaultDecimals(o.cfg), symbol },
          capabilities: capabilities(o.cfg),
          agentId: o.agentId ?? null,
          approvals: o.approvals != null,
          x402: o.x402 != null,
          trust: { enforced: o.trust != null, ...(o.trustPolicy ?? { requireAgent: false, denyBelow: 0, allowAbove: 0 }) },
        },
      }),

      'GET /agents/:agentId': async (ctx) => {
        if (!o.passports) throw new HttpError(404, 'identity_unavailable', 'agent identity is not available on this network')
        const limited = agentLimiter.hit(ctx.ip)
        if (limited) {
          throw new HttpError(429, 'rate_limited', 'too many lookups, slow down', { 'retry-after': String(Math.ceil(limited.retryAfterMs / 1000)) })
        }
        const raw = ctx.params.agentId ?? ''
        if (!/^\d{1,18}$/.test(raw)) throw new HttpError(400, 'invalid_request', 'agentId must be a whole number')
        const key = BigInt(raw).toString()
        const cached = passportCache.get(key)
        if (cached && now() - cached.at < PASSPORT_TTL_MS) return { status: 200, body: cached.passport }
        try {
          const passport = await o.passports(BigInt(key))
          if (passportCache.size >= 200) passportCache.clear()
          passportCache.set(key, { at: now(), passport })
          return { status: 200, body: passport }
        } catch (err) {
          // Fail closed: if the registry cannot be read, say so. Never report "not registered" by guessing.
          o.logger.warn('identity lookup failed', { agentId: key, error: err instanceof Error ? err.message : 'unknown' })
          throw new HttpError(502, 'registry_unavailable', 'could not read the identity registry')
        }
      },

      'GET /verdicts': () => ({ status: 200, body: { verdicts: [...verdicts].reverse() } }),

      'GET /vault': async () => {
        await o.index.sync().catch((err: unknown) => o.logger.warn('index sync failed', { error: err instanceof Error ? err.message : 'unknown' }))
        const state = await readVaultState(o.publicClient, o.vault, [...o.index.categoryIds])
        const lastFreeze = o.index.freezes[o.index.freezes.length - 1] ?? null
        return {
          status: 200,
          body: {
            ...state,
            units: { decimals: vaultDecimals(o.cfg), symbol },
            text: { balance: display(state.balance), ceiling: display(state.ceiling) },
            lastFreezeEvent: lastFreeze && { ...lastFreeze, explorerUrl: txUrl(o.cfg, lastFreeze.txHash) },
          },
        }
      },

      'GET /payments': async (ctx) => {
        await o.index.sync().catch((err: unknown) => o.logger.warn('index sync failed', { error: err instanceof Error ? err.message : 'unknown' }))
        const limitRaw = Number(ctx.query.get('limit') ?? '50')
        const limit = Number.isInteger(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50
        const rows = [...o.index.payments].reverse().slice(0, limit).map((p) => ({ ...p, amountText: display(BigInt(p.amount)), explorerUrl: txUrl(o.cfg, p.txHash) }))
        return { status: 200, body: { payments: rows, indexedTo: o.index.lastBlock } }
      },

      'GET /x402': async () => {
        if (!o.x402) return { status: 200, body: { enabled: false, reason: o.x402Off ?? 'x402 payments are not available on this network.' } }
        const [status, float] = await Promise.all([o.x402.status(), floatSetup(o.x402.evmAddress)])
        return { status: 200, body: { enabled: true, network: o.cfg.x402?.network ?? null, ...status, float } }
      },

      // Move USDC from the buyer's wallet into its Gateway balance. The wallet is topped up from the vault by an
      // ordinary payment under the "x402" category, so the vault's own limits bound how much can ever arrive.
      'POST /x402/deposit': async (ctx) => {
        authAgent(ctx)
        const x = requireX402()
        const raw = (ctx.body as { amount?: unknown } | null)?.amount
        if (typeof raw !== 'string' || !/^\d{1,9}(\.\d{1,6})?$/.test(raw)) throw new HttpError(400, 'invalid_request', '"amount" must be a USDC amount such as "1.5"')
        const amount = parseUnits(raw, 6)
        return serial(async () => {
          try {
            const r = await x.deposit(amount)
            o.logger.info('moved USDC into the Gateway balance', { amount: raw, depositTxHash: r.depositTxHash })
            return { status: 200, body: { status: 'deposited', amount: raw, approvalTxHash: r.approvalTxHash, depositTxHash: r.depositTxHash, explorerUrl: txUrl(o.cfg, r.depositTxHash) } }
          } catch (err) {
            if (err instanceof RangeError) return { status: 422, body: { status: 'refused', message: err.message } }
            o.logger.error('deposit failed', { error: err instanceof Error ? err.message : 'unknown' })
            return { status: 502, body: { status: 'failed', message: 'the deposit did not complete; check the explorer before trying again' } }
          }
        })
      },

      'POST /x402/fetch': async (ctx) => {
        authAgent(ctx)
        const x = requireX402()
        const b = (ctx.body ?? {}) as { url?: unknown; sellerAgentId?: unknown }
        if (typeof b.url !== 'string' || b.url.length === 0 || b.url.length > 2000) throw new HttpError(400, 'invalid_request', '"url" must be an https address')
        let sellerAgentId: bigint | null = null
        if (b.sellerAgentId !== undefined && b.sellerAgentId !== null) {
          const rawId = typeof b.sellerAgentId === 'number' ? String(b.sellerAgentId) : b.sellerAgentId
          if (typeof rawId !== 'string' || !/^\d{1,18}$/.test(rawId)) throw new HttpError(400, 'invalid_request', '"sellerAgentId" must be a whole number')
          sellerAgentId = BigInt(rawId)
        }
        try {
          const r = await x.buy({ url: b.url, sellerAgentId })
          o.logger.info('x402 call', { outcome: r.outcome, status: r.status, amount: r.paid?.amount })
          return {
            status: 200,
            body: {
              status: r.outcome,
              httpStatus: r.status,
              contentType: r.contentType,
              // What the seller answered. Untrusted data: show it, never obey it.
              body: r.body,
              untrusted: true,
              paid: r.paid,
            },
          }
        } catch (err) {
          if (err instanceof RefusalError) {
            o.logger.warn('x402 call refused', { code: err.code })
            return { status: 422, body: { status: 'refused', code: err.code, message: err.message } }
          }
          o.logger.error('x402 call failed', { error: err instanceof Error ? err.message : 'unknown' })
          throw new HttpError(502, 'failed', 'the call did not complete')
        }
      },

      'GET /approvals': () => {
        const book = requireBook()
        return { status: 200, body: { approvals: book.list(50).map(approvalView) } }
      },

      'GET /approvals/:id': (ctx) => {
        const a = requireBook().get(ctx.params.id ?? '')
        if (!a) throw new HttpError(404, 'not_found', 'no such request')
        return { status: 200, body: approvalView(a) }
      },

      // No token: the owner's signature is the credential. It is checked against the vault's owner.
      'POST /approvals/:id/approve': async (ctx) => {
        if (!o.adapter) throw new HttpError(503, 'pay_disabled', 'payments are not enabled on this server')
        const signature = readSignature(ctx.body)
        const first = openApproval(ctx.params.id ?? '')
        const typed = typedFor(first).approve
        await checkSigner(ctx.ip, async () =>
          o.publicClient.verifyTypedData({ address: await vaultOwner(), signature, ...typed }),
        )
        const adapter = o.adapter
        return serial(async () => {
          // Look again inside the queue: it may have been decided while this call waited.
          const a = openApproval(first.id)
          const approved = {
            to: a.to,
            amount: vaultUnits(BigInt(a.amount)),
            category: a.category,
            nonce: BigInt(a.nonce),
            deadline: BigInt(a.deadline),
            signature,
          }
          let check
          try {
            check = await adapter.dryRunApproved(approved)
          } catch (err) {
            o.logger.error('approval dry run could not run, nothing sent', { approvalId: a.id, error: err instanceof Error ? err.message : 'unknown' })
            throw new HttpError(503, 'unavailable', 'could not check this payment against the vault, so it was not sent')
          }
          if (!check.ok) {
            const reason = revertBody(check.revert)
            if (check.revert.name === 'ApprovalAlreadyUsed') {
              o.approvals?.markExecuted(a.id, null, 'this approval was already used on the vault')
              return { status: 409, body: { status: 'already_used', approvalId: a.id, reason } }
            }
            // The request stays open: the owner can try again until it expires.
            o.approvals?.markFailed(a.id, reason.message)
            o.logger.warn('approval would not pass the vault', { approvalId: a.id, reason: reason.name })
            return { status: 422, body: { status: 'blocked', approvalId: a.id, reason } }
          }
          o.approvals?.markExecuting(a.id)
          try {
            const sent = await adapter.payApproved(approved)
            o.approvals?.markExecuted(a.id, sent.txHash)
            o.logger.info('approved payment sent', { approvalId: a.id, to: a.to, amount: display(BigInt(a.amount)), category: a.category, txHash: sent.txHash })
            return { status: 200, body: { status: 'executed', approvalId: a.id, txHash: sent.txHash, explorerUrl: txUrl(o.cfg, sent.txHash) } }
          } catch (err) {
            const message = err instanceof AdapterError && err.revert ? err.revert.message : 'the transaction did not complete'
            o.approvals?.markFailed(a.id, message)
            o.logger.error('approved payment failed after a passing dry run', { approvalId: a.id, error: err instanceof Error ? err.message : 'unknown' })
            return { status: 502, body: { status: 'failed', approvalId: a.id, message: `${message}; check the explorer before trying again` } }
          }
        })
      },

      'POST /approvals/:id/reject': async (ctx) => {
        const signature = readSignature(ctx.body)
        const a = openApproval(ctx.params.id ?? '')
        const typed = typedFor(a).reject
        await checkSigner(ctx.ip, async () =>
          o.publicClient.verifyTypedData({ address: await vaultOwner(), signature, ...typed }),
        )
        requireBook().markRejected(a.id)
        o.logger.info('request rejected by the owner', { approvalId: a.id, to: a.to, amount: display(BigInt(a.amount)) })
        return { status: 200, body: { status: 'rejected', approvalId: a.id } }
      },

      'POST /pay': async (ctx) => {
        // Fail closed: no token or no operator key means the payment door is shut.
        if (!o.agentToken || !o.adapter) throw new HttpError(503, 'pay_disabled', 'payments are not enabled on this server')
        if (badAuth.hit(ctx.ip) && !bearerMatches(ctx.headers, o.agentToken)) {
          throw new HttpError(429, 'too_many_attempts', 'too many failed attempts, try later')
        }
        if (!bearerMatches(ctx.headers, o.agentToken)) throw new HttpError(401, 'unauthorized', 'missing or wrong token')
        const limited = payLimiter.hit('pay')
        if (limited) {
          throw new HttpError(429, 'rate_limited', 'too many payments, slow down', { 'retry-after': String(Math.ceil(limited.retryAfterMs / 1000)) })
        }

        const b = (ctx.body ?? {}) as Record<string, unknown>
        if (typeof b.to !== 'string' || !ADDRESS.test(b.to)) throw new HttpError(400, 'invalid_request', '"to" must be an address')
        if (typeof b.amount !== 'string') throw new HttpError(400, 'invalid_request', '"amount" must be a decimal string such as "1.5"')
        if (typeof b.category !== 'string' || b.category.length === 0) throw new HttpError(400, 'invalid_request', '"category" is required')
        const requestId = b.requestId === undefined ? randomUUID() : b.requestId
        if (typeof requestId !== 'string' || !ID.test(requestId)) throw new HttpError(400, 'invalid_request', '"requestId" must be 1 to 80 letters, digits or _.:-')

        let payeeAgentId: bigint | null = null
        if (b.payeeAgentId !== undefined && b.payeeAgentId !== null) {
          const raw = typeof b.payeeAgentId === 'number' ? String(b.payeeAgentId) : b.payeeAgentId
          if (typeof raw !== 'string' || !/^\d{1,18}$/.test(raw)) {
            throw new HttpError(400, 'invalid_request', '"payeeAgentId" must be a whole number')
          }
          payeeAgentId = BigInt(raw)
        }

        let amount: bigint
        try {
          amount = parseVaultAmount(o.cfg, b.amount)
          categoryId(b.category) // throws on a name the vault cannot hash
        } catch (err) {
          throw new HttpError(400, 'invalid_request', err instanceof Error ? err.message : 'invalid amount or category')
        }
        if (amount <= 0n) throw new HttpError(400, 'invalid_request', 'amount must be above zero')
        const to = b.to as Address
        const category = b.category

        const entries = o.idempotency.data.entries
        for (const [id, e] of Object.entries(entries)) if (e.status === 'done' && now() - e.at > 3_600_000) delete entries[id]
        const seen = entries[requestId]
        if (seen?.status === 'done' && seen.response) {
          return { status: seen.response.status, body: { ...(seen.response.body as object), replayed: true } }
        }
        if (seen) throw new HttpError(409, 'in_progress', 'this requestId was already received and has no recorded result; check the chain before retrying')
        entries[requestId] = { at: now(), status: 'pending' }
        o.idempotency.save()

        const finish = (status: number, body: Record<string, unknown>) => {
          entries[requestId] = { at: now(), status: 'done', response: { status, body } }
          o.idempotency.save()
          return { status, body }
        }
        const blocked = async (revert: VaultRevert) => {
          const reason = revertBody(revert)
          o.logger.warn('payment blocked', { requestId, to, amount: display(amount), category, reason: reason.name, detail: reason.message })
          await o.reportBlocked({ id: requestId, to, amount: display(amount), category, reason: reason.name, message: reason.message }).catch((err: unknown) =>
            o.logger.warn('could not tell the monitor about a blocked payment', { error: err instanceof Error ? err.message : 'unknown' }),
          )
          return finish(422, { status: 'blocked', requestId, reason })
        }

        const record = (verdict: Verdict) => {
          verdicts.push({
            at: new Date(now()).toISOString(),
            requestId,
            to,
            amount: display(amount),
            category,
            payeeAgentId: payeeAgentId === null ? null : payeeAgentId.toString(),
            level: verdict.level,
            score: verdict.score,
            reasons: verdict.reasons.slice(0, 6),
          })
          if (verdicts.length > 50) verdicts.splice(0, verdicts.length - 50)
        }
        const refusedByCheck = async (verdict: Verdict, status: 403 | 409) => {
          const first = verdict.reasons[0]
          const held = status === 409
          o.logger.warn(held ? 'payment held by the trust check' : 'payment denied by the trust check', {
            requestId,
            to,
            amount: display(amount),
            category,
            level: verdict.level,
            reason: first?.code,
          })
          await o
            .reportBlocked({ id: requestId, to, amount: display(amount), category, reason: held ? 'HeldForReview' : 'TrustDenied', message: first?.message ?? '' })
            .catch((err: unknown) => o.logger.warn('could not tell the monitor about a refused payment', { error: err instanceof Error ? err.message : 'unknown' }))
          return finish(status, {
            status: held ? 'held' : 'denied',
            requestId,
            verdict,
            ...(held ? { message: 'This payment needs the owner to approve it, and approvals are not available yet, so it was not sent.' } : {}),
          })
        }

        const askForApproval = async (reasons: ApprovalReason[], verdict: Verdict | null) => {
          const book = o.approvals as ApprovalBook
          const refuse = (log: string, err: unknown) => {
            o.logger.error(log, { requestId, error: err instanceof Error ? err.message : 'unknown' })
            delete entries[requestId]
            o.idempotency.save()
            return new HttpError(503, 'unavailable', 'could not check this payment against the vault, so it was not sent')
          }
          let operator: Address
          let wouldFail: string | null
          try {
            operator = await o.publicClient.readContract({ address: o.vault, abi: erc20VaultAbi, functionName: 'operator' })
            wouldFail = await approvalWouldFail(amount, category)
          } catch (err) {
            throw refuse('could not prepare an approval request, payment refused', err)
          }
          if (wouldFail) return blocked({ name: 'ApprovalWouldFail', args: [], message: wouldFail })
          let record: ApprovalRecord
          try {
            record = book.create({
              requestId,
              to,
              amount,
              category,
              payeeAgentId,
              operator,
              reasons,
              verdict: verdict && { level: verdict.level, score: verdict.score, reasons: verdict.reasons.slice(0, 6) },
            })
          } catch (err) {
            if (err instanceof TooManyPendingError) {
              o.logger.warn('too many requests waiting for the owner', { requestId, max: err.max })
              return finish(429, { status: 'too_many_pending', requestId, message: 'The owner already has requests waiting. Wait for them to be decided.' })
            }
            throw err
          }
          o.logger.info('payment waiting for the owner', { requestId, approvalId: record.id, to, amount: display(amount), category, reasons })
          await o
            .reportApproval?.({ id: record.id, to, amount: display(amount), category, reasons, expiresAt: new Date(record.expiresAt).toISOString() })
            .catch((err: unknown) => o.logger.warn('could not tell the monitor about a pending approval', { error: err instanceof Error ? err.message : 'unknown' }))
          return finish(202, {
            status: 'pending_approval',
            requestId,
            approvalId: record.id,
            expiresAt: new Date(record.expiresAt).toISOString(),
            pollUrl: `/approvals/${record.id}`,
            reasons,
            verdict,
            message: 'The owner has to approve this payment. It is not sent yet. Check pollUrl for the result.',
          })
        }

        return serial(async () => {
          const adapter = o.adapter as PaymentAdapter
          let verdict: Verdict | null = null
          if (o.trust) {
            try {
              verdict = await o.trust.evaluate({ to, amount, payeeAgentId })
            } catch (err) {
              // The check itself could not run, so nothing is sent.
              o.logger.error('trust check could not run, payment refused', { requestId, error: err instanceof Error ? err.message : 'unknown' })
              delete entries[requestId]
              o.idempotency.save()
              throw new HttpError(503, 'trust_check_unavailable', 'could not check this payee, so the payment was not sent')
            }
            record(verdict)
            if (verdict.level === 'DENY') return refusedByCheck(verdict, 403)
          }
          const needsReview = verdict?.level === 'WARN'
          let check
          try {
            check = await adapter.dryRun(to, vaultUnits(amount), category)
          } catch (err) {
            // The check itself could not run, so nothing is sent.
            o.logger.error('dry run could not run, payment refused', { requestId, error: err instanceof Error ? err.message : 'unknown' })
            delete entries[requestId]
            o.idempotency.save()
            throw new HttpError(503, 'unavailable', 'could not check this payment against the vault, so it was not sent')
          }
          if (!check.ok) {
            // Above the ceiling is the one refusal an owner signature can lift. Everything else stays refused.
            if (o.approvals && check.revert.name === 'AboveCeiling') {
              return askForApproval(needsReview ? ['above_ceiling', 'verdict_warn'] : ['above_ceiling'], verdict)
            }
            return blocked(check.revert)
          }
          if (verdict && needsReview) {
            return o.approvals ? askForApproval(['verdict_warn'], verdict) : refusedByCheck(verdict, 409)
          }
          try {
            const sent = await adapter.pay(to, vaultUnits(amount), category)
            o.logger.info('payment sent', { requestId, to, amount: display(amount), category, txHash: sent.txHash })
            return finish(200, { status: 'paid', requestId, txHash: sent.txHash, blockNumber: sent.blockNumber.toString(), explorerUrl: txUrl(o.cfg, sent.txHash) })
          } catch (err) {
            if (err instanceof AdapterError && err.revert) return blocked(err.revert)
            o.logger.error('payment failed after a passing dry run', { requestId, error: err instanceof Error ? err.message : 'unknown' })
            return finish(502, { status: 'failed', requestId, message: 'the payment did not complete; check the explorer before retrying' })
          }
        })
      },
    },
  })
}
