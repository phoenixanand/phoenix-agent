import { formatUnits } from 'viem'

/** An integer string in the vault's unit as a readable decimal, trimmed to at most `maxFrac` places. */
export function amountText(raw: string, decimals: number, maxFrac = 4): string {
  const full = formatUnits(BigInt(raw), decimals)
  const [whole = '0', frac = ''] = full.split('.')
  const kept = frac.slice(0, maxFrac).replace(/0+$/, '')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return kept ? `${grouped}.${kept}` : grouped
}

export const shortAddress = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`
export const shortHash = (h: string) => `${h.slice(0, 8)}...${h.slice(-6)}`

export const sameAddress = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

/** "5m ago", "2h ago" from a unix-seconds timestamp. */
export function ago(unixSeconds: number, nowMs = Date.now()): string {
  const s = Math.max(0, Math.floor(nowMs / 1000 - unixSeconds))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86_400)}d ago`
}

/** "in 12m", "in 3h 5m", "in 6d" until a unix-seconds time. Empty once it has passed. */
export function until(unixSeconds: number, nowMs = Date.now()): string {
  const s = Math.floor(unixSeconds - nowMs / 1000)
  if (s <= 0) return 'now'
  if (s < 3600) return `in ${Math.max(1, Math.floor(s / 60))}m`
  if (s < 86_400) return `in ${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  return `in ${Math.floor(s / 86_400)}d`
}

export const dateTime = (unixSeconds: number) =>
  new Date(unixSeconds * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
