import type { Address, Hex } from 'viem'
import { categoryId } from './category'

/** The EIP-712 domain the vault contracts use (OpenZeppelin EIP712("PhoenixVault", "1")). */
export const APPROVAL_DOMAIN_NAME = 'PhoenixVault'
export const APPROVAL_DOMAIN_VERSION = '1'

export const APPROVAL_TYPES = {
  PaymentApproval: [
    { name: 'operator', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'category', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

/**
 * A rejection is signed off-chain only. The contract never sees it, so it uses its own type name:
 * a rejection signature can never be mistaken for, or replayed as, a payment approval.
 */
export const REJECTION_TYPES = {
  PaymentRejection: [
    { name: 'approvalId', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const

export interface ApprovalDomain {
  name: string
  version: string
  chainId: number
  verifyingContract: Address
}

const domain = (chainId: number, vault: Address): ApprovalDomain => ({
  name: APPROVAL_DOMAIN_NAME,
  version: APPROVAL_DOMAIN_VERSION,
  chainId,
  verifyingContract: vault,
})

export interface ApprovalFields {
  chainId: number
  vault: Address
  operator: Address
  to: Address
  amount: bigint
  category: string
  nonce: bigint
  deadline: bigint
}

/** What the owner signs to allow one payment above the ceiling. Matches the vault's hashApproval. */
export function approvalTypedData(f: ApprovalFields) {
  return {
    domain: domain(f.chainId, f.vault),
    types: APPROVAL_TYPES,
    primaryType: 'PaymentApproval' as const,
    message: {
      operator: f.operator,
      to: f.to,
      amount: f.amount,
      category: categoryId(f.category),
      nonce: f.nonce,
      deadline: f.deadline,
    },
  }
}

export interface RejectionFields {
  chainId: number
  vault: Address
  approvalId: Hex
  nonce: bigint
}

/** What the owner signs to turn a pending request down. */
export function rejectionTypedData(f: RejectionFields) {
  return {
    domain: domain(f.chainId, f.vault),
    types: REJECTION_TYPES,
    primaryType: 'PaymentRejection' as const,
    message: { approvalId: f.approvalId, nonce: f.nonce },
  }
}

/** The same typed data with every bigint as a decimal string, so it can travel as JSON. */
export function jsonTypedData<T extends { message: Record<string, unknown> }>(typed: T) {
  return {
    ...typed,
    message: Object.fromEntries(Object.entries(typed.message).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])),
  }
}
