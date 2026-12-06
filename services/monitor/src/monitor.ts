import { parseEventLogs, type Address, type Hex, type PublicClient } from 'viem'
import { addressUrl, txUrl, type NetworkConfig } from '@config'
import { categoryName, erc20VaultAbi, formatVaultAmount, vaultUnits } from '@phoenix/adapters'
import type { JsonStore, Logger } from '@phoenix/common'
import type { AlertDispatcher } from './dispatcher'
import type { Freezer } from './freezer'
import {
  alertsFor,
  autoFreezeAlert,
  approvalNeededAlert,
  blockedAlert,
  repeatedBlockedAlert,
  type ApprovalReport,
  type BlockedReport,
  type ChainEvent,
  type RuleContext,
} from './rules'
import type { MonitorState } from './types'

export interface MonitorSettings {
  /** Blocks per eth_getLogs call. Shrinks by itself if the RPC pushes back. */
  maxLogRange: number
  /** Payments at or above this many vault units raise an info alert. */
  infoMin: bigint
  /** Events older than this are replayed into state but do not alert (avoids a flood on first start). */
  alertMaxAgeSeconds: number
  autoFreeze: { enabled: boolean; n: number; windowMinutes: number; onBlocked: boolean }
  blocked: { n: number; windowMinutes: number }
  /** Blocks to look back on first start when the deployment block is unknown. */
  coldStartLookback: bigint
  confirmations: bigint
  maxChunksPerTick: number
}

export interface MonitorOptions {
  cfg: NetworkConfig
  vault: Address
  startBlock: bigint | null
  publicClient: PublicClient
  store: JsonStore<MonitorState>
  dispatcher: AlertDispatcher
  freezer: Freezer | null
  logger: Logger
  settings: MonitorSettings
  now?: () => number
}

export interface MonitorStatus {
  network: string
  vault: Address
  cursor: string | null
  head: string | null
  blocksBehind: string | null
  channels: string[]
  autoFreeze: boolean
  autoFrozenAt: string | null
}

const RANGE_ERROR = /range|exceed|limit|too many|response size|too large/i

export class Monitor {
  private range: number
  private head: bigint | null = null
  private readonly timestamps = new Map<bigint, number>()
  private readonly ctx: RuleContext
  private readonly now: () => number

  constructor(private readonly o: MonitorOptions) {
    this.range = o.settings.maxLogRange
    this.now = o.now ?? Date.now
    const symbol = o.cfg.paymentAsset === 'native' ? o.cfg.nativeToken.symbol : o.cfg.stablecoin.symbol
    this.ctx = {
      fmt: (units) => `${formatVaultAmount(o.cfg, vaultUnits(units))} ${symbol}`,
      txLink: (hash) => txUrl(o.cfg, hash),
      addressLink: (address) => addressUrl(o.cfg, address),
      label: (category) => categoryName(category as Hex) ?? category,
      infoMin: o.settings.infoMin,
    }
  }

  private get state(): MonitorState {
    return this.o.store.data
  }

  status(): MonitorStatus {
    const { cursor, autoFrozenAt } = this.state
    const behind = this.head !== null && cursor !== null ? this.head - BigInt(cursor) : null
    return {
      network: this.o.cfg.name,
      vault: this.o.vault,
      cursor,
      head: this.head?.toString() ?? null,
      blocksBehind: behind === null ? null : (behind < 0n ? 0n : behind).toString(),
      channels: this.o.dispatcher.channelNames,
      autoFreeze: this.o.settings.autoFreeze.enabled && this.o.freezer !== null,
      autoFrozenAt,
    }
  }

