import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { zeroAddress, type Address, type PublicClient } from 'viem'
import { readIdentity } from './erc8004'
import { kyaFor } from './kya'
import { getPassport } from './passport'

const REGISTRY: Address = '0x8004A818BFB912233c491871b3d84c89A494BD9e'
const OPERATOR: Address = '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82'
const OWNER: Address = '0x549748Fa715A6639c143f33D94f335ebfB8bA19f'

interface Agent {
  owner: Address
  uri: string
  wallet: Address
}

function registry(agents: Record<string, Agent>, failWith?: Error): PublicClient {
  return {
    readContract: ({ functionName, args }: { functionName: string; args: [bigint] }) => {
      if (failWith) return Promise.reject(failWith)
      const agent = agents[args[0].toString()]
      if (!agent) return Promise.reject(new Error('The contract function "ownerOf" reverted with ERC721NonexistentToken'))
      if (functionName === 'ownerOf') return Promise.resolve(agent.owner)
      if (functionName === 'tokenURI') return Promise.resolve(agent.uri)
      if (functionName === 'getAgentWallet') return Promise.resolve(agent.wallet)
      return Promise.reject(new Error(`unexpected ${functionName}`))
    },
  } as unknown as PublicClient
}

const inline = (card: unknown) => `data:application/json;base64,${Buffer.from(JSON.stringify(card)).toString('base64')}`

describe('know-your-agent', () => {
  const base = { agentId: 1n, exists: true, owner: OWNER, agentURI: null }
  test('verified only when the registry wallet is the operator', () => {
    assert.equal(kyaFor({ ...base, agentWallet: OPERATOR }, OPERATOR).status, 'verified')
    assert.equal(kyaFor({ ...base, agentWallet: OPERATOR.toLowerCase() as Address }, OPERATOR).verified, true)
  })
  test('a different wallet, no wallet, or no agent is not verified', () => {
    assert.equal(kyaFor({ ...base, agentWallet: OWNER }, OPERATOR).status, 'wallet_mismatch')
    assert.equal(kyaFor({ ...base, agentWallet: null }, OPERATOR).status, 'no_wallet')
    assert.equal(kyaFor({ agentId: 9n, exists: false, owner: null, agentURI: null, agentWallet: null }, OPERATOR).status, 'unregistered')
    assert.equal(kyaFor({ ...base, agentWallet: OWNER }, OPERATOR).verified, false)
    assert.equal(kyaFor({ ...base, agentWallet: null }, OPERATOR).verified, false)
  })
})

describe('registry reads', () => {
  test('reads an agent', async () => {
    const id = await readIdentity(registry({ '3': { owner: OWNER, uri: 'ipfs://x', wallet: OPERATOR } }), REGISTRY, 3n)
    assert.deepEqual(id, { agentId: 3n, exists: true, owner: OWNER, agentURI: 'ipfs://x', agentWallet: OPERATOR })
  })
  test('an unknown id is "not registered"', async () => {
    const id = await readIdentity(registry({}), REGISTRY, 99n)
    assert.equal(id.exists, false)
  })
  test('a cleared wallet and an empty URI read as null', async () => {
    const id = await readIdentity(registry({ '0': { owner: OWNER, uri: '', wallet: zeroAddress } }), REGISTRY, 0n)
    assert.equal(id.agentWallet, null)
    assert.equal(id.agentURI, null)
  })
  test('a network failure is thrown, never read as "not registered"', async () => {
    await assert.rejects(readIdentity(registry({}, new Error('fetch failed')), REGISTRY, 1n), /fetch failed/)
  })
})

describe('passport', () => {
  const input = (agents: Record<string, Agent>, agentId: bigint) => ({ client: registry(agents), chainId: 5042002, registry: REGISTRY, agentId, operator: OPERATOR })

  test('a verified agent with a readable registration file', async () => {
    const p = await getPassport(input({ '1': { owner: OWNER, uri: inline({ name: 'Buyer bot', services: [{ name: 'web', endpoint: 'https://b.example.com' }] }), wallet: OPERATOR } }, 1n))
    assert.equal(p.kya.verified, true)
    assert.equal(p.agentRegistry, `eip155:5042002:${REGISTRY}`)
    assert.equal(p.registration.status, 'ok')
    if (p.registration.status === 'ok') assert.equal(p.registration.card.name, 'Buyer bot')
  })

  test('an unsafe registration address is rejected and does not change the KYA answer', async () => {
    const agents = { '2': { owner: OWNER, uri: 'https://169.254.169.254/latest/meta-data', wallet: OPERATOR } }
    const p = await getPassport(input(agents, 2n))
    assert.equal(p.registration.status, 'rejected')
    assert.equal(p.kya.verified, true)
  })

  test('an unreachable registration file is reported, not hidden', async () => {
    const agents = { '4': { owner: OWNER, uri: 'https://agent.example.com/c.json', wallet: OWNER } }
    const p = await getPassport({
      ...input(agents, 4n),
      fetchDeps: { resolve: () => Promise.resolve(['93.184.216.34']), fetch: () => Promise.reject(new Error('boom')) },
    })
    assert.equal(p.registration.status, 'unavailable')
    assert.equal(p.kya.status, 'wallet_mismatch')
  })

  test('an unknown agent has no registration', async () => {
    const p = await getPassport(input({}, 7n))
    assert.equal(p.exists, false)
    assert.equal(p.registration.status, 'none')
    assert.equal(p.kya.status, 'unregistered')
  })
})
