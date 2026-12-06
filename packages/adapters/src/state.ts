import type { Address, Hex, PublicClient } from 'viem'
import { categoryName } from './category'
import { erc20VaultAbi } from './generated/abis'
import { vaultUnits, type VaultUnits } from './types'

export interface WindowState {
  kind: 'hourly' | 'daily' | 'category'
  /** Category name for category windows, otherwise null. */
  category: string | null
  categoryId: Hex | null
  cap: VaultUnits
  /** Spent in the current window. Zero once the window has expired. */
  spent: VaultUnits
  /** True while the window is running. An expired window resets on the next payment. */
  active: boolean
  /** Unix seconds the current window started. Null when it has never started. */
  start: number | null
  /** Unix seconds the window resets. Null when not active. */
  resetsAt: number | null
  /** Share of the cap used, 0 to 100 (rounded down), for progress bars. */
  percent: number
}

export interface VaultState {
  vault: Address
  frozen: boolean
  owner: Address
  operator: Address
  guardian: Address
  ceiling: VaultUnits
  sessionExpiry: number
  sessionActive: boolean
  balance: VaultUnits
  /** Timestamp of the block the windows were judged against. */
  asOf: number
  hourly: WindowState
  daily: WindowState
  categories: WindowState[]
}

const HOUR = 3600
const DAY = 86400

function windowState(
  kind: WindowState['kind'],
  cap: bigint,
  raw: { start: bigint; spent: bigint },
  length: number,
  now: number,
  cat: { id: Hex; name: string } | null,
): WindowState {
  const start = Number(raw.start)
  const active = start > 0 && now < start + length
  const spent = active ? raw.spent : 0n
  const percent = cap > 0n ? Number((spent * 100n) / cap) : 0
  return {
    kind,
    category: cat?.name ?? null,
    categoryId: cat?.id ?? null,
    cap: vaultUnits(cap),
    spent: vaultUnits(spent),
    active,
    start: start > 0 ? start : null,
    resetsAt: active ? start + length : null,
    percent: Math.min(100, percent),
  }
}

/**
 * Read everything a dashboard or API needs in one pass. Window lengths are the contract's own
 * constants (read from it, not assumed). The contract has no list of categories, so callers pass
 * the category ids they know about (from CategorySet events).
 */
export async function readVaultState(
  publicClient: PublicClient,
  vault: Address,
  categoryIds: readonly Hex[] = [],
): Promise<VaultState> {
  const read = <F extends 'frozen' | 'owner' | 'operator' | 'guardian' | 'perPaymentCeiling' | 'sessionExpiry' | 'balance' | 'hourly' | 'daily' | 'hourlyCap' | 'dailyCap' | 'HOUR' | 'DAY' | 'CATEGORY_WINDOW'>(
    functionName: F,
  ) => publicClient.readContract({ address: vault, abi: erc20VaultAbi, functionName })

  const [block, frozen, owner, operator, guardian, ceiling, sessionExpiry, balance, hourly, daily, hourlyCap, dailyCap, hour, day, catLen] =
    await Promise.all([
      publicClient.getBlock({ blockTag: 'latest' }),
      read('frozen'),
      read('owner'),
      read('operator'),
      read('guardian'),
      read('perPaymentCeiling'),
      read('sessionExpiry'),
      read('balance'),
      read('hourly'),
      read('daily'),
      read('hourlyCap'),
      read('dailyCap'),
      read('HOUR'),
      read('DAY'),
      read('CATEGORY_WINDOW'),
    ])
  const now = Number(block.timestamp)
  const hourLen = Number(hour) || HOUR
  const dayLen = Number(day) || DAY
  const catLength = Number(catLen) || DAY

  const categories: WindowState[] = []
  for (const id of categoryIds) {
    const [exists, cap, window] = await publicClient.readContract({
      address: vault,
      abi: erc20VaultAbi,
      functionName: 'categories',
      args: [id],
    })
    if (!exists) continue
    categories.push(
      windowState('category', cap, { start: BigInt(window.start), spent: window.spent }, catLength, now, {
        id,
        name: categoryName(id) ?? id,
      }),
    )
  }

  return {
    vault,
    frozen,
    owner,
    operator,
    guardian,
    ceiling: vaultUnits(ceiling),
    sessionExpiry: Number(sessionExpiry),
    sessionActive: now <= Number(sessionExpiry),
    balance: vaultUnits(balance),
    asOf: now,
    hourly: windowState('hourly', hourlyCap, { start: BigInt(hourly[0]), spent: hourly[1] }, hourLen, now, null),
    daily: windowState('daily', dailyCap, { start: BigInt(daily[0]), spent: daily[1] }, dayLen, now, null),
    categories,
  }
}
