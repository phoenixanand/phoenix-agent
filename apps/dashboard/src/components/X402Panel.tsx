import { ArrowDownLeft, ArrowUpRight, Ban, Coins, ShieldAlert } from 'lucide-react'
import type { NetworkConfig } from '@config'
import { useX402, type X402Asset, type X402Call, type X402Sale, type X402View } from '../lib/api'
import { ago, amountText, shortAddress } from '../lib/format'
import { explorerAddress } from '../lib/network'

type Enabled = Extract<X402View, { enabled: true }>
const money = (raw: string, a: X402Asset) => `${amountText(raw, a.decimals, 4)} ${a.symbol}`
const when = (iso: string) => ago(Math.floor(Date.parse(iso) / 1000))

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <p className="label">{label}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-subtle">{hint}</p>}
    </div>
  )
}

function CallRow({ c, asset }: { c: X402Call; asset: X402Asset }) {
  const refused = c.outcome === 'refused'
  return (
    <li className="py-3">
      <div className="flex items-center justify-between gap-2">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
            refused ? 'bg-danger/15 text-danger' : c.outcome === 'paid' ? 'bg-success/15 text-success' : 'bg-surface-strong text-ink-2'
          }`}
        >
          {refused ? <Ban className="h-3.5 w-3.5" aria-hidden /> : <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />}
          {refused ? 'Refused' : c.outcome === 'paid' ? 'Paid' : 'Free'}
        </span>
        <span className="text-xs text-subtle tabular-nums">{when(c.at)}</span>
      </div>
      <p className="mt-2 break-all text-sm text-ink-2">
        <span className="mono">
          {c.host}
          {c.path}
        </span>
        {c.amount && <span className="tabular-nums"> · {money(c.amount, asset)}</span>}
        {c.sellerAgentId && <span className="text-subtle"> (agent {c.sellerAgentId})</span>}
      </p>
      {c.message && <p className="mt-1 text-pretty text-sm text-muted">{c.message}</p>}
    </li>
  )
}

function SaleRow({ s, network, asset }: { s: X402Sale; network: NetworkConfig; asset: X402Asset }) {
  const link = explorerAddress(network, s.payer)
  return (
    <li className="flex items-center justify-between gap-3 py-3 text-sm">
      <span className="text-ink-2">
        <span className="tabular-nums">{money(s.amount, asset)}</span> from{' '}
        {link ? (
          <a href={link} target="_blank" rel="noopener noreferrer" className="mono hover:text-accent">
            {shortAddress(s.payer)}
          </a>
        ) : (
          <span className="mono">{shortAddress(s.payer)}</span>
        )}
        <span className="text-subtle"> for agent {s.agentId}</span>
      </span>
      <span className="shrink-0 text-xs text-subtle tabular-nums">{when(s.at)}</span>
    </li>
  )
}

function Buying({ x, network }: { x: Enabled; network: NetworkConfig }) {
  const budget = BigInt(x.limits.sessionBudget)
  const used = budget > 0n ? Number((BigInt(x.spent) * 1000n) / budget) / 1000 : 0
  const needsSetup = x.float.buyerAllowed === false || x.float.categorySet === false
  return (
    <div>
      <h3 className="flex items-center gap-2 font-semibold">
        <ArrowUpRight className="h-4 w-4 text-subtle" aria-hidden />
        Paying other APIs
      </h3>
      <div className="mt-4 grid grid-cols-2 gap-4">
        {x.rail === 'gateway-nanopayments' ? (
          <>
            <Stat label="In Gateway" value={x.text.gatewayAvailable ?? '0'} hint="Spendable now" />
            <Stat label="In the wallet" value={x.text.wallet} hint="Not yet in Gateway" />
          </>
        ) : (
          <>
            <Stat label="Spendable" value={x.text.spendable} hint={`Keeps ${x.text.reserve} for fees`} />
            <Stat label="In the account" value={x.text.wallet} hint={`Account ${x.buyer}`} />
          </>
        )}
      </div>

      <div className="mt-5">
        <div className="flex items-baseline justify-between text-sm">
          <span className="label">Spent this session</span>
          <span className="tabular-nums text-ink-2">
            {x.text.spent} of {x.text.sessionBudget}
          </span>
        </div>
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-surface-strong"
          role="progressbar"
          aria-label="Session spend"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(used * 100)}
        >
          <div className="h-full origin-left rounded-full bg-accent" style={{ transform: `scaleX(${Math.min(1, used)})` }} />
        </div>
        <p className="mt-2 text-xs text-subtle">One call can cost at most {x.text.maxPerCall}. Unknown sellers are {x.allowUnknownSellers ? 'allowed' : 'refused'}.</p>
      </div>

      {x.balancesStale && <p className="mt-3 text-xs text-subtle">The balances could not be read just now. These are the last numbers seen.</p>}

      {needsSetup && (
        <div className="mt-4 flex items-start gap-3 rounded-xl border border-line bg-surface-strong p-3 text-sm text-ink-2">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-subtle" aria-hidden />
          <p className="text-pretty">
            The vault cannot fund this wallet yet. The owner needs to allow{' '}
            <a href={explorerAddress(network, x.buyerEvm) ?? undefined} target="_blank" rel="noopener noreferrer" className="mono hover:text-accent">
              {x.rail === 'hedera-exact' ? x.buyer : shortAddress(x.buyer)}
            </a>{' '}
            as a payee{x.float.categorySet === false ? ` and add an "${x.float.category}" budget category with its own cap` : ''}.
          </p>
        </div>
      )}

      <h4 className="label mt-6">Recent calls</h4>
      {x.calls.length === 0 ? (
        <p className="mt-2 text-sm text-muted">The agent has not called a paid API since the server started.</p>
      ) : (
        <ul className="mt-1 divide-y divide-line">
          {x.calls.slice(0, 6).map((c, i) => (
            <CallRow key={`${c.at}-${i}`} c={c} asset={x.asset} />
          ))}
        </ul>
      )}
    </div>
  )
}

function Selling({ x, network }: { x: Enabled; network: NetworkConfig }) {
  const s = x.seller
  return (
    <div>
      <h3 className="flex items-center gap-2 font-semibold">
        <ArrowDownLeft className="h-4 w-4 text-subtle" aria-hidden />
        Selling trust checks
      </h3>
      {!s ? (
        <p className="mt-4 text-sm text-muted">The paid check is not running, so nothing is being sold. Start it with the paywall service.</p>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-4">
            <Stat label="Earned" value={money(s.total, s.asset ?? x.asset)} hint={`${s.count} ${s.count === 1 ? 'check' : 'checks'} sold`} />
            <Stat label="Price per check" value={`${s.price} ${(s.asset ?? x.asset).symbol}`} />
          </div>
          <h4 className="label mt-6">Recent sales</h4>
          {s.recent.length === 0 ? (
            <p className="mt-2 text-sm text-muted">No checks sold yet.</p>
          ) : (
            <ul className="mt-1 divide-y divide-line">
              {s.recent.slice(0, 6).map((r, i) => (
                <SaleRow key={`${r.at}-${i}`} s={r} network={network} asset={s.asset ?? x.asset} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}

/** What the agent spends on other APIs and what the paid trust check earns. Both go through Circle Gateway. */
export function X402Panel({ network, enabled }: { network: NetworkConfig; enabled: boolean }) {
  const x402 = useX402()
  return (
    <section className="card p-6" aria-labelledby="x402-title">
      <h2 id="x402-title" className="label flex items-center gap-2">
        <Coins className="h-4 w-4" aria-hidden />
        Paid APIs (x402)
      </h2>
      {!enabled ? (
        <p className="mt-3 text-sm text-muted">Paying for APIs through Circle Gateway is unavailable on this network.</p>
      ) : x402.isPending ? (
        <p className="mt-3 text-sm text-muted" role="status">
          Loading
        </p>
      ) : x402.isError ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {x402.error.message}
        </p>
      ) : !x402.data.enabled ? (
        <p className="mt-3 text-pretty text-sm text-muted">{x402.data.reason}</p>
      ) : (
        <div className="mt-4 grid gap-8 md:grid-cols-2">
          <Buying x={x402.data} network={network} />
          <Selling x={x402.data} network={network} />
        </div>
      )}
    </section>
  )
}
