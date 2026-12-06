import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { loadApiConfig } from './config'

const VAULT = '0x7b77572fd8fbe715c5b4973192e8d41ba4bedbe2'
const env = (over: Record<string, string> = {}) => ({ PHOENIX_NETWORK: 'arc-testnet', VAULT_ADDRESS: VAULT, ...over })

describe('trust settings from the environment', () => {
  test('the defaults refuse nothing extra and read the built-in tags only', () => {
    const c = loadApiConfig(env())
    assert.equal(c.trust.requireAgent, false)
    assert.equal(c.trust.trustedClients, null)
    assert.deepEqual(c.trust.extraTags, {})
    assert.equal(c.agentId, null)
  })

  test('extra tags and a trusted reviewer list are read', () => {
    const reviewer = '0x549748Fa715A6639c143f33D94f335ebfB8bA19f'
    const c = loadApiConfig(env({ TRUST_FEEDBACK_TAGS: 'payment_reliability:percent, reachable2:binary', TRUST_FEEDBACK_CLIENTS: reviewer, TRUST_REQUIRE_AGENT: 'true', PHOENIX_AGENT_ID: '22' }))
    assert.deepEqual(c.trust.extraTags, { payment_reliability: 'percent', reachable2: 'binary' })
    assert.deepEqual(c.trust.trustedClients, [reviewer])
    assert.equal(c.trust.requireAgent, true)
    assert.equal(c.agentId, '22')
  })

  test('bad values are refused at start, not ignored', () => {
    assert.throws(() => loadApiConfig(env({ TRUST_FEEDBACK_TAGS: 'speed' })))
    assert.throws(() => loadApiConfig(env({ TRUST_FEEDBACK_TAGS: 'speed:ratio' })))
    assert.throws(() => loadApiConfig(env({ TRUST_FEEDBACK_CLIENTS: 'not-an-address' })))
    assert.throws(() => loadApiConfig(env({ PHOENIX_AGENT_ID: 'abc' })))
  })

  test('the RPC URL carrying a token is treated as a secret', () => {
    const c = loadApiConfig(env({ RPC_PROXY_BASE_URL: 'https://proxy.example', RPC_PROXY_TOKEN: 'tok-123456', RPC_PROXY_CHAINS: 'Arc_Testnet' }))
    assert.ok(c.rpcUrl.includes('/api/rpc/Arc_Testnet'))
    assert.ok(c.secrets.includes(c.rpcUrl))
  })
})
