// Pure helpers for scripts/deploy.ts: values file, role keys, expected constructor args.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { isAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import type { NetworkConfig } from '@config'
import { categoryId, parseVaultAmount, vaultUnits, type VaultUnits } from '@phoenix/adapters'

export interface DeployValuesFile {
  /** Human amounts in the vault's own unit, for example "5" (USDC) or "1" (HBAR). */
  ceiling: string
  hourlyCap: string
  dailyCap: string
  sessionDays: number
  categories: { name: string; cap: string }[]
  /** Payees to allow at deploy time. Empty by default: the owner adds payees later. */
  payees: string[]
}

export interface DeployValues {
  ceiling: VaultUnits
  hourlyCap: VaultUnits
  dailyCap: VaultUnits
  sessionDays: number
  categories: { name: string; id: Hex; cap: VaultUnits }[]
  payees: Address[]
}

export class DeployInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeployInputError'
  }
}

/** Parse and validate a values file against the network's units. Throws before anything is sent. */
export function parseValues(cfg: NetworkConfig, raw: unknown): DeployValues {
  if (typeof raw !== 'object' || raw === null) throw new DeployInputError('values file must be an object')
  const v = raw as Partial<DeployValuesFile>
  const amount = (label: string, text: unknown): VaultUnits => {
    if (typeof text !== 'string') throw new DeployInputError(`${label} must be a string like "5"`)
    let units: VaultUnits
    try {
      units = parseVaultAmount(cfg, text)
    } catch (err) {
      throw new DeployInputError(`${label}: ${err instanceof Error ? err.message : 'invalid amount'}`)
    }
    if (units === 0n) throw new DeployInputError(`${label} must be above zero`)
    return units
  }

  const ceiling = amount('ceiling', v.ceiling)
  const hourlyCap = amount('hourlyCap', v.hourlyCap)
  const dailyCap = amount('dailyCap', v.dailyCap)
  if (hourlyCap > dailyCap) throw new DeployInputError('hourlyCap cannot be higher than dailyCap')

  if (!Number.isInteger(v.sessionDays) || (v.sessionDays ?? 0) < 1 || (v.sessionDays ?? 0) > 365) {
    throw new DeployInputError('sessionDays must be a whole number from 1 to 365')
  }

  const names = new Set<string>()
  const categories = (v.categories ?? []).map((c, i) => {
    if (typeof c?.name !== 'string') throw new DeployInputError(`categories[${i}].name must be text`)
    if (names.has(c.name)) throw new DeployInputError(`category "${c.name}" is listed twice`)
    names.add(c.name)
    let id: Hex
    try {
      id = categoryId(c.name)
    } catch (err) {
      throw new DeployInputError(`category "${c.name}": ${err instanceof Error ? err.message : 'invalid name'}`)
    }
    return { name: c.name, id, cap: amount(`categories[${i}].cap`, c.cap) }
  })

  const payees = (v.payees ?? []).map((p, i) => {
    if (typeof p !== 'string' || !isAddress(p, { strict: false }) || /^0x0{40}$/.test(p)) {
      throw new DeployInputError(`payees[${i}] is not a valid address`)
    }
    return p
  })
  if (new Set(payees.map((p) => p.toLowerCase())).size !== payees.length) {
    throw new DeployInputError('a payee is listed twice')
  }

  return { ceiling, hourlyCap, dailyCap, sessionDays: v.sessionDays as number, categories, payees }
}

export function loadValues(cfg: NetworkConfig, path: URL): DeployValues {
  if (!existsSync(path)) throw new DeployInputError(`missing values file ${path.pathname}`)
  return parseValues(cfg, JSON.parse(readFileSync(path, 'utf8')))
}

const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/

/** Read a private key from the environment. Never returns it to a log. */
export function readKey(name: string, env: Record<string, string | undefined> = process.env): Hex | null {
  const value = env[name]?.trim()
  if (!value) return null
  if (!KEY_RE.test(value)) throw new DeployInputError(`${name} is set but is not a 32-byte hex private key`)
  return (value.startsWith('0x') ? value : `0x${value}`) as Hex
}

/**
 * Return the key for a role, generating and saving a fresh one to .env when it is missing.
 * The key is written to the file and process env only. It is never printed.
 */
export function ensureRoleKey(name: string, envPath: URL, env: Record<string, string | undefined> = process.env): Hex {
  const existing = readKey(name, env)
  if (existing) return existing
  const key = generatePrivateKey()
  appendFileSync(envPath, `\n${name}=${key}\n`, { mode: 0o600 })
  env[name] = key
  return key
}

/** Seconds from now until the session ends. */
export function sessionExpiry(latestTimestamp: bigint, days: number): bigint {
  return latestTimestamp + BigInt(days) * 86_400n
}

export function asUnits(n: bigint): VaultUnits {
  return vaultUnits(n)
}
