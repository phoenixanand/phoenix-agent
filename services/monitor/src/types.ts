export type Severity = 'info' | 'warning' | 'critical'

export type AlertKind =
  | 'payment'
  | 'budget_warning'
  | 'blocked'
  | 'blocked_repeated'
  | 'frozen'
  | 'unfrozen'
  | 'auto_freeze'
  | 'approval'
  | 'withdrawal'
  | 'monitor'

export interface Alert {
  /** Stable id. An alert with the same key is delivered once per channel, ever. */
  key: string
  severity: Severity
  kind: AlertKind
  title: string
  body: string
  /** Short label/value pairs shown under the body. */
  fields: Record<string, string>
  link?: string
}

export interface Channel {
  readonly name: string
  send(alert: Alert): Promise<void>
}

export interface AlertRecord {
  at: string
  delivered: string[]
  attempts: number
  /** Kept only while at least one channel still has to receive it. */
  pending?: Alert
}

export interface MonitorState {
  version: 1
  /** Last block whose events were fully handled (decimal string). Null before the first run. */
  cursor: string | null
  alerts: Record<string, AlertRecord>
  /** Lower-case payee address to the unix second of its first payment seen. */
  payees: Record<string, number>
  /** Recent payments used by the auto-freeze rule (unix seconds). */
  payments: { payee: string; at: number }[]
  /** Unix milliseconds of recent blocked attempts reported by the API. */
  blocked: number[]
  autoFrozenAt: string | null
}

export const emptyState = (): MonitorState => ({
  version: 1,
  cursor: null,
  alerts: {},
  payees: {},
  payments: [],
  blocked: [],
  autoFrozenAt: null,
})