  /** Read new events once. Safe to call repeatedly: the cursor and alert keys prevent repeats. */
  async tick(): Promise<{ events: number; cursor: bigint }> {
    const { settings, publicClient, logger } = this.o
    // cacheTime 0: viem otherwise reuses a block number for a few seconds, which hides new blocks.
    const head = await publicClient.getBlockNumber({ cacheTime: 0 })
    this.head = head
    const safeHead = head > settings.confirmations ? head - settings.confirmations : 0n

    if (this.state.cursor === null) {
      const start = this.o.startBlock ?? (safeHead > settings.coldStartLookback ? safeHead - settings.coldStartLookback : 0n)
      this.state.cursor = (start - 1n).toString()
      this.o.store.save()
      logger.info('first start', { startBlock: start.toString(), head: head.toString(), blocksToScan: (safeHead - start + 1n).toString() })
    }

    let cursor = BigInt(this.state.cursor)
    let events = 0
    for (let chunk = 0; cursor < safeHead && chunk < settings.maxChunksPerTick; chunk++) {
      const from = cursor + 1n
      const { logs, to } = await this.fetchLogs(from, safeHead)
      const parsed = parseEventLogs({ abi: erc20VaultAbi, logs, strict: false })
      const ordered = parsed
        .filter((l) => l.blockNumber !== null && l.logIndex !== null && l.transactionHash !== null)
        .sort((a, b) => Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n)) || (a.logIndex ?? 0) - (b.logIndex ?? 0))
      for (const log of ordered) {
        const timestamp = await this.blockTime(log.blockNumber ?? 0n)
        await this.handle({
          name: log.eventName,
          args: (log as { args?: Record<string, unknown> }).args ?? {},
          blockNumber: log.blockNumber ?? 0n,
          logIndex: log.logIndex ?? 0,
          txHash: log.transactionHash ?? '0x',
          timestamp,
        })
        events++
      }
      cursor = to
      this.state.cursor = cursor.toString()
      this.o.dispatcher.prune()
      this.o.store.save()
    }
    await this.o.dispatcher.retryPending()
    this.o.store.save()
    return { events, cursor }
  }

  /** getLogs for [from, ...] using the current range; halves the range when the RPC refuses it. */
  private async fetchLogs(from: bigint, safeHead: bigint) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const to = from + BigInt(this.range) - 1n > safeHead ? safeHead : from + BigInt(this.range) - 1n
      try {
        const logs = await this.o.publicClient.getLogs({ address: this.o.vault, fromBlock: from, toBlock: to })
        return { logs, to }
      } catch (err) {
        const message = err instanceof Error ? err.message : ''
        if (this.range > 1 && RANGE_ERROR.test(message)) {
          this.range = Math.max(1, Math.floor(this.range / 2))
          this.o.logger.warn('log range refused, shrinking', { range: this.range })
          continue
        }
        throw err
      }
    }
    throw new Error('eth_getLogs kept refusing the block range')
  }

  private async blockTime(blockNumber: bigint): Promise<number> {
    const cached = this.timestamps.get(blockNumber)
    if (cached !== undefined) return cached
    const block = await this.o.publicClient.getBlock({ blockNumber })
    const ts = Number(block.timestamp)
    if (this.timestamps.size > 500) this.timestamps.clear()
    this.timestamps.set(blockNumber, ts)
    return ts
  }

  private async handle(ev: ChainEvent): Promise<void> {
    const { settings, dispatcher } = this.o
    const nowSec = Math.floor(this.now() / 1000)
    const age = nowSec - ev.timestamp

    if (ev.name === 'Paid') this.trackPayment(ev)

    if (age <= settings.alertMaxAgeSeconds) {
      for (const alert of alertsFor(ev, this.ctx)) await dispatcher.dispatch(alert)
    }
    if (ev.name === 'Paid' && age <= settings.autoFreeze.windowMinutes * 60) await this.checkAutoFreeze(ev)
    this.o.store.save()
  }

  private trackPayment(ev: ChainEvent): void {
    const payee = String(ev.args.to).toLowerCase()
    const windowSec = this.o.settings.autoFreeze.windowMinutes * 60
    this.state.payees[payee] ??= ev.timestamp
    this.state.payments.push({ payee, at: ev.timestamp })
    this.state.payments = this.state.payments.filter((p) => p.at >= ev.timestamp - windowSec * 2)
  }

  /** More than N payments inside M minutes to a payee that first appeared inside that same window. */
  private async checkAutoFreeze(ev: ChainEvent): Promise<void> {
    const { autoFreeze } = this.o.settings
    if (!autoFreeze.enabled || !this.o.freezer) return
    const payee = String(ev.args.to).toLowerCase()
    const windowSec = autoFreeze.windowMinutes * 60
    const firstSeen = this.state.payees[payee] ?? ev.timestamp
    if (firstSeen < ev.timestamp - windowSec) return
    const count = this.state.payments.filter((p) => p.payee === payee && p.at >= ev.timestamp - windowSec).length
    if (count <= autoFreeze.n) return
    await this.freezeFor(`auto-freeze: ${count} payments to new payee ${payee} in ${autoFreeze.windowMinutes} min`, payee, count, Math.floor(ev.timestamp / windowSec))
  }

  private async freezeFor(reason: string, subject: string, count: number, bucket: number): Promise<void> {
    const { freezer, dispatcher, logger, settings } = this.o
    if (!freezer) return
    try {
      const outcome = await freezer.freeze(reason)
      if (outcome.status === 'already_frozen') return
      this.state.autoFrozenAt = new Date(this.now()).toISOString()
      await dispatcher.dispatch(autoFreezeAlert(subject, count, settings.autoFreeze.windowMinutes, bucket, true))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error'
      logger.error('auto-freeze failed', { error: message })
      await dispatcher.dispatch(autoFreezeAlert(subject, count, settings.autoFreeze.windowMinutes, bucket, false, message))
    }
  }

  /** A payment is waiting for the owner. One alert per request, and it never counts as a blocked payment. */
  async reportApproval(report: ApprovalReport): Promise<void> {
    await this.o.dispatcher.dispatch(approvalNeededAlert(report))
    this.o.store.save()
  }

  /** A payment the API refused after a dry run. Raises an alert, and a critical one if it keeps happening. */
  async reportBlocked(report: BlockedReport): Promise<void> {
    const { settings, dispatcher } = this.o
    const nowMs = this.now()
    const windowMs = settings.blocked.windowMinutes * 60_000
    this.state.blocked = [...this.state.blocked.filter((t) => nowMs - t < windowMs), nowMs]
    await dispatcher.dispatch(blockedAlert(report))
    const count = this.state.blocked.length
    if (count >= settings.blocked.n) {
      await dispatcher.dispatch(repeatedBlockedAlert(count, settings.blocked.windowMinutes, Math.floor(nowMs / windowMs)))
      if (settings.autoFreeze.onBlocked) {
        await this.freezeFor(`auto-freeze: ${count} blocked payments in ${settings.blocked.windowMinutes} min`, report.to, count, Math.floor(nowMs / windowMs))
      }
    }
    this.o.store.save()
  }

  /** Polls until `signal` aborts. Errors back off instead of crashing the process. */
  async run(signal: AbortSignal, pollMs: number): Promise<void> {
    let failures = 0
    while (!signal.aborted) {
      try {
        await this.tick()
        failures = 0
      } catch (err) {
        failures += 1
        this.o.logger.error('poll failed', { failures, error: err instanceof Error ? err.message : 'unknown' })
      }
      const wait = Math.min(60_000, pollMs * 2 ** Math.min(failures, 4))
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
  }
}
