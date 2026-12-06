import { readFileSync } from 'node:fs'
import type { NetworkConfig, NetworkName } from '@config'
import { type Env, EnvError, envString } from './env'

export interface VaultTarget {
  vault: `0x${string}`
  kind: 'erc20' | 'native'
  /** Block to start scanning events from. Null means "unknown, use a bounded lookback". */
  startBlock: bigint | null
  operator: `0x${string}` | null
  guardian: `0x${string}` | null
  owner: `0x${string}` | null
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const ROOT = new URL('../../../', import.meta.url)

function address(value: unknown, field: string): `0x${string}` {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw new EnvError(`${field} is not a valid address`)
  return value as `0x${string}`
}

/**
 * Finds the vault for a network: VAULT_ADDRESS in the environment wins, otherwise the file written
 * by `bun run deploy` (deployments/<network>.json). No address is ever typed in source.
 */
export function resolveVault(cfg: NetworkConfig, env: Env, root: URL = ROOT): VaultTarget {
  const kind = cfg.paymentAsset === 'native' ? 'native' : 'erc20'
  const override = envString(env, 'VAULT_ADDRESS')
  if (override) {
    const start = envString(env, 'VAULT_START_BLOCK')
    return {
      vault: address(override, 'VAULT_ADDRESS'),
      kind,
      startBlock: start && /^\d+$/.test(start) ? BigInt(start) : null,
      operator: null,
      guardian: null,
      owner: null,
    }
  }
  const file = new URL(`deployments/${cfg.name satisfies NetworkName}.json`, root)
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    throw new EnvError(`no vault for ${cfg.name}: set VAULT_ADDRESS or run "bun run deploy --network ${cfg.name}"`)
  }
  if (raw.chainId !== cfg.chainId) throw new EnvError(`deployments/${cfg.name}.json is for a different chain`)
  const block = typeof raw.blockNumber === 'string' && /^\d+$/.test(raw.blockNumber) ? BigInt(raw.blockNumber) : null
  return {
    vault: address(raw.vault, 'vault'),
    kind,
    startBlock: block,
    operator: address(raw.operator, 'operator'),
    guardian: address(raw.guardian, 'guardian'),
    owner: address(raw.owner, 'owner'),
  }
}
