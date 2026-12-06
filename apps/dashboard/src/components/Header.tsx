import { ConnectKitButton } from 'connectkit'
import { ExternalLink, Flame, Wallet } from 'lucide-react'
import type { NetworkConfig } from '@config'
import type { ApiConfig } from '../lib/api'
import { shortAddress } from '../lib/format'
import { explorerAddress, networkLabel } from '../lib/network'
import { NetworkSwitch } from './NetworkSwitch'

export function Header({ api, network }: { api: ApiConfig; network: NetworkConfig }) {
  const vaultLink = explorerAddress(network, api.vault)
  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-surface-strong text-accent">
          <Flame className="h-6 w-6" aria-hidden />
        </div>
        <div className="min-w-0">
          <h1 className="display text-xl font-semibold leading-tight">Phoenix</h1>
          <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-success" aria-hidden />
              {networkLabel(network)}
            </span>
            <span aria-hidden className="text-subtle">
              /
            </span>
            {vaultLink ? (
              <a
                href={vaultLink}
                target="_blank"
                rel="noopener noreferrer"
                className="mono inline-flex items-center gap-1 text-ink-2 hover:text-accent"
              >
                {shortAddress(api.vault)}
                <ExternalLink className="h-3 w-3" aria-hidden />
                <span className="sr-only">Open the vault in the explorer</span>
              </a>
            ) : (
              <span className="mono text-ink-2">{shortAddress(api.vault)}</span>
            )}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <NetworkSwitch />
        <ConnectKitButton.Custom>
        {({ isConnected, isConnecting, show, truncatedAddress }) => (
          <button
            type="button"
            onClick={show}
            disabled={isConnecting}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-surface px-4 text-sm font-semibold text-ink-2 transition hover:border-line-strong hover:text-ink active:scale-[0.98] disabled:opacity-60"
          >
            <Wallet className="h-4 w-4" aria-hidden />
            {isConnecting ? 'Connecting' : isConnected ? truncatedAddress : 'Connect wallet'}
          </button>
        )}
        </ConnectKitButton.Custom>
      </div>
    </header>
  )
}
