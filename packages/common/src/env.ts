// Small, strict env readers. Empty values count as unset.
export type Env = Record<string, string | undefined>

export class EnvError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnvError'
  }
}

export function envString(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}

export function requireEnvString(env: Env, name: string): string {
  const value = envString(env, name)
  if (!value) throw new EnvError(`${name} is not set`)
  return value
}

export function envInt(env: Env, name: string, fallback: number, range: { min?: number; max?: number } = {}): number {
  const raw = envString(env, name)
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) throw new EnvError(`${name} must be a whole number`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new EnvError(`${name} is too large`)
  if (range.min !== undefined && value < range.min) throw new EnvError(`${name} must be at least ${range.min}`)
  if (range.max !== undefined && value > range.max) throw new EnvError(`${name} must be at most ${range.max}`)
  return value
}

export function envBool(env: Env, name: string, fallback: boolean): boolean {
  const raw = envString(env, name)?.toLowerCase()
  if (raw === undefined) return fallback
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  throw new EnvError(`${name} must be true or false`)
}

export function parsePrivateKey(raw: string, name: string): `0x${string}` {
  const hex = raw.trim().replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new EnvError(`${name} is not a 32-byte hex private key`)
  return `0x${hex}`
}
