import type { Hex } from 'viem'
import type { Alert } from './types'

export interface ChainEvent {
  name: string
  args: Record<string, unknown>
  blockNumber: bigint
  logIndex: number
  txHash: Hex
  /** Unix seconds of the block. */
  timestamp: number
}

export interface RuleContext {
  /** Amount with unit, for example "1.5 USDC". */
  fmt(units: bigint): string
  txLink(hash: Hex): string | null
  addressLink(address: string): string | null
  /** Readable category name from its bytes32 id. */
  label(category: string): string
  /** Payments at or above this amount raise an info alert. */
  infoMin: bigint
}

const WINDOW_KINDS = ['hourly', 'daily', 'category'] as const

const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : 0n)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

const short = (address: string) => (address.length > 12 ? `${address.slice(0, 8)}...${address.slice(-4)}` : address)
const idOf = (ev: ChainEvent) => `${ev.txHash}:${ev.logIndex}`

/** Turn one vault event into zero or more alerts. Pure: no clock, no network. */
export function alertsFor(ev: ChainEvent, ctx: RuleContext): Alert[] {
  const link = ctx.txLink(ev.txHash) ?? undefined
  switch (ev.name) {
    case 'Paid': {
      const amount = big(ev.args.amount)
      if (amount < ctx.infoMin) return []
      const category = ctx.label(str(ev.args.category))
      return [
        {
          key: `paid:${idOf(ev)}`,
          severity: 'info',
          kind: 'payment',
          title: `Payment of ${ctx.fmt(amount)}`,
          body: `The vault paid ${short(str(ev.args.to))} under "${category}".`,
          fields: {
            Payee: str(ev.args.to),
            Category: category,
            Approved: ev.args.approved === true ? 'owner-approved' : 'within limits',
            'Spent this hour': ctx.fmt(big(ev.args.hourlySpent)),
            'Spent today': ctx.fmt(big(ev.args.dailySpent)),
            'Category spent': ctx.fmt(big(ev.args.categorySpent)),
          },
          link,
        },
      ]
    }
    case 'BudgetWarning': {
      const kind = WINDOW_KINDS[Number(ev.args.kind)] ?? 'unknown'
      const category = kind === 'category' ? ctx.label(str(ev.args.category)) : ''
      const spent = big(ev.args.spent)
      const cap = big(ev.args.cap)
      const label = kind === 'category' ? `Category "${category}"` : `${kind[0]?.toUpperCase() ?? ''}${kind.slice(1)}`
      return [
        {
          // One alert per window: the key holds the window's start, so the next window alerts again.
          key: `budget:${kind}:${category}:${big(ev.args.windowStart)}:80`,
          severity: 'warning',
          kind: 'budget_warning',
          title: `${label} budget at 80%`,
          body: `${ctx.fmt(spent)} of ${ctx.fmt(cap)} used in the current window.`,
          fields: { Window: kind, Spent: ctx.fmt(spent), Cap: ctx.fmt(cap) },
          link,
        },
      ]
    }
    case 'Frozen':
      return [
        {
          key: `frozen:${idOf(ev)}`,
          severity: 'critical',
          kind: 'frozen',
          title: 'Vault frozen',
          body: `All payments are blocked. Frozen by ${short(str(ev.args.by))}. Only the owner can unfreeze.`,
          fields: { 'Frozen by': str(ev.args.by) },
          link,
        },
      ]
    case 'Unfrozen':
      return [
        {
          key: `unfrozen:${idOf(ev)}`,
          severity: 'info',
          kind: 'unfrozen',
          title: 'Vault unfrozen',
          body: `Payments are allowed again. Unfrozen by ${short(str(ev.args.by))}.`,
          fields: { 'Unfrozen by': str(ev.args.by) },
          link,
        },
      ]
    case 'ApprovalUsed':
      return [
        {
          key: `approval-used:${idOf(ev)}`,
          severity: 'info',
          kind: 'approval',
          title: 'Owner-approved payment executed',
          body: `Approval ${big(ev.args.nonce)} was used to pay ${short(str(ev.args.to))}.`,
          fields: { Payee: str(ev.args.to) },
          link,
        },
      ]
    case 'Withdrawn':
      return [
        {
          key: `withdrawn:${idOf(ev)}`,
          severity: 'warning',
          kind: 'withdrawal',
          title: `Owner withdrew ${ctx.fmt(big(ev.args.amount))}`,
          body: `Funds left the vault to ${short(str(ev.args.to))}.`,
          fields: { To: str(ev.args.to) },
          link,
        },
      ]
    default:
      return []
  }
}

export interface BlockedReport {
  id: string
  to: string
  amount: string
  category: string
  reason: string
  message: string
  at: number
}

export function blockedAlert(report: BlockedReport): Alert {
  return {
    key: `blocked:${report.id}`,
    severity: 'warning',
    kind: 'blocked',
    title: `Payment blocked: ${report.reason}`,
    body: `The agent tried to pay ${short(report.to)} ${report.amount} under "${report.category}" and the vault would refuse it.`,
    fields: { Reason: report.reason, Detail: report.message, Payee: report.to, Amount: report.amount, Category: report.category },
  }
}

export interface ApprovalReport {
  id: string
  to: string
  amount: string
  category: string
  reasons: string[]
  expiresAt: string
}

const REASON_TEXT: Record<string, string> = {
  above_ceiling: 'it is above the per-payment limit',
  verdict_warn: 'the trust check flagged it',
}

export function approvalNeededAlert(report: ApprovalReport): Alert {
  const why = report.reasons.map((r) => REASON_TEXT[r] ?? r).join(' and ')
  return {
    key: `approval-needed:${report.id}`,
    severity: 'warning',
    kind: 'approval',
    title: 'A payment is waiting for your approval',
    body: `The agent wants to pay ${short(report.to)} ${report.amount} under "${report.category}", and ${why}. Open the dashboard and sign to approve it or reject it.`,
    fields: { Payee: report.to, Amount: report.amount, Category: report.category, Expires: report.expiresAt },
  }
}

export function repeatedBlockedAlert(count: number, windowMinutes: number, bucket: number): Alert {
  return {
    key: `blocked-repeated:${windowMinutes}:${bucket}`,
    severity: 'critical',
    kind: 'blocked_repeated',
    title: `${count} blocked payments in ${windowMinutes} minutes`,
    body: 'The agent keeps trying payments the vault refuses. Check what it is doing, and freeze the vault if it looks wrong.',
    fields: { Blocked: String(count), Window: `${windowMinutes} min` },
  }
}

export function autoFreezeAlert(payee: string, count: number, windowMinutes: number, bucket: number, frozen: boolean, reason?: string): Alert {
  return {
    key: `autofreeze:${payee.toLowerCase()}:${bucket}`,
    severity: 'critical',
    kind: 'auto_freeze',
    title: frozen ? 'Vault frozen automatically' : 'Auto-freeze rule triggered but the freeze failed',
    body: frozen
      ? `${count} payments to a new payee within ${windowMinutes} minutes. The guardian froze the vault.`
      : `${count} payments to a new payee within ${windowMinutes} minutes. The guardian could not freeze the vault: ${reason ?? 'unknown error'}. Freeze it by hand.`,
    fields: { Payee: payee, Payments: String(count), Window: `${windowMinutes} min` },
  }
}
