import { createContext, useContext } from 'react'

export type Choice = 'arc-testnet' | 'hedera-testnet'

export interface ChoiceInfo {
  id: Choice
  label: string
  asset: string
  /** Where the dev server forwards this network's API. */
  base: string
  /** How to start that network's API. */
  command: string
}

export const CHOICES: readonly ChoiceInfo[] = [
  { id: 'arc-testnet', label: 'Arc testnet', asset: 'USDC', base: '/api', command: 'bun run api' },
  { id: 'hedera-testnet', label: 'Hedera testnet', asset: 'HBAR', base: '/hedera-api', command: 'bun run api:hedera' },
]

export const choiceInfo = (id: Choice): ChoiceInfo => CHOICES.find((c) => c.id === id) ?? CHOICES[0]

const KEY = 'phoenix.network'

/** The network to show first: ?network= in the address, else the last one chosen, else Arc. */
export function initialChoice(): Choice {
  const fromUrl = new URLSearchParams(window.location.search).get('network')
  if (fromUrl === 'arc-testnet' || fromUrl === 'hedera-testnet') return fromUrl
  try {
    const saved = window.localStorage.getItem(KEY)
    if (saved === 'arc-testnet' || saved === 'hedera-testnet') return saved
  } catch {
    // Storage can be blocked. The choice then just does not persist.
  }
  return 'arc-testnet'
}

export function rememberChoice(id: Choice): void {
  try {
    window.localStorage.setItem(KEY, id)
  } catch {
    // Not persisting is fine.
  }
}

interface ChoiceContext {
  choice: Choice
  choose: (next: Choice) => void
}
export const NetworkChoiceContext = createContext<ChoiceContext | null>(null)

export function useNetworkChoice(): ChoiceContext {
  const ctx = useContext(NetworkChoiceContext)
  if (!ctx) throw new Error('network choice used outside its provider')
  return ctx
}
