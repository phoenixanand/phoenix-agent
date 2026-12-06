import { BatchEvmScheme } from '@circle-fin/x402-batching/client'
import { chooseRequirement, parsePaymentRequired, RefusalError, type BuyPolicy, type Family, type PaymentRequired, type Requirement } from './guard'

export type BuyerSigner = ConstructorParameters<typeof BatchEvmScheme>[0]

/**
 * What differs between paying through Circle Gateway and paying a native Hedera transfer: how a 402 is read,
 * which option may be taken, whether the buyer can afford it, and how the payment is signed. Everything the buyer
 * must always do (limits, seller checks, one call at a time) lives in GuardedBuyer and is the same for both.
 */
export interface Rail {
  readonly family: Family
  /** The most one call may cost, in the rail's base units. */
  readonly maxPerCall: bigint
  choose(pr: PaymentRequired, remaining: bigint): Requirement
  /** Throws RefusalError('low_balance') when the buyer cannot cover `amount` right now. Gateway checks this itself. */
  ensureFunds?(amount: bigint): Promise<void>
  sign(version: number, option: Requirement): Promise<{ x402Version: number; payload: unknown }>
  /** The seller's pay-to as an EVM address, so its registry entry can be compared with it. */
  payToAsEvm(payTo: string): Promise<string>
}

/** Circle Gateway: an EIP-3009 authorization against the Gateway Wallet, settled in batches. */
export function gatewayRail(d: { signer: BuyerSigner; policy: BuyPolicy }): Rail {
  return {
    family: 'evm',
    maxPerCall: d.policy.maxPerCall,
    choose: (pr, remaining) => chooseRequirement(pr, d.policy, remaining),
    async sign(version, option) {
      const scheme = new BatchEvmScheme(d.signer).onBeforePaymentCreation((ctx) => {
        // A last guard inside the signer: even if the checks above were skipped, nothing above the limit is signed.
        if (BigInt(ctx.selectedRequirements.amount) > d.policy.maxPerCall) return Promise.resolve({ abort: true as const, reason: 'over the per-call limit' })
        return Promise.resolve()
      })
      return scheme.createPaymentPayload(version, option)
    },
    payToAsEvm: (payTo) => Promise.resolve(payTo),
  }
}

/** Parse a 402 for this rail's family of networks. */
export const parseFor = (rail: Rail, header: string | null): PaymentRequired => parsePaymentRequired(header, rail.family)

export { RefusalError }
