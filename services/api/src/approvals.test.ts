// Payments that need the owner: ask, sign, reject, expire. Real vault contract on a local Anvil node.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Account, Hex } from 'viem'
import { createAdapter, erc20VaultAbi, setupErc20Vault, startAnvil, type Anvil, type Erc20Fixture } from '@phoenix/adapters'
import { JsonStore, silentLogger, type RunningServer } from '@phoenix/common'
import type { Verdict } from '@phoenix/trust'
import { startApi, type ApprovalNotice, type IdempotencyState } from './app'
import { ApprovalBook, emptyApprovals, type ApprovalsState } from './approvals'
import { VaultIndex } from './indexer'
import type { TrustGate } from './trustGate'

const TOKEN = 'agent-test-token'
let anvil: Anvil
before(async () => {
  anvil = await startAnvil(31337)
})
after(() => anvil.stop())

interface Harness {
  fx: Erc20Fixture
  server: RunningServer
  notices: ApprovalNotice[]
  approvalsFile: string
  call: (method: string, path: string, body?: unknown, token?: string | null) => Promise<{ status: number; body: Record<string, unknown> }>
  balance: () => Promise<bigint>
  /** Sign what the API says the owner should sign. */
  signApproval: (id: string, signer?: Account) => Promise<Hex>
  signRejection: (id: string, signer?: Account) => Promise<Hex>
}

type Typed = { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, string> }

const WARN: Verdict = { level: 'WARN', score: 400, reasons: [{ code: 'score_medium', level: 'warn', message: 'The agent score is 400, below 600.' }] }
const warnGate: TrustGate = { evaluate: () => Promise.resolve(WARN), evaluateSeller: () => Promise.reject(new Error('unused')), }

