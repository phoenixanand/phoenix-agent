import { randomUUID } from 'node:crypto'
import type { Address, PublicClient } from 'viem'
import { addressUrl, capabilities, txUrl, type NetworkConfig } from '@config'
import {
  AdapterError,
  categoryId,
  formatVaultAmount,
  parseVaultAmount,
  readVaultState,
  vaultDecimals,
  vaultUnits,
  type PaymentAdapter,
  type VaultRevert,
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
import type { VaultIndex } from './indexer'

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

export function startApi(o: ApiOptions): Promise<RunningServer> {
  const now = o.now ?? Date.now
  const payLimiter = new RateLimiter(o.payRate.max, o.payRate.windowMs, now)
  const badAuth = new RateLimiter(20, 10 * 60_000, now)
  const symbol = o.cfg.paymentAsset === 'native' ? o.cfg.nativeToken.symbol : o.cfg.stablecoin.symbol
  const display = (units: bigint) => `${formatVaultAmount(o.cfg, vaultUnits(units))} ${symbol}`
  let queue: Promise<unknown> = Promise.resolve()
  // One payment at a time: a single operator key must never race its own nonce.
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job, job)
    queue = run.catch(() => undefined)
    return run
  }

  return startJsonServer({
    host: o.host,
    port: o.port,
    logger: o.logger,
    maxBodyBytes: 4 * 1024,
    routes: {
      'GET /health': () => ({
        status: 200,
        body: { ok: true, network: o.cfg.name, vault: o.vault, indexedTo: o.index.lastBlock, head: o.index.head, payEnabled: o.adapter !== null && !!o.agentToken },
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
        },
      }),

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

        let amount: bigint
        let categoryHex: string
        try {
          amount = parseVaultAmount(o.cfg, b.amount)
          categoryHex = categoryId(b.category)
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

        return serial(async () => {
          const adapter = o.adapter as PaymentAdapter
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
          if (!check.ok) return blocked(check.revert)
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
