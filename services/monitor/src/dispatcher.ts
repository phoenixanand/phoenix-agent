import type { Logger } from '@phoenix/common'
import type { Alert, Channel, MonitorState } from './types'

const MAX_ATTEMPTS = 5
const KEEP_MS = 30 * 24 * 3600 * 1000

/**
 * Delivers each alert key once per channel. State is saved by the caller after a batch, so a crash
 * between sending and saving can repeat an alert, but a key that was saved is never sent again.
 */
export class AlertDispatcher {
  constructor(
    private readonly channels: readonly Channel[],
    private readonly state: () => MonitorState,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  get channelNames(): string[] {
    return this.channels.map((c) => c.name)
  }

  async dispatch(alert: Alert): Promise<void> {
    const alerts = this.state().alerts
    const record = (alerts[alert.key] ??= { at: new Date(this.now()).toISOString(), delivered: [], attempts: 0 })
    if (this.channels.every((c) => record.delivered.includes(c.name))) return
    await this.deliver(alert, record)
  }

  /** Try again for alerts where some channel failed earlier. */
  async retryPending(): Promise<void> {
    for (const record of Object.values(this.state().alerts)) {
      if (record.pending && record.attempts < MAX_ATTEMPTS) await this.deliver(record.pending, record)
    }
  }

  private async deliver(alert: Alert, record: MonitorState['alerts'][string]): Promise<void> {
    for (const channel of this.channels) {
      if (record.delivered.includes(channel.name)) continue
      try {
        await channel.send(alert)
        record.delivered.push(channel.name)
      } catch (err) {
        record.attempts += 1
        this.logger.warn('alert channel failed', {
          channel: channel.name,
          key: alert.key,
          attempt: record.attempts,
          error: err instanceof Error ? err.message : 'unknown',
        })
      }
    }
    const done = this.channels.every((c) => record.delivered.includes(c.name))
    if (done) delete record.pending
    else record.pending = alert
  }

  /** Drop old delivered records so the state file does not grow forever. */
  prune(): void {
    const alerts = this.state().alerts
    for (const [key, record] of Object.entries(alerts)) {
      if (!record.pending && this.now() - Date.parse(record.at) > KEEP_MS) delete alerts[key]
    }
  }
}