async function harness(
  o: {
    fixture?: Parameters<typeof setupErc20Vault>[1]
    approvals?: boolean
    ttlMs?: number
    maxPending?: number
    trust?: TrustGate
  } = {},
): Promise<Harness> {
  const fx = await setupErc20Vault(anvil, o.fixture ?? { hourly: 10n, daily: 100n, categoryCap: 100n, ceiling: 5n })
  const adapter = createAdapter({ cfg: fx.cfg, vault: fx.vault, publicClient: anvil.publicClient, operatorClient: anvil.walletFor(fx.operator) })
  const index = new VaultIndex({ publicClient: anvil.publicClient, vault: fx.vault, startBlock: null, maxLogRange: 1000, lookback: 5000n, minIntervalMs: 0, logger: silentLogger })
  const dir = mkdtempSync(join(tmpdir(), 'phoenix-approvals-'))
  const approvalsFile = join(dir, 'approvals.json')
  const notices: ApprovalNotice[] = []
  const approvals =
    o.approvals === false
      ? null
      : new ApprovalBook({ store: new JsonStore<ApprovalsState>(approvalsFile, emptyApprovals), ttlMs: o.ttlMs ?? 30 * 60_000, maxPending: o.maxPending ?? 10 })
  const server = await startApi({
    cfg: fx.cfg,
    vault: fx.vault,
    publicClient: anvil.publicClient,
    index,
    adapter,
    trust: o.trust ?? null,
    agentToken: TOKEN,
    reportBlocked: () => Promise.resolve(),
    reportApproval: (n) => (notices.push(n), Promise.resolve()),
    approvals,
    idempotency: new JsonStore<IdempotencyState>(join(dir, 'state.json'), () => ({ entries: {} })),
    payRate: { max: 100, windowMs: 60_000 },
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
  const sign = async (id: string, which: 'approve' | 'reject', signer: Account): Promise<Hex> => {
    const view = await call('GET', `/approvals/${id}`)
    assert.equal(view.status, 200)
    const typed = view.body[which] as Typed
    const message = Object.fromEntries(Object.entries(typed.message).map(([k, v]) => [k, /^\d+$/.test(v) && !k.startsWith('0x') && (k === 'amount' || k === 'nonce' || k === 'deadline') ? BigInt(v) : v]))
    return anvil.walletFor(signer).signTypedData({
      account: signer,
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message,
    })
  }
  return {
    fx,
    server,
    notices,
    approvalsFile,
    call,
    balance: () => anvil.publicClient.readContract({ address: fx.vault, abi: erc20VaultAbi, functionName: 'balance' }),
    signApproval: (id, signer = fx.owner) => sign(id, 'approve', signer),
    signRejection: (id, signer = fx.owner) => sign(id, 'reject', signer),
  }
}

const pay = (h: Harness, amount: string, extra: Record<string, unknown> = {}) =>
  h.call('POST', '/pay', { to: h.fx.payees[0], amount, category: h.fx.category, ...extra })

const ask = async (h: Harness, amount = '8', extra: Record<string, unknown> = {}): Promise<string> => {
  const res = await pay(h, amount, extra)
  assert.equal(res.status, 202, JSON.stringify(res.body))
  return res.body.approvalId as string
}

describe('asking the owner', () => {
  test('a payment above the ceiling waits, tells the monitor, and moves nothing', async () => {
    const h = await harness()
    try {
      const before = await h.balance()
      const res = await pay(h, '8', { requestId: 'big-1' })
      assert.equal(res.status, 202)
      assert.equal(res.body.status, 'pending_approval')
      assert.deepEqual(res.body.reasons, ['above_ceiling'])
      const id = res.body.approvalId as string
      assert.match(id, /^0x[0-9a-f]{64}$/)
      assert.equal(res.body.pollUrl, `/approvals/${id}`)
      assert.equal(await h.balance(), before)

      assert.equal(h.notices.length, 1)
      assert.equal(h.notices[0]?.id, id)
      assert.deepEqual(h.notices[0]?.reasons, ['above_ceiling'])

      const view = await h.call('GET', `/approvals/${id}`)
      assert.equal(view.body.status, 'pending')
      assert.equal(view.body.amountText, '8 USDC')
      const approve = view.body.approve as Typed
      assert.equal(approve.primaryType, 'PaymentApproval')
      assert.equal(approve.message.to.toLowerCase(), h.fx.payees[0].toLowerCase())
      assert.equal(approve.message.operator.toLowerCase(), h.fx.operator.address.toLowerCase())
      assert.equal((view.body.reject as Typed).primaryType, 'PaymentRejection')

      const list = await h.call('GET', '/approvals')
      assert.equal((list.body.approvals as unknown[]).length, 1)

      // Sending the same request again returns the same request, not a second one.
      const again = await pay(h, '8', { requestId: 'big-1' })
      assert.equal(again.status, 202)
      assert.equal(again.body.approvalId, id)
      assert.equal(again.body.replayed, true)
      assert.equal(h.notices.length, 1)
    } finally {
      await h.server.close()
    }
  })

  test('a payment the vault would refuse anyway is refused now, without bothering the owner', async () => {
    const h = await harness()
    try {
      // Bigger than the whole hourly budget (10): an approval does not lift budgets.
      const over = await pay(h, '11')
      assert.equal(over.status, 422)
      assert.equal((over.body.reason as { name: string }).name, 'ApprovalWouldFail')
      // A payee that is not allowed.
      const stranger = (await anvil.newAccount(0n)).address
      const notAllowed = await h.call('POST', '/pay', { to: stranger, amount: '8', category: h.fx.category })
      assert.equal(notAllowed.status, 422)
      assert.equal((notAllowed.body.reason as { name: string }).name, 'PayeeNotAllowed')
      // A frozen vault.
      const hash = await anvil.walletFor(h.fx.guardian).writeContract({ address: h.fx.vault, abi: erc20VaultAbi, functionName: 'freeze', account: h.fx.guardian, chain: anvil.chain })
      await anvil.publicClient.waitForTransactionReceipt({ hash })
      const frozen = await pay(h, '8')
      assert.equal(frozen.status, 422)
      assert.equal((frozen.body.reason as { name: string }).name, 'VaultFrozen')
      assert.equal(h.notices.length, 0)
      assert.equal(((await h.call('GET', '/approvals')).body.approvals as unknown[]).length, 0)
    } finally {
      await h.server.close()
    }
  })

  test('only so many requests can wait at once', async () => {
    const h = await harness({ maxPending: 2 })
    try {
      await ask(h, '6', { requestId: 'a' })
      await ask(h, '7', { requestId: 'b' })
      const third = await pay(h, '8', { requestId: 'c' })
      assert.equal(third.status, 429)
      assert.equal(third.body.status, 'too_many_pending')
    } finally {
      await h.server.close()
    }
  })

  test('without the approval feature, an above-ceiling payment is simply blocked', async () => {
    const h = await harness({ approvals: false })
    try {
      const res = await pay(h, '8')
      assert.equal(res.status, 422)
      assert.equal((res.body.reason as { name: string }).name, 'AboveCeiling')
      assert.equal((await h.call('GET', '/approvals')).status, 404)
    } finally {
      await h.server.close()
    }
  })

  test('a payment the trust check warns about also waits, even inside the ceiling', async () => {
    const h = await harness({ trust: warnGate })
    try {
      const res = await pay(h, '2')
      assert.equal(res.status, 202)
      assert.deepEqual(res.body.reasons, ['verdict_warn'])
      const above = await pay(h, '8', { requestId: 'both' })
      assert.deepEqual(above.body.reasons, ['above_ceiling', 'verdict_warn'])
      // Approving the small one pays it.
      const id = res.body.approvalId as string
      const before = await h.balance()
      const done = await h.call('POST', `/approvals/${id}/approve`, { signature: await h.signApproval(id) })
      assert.equal(done.status, 200)
      assert.equal(before - (await h.balance()), 2n * h.fx.unit)
    } finally {
      await h.server.close()
    }
  })
})

describe('the owner signs', () => {
  test('a valid owner signature sends the payment, once', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const before = await h.balance()
      const signature = await h.signApproval(id)
      const done = await h.call('POST', `/approvals/${id}/approve`, { signature })
      assert.equal(done.status, 200, JSON.stringify(done.body))
      assert.equal(done.body.status, 'executed')
      assert.match(done.body.txHash as string, /^0x[0-9a-f]{64}$/)
      assert.equal(before - (await h.balance()), 8n * h.fx.unit)

      const view = await h.call('GET', `/approvals/${id}`)
      assert.equal(view.body.status, 'executed')
      assert.equal(view.body.txHash, done.body.txHash)
      assert.equal(view.body.approve, undefined, 'a decided request offers nothing to sign')

      // The payment shows up in the history, marked approved.
      const payments = await h.call('GET', '/payments')
      const row = (payments.body.payments as { approved: boolean; txHash: string }[]).find((p) => p.txHash === done.body.txHash)
      assert.equal(row?.approved, true)

      // Sending the same signature again never pays twice.
      const again = await h.call('POST', `/approvals/${id}/approve`, { signature })
      assert.equal(again.status, 409)
      assert.equal(before - (await h.balance()), 8n * h.fx.unit)
    } finally {
      await h.server.close()
    }
  })

  test('no signature, no owner key and no token is kept on the server', async () => {
    const h = await harness({ fixture: { hourly: 40n, daily: 100n, categoryCap: 100n, ceiling: 5n } })
    try {
      const id = await ask(h)
      const signature = await h.signApproval(id)
      assert.equal((await h.call('POST', `/approvals/${id}/approve`, { signature })).status, 200)
      const stored = readFileSync(h.approvalsFile, 'utf8')
      assert.ok(!stored.includes(signature.slice(2, 40)), 'the signature must not be stored')
      assert.ok(!/signature|privateKey|token/i.test(stored))
      // The approve and reject routes need no bearer token: the signature is the only credential.
      const pending = await ask(h, '7', { requestId: 'second' })
      const noToken = await h.call('POST', `/approvals/${pending}/approve`, { signature: await h.signApproval(pending) }, null)
      assert.equal(noToken.status, 200)
    } finally {
      await h.server.close()
    }
  })

  test('a signature from anyone but the owner is refused, and nothing moves', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const before = await h.balance()
      for (const signer of [h.fx.operator, h.fx.guardian, h.fx.funder]) {
        const res = await h.call('POST', `/approvals/${id}/approve`, { signature: await h.signApproval(id, signer) })
        assert.equal(res.status, 401)
        assert.equal(res.body.error, 'invalid_signature')
      }
      assert.equal(await h.balance(), before)
      assert.equal((await h.call('GET', `/approvals/${id}`)).body.status, 'pending')
      // Garbage is a bad request, not a crash.
      assert.equal((await h.call('POST', `/approvals/${id}/approve`, { signature: 'nope' })).status, 400)
      assert.equal((await h.call('POST', `/approvals/${id}/approve`, {})).status, 400)
    } finally {
      await h.server.close()
    }
  })

  test("the owner's signature for one request cannot release another", async () => {
    const h = await harness()
    try {
      const first = await ask(h, '8', { requestId: 'one' })
      const second = await ask(h, '7', { requestId: 'two' })
      const forFirst = await h.signApproval(first)
      const res = await h.call('POST', `/approvals/${second}/approve`, { signature: forFirst })
      assert.equal(res.status, 401)
    } finally {
      await h.server.close()
    }
  })

  test('repeated bad signatures are cut off', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const bad = await h.signApproval(id, h.fx.operator)
      const statuses: number[] = []
      for (let i = 0; i < 12; i++) statuses.push((await h.call('POST', `/approvals/${id}/approve`, { signature: bad })).status)
      assert.equal(statuses[0], 401)
      assert.ok(statuses.includes(429))
    } finally {
      await h.server.close()
    }
  })

  test('if the vault would now refuse it, nothing is sent and the request stays open', async () => {
    const h = await harness({ fixture: { hourly: 10n, daily: 100n, categoryCap: 100n, ceiling: 5n } })
    try {
      const id = await ask(h, '8')
      // The agent spends 4 + 4 inside the ceiling: only 2 of the hourly budget is left.
      assert.equal((await pay(h, '4', { requestId: 'p1' })).status, 200)
      assert.equal((await pay(h, '4', { requestId: 'p2' })).status, 200)
      const before = await h.balance()
      const res = await h.call('POST', `/approvals/${id}/approve`, { signature: await h.signApproval(id) })
      assert.equal(res.status, 422)
      assert.equal((res.body.reason as { name: string }).name, 'HourlyCapExceeded')
      assert.equal(await h.balance(), before)
      const view = await h.call('GET', `/approvals/${id}`)
      assert.equal(view.body.status, 'pending')
      assert.match(view.body.failure as string, /./)
    } finally {
      await h.server.close()
    }
  })

  test('a frozen vault stops an approved payment too', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const hash = await anvil.walletFor(h.fx.guardian).writeContract({ address: h.fx.vault, abi: erc20VaultAbi, functionName: 'freeze', account: h.fx.guardian, chain: anvil.chain })
      await anvil.publicClient.waitForTransactionReceipt({ hash })
      const before = await h.balance()
      const res = await h.call('POST', `/approvals/${id}/approve`, { signature: await h.signApproval(id) })
      assert.equal(res.status, 422)
      assert.equal((res.body.reason as { name: string }).name, 'VaultFrozen')
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })

  test('an approval the owner cancelled on the vault is reported as used and never pays', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const view = await h.call('GET', `/approvals/${id}`)
      const nonce = BigInt((view.body.approve as Typed).message.nonce)
      const hash = await anvil.walletFor(h.fx.owner).writeContract({ address: h.fx.vault, abi: erc20VaultAbi, functionName: 'cancelApproval', args: [nonce], account: h.fx.owner, chain: anvil.chain })
      await anvil.publicClient.waitForTransactionReceipt({ hash })
      const before = await h.balance()
      const res = await h.call('POST', `/approvals/${id}/approve`, { signature: await h.signApproval(id) })
      assert.equal(res.status, 409)
      assert.equal(res.body.status, 'already_used')
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })
})

