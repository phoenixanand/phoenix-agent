import { formatUnitsExact, parseUnitsExact } from '@/onchain-money'
import type { NetworkConfig } from '@config'
import { vaultUnits, type VaultUnits, type Weibar } from './types'

export class UnitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnitError'
  }
}

/**
 * Decimals of the vault's accounting unit: what the EVM reports inside the contract.
 * Arc: the 6-decimal ERC-20 view. Hedera: tinybar (8), not the 18-decimal JSON-RPC view.
 */
export function vaultDecimals(cfg: NetworkConfig): number {
  return cfg.paymentAsset === 'native' ? cfg.nativeToken.sdkDecimals : cfg.stablecoin.decimals
}

/**
 * How many JSON-RPC value units make one vault unit for a native payment: 1e10 on Hedera
 * (weibar per tinybar), 1 everywhere else.
 */
export function rpcValueScale(cfg: NetworkConfig): bigint {
  if (cfg.paymentAsset !== 'native') return 1n
  return 10n ** BigInt(cfg.nativeToken.decimals - cfg.nativeToken.sdkDecimals)
}

/** Parse "1.5" into vault units. Rejects extra precision, signs, exponents and empty input. */
export function parseVaultAmount(cfg: NetworkConfig, text: string): VaultUnits {
  const trimmed = text.trim()
  if (trimmed.startsWith('-')) throw new UnitError('amount cannot be negative')
  return vaultUnits(parseUnitsExact(trimmed, vaultDecimals(cfg)))
}

/** Format vault units as a plain decimal string. */
export function formatVaultAmount(cfg: NetworkConfig, amount: VaultUnits): string {
  return formatUnitsExact(amount, vaultDecimals(cfg))
}

/** Vault units to the value a JSON-RPC transaction must carry (tinybar to weibar on Hedera). */
export function vaultUnitsToWeibar(units: VaultUnits, scale: bigint): Weibar {
  assertScale(scale)
  return (units * scale) as Weibar
}

/**
 * A JSON-RPC value back to vault units. Throws when any weibar would be lost, because a silent
 * truncation here is money that does not arrive.
 */
export function weibarToVaultUnits(weibar: bigint, scale: bigint): VaultUnits {
  assertScale(scale)
  if (weibar % scale !== 0n) {
    throw new UnitError(`${weibar} is not a whole number of vault units (needs a multiple of ${scale})`)
  }
  return vaultUnits(weibar / scale)
}

/** Throws unless a JSON-RPC value is a whole multiple of the scale. */
export function assertWholeUnits(value: bigint, scale: bigint): void {
  assertScale(scale)
  if (value % scale !== 0n) {
    throw new UnitError(`${value} is not a multiple of ${scale}; refusing to round`)
  }
}

function assertScale(scale: bigint): void {
  if (scale < 1n) throw new UnitError('unit scale must be at least 1')
}
