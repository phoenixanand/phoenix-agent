// Reads a 402 answer and decides whether this buyer may pay it.
//
// A 402 comes from a stranger's server, so every field is untrusted text. Nothing in it is followed as an
// instruction: it is only parsed into a few strictly checked fields, and each one is compared with what this
// buyer was configured to accept. Anything that does not match is refused before a signature exists.

export type RefusalCode =
  | 'url_not_allowed'
  | 'redirect'
  | 'bad_402'
  | 'wrong_network'
  | 'unsupported_scheme'
  | 'wrong_asset'
  | 'wrong_gateway'
  | 'bad_price'
  | 'price_too_high'
  | 'budget_exhausted'
  | 'seller_unknown'
  | 'seller_denied'
  | 'seller_unchecked'
  | 'low_balance'
  | 'payment_rejected'
  | 'too_large'
  | 'unreachable'

/** A payment this buyer will not make. The message is safe to show to a person. */
export class RefusalError extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message)
    this.name = 'RefusalError'
  }
}

export interface Requirement {
  scheme: string
  network: string
  /** An EVM address (Gateway) or a Hedera token id such as 0.0.0 for HBAR. */
  asset: string
  amount: string
  /** An EVM address (Gateway) or a Hedera account id. */
  payTo: string
  maxTimeoutSeconds: number
  extra: Record<string, unknown>
}

/** Which family of networks a 402 is for. It decides what an account or token id must look like. */
export type Family = 'evm' | 'hedera'
const ID: Record<Family, RegExp> = { evm: /^0x[0-9a-fA-F]{40}$/, hedera: /^0\.0\.\d{1,12}$/ }

export interface PaymentRequired {
  x402Version: number
  resource: { url: string; description: string; mimeType: string } | undefined
  accepts: Requirement[]
}

export interface BuyPolicy {
  /** CAIP-2 id, for example eip155:5042002. */
  network: string
  /** The USDC contract this buyer pays in. */
  usdc: string
  /** The Gateway Wallet contract the payment must be signed against. */
  gatewayWallet: string
  /** The most one call may cost, in USDC base units. */
  maxPerCall: bigint
}

const MAX_HEADER = 16 * 1024

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null)

/** The PAYMENT-REQUIRED header, strictly parsed. Throws RefusalError('bad_402') for anything odd. */
export function parsePaymentRequired(header: string | null, family: Family = 'evm'): PaymentRequired {
  if (!header || header.length > MAX_HEADER) throw new RefusalError('bad_402', 'The seller sent no usable payment request.')
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
  } catch {
    throw new RefusalError('bad_402', 'The seller sent a payment request that could not be read.')
  }
  const o = raw as { x402Version?: unknown; resource?: unknown; accepts?: unknown } | null
  if (!o || typeof o !== 'object' || o.x402Version !== 2 || !Array.isArray(o.accepts) || o.accepts.length === 0 || o.accepts.length > 20) {
    throw new RefusalError('bad_402', 'The seller sent a payment request in a form this buyer does not accept.')
  }
  const id = ID[family]
  const accepts: Requirement[] = []
  for (const item of o.accepts as unknown[]) {
    const r = item as Record<string, unknown> | null
    const extra = (r?.extra ?? null) as Record<string, unknown> | null
    const scheme = str(r?.scheme, 40)
    const network = str(r?.network, 80)
    const asset = str(r?.asset, 80)
    const amount = str(r?.amount, 40)
    const payTo = str(r?.payTo, 80)
    if (!scheme || !network || !asset || !amount || !payTo || !extra || typeof extra !== 'object') continue
    if (!id.test(asset) || !id.test(payTo) || !/^\d{1,30}$/.test(amount)) continue
    if (family === 'evm') {
      const name = str(extra.name, 80)
      const version = str(extra.version, 10)
      const verifyingContract = str(extra.verifyingContract, 80)
      if (!name || !version || !verifyingContract || !id.test(verifyingContract)) continue
    } else {
      // The facilitator pays the network fee and signs as this account, so it has to be named and well formed.
      const feePayer = str(extra.feePayer, 40)
      if (!feePayer || !id.test(feePayer)) continue
    }
    const timeout = typeof r?.maxTimeoutSeconds === 'number' && Number.isFinite(r.maxTimeoutSeconds) ? r.maxTimeoutSeconds : 0
    accepts.push({ scheme, network, asset, amount, payTo, maxTimeoutSeconds: timeout, extra: { ...extra } })
  }
  if (accepts.length === 0) throw new RefusalError('bad_402', 'None of the payment options in the request were well formed.')
  const res = o.resource as Record<string, unknown> | undefined
  const resource =
    res && typeof res === 'object'
      ? { url: str(res.url, 500) ?? '', description: str(res.description, 500) ?? '', mimeType: str(res.mimeType, 100) ?? '' }
      : undefined
  return { x402Version: 2, resource, accepts }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The one option this buyer may pay, or a RefusalError saying why not. `remaining` is what is left of the session budget. */
