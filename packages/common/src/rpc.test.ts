import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { NETWORKS } from '@config'
import { rpcFor } from './rpc'

const proxy = { RPC_PROXY_BASE_URL: 'https://proxy.example/', RPC_PROXY_TOKEN: 'tok', RPC_PROXY_CHAINS: 'Ethereum,Arc_Testnet' }

describe('which RPC a service reads through', () => {
  test('the proxy is used for a chain it serves', () => {
    const r = rpcFor(NETWORKS['arc-testnet'], proxy)
    assert.equal(r.url, 'https://proxy.example/api/rpc/Arc_Testnet?_rpc_token=tok')
    assert.equal(r.secret, true)
  })
  test('a chain the proxy does not serve uses its public RPC', () => {
    const r = rpcFor(NETWORKS['hedera-testnet'], proxy)
    assert.equal(r.url, NETWORKS['hedera-testnet'].rpcUrl)
    assert.equal(r.secret, false)
  })
  test('with no proxy the public RPC is used', () => {
    assert.equal(rpcFor(NETWORKS['arc-testnet'], {}).url, NETWORKS['arc-testnet'].rpcUrl)
    assert.equal(rpcFor(NETWORKS['arc-testnet'], { ...proxy, RPC_PROXY_CHAINS: 'Ethereum' }).secret, false)
  })
  test('an RPC URL the owner set always wins', () => {
    const cfg = { ...NETWORKS['arc-testnet'], rpcUrl: 'https://private.example/rpc' }
    const r = rpcFor(cfg, { ...proxy, PHOENIX_RPC_URL: 'https://private.example/rpc' })
    assert.equal(r.url, 'https://private.example/rpc')
    assert.equal(r.secret, true)
  })
})
