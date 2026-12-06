import { useState, type FormEvent, type ReactNode } from 'react'
import { BadgeCheck, ExternalLink, Fingerprint, Loader2, Search, ShieldAlert } from 'lucide-react'
import type { NetworkConfig } from '@config'
import { usePassport, type ApiConfig, type PassportView } from '../lib/api'
import { sameAddress, shortAddress } from '../lib/format'
import { explorerAddress } from '../lib/network'
import { ScoreGauge } from './ScoreGauge'

function Address({ value, network }: { value: string | null; network: NetworkConfig }) {
  if (!value) return <span className="text-subtle">none</span>
  const link = explorerAddress(network, value)
  return link ? (
    <a href={link} target="_blank" rel="noopener noreferrer" className="mono inline-flex items-center gap-1 text-ink-2 hover:text-accent">
      {shortAddress(value)}
      <ExternalLink className="h-3 w-3" aria-hidden />
      <span className="sr-only">Open in the explorer</span>
    </a>
  ) : (
    <span className="mono text-ink-2">{shortAddress(value)}</span>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="min-w-0 text-right text-sm text-ink-2">{children}</dd>
    </div>
  )
}

function Badge({ passport }: { passport: PassportView }) {
  const { kya } = passport
  return kya.verified ? (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-success/15 px-3 py-1 text-xs font-semibold text-success">
      <BadgeCheck className="h-3.5 w-3.5" aria-hidden />
      Verified agent
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-danger/15 px-3 py-1 text-xs font-semibold text-danger">
      <ShieldAlert className="h-3.5 w-3.5" aria-hidden />
      Not verified
    </span>
  )
}

function Registration({ passport }: { passport: PassportView }) {
  const r = passport.registration
  if (r.status === 'none') return null
  if (r.status !== 'ok') {
    return (
      <p className="mt-4 rounded-xl bg-surface-strong px-3 py-2 text-sm text-muted">
        {r.status === 'rejected' ? 'The agent’s registration file was not loaded: ' : 'The agent’s registration file is not available: '}
        {r.reason}
      </p>
    )
  }
  const { card } = r
  return (
    <div className="mt-4 rounded-xl bg-surface-strong p-4">
      <p className="label">What the agent says about itself</p>
      {card.name && <p className="display mt-2 text-lg font-semibold">{card.name}</p>}
      {card.description && <p className="mt-1 text-pretty text-sm text-muted">{card.description}</p>}
      {card.services.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm">
          {card.services.map((s) => (
            <li key={`${s.name}-${s.endpoint}`} className="flex gap-2">
              <span className="shrink-0 font-medium text-ink-2">{s.name}</span>
              <span className="mono min-w-0 break-all text-muted">{s.endpoint}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-subtle">Shown as plain text. Nothing from this file is opened or run.</p>
    </div>
  )
}

function Result({ passport, network, api }: { passport: PassportView; network: NetworkConfig; api: ApiConfig }) {
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge passport={passport} />
        <span className="text-xs text-subtle tabular-nums">Agent {passport.agentId}</span>
      </div>
      <p className="mt-2 text-pretty text-sm text-muted">{passport.kya.reason}</p>
      {passport.exists && (
        <dl className="mt-3 divide-y divide-line border-t border-line">
          <Row label="Agent owner">
            <Address value={passport.owner} network={network} />
          </Row>
          <Row label="Wallet in the registry">
            <Address value={passport.agentWallet} network={network} />
          </Row>
          <Row label="This vault’s operator">
            <span className="inline-flex items-center gap-2">
              <Address value={passport.operator} network={network} />
              {sameAddress(passport.agentWallet ?? undefined, passport.operator) && <span className="text-xs text-success">match</span>}
            </span>
          </Row>
        </dl>
      )}
      <ScoreGauge reputation={passport.reputation} api={api} />
      <Registration passport={passport} />
    </div>
  )
}

export function IdentityCard({ api, network }: { api: ApiConfig; network: NetworkConfig }) {
  const [draft, setDraft] = useState(api.agentId ?? '')
  const [agentId, setAgentId] = useState<string | null>(api.agentId)
  const passport = usePassport(api.capabilities.identity ? agentId : null)
  const valid = /^\d{1,18}$/.test(draft.trim())

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (valid) setAgentId(String(BigInt(draft.trim())))
  }

  return (
    <section className="card p-6" aria-labelledby="identity-title">
      <h2 id="identity-title" className="label flex items-center gap-2">
        <Fingerprint className="h-4 w-4" aria-hidden />
        Agent identity
      </h2>

      {!api.capabilities.identity ? (
        <p className="mt-3 text-sm text-muted">Agent identity is unavailable on this network.</p>
      ) : (
        <>
          <p className="mt-2 text-pretty text-sm text-muted">
            Look up an agent in the ERC-8004 registry: who owns it, whether its registered wallet is this vault’s operator, and its reputation score.
          </p>
          <form onSubmit={submit} className="mt-3 flex gap-2">
            <label className="sr-only" htmlFor="agent-id">
              Agent id
            </label>
            <input
              id="agent-id"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              inputMode="numeric"
              autoComplete="off"
              placeholder="Agent id, for example 22"
              aria-invalid={draft !== '' && !valid}
              className="min-h-11 min-w-0 flex-1 rounded-xl border border-line bg-surface-muted px-4 text-ink tabular-nums placeholder:text-subtle focus:border-line-strong"
            />
            <button
              type="submit"
              disabled={!valid || passport.isFetching}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98] disabled:opacity-50"
            >
              {passport.isFetching ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Search className="h-4 w-4" aria-hidden />}
              Check
            </button>
          </form>
          {draft !== '' && !valid && <p className="mt-2 text-xs text-danger">Use a whole number.</p>}

          {passport.isError && (
            <p role="alert" className="mt-4 text-sm text-danger">
              {passport.error.message}
            </p>
          )}
          {passport.data && <Result passport={passport.data} network={network} api={api} />}
          {agentId === null && <p className="mt-4 text-sm text-subtle">No agent checked yet.</p>}
        </>
      )}
    </section>
  )
}
