import { parseEventLogs, type Address, type Hex, type PublicClient } from 'viem'
import { categoryName, erc20VaultAbi } from '@phoenix/adapters'
import type { Logger } from '@phoenix/common'

export interface PaymentRecord {
  txHash: Hex
  blockNumber: string
  timestamp: number
  to: Address
  category: string
  amount: string
  approved: boolean
}

export interface FreezeRecord {
  kind: 'frozen' | 'unfrozen'
  by: Address
  txHash: Hex
  timestamp: number
}

const MAX_KEPT = 1000
const RANGE_ERROR = /range|exceed|limit|too many|response size|too large/i

/**
 * A small in-memory read model of the vault's events. It starts at the deployment block (or a
 * bounded lookback when that is unknown), never at block 0, and reads in ranges the RPC accepts.
 */
export class VaultIndex {
  readonly payments: PaymentRecord[] = []
  readonly freezes: FreezeRecord[] = []
  readonly categoryIds = new Set<Hex>()
  lastBlock: bigint | null = null
  head: bigint | null = null
  private range: number
  private inflight: Promise<void> | null = null
  private lastSync = 0
  private readonly stamps = new Map<bigint, number>()

  constructor(
    private readonly deps: {
      publicClient: PublicClient
      vault: Address
      startBlock: bigint | null
      maxLogRange: number
      lookback: bigint
      minIntervalMs: number
      logger: Logger
    },
  ) {
    this.range = deps.maxLogRange
  }

  /** Bring the index up to the chain head. Concurrent callers share one scan. */
  sync(): Promise<void> {
    if (this.inflight) return this.inflight
    if (Date.now() - this.lastSync < this.deps.minIntervalMs) return Promise.resolve()
    this.inflight = this.scan().finally(() => {
      this.lastSync = Date.now()
      this.inflight = null
    })
    return this.inflight
  }

  private async scan(): Promise<void> {
    const { publicClient, vault, startBlock, lookback } = this.deps
    const head = await publicClient.getBlockNumber({ cacheTime: 0 })
    this.head = head
    if (this.lastBlock === null) {
      const start = startBlock ?? (head > lookback ? head - lookback : 0n)
      this.lastBlock = start - 1n
    }
    let last: bigint = this.lastBlock
    while (last < head) {
      const from: bigint = last + 1n
      const to: bigint = from + BigInt(this.range) - 1n > head ? head : from + BigInt(this.range) - 1n
      let logs
      try {
        logs = await publicClient.getLogs({ address: vault, fromBlock: from, toBlock: to })
      } catch (err) {
        if (this.range > 1 && err instanceof Error && RANGE_ERROR.test(err.message)) {
          this.range = Math.max(1, Math.floor(this.range / 2))
          continue
        }
        throw err
      }
      const parsed = parseEventLogs({ abi: erc20VaultAbi, logs, strict: false })
      for (const log of parsed) {
        if (log.blockNumber === null || log.transactionHash === null) continue
        const args = (log as { args?: Record<string, unknown> }).args ?? {}
        const timestamp = await this.stamp(log.blockNumber)
        switch (log.eventName) {
          case 'Paid':
            this.payments.push({
              txHash: log.transactionHash,
              blockNumber: log.blockNumber.toString(),
              timestamp,
              to: args.to as Address,
              category: categoryName(args.category as Hex) ?? String(args.category),
              amount: String(args.amount),
              approved: args.approved === true,
            })
            break
          case 'CategorySet':
            this.categoryIds.add(args.category as Hex)
            break
          case 'CategoryRemoved':
            this.categoryIds.delete(args.category as Hex)
            break
          case 'Frozen':
          case 'Unfrozen':
            this.freezes.push({
              kind: log.eventName === 'Frozen' ? 'frozen' : 'unfrozen',
              by: args.by as Address,
              txHash: log.transactionHash,
              timestamp,
            })
            break
        }
      }
      last = to
      this.lastBlock = to
    }
    if (this.payments.length > MAX_KEPT) this.payments.splice(0, this.payments.length - MAX_KEPT)
    if (this.freezes.length > MAX_KEPT) this.freezes.splice(0, this.freezes.length - MAX_KEPT)
  }

  private async stamp(blockNumber: bigint): Promise<number> {
    const cached = this.stamps.get(blockNumber)
    if (cached !== undefined) return cached
    const block = await this.deps.publicClient.getBlock({ blockNumber })
    if (this.stamps.size > 500) this.stamps.clear()
    this.stamps.set(blockNumber, Number(block.timestamp))
    return Number(block.timestamp)
  }
}
