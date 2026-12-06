import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address, PublicClient } from 'viem'
import { createTrustGate, TrustUnavailableError, type GateDeps } from './trustGate'

const IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e' as Address
const REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713' as Address
const VALIDATION = '0x8004Cb1BF31DAf7788923b405b754f57acEB4272' as Address
const OWNER = '0x549748Fa715A6639c143f33D94f335ebfB8bA19f' as Address
const PAYEE = '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82' as Address
const OTHER = '0xBEee6CCCbD3F9096Fc55148eB48e02C13923b7b5' as Address
const c = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`

interface World {
  agents: Record<string, { owner: Address; wallet: Address | null }>
  reviewers: number
  rating: number
  /** When true, every review was posted a few minutes ago, so it counts at full weight. */
  fresh?: boolean
  readsFail?: boolean
  reads?: { count: number }
}

function fakeClient(w: World): PublicClient {
  const clients = Array.from({ length: w.reviewers }, (_, i) => c(i + 1))
  return {
    getBlockNumber: () => Promise.resolve(10_000n),
    getBlock: ({ blockNumber }: { blockNumber: bigint }) => Promise.resolve({ timestamp: BigInt(1_700_000_000 + Number(blockNumber) * 300) }),
    call: ({ blockNumber }: { blockNumber: bigint }) => Promise.resolve({ data: blockNumber >= 100n ? '0x01' : undefined }),
    getLogs: () =>
      Promise.resolve(w.fresh ? clients.map((client) => ({ blockNumber: 9_990n, args: { clientAddress: client, feedbackIndex: 1n } })) : []),
    readContract: ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (w.reads) w.reads.count += 1
      if (w.readsFail) return Promise.reject(new Error('node down'))
      const agent = w.agents[String(args[0])]
      switch (functionName) {
        case 'ownerOf':
          return agent ? Promise.resolve(agent.owner) : Promise.reject(new Error('execution reverted: ERC721NonexistentToken'))
        case 'tokenURI':
          return Promise.resolve('')
        case 'getAgentWallet':
          return Promise.resolve(agent?.wallet ?? '0x0000000000000000000000000000000000000000')
        case 'getClients':
          return Promise.resolve(clients)
        case 'readAllFeedback': {
          const asked = args[1] as Address[]
          return Promise.resolve([
            asked,
            asked.map(() => 1n),
            asked.map(() => BigInt(Math.round(w.rating * 100))),
            asked.map(() => 0),
            asked.map(() => 'starred'),
            asked.map(() => ''),
            asked.map(() => false),
          ])
        }
        case 'getAgentValidations':
          return Promise.resolve([])
        default:
          return Promise.reject(new Error(`unexpected ${functionName}`))
      }
    },
  } as unknown as PublicClient
}

function gate(w: World, over: Partial<GateDeps> = {}) {
  return createTrustGate({
    client: fakeClient(w),
    registries: { identity: IDENTITY, reputation: REPUTATION, validation: VALIDATION },
    maxLogRange: 8000,
    requireAgent: false,
    trustedClients: null,
    ceiling: () => Promise.resolve(100n),
    isNewPayee: () => Promise.resolve(false),
    ...over,
  })
}
const req = (payeeAgentId: bigint | null, amount = 1n) => ({ to: PAYEE, amount, payeeAgentId })

describe('the trust gate', () => {
  test('a known payee with no agent named is allowed', async () => {
    const v = await gate({ agents: {}, reviewers: 0, rating: 0 }).evaluate(req(null))
    assert.equal(v.level, 'ALLOW')
  })

  test('policy can require an agent', async () => {
    const v = await gate({ agents: {}, reviewers: 0, rating: 0 }, { requireAgent: true }).evaluate(req(null))
    assert.equal(v.level, 'DENY')
    assert.equal(v.reasons[0]?.code, 'agent_required')
  })

  test('a new payee warns, and so does an amount near the ceiling', async () => {
    const w: World = { agents: {}, reviewers: 0, rating: 0 }
    assert.equal((await gate(w, { isNewPayee: () => Promise.resolve(true) }).evaluate(req(null))).level, 'WARN')
    assert.equal((await gate(w).evaluate(req(null, 85n))).level, 'WARN')
  })

  test('an agent whose registered wallet is the payee, with a strong record, is allowed', async () => {
    const w: World = { agents: { '77': { owner: OWNER, wallet: PAYEE } }, reviewers: 10, rating: 1 }
    const v = await gate(w).evaluate(req(77n))
    assert.equal(v.level, 'ALLOW')
    assert.ok((v.score ?? 0) >= 600)
  })

  test('an agent with no feedback is a warning, not a pass', async () => {
    const w: World = { agents: { '77': { owner: OWNER, wallet: PAYEE } }, reviewers: 0, rating: 0 }
    const v = await gate(w).evaluate(req(77n))
    assert.equal(v.level, 'WARN')
    assert.equal(v.reasons[0]?.code, 'score_medium')
  })

  test('an agent with a poor record is denied', async () => {
    const w: World = { agents: { '77': { owner: OWNER, wallet: PAYEE } }, reviewers: 12, rating: 0, fresh: true }
    const v = await gate(w).evaluate(req(77n))
    assert.equal(v.level, 'DENY')
    assert.equal(v.reasons[0]?.code, 'score_low')
  })

  test('a registered wallet that is not the payee is denied', async () => {
    const w: World = { agents: { '77': { owner: OWNER, wallet: OTHER } }, reviewers: 10, rating: 1 }
    const v = await gate(w).evaluate(req(77n))
    assert.equal(v.level, 'DENY')
    assert.equal(v.reasons[0]?.code, 'kya_wallet_mismatch')
  })

  test('an agent id that is not registered is denied', async () => {
    const v = await gate({ agents: {}, reviewers: 0, rating: 0 }).evaluate(req(999n))
    assert.equal(v.level, 'DENY')
    assert.equal(v.reasons[0]?.code, 'kya_unregistered')
  })

  test('if the registry cannot be read, it throws instead of guessing', async () => {
    await assert.rejects(gate({ agents: {}, reviewers: 0, rating: 0, readsFail: true }).evaluate(req(77n)), TrustUnavailableError)
  })

  test('if the vault cannot be read, it throws', async () => {
    const g = gate({ agents: {}, reviewers: 0, rating: 0 }, { ceiling: () => Promise.reject(new Error('rpc down')) })
    await assert.rejects(g.evaluate(req(null)), TrustUnavailableError)
  })

  test('an agent id on a network with no registry throws', async () => {
    const g = gate({ agents: {}, reviewers: 0, rating: 0 }, { registries: null })
    await assert.rejects(g.evaluate(req(77n)), TrustUnavailableError)
    assert.equal((await g.evaluate(req(null))).level, 'ALLOW')
  })

  test('a computed score is reused, but the registry entry is read fresh each time', async () => {
    const reads = { count: 0 }
    const w: World = { agents: { '77': { owner: OWNER, wallet: PAYEE } }, reviewers: 10, rating: 1, reads }
    const g = gate(w)
    await g.evaluate(req(77n))
    const afterFirst = reads.count
    await g.evaluate(req(77n))
    const second = reads.count - afterFirst
    assert.ok(second > 0 && second <= 3, `second lookup made ${second} reads`)
    // The wallet changes: the very next payment is checked against the new wallet.
    w.agents['77'] = { owner: OWNER, wallet: OTHER }
    assert.equal((await g.evaluate(req(77n))).level, 'DENY')
  })

  test('checking a seller ignores the vault: no new-payee or ceiling warning, only the agent', async () => {
    const strong: World = { agents: { '77': { owner: OWNER, wallet: PAYEE } }, reviewers: 10, rating: 1 }
    const ok = await gate(strong, { isNewPayee: () => Promise.reject(new Error('must not be asked')), ceiling: () => Promise.reject(new Error('must not be asked')) }).evaluateSeller({ wallet: PAYEE, agentId: 77n })
    assert.equal(ok.level, 'ALLOW')

    const wrongWallet = await gate(strong).evaluateSeller({ wallet: OTHER, agentId: 77n })
    assert.equal(wrongWallet.level, 'DENY')
    assert.equal(wrongWallet.reasons[0]?.code, 'kya_wallet_mismatch')

    const unknown = await gate({ agents: {}, reviewers: 0, rating: 0 }).evaluateSeller({ wallet: PAYEE, agentId: 5n })
    assert.equal(unknown.level, 'DENY')

    await assert.rejects(gate({ ...strong, readsFail: true }).evaluateSeller({ wallet: PAYEE, agentId: 77n }), TrustUnavailableError)
  })
})
