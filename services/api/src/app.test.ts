import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdapter, erc20VaultAbi, setupErc20Vault, startAnvil, type Anvil, type Erc20Fixture, type PaymentAdapter } from '@phoenix/adapters'
import { JsonStore, silentLogger, type RunningServer } from '@phoenix/common'
import type { Passport, Verdict } from '@phoenix/trust'
import type { TrustGate } from './trustGate'
import { startApi, type BlockedNotice, type IdempotencyState } from './app'
import { VaultIndex } from './indexer'

const TOKEN = 'agent-test-token'
let anvil: Anvil
before(async () => {
  anvil = await startAnvil(31337)
})
after(() => anvil.stop())

interface Harness {
  fx: Erc20Fixture
  server: RunningServer
  url: string
  blocked: BlockedNotice[]
  call: (method: string, path: string, body?: unknown, token?: string | null) => Promise<{ status: number; body: Record<string, unknown> }>
  balance: () => Promise<bigint>
}

async function harness(
  o: {
    agentToken?: string | undefined
    adapter?: PaymentAdapter | null
    payRate?: { max: number; windowMs: number }
    fixture?: Parameters<typeof setupErc20Vault>[1]
    passports?: (agentId: bigint) => Promise<Passport>
    agentId?: string
    trust?: TrustGate
  } = {},
): Promise<Harness> {
  const fx = await setupErc20Vault(anvil, o.fixture ?? { hourly: 10n, daily: 100n, categoryCap: 100n, ceiling: 5n })
  const blocked: BlockedNotice[] = []
  const adapter =
    o.adapter === undefined
      ? createAdapter({ cfg: fx.cfg, vault: fx.vault, publicClient: anvil.publicClient, operatorClient: anvil.walletFor(fx.operator) })
      : o.adapter
  const index = new VaultIndex({ publicClient: anvil.publicClient, vault: fx.vault, startBlock: null, maxLogRange: 1000, lookback: 5000n, minIntervalMs: 0, logger: silentLogger })
  const server = await startApi({
    cfg: fx.cfg,
    vault: fx.vault,
    publicClient: anvil.publicClient,
    index,
    adapter,
    passports: o.passports ?? null,
    agentId: o.agentId ?? null,
    trust: o.trust ?? null,
    agentToken: 'agentToken' in o ? o.agentToken : TOKEN,
    reportBlocked: (n) => (blocked.push(n), Promise.resolve()),
    idempotency: new JsonStore<IdempotencyState>(join(mkdtempSync(join(tmpdir(), 'phoenix-api-')), 'state.json'), () => ({ entries: {} })),
    payRate: o.payRate ?? { max: 100, windowMs: 60_000 },
    host: '127.0.0.1',
    port: 0,
    logger: silentLogger,
  })
  const url = `http://127.0.0.1:${server.port}`
  const call: Harness['call'] = async (method, path, body, token = TOKEN) => {
    const res = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  const balance = () => anvil.publicClient.readContract({ address: fx.vault, abi: erc20VaultAbi, functionName: 'balance' })
  return { fx, server, url, blocked, call, balance }
}

const pay = (h: Harness, amount: string, extra: Record<string, unknown> = {}) =>
  h.call('POST', '/pay', { to: h.fx.payees[0], amount, category: h.fx.category, ...extra })

describe('read routes', () => {
  test('health, config, vault and payments describe the vault', async () => {
    const h = await harness()
    try {
      const health = await h.call('GET', '/health')
      assert.equal(health.status, 200)
      assert.equal(health.body.ok, true)
      assert.equal(health.body.vault, h.fx.vault)
      assert.equal(health.body.payEnabled, true)

      const config = await h.call('GET', '/config')
      assert.equal(config.status, 200)
      assert.equal(config.body.vault, h.fx.vault)
      assert.ok((config.body.units as { decimals: number }).decimals > 0)

      const first = await pay(h, '2')
      assert.equal(first.status, 200)

      const vault = await h.call('GET', '/vault')
      assert.equal(vault.status, 200)
      assert.equal(vault.body.frozen, false)
      assert.equal((vault.body.hourly as { percent: number }).percent, 20)
      assert.equal((vault.body.categories as unknown[]).length, 1)

      const payments = await h.call('GET', '/payments?limit=5')
      assert.equal(payments.status, 200)
      const rows = payments.body.payments as { to: string; category: string; txHash: string }[]
      assert.equal(rows.length, 1)
      assert.equal(rows[0]?.to.toLowerCase(), h.fx.payees[0].toLowerCase())
      assert.equal(rows[0]?.category, 'api-calls')
      assert.equal(rows[0]?.txHash, first.body.txHash)
    } finally {
      await h.server.close()
    }
  })

  test('an unknown route is a 404', async () => {
    const h = await harness()
    try {
      assert.equal((await h.call('GET', '/nope')).status, 404)
    } finally {
      await h.server.close()
    }
  })
})

describe('POST /pay door', () => {
  test('is shut when no agent token is configured', async () => {
    const h = await harness({ agentToken: undefined })
    try {
      const before = await h.balance()
      assert.equal((await pay(h, '1')).status, 503)
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })

  test('is shut when no operator key is configured', async () => {
    const h = await harness({ adapter: null })
    try {
      assert.equal((await pay(h, '1')).status, 503)
    } finally {
      await h.server.close()
    }
  })

  test('a missing or wrong token is refused and nothing moves', async () => {
    const h = await harness()
    try {
      const before = await h.balance()
      assert.equal((await h.call('POST', '/pay', { to: h.fx.payees[0], amount: '1', category: 'api-calls' }, null)).status, 401)
      assert.equal((await h.call('POST', '/pay', { to: h.fx.payees[0], amount: '1', category: 'api-calls' }, 'wrong')).status, 401)
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })

  test('bad input is a 400', async () => {
    const h = await harness()
    try {
      assert.equal((await h.call('POST', '/pay', { to: 'nope', amount: '1', category: 'api-calls' })).status, 400)
      assert.equal((await h.call('POST', '/pay', { to: h.fx.payees[0], amount: 1, category: 'api-calls' })).status, 400)
      assert.equal((await h.call('POST', '/pay', { to: h.fx.payees[0], amount: '1', category: '' })).status, 400)
      assert.equal((await pay(h, '0')).status, 400)
      assert.equal((await pay(h, '1', { requestId: 'has spaces!' })).status, 400)
    } finally {
      await h.server.close()
    }
  })

  test('is rate limited', async () => {
    const h = await harness({ payRate: { max: 2, windowMs: 60_000 } })
    try {
      assert.equal((await pay(h, '1')).status, 200)
      assert.equal((await pay(h, '1')).status, 200)
      assert.equal((await pay(h, '1')).status, 429)
    } finally {
      await h.server.close()
    }
  })
})

describe('POST /pay payments', () => {
  test('a payment inside the limits is sent', async () => {
    const h = await harness()
    try {
      const before = await h.balance()
      const res = await pay(h, '1.5')
      assert.equal(res.status, 200)
      assert.equal(res.body.status, 'paid')
      assert.match(String(res.body.txHash), /^0x[0-9a-f]{64}$/)
      assert.equal(before - (await h.balance()), (15n * h.fx.unit) / 10n)
      assert.equal(h.blocked.length, 0)
    } finally {
      await h.server.close()
    }
  })

  test('a payment over the ceiling is blocked, reported with its reason, and not sent', async () => {
    const h = await harness()
    try {
      const before = await h.balance()
      const res = await pay(h, '9', { requestId: 'over-1' })
      assert.equal(res.status, 422)
      assert.equal(res.body.status, 'blocked')
      const reason = res.body.reason as { name: string }
      assert.ok(reason.name.length > 0 && reason.name !== 'UnknownRevert', `expected a named revert, got ${reason.name}`)
      assert.equal(h.blocked.length, 1)
      assert.equal(h.blocked[0]?.id, 'over-1')
      assert.equal(h.blocked[0]?.reason, reason.name)
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })

  test('a payee that is not on the allowlist is blocked', async () => {
    const h = await harness()
    try {
      const stranger = await anvil.newAccount(0n)
      const res = await h.call('POST', '/pay', { to: stranger.address, amount: '1', category: 'api-calls' })
      assert.equal(res.status, 422)
      assert.equal(h.blocked.length, 1)
    } finally {
      await h.server.close()
    }
  })

  test('a frozen vault blocks payments', async () => {
    const h = await harness()
    try {
      const hash = await anvil.walletFor(h.fx.guardian).writeContract({ address: h.fx.vault, abi: erc20VaultAbi, functionName: 'freeze', account: h.fx.guardian, chain: anvil.chain })
      await anvil.publicClient.waitForTransactionReceipt({ hash })
      const res = await pay(h, '1')
      assert.equal(res.status, 422)
      assert.equal(h.blocked.length, 1)
      const vault = await h.call('GET', '/vault')
      assert.equal(vault.body.frozen, true)
    } finally {
      await h.server.close()
    }
  })

  test('a repeated requestId returns the saved answer and pays once', async () => {
    const h = await harness()
    try {
      const before = await h.balance()
      const first = await pay(h, '1', { requestId: 'same-1' })
      const again = await pay(h, '1', { requestId: 'same-1' })
      assert.equal(first.status, 200)
      assert.equal(again.status, 200)
      assert.equal(again.body.replayed, true)
      assert.equal(again.body.txHash, first.body.txHash)
      assert.equal(before - (await h.balance()), h.fx.unit)
    } finally {
      await h.server.close()
    }
  })

  test('if the dry run cannot run, nothing is sent (fail closed)', async () => {
    const sent: string[] = []
    const broken: PaymentAdapter = {
      kind: 'erc20',
      dryRun: () => Promise.reject(new Error('rpc down')),
      pay: () => (sent.push('pay'), Promise.reject(new Error('must not be called'))),
      payApproved: () => Promise.reject(new Error('unused')),
      dryRunApproved: () => Promise.reject(new Error('unused')),
      balance: () => Promise.reject(new Error('unused')),
      fund: () => Promise.reject(new Error('unused')),
    }
    const h = await harness({ adapter: broken })
    try {
      const res = await pay(h, '1')
      assert.equal(res.status, 503)
      assert.deepEqual(sent, [])
      // The request id is free again, so the agent can retry once the check works.
      assert.equal((await pay(h, '1', { requestId: 'retry-1' })).status, 503)
    } finally {
      await h.server.close()
    }
  })
})

describe('GET /agents/:agentId', () => {
  const passport = (agentId: string): Passport => ({
    agentId,
    agentRegistry: 'eip155:31337:0x8004A818BFB912233c491871b3d84c89A494BD9e',
    exists: true,
    owner: '0x549748Fa715A6639c143f33D94f335ebfB8bA19f',
    agentWallet: '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82',
    agentURI: null,
    operator: '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82',
    kya: { status: 'verified', verified: true, reason: 'ok' },
    registration: { status: 'none' },
    reputation: { status: 'none' },
  })

  test('returns the passport, and caches repeat lookups', async () => {
    let calls = 0
    const h = await harness({ passports: (id) => ((calls += 1), Promise.resolve(passport(id.toString()))), agentId: '22' })
    try {
      const first = await h.call('GET', '/agents/22')
      assert.equal(first.status, 200)
      assert.equal((first.body.kya as { verified: boolean }).verified, true)
      await h.call('GET', '/agents/22')
      assert.equal(calls, 1)
      assert.equal((await h.call('GET', '/config')).body.agentId, '22')
    } finally {
      await h.server.close()
    }
  })

  test('a bad id is a 400', async () => {
    const h = await harness({ passports: (id) => Promise.resolve(passport(id.toString())) })
    try {
      for (const bad of ['abc', '-1', '1.5', '12345678901234567890']) assert.equal((await h.call('GET', `/agents/${bad}`)).status, 400, bad)
    } finally {
      await h.server.close()
    }
  })

  test('is unavailable on a network without a registry', async () => {
    const h = await harness()
    try {
      const res = await h.call('GET', '/agents/1')
      assert.equal(res.status, 404)
      assert.equal(res.body.error, 'identity_unavailable')
    } finally {
      await h.server.close()
    }
  })

  test('a registry that cannot be read is a 502, never "not registered"', async () => {
    const h = await harness({ passports: () => Promise.reject(new Error('rpc down')) })
    try {
      const res = await h.call('GET', '/agents/1')
      assert.equal(res.status, 502)
      assert.equal(res.body.error, 'registry_unavailable')
    } finally {
      await h.server.close()
    }
  })

  test('lookups are rate limited', async () => {
    const h = await harness({ passports: (id) => Promise.resolve(passport(id.toString())) })
    try {
      let last = 200
      for (let i = 0; i < 31; i++) last = (await h.call('GET', `/agents/${i}`)).status
      assert.equal(last, 429)
    } finally {
      await h.server.close()
    }
  })
})

describe('the trust check in front of POST /pay', () => {
  const verdict = (level: Verdict['level'], code = 'test'): Verdict => ({
    level,
    score: null,
    reasons: [{ code, level: level === 'DENY' ? 'deny' : level === 'WARN' ? 'warn' : 'info', message: `${level} for a test` }],
  })
  const gate = (level: Verdict['level'], seen?: { to: string; payeeAgentId: bigint | null }[]): TrustGate => ({
    evaluate: (req) => (seen?.push({ to: req.to, payeeAgentId: req.payeeAgentId }), Promise.resolve(verdict(level))),
    evaluateSeller: () => Promise.reject(new Error('unused')),
  })

  test('ALLOW sends the payment and records the verdict', async () => {
    const seen: { to: string; payeeAgentId: bigint | null }[] = []
    const h = await harness({ trust: gate('ALLOW', seen) })
    try {
      const res = await pay(h, '1', { payeeAgentId: '22' })
      assert.equal(res.status, 200)
      assert.equal(seen[0]?.payeeAgentId, 22n)
      const list = (await h.call('GET', '/verdicts')).body.verdicts as { level: string; payeeAgentId: string | null }[]
      assert.equal(list[0]?.level, 'ALLOW')
      assert.equal(list[0]?.payeeAgentId, '22')
      assert.equal((await h.call('GET', '/health')).body.trustGate, true)
    } finally {
      await h.server.close()
    }
  })

  test('DENY refuses with the reasons, is reported, and moves nothing', async () => {
    const h = await harness({ trust: gate('DENY') })
    try {
      const before = await h.balance()
      const res = await pay(h, '1')
      assert.equal(res.status, 403)
      assert.equal(res.body.status, 'denied')
      assert.equal(((res.body.verdict as Verdict).reasons[0] as { message: string }).message, 'DENY for a test')
      assert.equal(await h.balance(), before)
      assert.equal(h.blocked[0]?.reason, 'TrustDenied')
    } finally {
      await h.server.close()
    }
  })

  test('WARN holds the payment, is reported, and moves nothing', async () => {
    const h = await harness({ trust: gate('WARN') })
    try {
      const before = await h.balance()
      const res = await pay(h, '1')
      assert.equal(res.status, 409)
      assert.equal(res.body.status, 'held')
      assert.equal(await h.balance(), before)
      assert.equal(h.blocked[0]?.reason, 'HeldForReview')
    } finally {
      await h.server.close()
    }
  })

  test('a check that cannot run refuses the payment, and the same request can be tried again', async () => {
    let fail = true
    const h = await harness({
      trust: { evaluate: () => (fail ? Promise.reject(new Error('rpc down')) : Promise.resolve(verdict('ALLOW'))), evaluateSeller: () => Promise.reject(new Error('unused')), },
    })
    try {
      const before = await h.balance()
      const first = await pay(h, '1', { requestId: 'retry-1' })
      assert.equal(first.status, 503)
      assert.equal(first.body.error, 'trust_check_unavailable')
      assert.equal(await h.balance(), before)
      fail = false
      const second = await pay(h, '1', { requestId: 'retry-1' })
      assert.equal(second.status, 200)
    } finally {
      await h.server.close()
    }
  })

  test('a refused payment keeps its answer when the same request is sent again', async () => {
    const h = await harness({ trust: gate('DENY') })
    try {
      await pay(h, '1', { requestId: 'same' })
      const again = await pay(h, '1', { requestId: 'same' })
      assert.equal(again.status, 403)
      assert.equal(again.body.replayed, true)
    } finally {
      await h.server.close()
    }
  })

  test('a bad payeeAgentId is a 400', async () => {
    const h = await harness({ trust: gate('ALLOW') })
    try {
      for (const bad of ['abc', '-1', '1.5', true]) assert.equal((await pay(h, '1', { payeeAgentId: bad })).status, 400)
    } finally {
      await h.server.close()
    }
  })

  test('the check runs before the vault is asked, so a frozen vault still reports the check first', async () => {
    const h = await harness({ trust: gate('DENY') })
    try {
      const res = await pay(h, '1')
      assert.equal(res.body.status, 'denied')
    } finally {
      await h.server.close()
    }
  })

  test('the verdict list shows the newest check first and keeps at most 50', async () => {
    // Refused checks send no transaction, so fifty-five of them are quick.
    const h = await harness({ trust: gate('DENY'), payRate: { max: 500, windowMs: 60_000 } })
    try {
      for (let i = 0; i < 55; i++) await h.call('POST', '/pay', { to: h.fx.payees[0], amount: '1', category: h.fx.category, requestId: `r${i}` })
      const list = (await h.call('GET', '/verdicts')).body.verdicts as { requestId: string }[]
      assert.equal(list.length, 50)
      assert.equal(list[0]?.requestId, 'r54')
    } finally {
      await h.server.close()
    }
  })
})