describe('rejecting and expiring', () => {
  test('a rejection signed by the owner closes the request for good', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const approval = await h.signApproval(id)
      const before = await h.balance()
      const rejected = await h.call('POST', `/approvals/${id}/reject`, { signature: await h.signRejection(id) })
      assert.equal(rejected.status, 200)
      assert.equal((await h.call('GET', `/approvals/${id}`)).body.status, 'rejected')
      // Even a perfectly good approval signature cannot revive it.
      const late = await h.call('POST', `/approvals/${id}/approve`, { signature: approval })
      assert.equal(late.status, 409)
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })

  test('a rejection from anyone else is refused, and a rejection is not an approval', async () => {
    const h = await harness()
    try {
      const id = await ask(h)
      const byOperator = await h.call('POST', `/approvals/${id}/reject`, { signature: await h.signRejection(id, h.fx.operator) })
      assert.equal(byOperator.status, 401)
      assert.equal((await h.call('GET', `/approvals/${id}`)).body.status, 'pending')
      // The owner's own rejection signature cannot be used to approve.
      const before = await h.balance()
      const asApproval = await h.call('POST', `/approvals/${id}/approve`, { signature: await h.signRejection(id) })
      assert.equal(asApproval.status, 401)
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })

  test('an expired request can no longer be approved or rejected', async () => {
    const h = await harness({ ttlMs: 1_200 })
    try {
      const id = await ask(h)
      const signature = await h.signApproval(id)
      const rejection = await h.signRejection(id)
      await new Promise((r) => setTimeout(r, 1_400))
      const before = await h.balance()
      const res = await h.call('POST', `/approvals/${id}/approve`, { signature })
      assert.equal(res.status, 410)
      assert.equal((await h.call('POST', `/approvals/${id}/reject`, { signature: rejection })).status, 410)
      assert.equal((await h.call('GET', `/approvals/${id}`)).body.status, 'expired')
      assert.equal(await h.balance(), before)
    } finally {
      await h.server.close()
    }
  })
})

