import { addressUrl, txUrl, type NetworkConfig } from '@config'
import {
  bearerMatches,
  HttpError,
  RateLimiter,
  startJsonServer,
  type Logger,
  type RunningServer,
} from '@phoenix/common'
import type { Freezer } from './freezer'
import type { Monitor } from './monitor'
import type { ApprovalReport, BlockedReport } from './rules'

export interface ServerOptions {
  cfg: NetworkConfig
  vault: string
  monitor: Monitor
  freezer: Freezer | null
  freezeToken: string | undefined
  internalSecret: string | undefined
  freezeLimit: { max: number; windowMs: number }
  host: string
  port: number
  logger: Logger
  now?: () => number
}

const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new HttpError(400, 'invalid_request', `${field} must be a string of 1 to ${max} characters`)
  }
  return value
}

export function startServer(o: ServerOptions): Promise<RunningServer> {
  const freezeLimiter = new RateLimiter(o.freezeLimit.max, o.freezeLimit.windowMs, o.now)
  const badAuth = new RateLimiter(20, 10 * 60_000, o.now)

  return startJsonServer({
    host: o.host,
    port: o.port,
    logger: o.logger,
    routes: {
      'GET /health': () => ({ status: 200, body: { ok: true, ...o.monitor.status() } }),

      'POST /freeze': async (ctx) => {
        // Fail closed: with no token configured the endpoint does not exist.
        if (!o.freezeToken || !o.freezer) throw new HttpError(503, 'freeze_disabled', 'the freeze endpoint is not configured')
        if (badAuth.hit(ctx.ip) && !bearerMatches(ctx.headers, o.freezeToken)) {
          throw new HttpError(429, 'too_many_attempts', 'too many failed attempts, try later')
        }
        if (!bearerMatches(ctx.headers, o.freezeToken)) throw new HttpError(401, 'unauthorized', 'missing or wrong token')

        const limited = freezeLimiter.hit('freeze')
        if (limited) {
          const retry = Math.ceil(limited.retryAfterMs / 1000)
          throw new HttpError(429, 'rate_limited', 'freeze rate limit reached', { 'retry-after': String(retry) })
        }

        const body = (ctx.body ?? {}) as { confirm?: unknown; reason?: unknown }
        const expected = `FREEZE ${o.vault}`.toLowerCase()
        if (typeof body.confirm !== 'string' || body.confirm.trim().toLowerCase() !== expected) {
          throw new HttpError(400, 'confirmation_required', `set "confirm" to exactly: FREEZE ${o.vault}`)
        }
        const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : 'manual freeze request'

        try {
          const outcome = await o.freezer.freeze(`endpoint: ${reason}`)
          if (outcome.status === 'already_frozen') return { status: 200, body: { status: 'already_frozen' } }
          return {
            status: 200,
            body: { status: 'frozen', txHash: outcome.txHash, explorerUrl: txUrl(o.cfg, outcome.txHash), vaultUrl: addressUrl(o.cfg, o.vault) },
          }
        } catch (err) {
          o.logger.error('freeze request failed', { error: err instanceof Error ? err.message : 'unknown' })
          throw new HttpError(502, 'freeze_failed', 'the freeze transaction failed, freeze by hand from the owner wallet')
        }
      },

      'POST /internal/approval': async (ctx) => {
        if (!bearerMatches(ctx.headers, o.internalSecret)) throw new HttpError(401, 'unauthorized', 'missing or wrong secret')
        const b = (ctx.body ?? {}) as Record<string, unknown>
        const reasons = Array.isArray(b.reasons) ? b.reasons.filter((r): r is string => typeof r === 'string').slice(0, 4).map((r) => r.slice(0, 40)) : []
        const report: ApprovalReport = {
          id: text(b.id, 'id', 80),
          to: text(b.to, 'to', 64),
          amount: text(b.amount, 'amount', 64),
          category: text(b.category, 'category', 64),
          reasons,
          expiresAt: text(b.expiresAt, 'expiresAt', 40),
        }
        await o.monitor.reportApproval(report)
        return { status: 202, body: { accepted: true } }
      },

      'POST /internal/blocked': async (ctx) => {
        if (!bearerMatches(ctx.headers, o.internalSecret)) throw new HttpError(401, 'unauthorized', 'missing or wrong secret')
        const b = (ctx.body ?? {}) as Record<string, unknown>
        const report: BlockedReport = {
          id: text(b.id, 'id', 80),
          to: text(b.to, 'to', 64),
          amount: text(b.amount, 'amount', 64),
          category: text(b.category, 'category', 64),
          reason: text(b.reason, 'reason', 64),
          message: typeof b.message === 'string' ? b.message.slice(0, 200) : '',
          at: Date.now(),
        }
        await o.monitor.reportBlocked(report)
        return { status: 202, body: { accepted: true } }
      },
    },
  })
}
