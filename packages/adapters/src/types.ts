import type { Address, Hex } from 'viem'
import type { VaultRevert } from './revert'

/**
 * An amount in the vault's own accounting unit, which is whatever the EVM itself reports inside
 * the contract: the stablecoin's smallest unit on Arc (6 decimals), and tinybar on Hedera
 * (8 decimals, because Hedera contracts see msg.value and balance in tinybar). Branded so it
 * cannot be mixed up with a plain bigint or with a JSON-RPC value.
 */
export type VaultUnits = bigint & { readonly __unit: 'vault-units' }

/**
 * A native value as JSON-RPC carries it (transaction value, eth_getBalance): 18 decimals.
 * On Hedera the relay multiplies tinybar by 1e10 on the way out, so this is weibar. Only
 * produced by an explicit conversion.
 */
export type Weibar = bigint & { readonly __unit: 'rpc-value' }

export function vaultUnits(value: bigint): VaultUnits {
  if (value < 0n) throw new RangeError('amount cannot be negative')
  return value as VaultUnits
}

/** One owner-signed exception to the per-payment ceiling. Every other vault rule still applies. */
export interface ApprovedPayment {
  to: Address
  amount: VaultUnits
  category: string
  /** The one-time number the owner signed. The vault refuses it a second time. */
  nonce: bigint
  /** Unix seconds. The vault refuses the approval after this. */
  deadline: bigint
  /** The owner's EIP-712 signature over operator, payee, amount, category, nonce and deadline. */
  signature: Hex
}

export interface TxResult {
  txHash: Hex
  blockNumber: bigint
  /** Set when fund() had to approve the vault first. */
  approvalTxHash?: Hex
}

/** Outcome of asking the vault "would this payment pass?" without sending anything. */
export type DryRunResult = { ok: true } | { ok: false; revert: VaultRevert }

/** The same flow on every network. Amounts are always in vault units. */
export interface PaymentAdapter {
  readonly kind: 'erc20' | 'native'
  /** Pay `to` from the vault under a named budget category. Dry-runs first and fails closed. */
  pay(to: Address, amount: VaultUnits, category: string): Promise<TxResult>
  /**
   * Simulate `pay` as the operator without sending. A rule failure returns `{ ok: false }` with the
   * vault's error name. If the check itself cannot run (RPC down, wrong chain) it throws, so callers fail closed.
   */
  dryRun(to: Address, amount: VaultUnits, category: string): Promise<DryRunResult>
  /** Send `payApproved` as the operator. Simulates first and fails closed. */
  payApproved(approval: ApprovedPayment): Promise<TxResult>
  /** Simulate `payApproved` as the operator without sending. Same contract as `dryRun`. */
  dryRunApproved(approval: ApprovedPayment): Promise<DryRunResult>
  /** The vault's spendable balance in vault units. */
  balance(): Promise<VaultUnits>
  /** Add funds to the vault from the adapter's funding account. */
  fund(amount: VaultUnits): Promise<TxResult>
}
