import type { Units, VaultView, WindowState } from '../lib/api'
import { amountText, until } from '../lib/format'

const TITLES = { hourly: 'Hourly limit', daily: 'Daily limit' } as const

function Row({ window: w, units }: { window: WindowState; units: Units }) {
  const title = w.kind === 'category' ? `Category: ${w.category ?? 'unnamed'}` : TITLES[w.kind]
  const high = w.percent >= 80
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-ink-2">{title}</h3>
        <p className="text-sm tabular-nums text-muted">
          <span className={high ? 'font-semibold text-danger' : 'text-ink'}>{amountText(w.spent, units.decimals)}</span>
          {' of '}
          {amountText(w.cap, units.decimals)} {units.symbol}
        </p>
      </div>
      <div
        className="mt-2 h-2 overflow-hidden rounded-full bg-surface-strong"
        role="progressbar"
        aria-label={`${title} used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={w.percent}
      >
        <div
          className={`h-full w-full origin-left rounded-full transition-transform duration-500 ${high ? 'bg-danger' : 'bg-accent'}`}
          style={{ transform: `scaleX(${w.percent / 100})` }}
        />
      </div>
      <p className="mt-1.5 text-xs tabular-nums text-subtle">
        {w.percent}% used · {w.active && w.resetsAt !== null ? `resets ${until(w.resetsAt)}` : 'no spending in this window yet'}
      </p>
    </li>
  )
}

export function WindowBars({ vault, loading, units }: { vault: VaultView | undefined; loading: boolean; units: Units }) {
  return (
    <section className="card p-6" aria-labelledby="limits-title">
      <h2 id="limits-title" className="label mb-4">
        Spending limits
      </h2>
      {loading && (
        <div className="space-y-4" aria-label="Loading limits">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-12 animate-pulse rounded-xl bg-surface-strong" />
          ))}
        </div>
      )}
      {!loading && !vault && <p className="text-muted">The limits could not be read. The API is not answering.</p>}
      {vault && (
        <ul className="divide-y divide-line">
          <Row window={vault.hourly} units={units} />
          <Row window={vault.daily} units={units} />
          {vault.categories.map((c) => (
            <Row key={c.category ?? 'unnamed'} window={c} units={units} />
          ))}
        </ul>
      )}
    </section>
  )
}
