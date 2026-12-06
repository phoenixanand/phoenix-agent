import { isAddressEqual, type Address } from 'viem'
import type { IdentityRecord } from './erc8004'

export type KyaStatus = 'verified' | 'unregistered' | 'no_wallet' | 'wallet_mismatch'

export interface Kya {
  status: KyaStatus
  verified: boolean
  /** One plain sentence saying why. */
  reason: string
}

/** Who the registry's wallet is being compared with: the vault's operator, or the address being paid. */
export type KyaRole = 'operator' | 'payee'

const NAME: Record<KyaRole, string> = { operator: "this vault's operator", payee: 'the address being paid' }

/**
 * Know-your-agent check: the agent is verified when the registry's agent wallet is the expected wallet
 * (for a vault's own agent, its operator; for a payment, the payee). The registry only accepts a wallet
 * other than the registrant after that wallet signs an EIP-712 message proving it controls the key,
 * and it clears the wallet whenever the agent is transferred, so a stale claim cannot survive a sale.
 */
export function kyaFor(identity: IdentityRecord, expected: Address, role: KyaRole = 'operator'): Kya {
  if (!identity.exists) {
    return { status: 'unregistered', verified: false, reason: 'No agent with this id is registered.' }
  }
  if (identity.agentWallet === null) {
    return { status: 'no_wallet', verified: false, reason: 'This agent has no verified wallet in the registry.' }
  }
  if (!isAddressEqual(identity.agentWallet, expected)) {
    return {
      status: 'wallet_mismatch',
      verified: false,
      reason: `The wallet the registry lists for this agent is not ${NAME[role]}.`,
    }
  }
  return { status: 'verified', verified: true, reason: `The registry's verified wallet for this agent is ${NAME[role]}.` }
}
