import { ExternalLink, Snowflake, ShieldCheck, TimerOff } from 'lucide-react'
import { TokenUSDC } from '@web3icons/react'
import type { NetworkConfig } from '@config'
import type { ApiConfig, VaultView } from '../lib/api'
import { ago, amountText, shortAddress, until } from '../lib/format'
import { explorerAddress } from '../lib/network'

function Status({ vault }: { vault: VaultView }) {
  if (vault.frozen) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-danger/15 px-3 py-1 text-xs font-semibold text-danger">
        <Snowflake className="h-3.5 w-3.5" aria-hidden />
        Frozen
      </span>
    )
  }
  if (!vault.sessionActive) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-danger/15 px-3 py-1 text-xs font-semibold text-danger">
        <TimerOff className="h-3.5 w-3.5" aria-hidden />
        Session ended
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-success/15 px-3 py-1 text-xs font-semibold text-success">
      <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
      Active
    </span>
  )
}

function Role({ label, address, network }: { label: string; address: string; network: NetworkConfig }) {
  const link = explorerAddress(network, address)
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mono text-sm text-ink-2">
        {link ? (
          <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-accent">
            {shortAddress(address)}
            <ExternalLink className="h-3 w-3" aria-hidden />
            <span className="sr-only">Open {label.toLowerCase()} in the explorer</span>
          </a>
        ) : (
          shortAddress(address)
        )}
      </dd>
    </div>
  )
}

export function VaultSummary({
  vault,
  loading,
  failed,
  api,
  network,
}: {
  vault: VaultView | undefined
  loading: boolean
  failed: boolean
  api: ApiConfig
  network: NetworkConfig
}) {
  const symbol = api.units.symbol
  return (
    <section className="card p-6" aria-labelledby="vault-balance-label">
      <div className="flex items-center justify-between gap-3">
        <h2 id="vault-balance-label" className="label">
          Vault balance
        </h2>
        {vault && <Status vault={vault} />}
      </div>

      {loading && <div className="mt-4 h-14 w-48 animate-pulse rounded-xl bg-surface-strong" aria-label="Loading balance" />}
      {failed && <p className="mt-4 text-muted">The balance could not be read. The API is not answering.</p>}

      {vault && (
        <>
          <p className="mt-3 flex items-baseline gap-3">
            <span className="display text-5xl font-semibold tabular-nums">{amountText(vault.balance, vault.units.decimals, 4)}</span>
            <span className="inline-flex items-center gap-1.5 text-lg font-medium text-muted">
              {symbol === 'USDC' && <TokenUSDC variant="branded" size={20} />}
              {symbol}
            </span>
          </p>
          <p className="mt-1 text-sm text-subtle">
            {vault.frozen
              ? 'Payments are stopped until the owner unfreezes the vault.'
              : 'Held by the vault. The agent can only pay inside the limits.'}
          </p>

          <dl className="mt-5 divide-y divide-line border-t border-line">
            <div className="flex items-center justify-between py-2">
              <dt className="text-sm text-muted">Per-payment limit</dt>
              <dd className="text-sm tabular-nums text-ink-2">
                {amountText(vault.ceiling, vault.units.decimals)} {symbol}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-sm text-muted">Session</dt>
              <dd className="text-sm tabular-nums text-ink-2">
                {vault.sessionActive ? `ends ${until(vault.sessionExpiry)}` : 'ended'}
              </dd>
            </div>
            <Role label="Owner" address={vault.owner} network={network} />
            <Role label="Operator (agent)" address={vault.operator} network={network} />
            <Role label="Guardian" address={vault.guardian} network={network} />
          </dl>

          {vault.lastFreezeEvent && (
            <p className="mt-4 text-xs text-subtle">
              Last {vault.lastFreezeEvent.kind === 'frozen' ? 'freeze' : 'unfreeze'} {ago(vault.lastFreezeEvent.timestamp)}
              {vault.lastFreezeEvent.explorerUrl && (
                <>
                  {' '}
                  <a
                    href={vault.lastFreezeEvent.explorerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-ink-2 hover:text-accent"
                  >
                    view transaction
                    <ExternalLink className="h-3 w-3" aria-hidden />
                  </a>
                </>
              )}
            </p>
          )}
        </>
      )}
    </section>
  )
}
