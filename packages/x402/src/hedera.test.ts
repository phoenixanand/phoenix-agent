import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { generatePrivateKey } from 'viem/accounts'
import { PrivateKey } from '@x402/hedera'
import { GuardedBuyer, RefusalError, createHederaSigner, hederaRail, mirrorAccount, parsePaymentRequired, resolveOperatorAccount, type SellerCheck } from './index'

const NETWORK = 'hedera:testnet'
const BUYER = '0.0.11763505'
const SELLER = '0.0.11759180'
const FEE_PAYER = '0.0.9185802'
const SELLER_EVM = '0x549748fa715a6639c143f33d94f335ebfb8ba19f'
const mirrorUrl = 'https://testnet.mirrornode.hedera.com'
const key = generatePrivateKey()
const tiny = 10_000_000n // 0.1 HBAR in tinybar
const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64')

const requirement = (over: Record<string, unknown> = {}) => ({
  scheme: 'exact', network: NETWORK, asset: '0.0.0', amount: tiny.toString(), payTo: SELLER, maxTimeoutSeconds: 60, extra: { feePayer: FEE_PAYER }, ...over,
})
const required = (accepts: unknown[]) => encode({ x402Version: 2, resource: { url: 'https://seller.example/data', description: 'd', mimeType: 'application/json' }, accepts })

/** A pretend mirror node: one account for the seller. */
const mirror = ((input: URL | string) => {
  const url = String(input)
  if (url.endsWith(`/accounts/${SELLER}`)) return Promise.resolve(new Response(JSON.stringify({ account: SELLER, evm_address: SELLER_EVM, key: { _type: 'ECDSA_SECP256K1', key: '02ab' } })))
  return Promise.resolve(new Response('{}', { status: 404 }))
}) as typeof fetch

function seller(accepts: unknown[], paid: () => Response = () => new Response('{"ok":true}')) {
  const seen: Headers[] = []
  const fetcher = ((_: unknown, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    seen.push(h)
    return Promise.resolve(h.get('payment-signature') ? paid() : new Response('', { status: 402, headers: { 'payment-required': required(accepts) } }))
  }) as typeof fetch
  return { seen, fetcher }
}

function buyer(fetcher: typeof fetch, over: { balance?: bigint; reserve?: bigint; check?: SellerCheck | null; budget?: bigint; maxPerCall?: bigint } = {}) {
  const rail = hederaRail({
    signer: createHederaSigner({ accountId: BUYER, privateKeyHex: key, network: NETWORK }),
    policy: { network: NETWORK, asset: '0.0.0', maxPerCall: over.maxPerCall ?? 2n * tiny },
    balance: () => Promise.resolve(over.balance ?? 10n * tiny),
    reserve: over.reserve ?? tiny,
    mirrorUrl,
    fetch: mirror,
  })
  return new GuardedBuyer({
    rail,
    sessionBudget: over.budget ?? 5n * tiny,
    allowUnknownSellers: false,
    checkSeller: over.check === undefined ? () => Promise.resolve({ level: 'ALLOW', reasons: [] }) : over.check,
    fetch: fetcher,
    validateUrl: (raw) => Promise.resolve(new URL(raw)),
  })
}

async function refused(p: Promise<unknown>): Promise<RefusalError> {
  try {
    await p
  } catch (err) {
    assert.ok(err instanceof RefusalError, `expected a refusal, got ${String(err)}`)
    return err
  }
  assert.fail('expected a refusal')
}
const URL1 = 'https://seller.example/data'

describe('reading a Hedera 402', () => {
  test('keeps a well formed option and drops ones with EVM addresses, no fee payer, or a bad amount', () => {
    const pr = parsePaymentRequired(
      required([
        requirement(),
        requirement({ asset: '0x3600000000000000000000000000000000000000' }),
        requirement({ extra: {} }),
        requirement({ amount: '-5' }),
        requirement({ payTo: 'someone' }),
      ]),
      'hedera',
    )
    assert.equal(pr.accepts.length, 1)
    assert.equal(pr.accepts[0]?.asset, '0.0.0')
  })

  test('a request made only of EVM options is refused when the buyer is a Hedera buyer', () => {
    const evm = { scheme: 'exact', network: 'eip155:5042002', asset: '0x3600000000000000000000000000000000000000', amount: '1', payTo: '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82', maxTimeoutSeconds: 60, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: '0x0077777d7EBA4688BDeF3E311b846F25870A19B9' } }
    assert.throws(() => parsePaymentRequired(required([evm]), 'hedera'), (e: unknown) => e instanceof RefusalError && e.code === 'bad_402')
  })
})

