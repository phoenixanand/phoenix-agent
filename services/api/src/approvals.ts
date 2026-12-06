import { randomBytes } from 'node:crypto'
import type { Address, Hex } from 'viem'
import type { JsonStore } from '@phoenix/common'

/**
 * Payments that need the owner before they can move: above the per-payment ceiling, or flagged by
 * the trust check. The server keeps the request and what to sign. It never holds the owner's key
 * or any approval token: the only thing that can release a payment is the owner's own signature,
 * checked against the vault's owner address.
 */
export type ApprovalStatus = 'pending' | 'executing' | 'executed' | 'rejected' | 'expired'
export type ApprovalReason = 'above_ceiling' | 'verdict_warn'

export interface ApprovalRecord {
  /** 32 random bytes, hex. Also what a rejection signs. */
  id: Hex
  requestId: string
  to: Address
  /** Vault units, decimal string. */
  amount: string
  category: string
  payeeAgentId: string | null
  /** The operator the signature is bound to, read from the vault when the request was made. */
  operator: Address
  /** The one-time number the owner signs, decimal string. */
  nonce: string
  /** Unix seconds. The vault refuses the approval after this. */
  deadline: number
  createdAt: number
  expiresAt: number
  reasons: ApprovalReason[]
  verdict: { level: string; score: number | null; reasons: { code: string; level: string; message: string }[] } | null
  status: ApprovalStatus
  decidedAt: number | null
  txHash: Hex | null
  /** Why the last attempt did not go through, for the owner to read. */
  failure: string | null
}

export interface ApprovalsState {
  version: 1
  approvals: Record<string, ApprovalRecord>
}

export const emptyApprovals = (): ApprovalsState => ({ version: 1, approvals: {} })

export class TooManyPendingError extends Error {
  constructor(readonly max: number) {
    super(`there are already ${max} requests waiting for the owner`)
  }
}

export interface ApprovalBookOptions {
  store: JsonStore<ApprovalsState>
  ttlMs: number
  maxPending: number
  now?: () => number
}

export interface NewApproval {
  requestId: string
  to: Address
  amount: bigint
  category: string
  payeeAgentId: bigint | null
  operator: Address
  reasons: ApprovalReason[]
  verdict: ApprovalRecord['verdict']
}

const KEEP_MS = 7 * 24 * 3600 * 1000
const MAX_KEPT = 200

/** A random 128-bit number. Collisions are not a practical concern, and the vault rejects a repeat anyway. */
const randomNonce = (): bigint => BigInt(`0x${randomBytes(16).toString('hex')}`)

export class ApprovalBook {
  private readonly now: () => number

  constructor(private readonly o: ApprovalBookOptions) {
    this.now = o.now ?? Date.now
    // A crash while sending leaves "executing". The vault refuses a used nonce, so asking again is safe.
    let changed = false
    for (const a of Object.values(o.store.data.approvals)) {
      if (a.status === 'executing') {
        a.status = 'pending'
        a.failure = 'the server restarted while this was being sent; it will be checked again'
        changed = true
      }
    }
    if (changed) o.store.save()
  }

  /** Marks a request expired the moment its time is up. Every read goes through this. */
  private settle(a: ApprovalRecord): ApprovalRecord {
    if (a.status === 'pending' && this.now() >= a.expiresAt) {
      a.status = 'expired'
      a.decidedAt = this.now()
      this.o.store.save()
    }
    return a
  }

  get(id: string): ApprovalRecord | null {
    const a = this.o.store.data.approvals[id.toLowerCase()]
    return a ? this.settle(a) : null
  }

  list(limit = 50): ApprovalRecord[] {
    return Object.values(this.o.store.data.approvals)
      .map((a) => this.settle(a))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
  }

  pendingCount(): number {
    return this.list(MAX_KEPT).filter((a) => a.status === 'pending' || a.status === 'executing').length
  }

  create(n: NewApproval): ApprovalRecord {
    if (this.pendingCount() >= this.o.maxPending) throw new TooManyPendingError(this.o.maxPending)
    const createdAt = this.now()
    const expiresAt = createdAt + this.o.ttlMs
    const id: Hex = `0x${randomBytes(32).toString('hex')}`
    const record: ApprovalRecord = {
      id,
      requestId: n.requestId,
      to: n.to,
      amount: n.amount.toString(),
      category: n.category,
      payeeAgentId: n.payeeAgentId === null ? null : n.payeeAgentId.toString(),
      operator: n.operator,
      nonce: randomNonce().toString(),
      deadline: Math.floor(expiresAt / 1000),
      createdAt,
      expiresAt,
      reasons: n.reasons,
      verdict: n.verdict,
      status: 'pending',
      decidedAt: null,
      txHash: null,
      failure: null,
    }
    this.o.store.data.approvals[id] = record
    this.prune()
    this.o.store.save()
    return record
  }

  markExecuting(id: string): void {
    this.mutate(id, (a) => {
      a.status = 'executing'
      a.failure = null
    })
  }

  markExecuted(id: string, txHash: Hex | null, note?: string): void {
    this.mutate(id, (a) => {
      a.status = 'executed'
      a.decidedAt = this.now()
      a.txHash = txHash
      a.failure = note ?? null
    })
  }

  /** The attempt did not go through. The request stays open until it expires. */
  markFailed(id: string, failure: string): void {
    this.mutate(id, (a) => {
      a.status = 'pending'
      a.failure = failure.slice(0, 300)
    })
  }

  markRejected(id: string): void {
    this.mutate(id, (a) => {
      a.status = 'rejected'
      a.decidedAt = this.now()
    })
  }

  private mutate(id: string, change: (a: ApprovalRecord) => void): void {
    const a = this.o.store.data.approvals[id.toLowerCase()]
    if (!a) return
    change(a)
    this.o.store.save()
  }

  private prune(): void {
    const all = Object.values(this.o.store.data.approvals)
    const cutoff = this.now() - KEEP_MS
    const settled = all.filter((a) => a.status !== 'pending' && a.status !== 'executing').sort((x, y) => y.createdAt - x.createdAt)
    for (const [i, a] of settled.entries()) {
      if (a.createdAt < cutoff || i >= MAX_KEPT) delete this.o.store.data.approvals[a.id]
    }
  }
}