export function chooseRequirement(pr: PaymentRequired, policy: BuyPolicy, remaining: bigint): Requirement {
  const batched = pr.accepts.filter((a) => a.scheme === 'exact' && a.extra.name === 'GatewayWalletBatched')
  if (batched.length === 0) throw new RefusalError('unsupported_scheme', 'The seller does not take Gateway payments.')
  const onNetwork = batched.filter((a) => a.network === policy.network)
  if (onNetwork.length === 0) {
    throw new RefusalError('wrong_network', `The seller asked for payment on a different network. Only ${policy.network} is allowed.`)
  }
  const option = onNetwork.find((a) => same(a.asset, policy.usdc))
  if (!option) throw new RefusalError('wrong_asset', 'The seller asked for a token other than USDC.')
  if (!same(String(option.extra.verifyingContract), policy.gatewayWallet)) {
    throw new RefusalError('wrong_gateway', 'The seller named a Gateway contract this buyer does not trust.')
  }
  const amount = BigInt(option.amount)
  if (amount <= 0n) throw new RefusalError('bad_price', 'The seller asked for a price of zero.')
  if (amount > policy.maxPerCall) throw new RefusalError('price_too_high', 'The price is above the limit for one call.')
  if (amount > remaining) throw new RefusalError('budget_exhausted', 'This would go over the budget for this session.')
  return option
}

export interface HederaPolicy {
  /** CAIP-2 id, for example hedera:testnet. */
  network: string
  /** The token this buyer pays in. 0.0.0 is HBAR. */
  asset: string
  /** The most one call may cost, in tinybar (HBAR) or the token's smallest unit. */
  maxPerCall: bigint
}

/** The one Hedera option this buyer may pay, or a RefusalError saying why not. */
export function chooseHederaRequirement(pr: PaymentRequired, policy: HederaPolicy, remaining: bigint): Requirement {
  // Only a plain transfer signed by this buyer. An executor contract spends funds this buyer does not control.
  const plain = pr.accepts.filter((a) => a.scheme === 'exact' && (a.extra.assetTransferMethod === undefined || a.extra.assetTransferMethod === null || a.extra.assetTransferMethod === 'cryptoTransfer'))
  if (plain.length === 0) throw new RefusalError('unsupported_scheme', 'The seller does not take a plain Hedera transfer.')
  const onNetwork = plain.filter((a) => a.network === policy.network)
  if (onNetwork.length === 0) {
    throw new RefusalError('wrong_network', `The seller asked for payment on a different network. Only ${policy.network} is allowed.`)
  }
  const option = onNetwork.find((a) => a.asset === policy.asset)
  if (!option) throw new RefusalError('wrong_asset', 'The seller asked for a token other than HBAR.')
  const amount = BigInt(option.amount)
  if (amount <= 0n) throw new RefusalError('bad_price', 'The seller asked for a price of zero.')
  if (amount > policy.maxPerCall) throw new RefusalError('price_too_high', 'The price is above the limit for one call.')
  if (amount > remaining) throw new RefusalError('budget_exhausted', 'This would go over the budget for this session.')
  return option
}