describe('paying a Hedera seller', () => {
  test('signs a transfer for the buyer account and sends it, once, after the checks pass', async () => {
    const s = seller([requirement()])
    const checks: { id: bigint; wallet: string }[] = []
    const b = buyer(s.fetcher, { check: (id, wallet) => (checks.push({ id, wallet }), Promise.resolve({ level: 'ALLOW', reasons: [] })) })
    const r = await b.buy({ url: URL1, sellerAgentId: 7n })
    assert.equal(r.outcome, 'paid')
    assert.equal(r.paid?.amount, tiny.toString())
    assert.equal(b.spent, tiny)
    // The registry check compared the EVM address of the Hedera account, not the 0.0.x text.
    assert.deepEqual(checks, [{ id: 7n, wallet: SELLER_EVM }])
    const sent = JSON.parse(Buffer.from(s.seen[1]?.get('payment-signature') ?? '', 'base64').toString('utf8')) as { x402Version: number; accepted: { payTo: string; asset: string }; payload: { transaction?: string } }
    assert.equal(sent.x402Version, 2)
    assert.equal(sent.accepted.payTo, SELLER)
    assert.equal(sent.accepted.asset, '0.0.0')
    assert.match(sent.payload.transaction ?? '', /^[A-Za-z0-9+/=]{20,}$/)
  })

  test('refuses another network, a token that is not HBAR, an executor quote, a high price and an overspent session', async () => {
    const cases: [unknown[], string, Parameters<typeof buyer>[1]?][] = [
      [[requirement({ network: 'hedera:mainnet' })], 'wrong_network'],
      [[requirement({ asset: '0.0.429274' })], 'wrong_asset'],
      [[requirement({ extra: { feePayer: FEE_PAYER, assetTransferMethod: 'transferExecutor', executors: ['0.0.7000'] } })], 'unsupported_scheme'],
      [[requirement({ amount: (3n * tiny).toString() })], 'price_too_high'],
      [[requirement()], 'budget_exhausted', { budget: tiny / 2n }],
    ]
    for (const [accepts, code, over] of cases) {
      const s = seller(accepts)
      assert.equal((await refused(buyer(s.fetcher, over).buy({ url: URL1, sellerAgentId: 7n }))).code, code, code)
      assert.equal(s.seen.filter((h) => h.get('payment-signature')).length, 0, `${code}: nothing signed`)
    }
  })

  test('never takes the account below its fee reserve, and never pays when the balance cannot be read', async () => {
    const s = seller([requirement()])
    // Holds 1.05 HBAR, keeps 1 HBAR: a 0.1 HBAR price would leave less than the reserve.
    assert.equal((await refused(buyer(s.fetcher, { balance: tiny * 10n + tiny / 2n, reserve: tiny * 10n }).buy({ url: URL1, sellerAgentId: 7n }))).code, 'low_balance')
    const rail = hederaRail({
      signer: createHederaSigner({ accountId: BUYER, privateKeyHex: key, network: NETWORK }),
      policy: { network: NETWORK, asset: '0.0.0', maxPerCall: 2n * tiny },
      balance: () => Promise.reject(new Error('rpc down')),
      reserve: tiny,
      mirrorUrl,
      fetch: mirror,
    })
    const b = new GuardedBuyer({ rail, sessionBudget: 5n * tiny, allowUnknownSellers: true, checkSeller: null, fetch: s.fetcher, validateUrl: (raw) => Promise.resolve(new URL(raw)) })
    assert.equal((await refused(b.buy({ url: URL1 }))).code, 'low_balance')
    assert.equal(s.seen.filter((h) => h.get('payment-signature')).length, 0)
  })

  test('refuses a denied seller, and a seller whose account the mirror node does not know', async () => {
    const s = seller([requirement()])
    const deny: SellerCheck = () => Promise.resolve({ level: 'DENY', reasons: [{ code: 'kya_wallet_mismatch', message: 'not the registered wallet' }] })
    assert.equal((await refused(buyer(s.fetcher, { check: deny }).buy({ url: URL1, sellerAgentId: 7n }))).code, 'seller_denied')
    const ghost = seller([requirement({ payTo: '0.0.99999999' })])
    assert.equal((await refused(buyer(ghost.fetcher).buy({ url: URL1, sellerAgentId: 7n }))).code, 'seller_unchecked')
    assert.equal(ghost.seen.filter((h) => h.get('payment-signature')).length, 0)
  })
})

describe('finding the account a key controls', () => {
  const publicKey = PrivateKey.fromStringECDSA(key.replace(/^0x/, '')).publicKey.toStringRaw().toLowerCase()
  const at = (body: unknown, status = 200) => (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch

  test('returns the account when its on-chain key is this key', async () => {
    const f = at({ account: BUYER, evm_address: '0xabc0000000000000000000000000000000000001', key: { _type: 'ECDSA_SECP256K1', key: publicKey } })
    assert.equal(await resolveOperatorAccount({ mirrorUrl, evmAddress: '0xAbC0000000000000000000000000000000000001', privateKeyHex: key, fetch: f }), BUYER)
  })

  test('refuses an account controlled by a different key, a missing account, and a malformed answer', async () => {
    const other = at({ account: BUYER, evm_address: '0xabc0000000000000000000000000000000000001', key: { _type: 'ECDSA_SECP256K1', key: '02' + 'ab'.repeat(32) } })
    await assert.rejects(resolveOperatorAccount({ mirrorUrl, evmAddress: '0xAbC0000000000000000000000000000000000001', privateKeyHex: key, fetch: other }), /different key/)
    await assert.rejects(resolveOperatorAccount({ mirrorUrl, evmAddress: '0xAbC0000000000000000000000000000000000001', privateKeyHex: key, fetch: at({}, 404) }), /no Hedera account/)
    await assert.rejects(mirrorAccount(mirrorUrl, '0xAbC0000000000000000000000000000000000001', at({ nope: true })), /unexpected form/)
    await assert.rejects(mirrorAccount(mirrorUrl, "0.0.1; drop table", at({})), /not a Hedera account/)
  })
})
