import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { zeroHash, type Address, type PublicClient } from 'viem'
import { readReputation, readScoreInput, type ReputationSources } from './reputation'
import type { IdentityRecord } from './erc8004'

const IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e' as Address
const REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713' as Address
const VALIDATION = '0x8004Cb1BF31DAf7788923b405b754f57acEB4272' as Address
const OWNER = '0x549748Fa715A6639c143f33D94f335ebfB8bA19f' as Address
const WALLET = '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82' as Address
const c = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`

const HEAD = 100_000n
const T0 = 1_700_000_000
const SPB = 2 // two seconds per block
const ts = (block: bigint) => T0 + Number(block) * SPB
const REGISTERED_BLOCK = 60_000n

interface Fixture {
  clients: Address[]
  feedback: Record<string, { index: bigint; value: bigint; decimals: number; tag: string; revoked?: boolean }[]>
  postedAt: Record<string, bigint> // `${client}:${index}` -> block
  validations: { validator: Address; response: number; responseHash?: `0x${string}` }[]
  failLogs?: boolean
  failFeedback?: boolean
  logSpans?: number[]
}

function fakeClient(fx: Fixture): PublicClient {
  const client = {
    getBlockNumber: () => Promise.resolve(HEAD),
    getBlock: ({ blockNumber }: { blockNumber: bigint }) => Promise.resolve({ timestamp: BigInt(ts(blockNumber)) }),
    call: ({ blockNumber }: { blockNumber: bigint }) =>
      blockNumber >= REGISTERED_BLOCK ? Promise.resolve({ data: '0x01' }) : Promise.resolve({ data: undefined }),
    getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      fx.logSpans?.push(Number(toBlock - fromBlock))
      if (fx.failLogs) return Promise.reject(new Error('node unavailable'))
      const logs = Object.entries(fx.postedAt)
        .filter(([, block]) => block >= fromBlock && block <= toBlock)
        .map(([key, block]) => {
          const [client, index] = key.split(':')
          return { blockNumber: block, args: { clientAddress: client, feedbackIndex: BigInt(index ?? '0') } }
        })
      return Promise.resolve(logs)
    },
    readContract: ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      switch (functionName) {
        case 'getClients':
          return Promise.resolve(fx.clients)
        case 'readAllFeedback': {
          if (fx.failFeedback) return Promise.reject(new Error('reverted'))
          const wanted = (args[1] as Address[]).map((a) => a.toLowerCase())
          const rows = wanted.flatMap((w) => (fx.feedback[w] ?? []).map((f) => ({ w, ...f })))
          return Promise.resolve([
            rows.map((r) => r.w),
            rows.map((r) => r.index),
            rows.map((r) => r.value),
            rows.map((r) => r.decimals),
            rows.map((r) => r.tag),
            rows.map(() => ''),
            rows.map((r) => r.revoked === true),
          ])
        }
        case 'getAgentValidations':
          return Promise.resolve(fx.validations.map((_, i) => `0x${(i + 1).toString(16).padStart(64, '0')}`))
        case 'getValidationStatus': {
          const v = fx.validations[Number(BigInt(args[0] as string)) - 1]
          if (!v) return Promise.reject(new Error('unknown'))
          return Promise.resolve([v.validator, 1n, v.response, v.responseHash ?? `0x${'ab'.repeat(32)}`, '', 0n])
        }
        default:
          return Promise.reject(new Error(`unexpected ${functionName}`))
      }
    },
  }
  return client as unknown as PublicClient
}

const src = (fx: Fixture): ReputationSources => ({ client: fakeClient(fx), identity: IDENTITY, reputation: REPUTATION, validation: VALIDATION, maxLogRange: 8000 })
const identity: IdentityRecord = { agentId: 22n, exists: true, owner: OWNER, agentURI: null, agentWallet: WALLET }
const empty = (over: Partial<Fixture> = {}): Fixture => ({ clients: [], feedback: {}, postedAt: {}, validations: [], ...over })

describe('reading reputation', () => {
  test('feedback is dated from recent logs, older feedback is undated, other tags are counted and skipped', async () => {
    const fx = empty({
      clients: [c(1), c(2), c(3)],
      feedback: {
        [c(1)]: [{ index: 1n, value: 90n, decimals: 0, tag: 'starred' }],
        [c(2)]: [{ index: 1n, value: 9977n, decimals: 2, tag: 'uptime' }],
        [c(3)]: [{ index: 1n, value: 95n, decimals: 0, tag: 'hackathon_demo' }, { index: 2n, value: 1n, decimals: 0, tag: 'starred', revoked: true }],
      },
      postedAt: { [`${c(1)}:1`]: HEAD - 1000n }, // 2,000 seconds ago
    })
    const input = await readScoreInput(src(fx), identity, {})
    assert.equal(input.recencyKnown, true)
    assert.equal(input.unrecognized, 1)
    assert.equal(input.feedback.length, 2)
    const one = input.feedback.find((f) => f.client === c(1))
    assert.equal(one?.rating, 0.9)
    assert.equal(one?.at, ts(HEAD - 1000n))
    const two = input.feedback.find((f) => f.client === c(2))
    assert.equal(two?.at, null) // not in the recent logs
    assert.ok(Math.abs((two?.rating ?? 0) - 0.9977) < 1e-9)
    assert.equal(input.now, ts(HEAD))
  })

  test('the registration time is found by halving the block range', async () => {
    const input = await readScoreInput(src(empty()), identity, {})
    assert.equal(input.registeredAt, ts(REGISTERED_BLOCK))
  })

  test('the owner and the agent wallet are excluded', async () => {
    const input = await readScoreInput(src(empty()), identity, {})
    assert.deepEqual(input.excluded.map((a) => a.toLowerCase()).sort(), [OWNER.toLowerCase(), WALLET.toLowerCase()].sort())
  })

  test('pending validation requests are skipped, answered ones are kept', async () => {
    const fx = empty({
      validations: [
        { validator: c(10), response: 80 },
        { validator: c(11), response: 0, responseHash: zeroHash },
        { validator: c(12), response: 0 },
      ],
    })
    const input = await readScoreInput(src(fx), identity, {})
    assert.deepEqual(input.validations.map((v) => v.validator), [c(10), c(12)])
  })

  test('a trusted list limits which reviewers are read', async () => {
    const fx = empty({
      clients: [c(1), c(2)],
      feedback: { [c(1)]: [{ index: 1n, value: 100n, decimals: 0, tag: 'starred' }], [c(2)]: [{ index: 1n, value: 0n, decimals: 0, tag: 'starred' }] },
    })
    const input = await readScoreInput(src(fx), identity, { trustedClients: [c(1)] })
    assert.deepEqual(input.feedback.map((f) => f.client), [c(1)])
  })

  test('reviewers are read a few at a time', async () => {
    const clients = Array.from({ length: 60 }, (_, i) => c(i + 1))
    const feedback = Object.fromEntries(clients.map((a) => [a, [{ index: 1n, value: 80n, decimals: 0, tag: 'starred' }]]))
    const input = await readScoreInput(src(empty({ clients, feedback })), identity, {})
    assert.equal(input.feedback.length, 60)
  })

  test('only the most recent reviewers are kept when there are too many', async () => {
    const clients = Array.from({ length: 320 }, (_, i) => c(i + 1))
    const feedback = Object.fromEntries(clients.map((a) => [a, [{ index: 1n, value: 80n, decimals: 0, tag: 'starred' }]]))
    const input = await readScoreInput(src(empty({ clients, feedback })), identity, {})
    assert.equal(input.feedback.length, 300)
    assert.ok(!input.feedback.some((f) => f.client === c(1)))
    assert.ok(input.feedback.some((f) => f.client === c(320)))
  })

  test('if the logs cannot be read, the score still works and says so', async () => {
    const fx = empty({ clients: [c(1)], feedback: { [c(1)]: [{ index: 1n, value: 80n, decimals: 0, tag: 'starred' }] }, failLogs: true })
    const result = await readReputation(src(fx), identity, {})
    assert.ok(result.reasons.some((r) => /Recent activity could not be read/.test(r)))
    assert.equal(result.counted.reviewers, 1)
  })

  test('if the feedback cannot be read, it throws so callers can fail closed', async () => {
    const fx = empty({ clients: [c(1)], failFeedback: true })
    await assert.rejects(readScoreInput(src(fx), identity, {}))
  })

  test('the log window is covered in chunks no bigger than the node allows', async () => {
    const spans: number[] = []
    await readScoreInput(src(empty({ logSpans: spans })), identity, {})
    assert.ok(spans.length >= 2)
    assert.ok(spans.every((s) => s <= 7999))
  })
})
