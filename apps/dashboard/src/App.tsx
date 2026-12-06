import { useCallback, useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { WifiOff } from 'lucide-react'
import type { NetworkConfig } from '@config'
import { useHealth, usePayments, useVault, type ApiConfig } from './lib/api'
import { Header } from './components/Header'
import { VaultSummary } from './components/VaultSummary'
import { FreezeControl } from './components/FreezeControl'
import { WindowBars } from './components/WindowBars'
import { PaymentsTable } from './components/PaymentsTable'
import { IdentityCard } from './components/IdentityCard'
import { ApprovalsQueue } from './components/ApprovalsQueue'
import { VerdictHistory } from './components/VerdictHistory'
import { X402Panel } from './components/X402Panel'
import { StatusFooter } from './components/StatusFooter'

export function App({ api, network }: { api: ApiConfig; network: NetworkConfig }) {
  const queryClient = useQueryClient()
  const vault = useVault()
  const payments = usePayments()
  const health = useHealth()

  // Re-render every 30s so "resets in" and "ago" labels stay true between polls.
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 30_000)
    return () => window.clearInterval(id)
  }, [])

  const stale = vault.isError && vault.data !== undefined
  const refreshVault = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['vault'] })
    void queryClient.invalidateQueries({ queryKey: ['payments'] })
  }, [queryClient])

  return (
    <div className="mx-auto min-h-dvh max-w-6xl px-4 pb-24 pt-6 sm:px-6">
      <Header api={api} network={network} />

      {stale && (
        <div role="alert" className="card mt-4 flex items-center gap-3 border-danger/40 px-4 py-3 text-sm text-ink-2">
          <WifiOff className="h-4 w-4 shrink-0 text-danger" aria-hidden />
          <span>Can't reach the API right now. These numbers are from the last successful update.</span>
        </div>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[380px_minmax(0,1fr)]">
        <aside className="space-y-6 lg:sticky lg:top-6 lg:self-start">
          <VaultSummary vault={vault.data} loading={vault.isPending} failed={vault.isError && !vault.data} api={api} network={network} />
          <FreezeControl vault={vault.data} network={network} onDone={refreshVault} />
        </aside>
        <div className="min-w-0 space-y-6">
          <WindowBars vault={vault.data} loading={vault.isPending} units={api.units} />
          <ApprovalsQueue api={api} network={network} />
          <VerdictHistory network={network} enforced={api.trust.enforced} />
          <X402Panel network={network} enabled={api.x402} />
          <IdentityCard api={api} network={network} />
          <PaymentsTable
            payments={payments.data?.payments}
            loading={payments.isPending}
            failed={payments.isError && !payments.data}
            units={api.units}
            network={network}
          />
        </div>
      </div>

      <StatusFooter vaultUpdatedAt={vault.dataUpdatedAt} health={health.data} network={network} />
    </div>
  )
}
