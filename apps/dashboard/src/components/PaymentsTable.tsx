import { ArrowUpRight, Inbox } from 'lucide-react'
import type { NetworkConfig } from '@config'
import type { PaymentRow, Units } from '../lib/api'
import { ago, amountText, dateTime, shortAddress } from '../lib/format'
import { explorerAddress } from '../lib/network'

function Row({ p, units, network }: { p: PaymentRow; units: Units; network: NetworkConfig }) {
  const payee = explorerAddress(network, p.to)
  return (
    <li className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {payee ? (
            <a href={payee} target="_blank" rel="noopener noreferrer" className="mono text-sm text-ink-2 hover:text-accent">
              {shortAddress(p.to)}
            </a>
          ) : (
            <span className="mono text-sm text-ink-2">{shortAddress(p.to)}</span>
          )}
          <span className="rounded-full bg-surface-strong px-2 py-0.5 text-xs text-muted">{p.category}</span>
          {p.approved && <span className="rounded-full bg-accent/15 px-2 py-0.5 text-xs font-medium text-accent">Owner approved</span>}
        </p>
        <p className="mt-0.5 text-xs text-subtle" title={dateTime(p.timestamp)}>
          {ago(p.timestamp)} · block {p.blockNumber}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span className="text-sm font-semibold tabular-nums">
          {amountText(p.amount, units.decimals)} <span className="font-normal text-muted">{units.symbol}</span>
        </span>
        {p.explorerUrl ? (
          <a
            href={p.explorerUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="grid h-11 w-11 place-items-center rounded-xl text-muted transition hover:bg-surface-strong hover:text-accent"
          >
            <ArrowUpRight className="h-4 w-4" aria-hidden />
            <span className="sr-only">View transaction in the explorer</span>
          </a>
        ) : (
          <span className="h-11 w-11" aria-hidden />
        )}
      </div>
    </li>
  )
}

export function PaymentsTable({
  payments,
  loading,
  failed,
  units,
  network,
}: {
  payments: PaymentRow[] | undefined
  loading: boolean
  failed: boolean
  units: Units
  network: NetworkConfig
}) {
  return (
    <section className="card p-6" aria-labelledby="payments-title">
      <h2 id="payments-title" className="label mb-2">
        Payment history
      </h2>
      {loading && (
        <div className="space-y-3" aria-label="Loading payments">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-12 animate-pulse rounded-xl bg-surface-strong" />
          ))}
        </div>
      )}
      {failed && <p className="py-4 text-muted">The history could not be read. The API is not answering.</p>}
      {payments && payments.length === 0 && (
        <div className="flex flex-col items-center gap-2 py-10 text-center">
          <Inbox className="h-8 w-8 text-subtle" aria-hidden />
          <p className="font-medium text-ink-2">No payments yet</p>
          <p className="max-w-xs text-pretty text-sm text-subtle">
            When the agent pays from this vault, each payment shows up here with a link to the explorer.
          </p>
        </div>
      )}
      {payments && payments.length > 0 && (
        <ul className="divide-y divide-line">
          {payments.map((p) => (
            <Row key={`${p.txHash}-${p.blockNumber}-${p.to}-${p.amount}`} p={p} units={units} network={network} />
          ))}
        </ul>
      )}
    </section>
  )
}
