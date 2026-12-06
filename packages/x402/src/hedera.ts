import { createClientHederaSigner, PrivateKey, type ClientHederaSigner } from '@x402/hedera'
import { ExactHederaScheme } from '@x402/hedera/exact/client'
import { chooseHederaRequirement, RefusalError, type HederaPolicy } from './guard'
import type { Rail } from './rail'

const ACCOUNT = /^0\.0\.\d{1,12}$/

interface MirrorAccount {
  account: string
  evmAddress: string
  keyType: string
  /** The account's public key, compressed hex, lower case. */
  publicKey: string
}

/** One account from the Hedera mirror node, by account id or EVM address. Returns null when there is none. */
export async function mirrorAccount(mirrorUrl: string, idOrAddress: string, doFetch: typeof fetch = fetch): Promise<MirrorAccount | null> {
  if (!ACCOUNT.test(idOrAddress) && !/^0x[0-9a-fA-F]{40}$/.test(idOrAddress)) throw new RangeError('not a Hedera account id or EVM address')
  const res = await doFetch(`${mirrorUrl.replace(/\/$/, '')}/api/v1/accounts/${idOrAddress}`, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`the mirror node answered HTTP ${res.status}`)
  const o = (await res.json()) as { account?: unknown; evm_address?: unknown; key?: { _type?: unknown; key?: unknown } | null }
  if (typeof o.account !== 'string' || !ACCOUNT.test(o.account) || typeof o.evm_address !== 'string') throw new Error('the mirror node answered in an unexpected form')
  return {
    account: o.account,
    evmAddress: o.evm_address.toLowerCase(),
    keyType: typeof o.key?._type === 'string' ? o.key._type : '',
    publicKey: typeof o.key?.key === 'string' ? o.key.key.toLowerCase() : '',
  }
}

/**
 * The Hedera account this ECDSA key controls, found from its EVM address. Throws unless the account exists and
 * its on-chain key really is this key, so a payment is never signed for an account the key does not own.
 */
export async function resolveOperatorAccount(o: { mirrorUrl: string; evmAddress: string; privateKeyHex: string; fetch?: typeof fetch }): Promise<string> {
  const found = await mirrorAccount(o.mirrorUrl, o.evmAddress, o.fetch)
  if (!found) throw new Error('this key has no Hedera account yet. Send it some HBAR first')
  const mine = PrivateKey.fromStringECDSA(o.privateKeyHex.replace(/^0x/, '')).publicKey.toStringRaw().toLowerCase()
  if (found.keyType !== 'ECDSA_SECP256K1' || found.publicKey !== mine) throw new Error('the Hedera account at this address is controlled by a different key')
  return found.account
}

/** A signer that builds partially signed HBAR transfers for `accountId`. The facilitator adds its fee payment and submits. */
export function createHederaSigner(o: { accountId: string; privateKeyHex: string; network: string }): ClientHederaSigner {
  if (!ACCOUNT.test(o.accountId)) throw new RangeError('accountId must look like 0.0.1234')
  return createClientHederaSigner(o.accountId, PrivateKey.fromStringECDSA(o.privateKeyHex.replace(/^0x/, '')), { network: o.network })
}

export interface HederaRailDeps {
  signer: ClientHederaSigner
  policy: HederaPolicy
  /** The buyer account's HBAR, in tinybar. Read through an explicit conversion, never assumed. */
  balance: () => Promise<bigint>
  /** HBAR in tinybar the buyer keeps for its own transaction fees. A payment never takes it below this. */
  reserve: bigint
  mirrorUrl: string
  fetch?: typeof fetch
}

/** Native Hedera transfers through an x402 facilitator that pays the network fee. */
export function hederaRail(d: HederaRailDeps): Rail {
  const scheme = new ExactHederaScheme(d.signer)
  return {
    family: 'hedera',
    maxPerCall: d.policy.maxPerCall,
    choose: (pr, remaining) => chooseHederaRequirement(pr, d.policy, remaining),
    async ensureFunds(amount) {
      let held: bigint
      try {
        held = await d.balance()
      } catch {
        throw new RefusalError('low_balance', 'The balance could not be read, so nothing was paid.')
      }
      if (held < amount + d.reserve) throw new RefusalError('low_balance', 'The account does not hold enough to pay this and keep its fee reserve.')
    },
    async sign(version, option) {
      return scheme.createPaymentPayload(version, option as never)
    },
    async payToAsEvm(payTo) {
      const found = await mirrorAccount(d.mirrorUrl, payTo, d.fetch)
      if (!found) throw new Error('the seller account does not exist')
      return found.evmAddress
    },
  }
}