describe('the saved requests', () => {
  test('survive a restart, and a send that was cut off is checked again, not trusted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phoenix-book-'))
    const file = join(dir, 'a.json')
    let clock = 1_000_000
    const open = () => new ApprovalBook({ store: new JsonStore<ApprovalsState>(file, emptyApprovals), ttlMs: 60_000, maxPending: 5, now: () => clock })
    const book = open()
    const a = book.create({
      requestId: 'r1',
      to: '0x1111111111111111111111111111111111111111',
      amount: 8n,
      category: 'x',
      payeeAgentId: null,
      operator: '0x2222222222222222222222222222222222222222',
      reasons: ['above_ceiling'],
      verdict: null,
    })
    assert.equal(a.deadline, Math.floor((clock + 60_000) / 1000))
    assert.equal(BigInt(a.nonce) > 0n, true)
    book.markExecuting(a.id)

    const after = open()
    const reloaded = after.get(a.id)
    assert.equal(reloaded?.status, 'pending')
    assert.match(reloaded?.failure ?? '', /restarted/)

    clock += 61_000
    assert.equal(after.get(a.id)?.status, 'expired')
    assert.equal(after.pendingCount(), 0)
  })

  test('every request gets its own random number and id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phoenix-book-'))
    const book = new ApprovalBook({ store: new JsonStore<ApprovalsState>(join(dir, 'a.json'), emptyApprovals), ttlMs: 60_000, maxPending: 50 })
    const make = () =>
      book.create({ requestId: 'r', to: '0x1111111111111111111111111111111111111111', amount: 1n, category: 'x', payeeAgentId: null, operator: '0x2222222222222222222222222222222222222222', reasons: ['above_ceiling'], verdict: null })
    const records = Array.from({ length: 20 }, make)
    assert.equal(new Set(records.map((r) => r.nonce)).size, 20)
    assert.equal(new Set(records.map((r) => r.id)).size, 20)
  })
})
