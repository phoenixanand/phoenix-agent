import { CircleCheck, CircleSlash, ClipboardCheck, PauseCircle } from 'lucide-react'
import type { NetworkConfig } from '@config'
import { useVerdicts, type VerdictRecordView } from '../lib/api'
import { ago, shortAddress } from '../lib/format'
import { explorerAddress } from '../lib/network'

const LEVEL = {
  ALLOW: { label: 'Allowed', tone: 'bg-success/15 text-success', Icon: CircleCheck },
  WARN: { label: 'Held for review', tone: 'bg-surface-strong text-ink-2', Icon: PauseCircle },
  DENY: { label: 'Refused', tone: 'bg-danger/15 text-danger', Icon: CircleSlash },
} as const

function Row({ v, network }: { v: VerdictRecordView; network: NetworkConfig }) {
  const { label, tone, Icon } = LEVEL[v.level]
  const link = explorerAddress(network, v.to)
  const first = v.reasons[0]
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${tone}`}>
          <Icon className="h-3.5 w-3.5" aria-hidden />
          {label}
        </span>
        <span className="text-xs text-subtle tabular-nums">{ago(Math.floor(Date.parse(v.at) / 1000))}</span>
      </div>
      <p className="mt-2 text-sm text-ink-2">
        <span className="tabular-nums">{v.amount}</span> to{' '}
        {link ? (
          <a href={link} target="_blank" rel="noopener noreferrer" className="mono hover:text-accent">
            {shortAddress(v.to)}
          </a>
        ) : (
          <span className="mono">{shortAddress(v.to)}</span>
        )}
        <span className="text-subtle"> in {v.category}</span>
        {v.payeeAgentId !== null && <span className="text-subtle"> (agent {v.payeeAgentId})</span>}
      </p>
      {first && <p className="mt-1 text-pretty text-sm text-muted">{first.message}</p>}
      {v.score !== null && <p className="mt-1 text-xs text-subtle tabular-nums">Score {v.score}</p>}
    </li>
  )
}

/** The API's recent payment checks. A payment is checked before the vault is asked to send it. */
export function VerdictHistory({ network, enforced }: { network: NetworkConfig; enforced: boolean }) {
  const verdicts = useVerdicts()
  return (
    <section className="card p-6" aria-labelledby="checks-title">
      <h2 id="checks-title" className="label flex items-center gap-2">
        <ClipboardCheck className="h-4 w-4" aria-hidden />
        Payment checks
      </h2>
      {!enforced ? (
        <p className="mt-3 text-sm text-muted">The trust check is off on this API, so payments are limited only by the vault.</p>
      ) : verdicts.isPending ? (
        <p className="mt-3 text-sm text-muted" role="status">
          Loading recent checks
        </p>
      ) : verdicts.isError ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {verdicts.error.message}
        </p>
      ) : verdicts.data.verdicts.length === 0 ? (
        <p className="mt-3 text-sm text-muted">
          No payments have been checked since the API started. The agent’s payments are checked here before they are sent.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-line">
          {verdicts.data.verdicts.slice(0, 8).map((v) => (
            <Row key={`${v.requestId}-${v.at}`} v={v} network={network} />
          ))}
        </ul>
      )}
    </section>
  )
}
