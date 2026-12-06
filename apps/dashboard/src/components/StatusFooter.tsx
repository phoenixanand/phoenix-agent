import { useEffect, useState } from 'react'
import type { NetworkConfig } from '@config'
import type { HealthView } from '../lib/api'
import { networkLabel } from '../lib/network'

/** States what the page is reading and how fresh it is, so numbers are never mistaken for live chain truth. */
export function StatusFooter({
  vaultUpdatedAt,
  health,
  network,
}: {
  vaultUpdatedAt: number
  health: HealthView | undefined
  network: NetworkConfig
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000)
    return () => window.clearInterval(id)
  }, [])

  const seconds = vaultUpdatedAt > 0 ? Math.max(0, Math.round((now - vaultUpdatedAt) / 1000)) : null
  const behind =
    health?.head != null && health.indexedTo != null ? BigInt(health.head) - BigInt(health.indexedTo) : null

  return (
    <footer className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-subtle">
      <span>Reading {networkLabel(network)} through your API. Phoenix runs on Arc testnet (USDC) and Hedera testnet (HBAR).</span>
      {seconds !== null && <span className="tabular-nums">Updated {seconds < 5 ? 'just now' : `${seconds}s ago`}</span>}
      {health?.indexedTo != null && health.head != null && (
        <span className="tabular-nums">
          History read to block {health.indexedTo} of {health.head}
          {behind !== null && behind > 50n ? ` (catching up, ${behind.toString()} blocks behind)` : ''}
        </span>
      )}
      {health && !health.payEnabled && <span>Agent payments are off on this API</span>}
    </footer>
  )
}
