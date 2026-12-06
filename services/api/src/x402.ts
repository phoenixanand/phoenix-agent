import { formatUnits, type Address } from 'viem'
import { GuardedBuyer, type BuyRequest, type BuyResult, type CallRecord, type SellerCheck } from '@phoenix/x402'

/** The buyer's own account, whichever rail it pays on. */
export interface X402Wallet {
  /** How the account is named on its network: an address on Arc, 0.0.x on Hedera. */
  readonly address: string
  /** The same account as an EVM address, for vault allowlists and explorer links. */
  readonly evmAddress: Address
  balances(): Promise<{
    /** Everything the account holds in the rail's asset, base units. */
    wallet: bigint
    /** What the buyer can pay with right now, base units. */
    spendable: bigint
    gatewayAvailable: bigint | null
    gatewayTotal: bigint | null
  }>
  /** Only where there is a separate balance to deposit into (Gateway). */
  deposit?(amount: bigint): Promise<{ approvalTxHash: string | null; depositTxHash: string }>
}

export interface X402Limits {
  /** Base units of the rail's asset. */
  maxPerCall: bigint
  sessionBudget: bigint
  maxDeposit: bigint
}

export interface SellerStats {
  price: string
  count: number
  /** USDC base units. */
  total: string
  recent: { at: string; payer: string; amount: string; network: string; transaction: string | null; agentId: string }[]
}

export interface X402Service {
  /** The buyer account. It is the vault operator. */
  readonly address: string
  readonly evmAddress: Address
  readonly limits: X402Limits
  readonly allowUnknownSellers: boolean
  status(): Promise<X402Status>
  deposit(amount: bigint): Promise<{ approvalTxHash: string | null; depositTxHash: string }>
  buy(req: BuyRequest): Promise<BuyResult>
}

export interface X402Status {
  rail: 'gateway-nanopayments' | 'hedera-exact'
  asset: { symbol: string; decimals: number }
  buyer: string
  buyerEvm: Address
  /** All amounts are base units of the asset (USDC micro-units, or tinybar) as decimal strings. */
  wallet: string
  /** What can be paid right now. On Hedera it is the account's HBAR minus the fee reserve. */
  spendable: string
  /** Null where there is no Gateway balance. */
  gatewayAvailable: string | null
  gatewayTotal: string | null
  /** HBAR kept back for the account's own fees. Zero on Arc. */
  reserve: string
  spent: string
  remaining: string
  limits: { maxPerCall: string; sessionBudget: string; maxDeposit: string }
  text: { wallet: string; spendable: string; gatewayAvailable: string | null; spent: string; remaining: string; maxPerCall: string; sessionBudget: string; reserve: string }
  allowUnknownSellers: boolean
  calls: CallRecord[]
  seller: SellerStats | null
  /** The balances could not be read just now. The rest is still current. */
  balancesStale: boolean
}

export interface X402Deps {
  rail: 'gateway-nanopayments' | 'hedera-exact'
  asset: { symbol: string; decimals: number }
  wallet: X402Wallet
  /** Kept back for the account's own fees (Hedera). */
  reserve?: bigint
  buyer: GuardedBuyer
  limits: X402Limits
  allowUnknownSellers: boolean
  /** The paywall's own numbers, when it is running. Never throws. */
  sellerStats: () => Promise<SellerStats | null>
  now?: () => number
}

const money = (units: bigint, a: { symbol: string; decimals: number }) =>
  `${formatUnits(units, a.decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')} ${a.symbol}`
const BALANCE_TTL_MS = 10_000

export function createX402Service(d: X402Deps): X402Service {
  const now = d.now ?? Date.now
  let cached: { at: number; value: Awaited<ReturnType<X402Wallet['balances']>> } | null = null
  const usdc = (units: bigint) => money(units, d.asset)

  const balances = async (fresh = false) => {
    if (!fresh && cached && now() - cached.at < BALANCE_TTL_MS) return { value: cached.value, stale: false }
    try {
      const value = await d.wallet.balances()
      cached = { at: now(), value }
      return { value, stale: false }
    } catch {
      // Show the last numbers we had, and say so, rather than hiding the whole panel.
      return { value: cached?.value ?? { wallet: 0n, spendable: 0n, gatewayAvailable: d.wallet.deposit ? 0n : null, gatewayTotal: d.wallet.deposit ? 0n : null }, stale: true }
    }
  }

  return {
    address: d.wallet.address,
    evmAddress: d.wallet.evmAddress,
    limits: d.limits,
    allowUnknownSellers: d.allowUnknownSellers,

    async status() {
      const [{ value, stale }, seller] = await Promise.all([balances(), d.sellerStats()])
      const remaining = d.buyer.budget - d.buyer.spent
      return {
        rail: d.rail,
        asset: d.asset,
        buyer: d.wallet.address,
        buyerEvm: d.wallet.evmAddress,
        wallet: value.wallet.toString(),
        spendable: value.spendable.toString(),
        gatewayAvailable: value.gatewayAvailable === null ? null : value.gatewayAvailable.toString(),
        gatewayTotal: value.gatewayTotal === null ? null : value.gatewayTotal.toString(),
        reserve: (d.reserve ?? 0n).toString(),
        spent: d.buyer.spent.toString(),
        remaining: remaining.toString(),
        limits: { maxPerCall: d.limits.maxPerCall.toString(), sessionBudget: d.limits.sessionBudget.toString(), maxDeposit: d.limits.maxDeposit.toString() },
        text: {
          wallet: usdc(value.wallet),
          spendable: usdc(value.spendable),
          gatewayAvailable: value.gatewayAvailable === null ? null : usdc(value.gatewayAvailable),
          reserve: usdc(d.reserve ?? 0n),
          spent: usdc(d.buyer.spent),
          remaining: usdc(remaining),
          maxPerCall: usdc(d.limits.maxPerCall),
          sessionBudget: usdc(d.limits.sessionBudget),
        },
        allowUnknownSellers: d.allowUnknownSellers,
        calls: d.buyer.calls.slice(0, 20),
        seller,
        balancesStale: stale,
      }
    },

    async deposit(amount) {
      if (!d.wallet.deposit) throw new RangeError('There is nothing to deposit on this network. The buyer pays from its own balance.')
      if (amount <= 0n) throw new RangeError('amount must be above zero')
      if (amount > d.limits.maxDeposit) throw new RangeError(`that is more than the ${usdc(d.limits.maxDeposit)} limit for one deposit`)
      // Read fresh: never trust a number from ten seconds ago when money is about to move.
      const { value, stale } = await balances(true)
      if (stale) throw new Error('could not read the wallet balance, so nothing was deposited')
      if (amount > value.wallet) throw new RangeError(`the wallet holds ${usdc(value.wallet)}, which is less than ${usdc(amount)}`)
      const r = await d.wallet.deposit(amount)
      cached = null
      return r
    },

    buy: (req) => d.buyer.buy(req),
  }
}

/** The trust check the buyer asks before paying a seller. */
export const sellerCheckFrom = (evaluate: (req: { wallet: Address; agentId: bigint }) => Promise<{ level: 'ALLOW' | 'WARN' | 'DENY'; reasons: { code: string; message: string }[] }>): SellerCheck =>
  // The buyer hands over the seller's pay-to as an EVM address, whichever rail it came from.
  (agentId, payTo) => evaluate({ wallet: payTo as Address, agentId })
