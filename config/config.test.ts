import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  ConfigError,
  NETWORKS,
  NETWORK_NAMES,
  addressUrl,
  capabilities,
  loadNetwork,
  requirePaymentAsset,
  requireRegistries,
  requireStablecoinAddress,
  requireX402,
  txUrl,
  validateConfig,
} from './index'
import { foundryEnv } from './foundry-env'
import type { NetworkConfig } from './types'
import { getChain, getUsdc } from '../src/onchain-facts'

const HASH = '0x' + 'ab'.repeat(32)
const ADDR = '0x' + '12'.repeat(20)

// Field names only: nullable fields may be null on one network and set on another.
function shape(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, shape(v)]),
    )
  }
  return 'value'
}

describe('config shape', () => {
  test('every network exports the same top-level keys and nested shapes', () => {
    const keys = (c: NetworkConfig) => Object.keys(c).sort()
    const base = keys(NETWORKS['arc-testnet'])
    for (const name of NETWORK_NAMES) assert.deepEqual(keys(NETWORKS[name]), base, name)
    for (const k of ['nativeToken', 'stablecoin', 'features', 'rpc'] as const) {
      const ref = shape(NETWORKS['arc-testnet'][k])
      for (const name of NETWORK_NAMES) assert.deepEqual(shape(NETWORKS[name][k]), ref, `${name}.${k}`)
    }
  })

  test('each config passes validation and names itself correctly', () => {
    for (const name of NETWORK_NAMES) {
      assert.equal(NETWORKS[name].name, name)
      validateConfig(NETWORKS[name])
    }
  })

  test('Hedera features are false where the spec says so', () => {
    const f = NETWORKS['hedera-testnet'].features
    assert.deepEqual(f, { gatewayNanopayments: false, cctp: false, memo: false, multicallFrom: false })
  })
})

describe('Arc facts match the generated onchain-facts module', () => {
  const arc = NETWORKS['arc-testnet']
  test('chain id and explorer', () => {
    const fact = getChain(arc.chainId)
    assert.ok(fact, 'Arc testnet is in onchain-facts')
    assert.equal(fact.chainId, 5042002)
  })
  test('USDC address and ERC-20 decimals', () => {
    const usdc = getUsdc(arc.chainId)
    assert.ok(usdc)
    assert.equal(usdc.address.toLowerCase(), arc.stablecoin.address?.toLowerCase())
    assert.equal(usdc.decimals, arc.stablecoin.decimals)
  })
})

describe('decimals', () => {
  test('Arc: 18 native view, 6 ERC-20 view', () => {
    const c = NETWORKS['arc-testnet']
    assert.equal(c.nativeToken.decimals, 18)
    assert.equal(c.stablecoin.decimals, 6)
  })
  test('Hedera: 18 on the EVM side, 8 for the SDK unit', () => {
    const c = NETWORKS['hedera-testnet']
    assert.equal(c.nativeToken.decimals, 18)
    assert.equal(c.nativeToken.sdkDecimals, 8)
    assert.equal(c.chainId, 296)
  })
})

describe('foundry env', () => {
  test('Arc has no unit scaling and pays in the stablecoin', () => {
    const env = foundryEnv(NETWORKS['arc-testnet'])
    assert.equal(env.PHOENIX_UNIT_SCALE, '1')
    assert.equal(env.PHOENIX_PAYMENT_ASSET, 'stablecoin')
    assert.equal(env.PHOENIX_STABLECOIN_DECIMALS, '6')
  })
  test('Hedera scales weibar to tinybar by 1e10 and pays native', () => {
    const env = foundryEnv(NETWORKS['hedera-testnet'])
    assert.equal(env.PHOENIX_UNIT_SCALE, '10000000000')
    assert.equal(env.PHOENIX_PAYMENT_ASSET, 'native')
  })
})

describe('loadNetwork', () => {
  test('fails closed when unset or unknown', () => {
    assert.throws(() => loadNetwork({}), ConfigError)
    assert.throws(() => loadNetwork({ PHOENIX_NETWORK: 'mainnet' }), ConfigError)
    assert.throws(() => loadNetwork({ PHOENIX_NETWORK: '  ' }), ConfigError)
  })
  test('loads each known network', () => {
    for (const name of NETWORK_NAMES) assert.equal(loadNetwork({ PHOENIX_NETWORK: name }).name, name)
  })
  test('reads a custom env key for browser use', () => {
    assert.equal(loadNetwork({ VITE_PHOENIX_NETWORK: 'local' }, 'VITE_PHOENIX_NETWORK').name, 'local')
  })
  test('accepts a private RPC override and rejects bad ones', () => {
    const ok = loadNetwork({ PHOENIX_NETWORK: 'hedera-testnet', PHOENIX_RPC_URL: 'https://rpc.example.com/key' })
    assert.equal(ok.rpcUrl, 'https://rpc.example.com/key')
    assert.throws(() => loadNetwork({ PHOENIX_NETWORK: 'arc-testnet', PHOENIX_RPC_URL: 'ftp://x' }), ConfigError)
    assert.throws(() => loadNetwork({ PHOENIX_NETWORK: 'arc-testnet', PHOENIX_RPC_URL: 'nope' }), ConfigError)
  })
  test('the stablecoin override only works on local', () => {
    const cfg = loadNetwork({ PHOENIX_NETWORK: 'local', PHOENIX_STABLECOIN_ADDRESS: ADDR })
    assert.equal(cfg.stablecoin.address, ADDR)
    assert.throws(() => loadNetwork({ PHOENIX_NETWORK: 'arc-testnet', PHOENIX_STABLECOIN_ADDRESS: ADDR }), ConfigError)
    assert.throws(() => loadNetwork({ PHOENIX_NETWORK: 'local', PHOENIX_STABLECOIN_ADDRESS: '0x12' }), ConfigError)
  })
})

describe('null values are rejected where they are needed', () => {
  test('local has no token address until one is set', () => {
    assert.throws(() => requireStablecoinAddress(NETWORKS.local), ConfigError)
    assert.throws(() => requirePaymentAsset(NETWORKS.local), ConfigError)
  })
  test('local has no registries and no x402', () => {
    assert.throws(() => requireRegistries(NETWORKS.local), ConfigError)
    assert.throws(() => requireX402(NETWORKS.local), ConfigError)
  })
  test('Arc x402 resolves to the testnet Gateway facilitator', () => {
    const x = requireX402(NETWORKS['arc-testnet'])
    assert.equal(x.kind, 'gateway-nanopayments')
    assert.equal(x.network, 'eip155:5042002')
    assert.equal(x.facilitatorUrl, 'https://gateway-api-testnet.circle.com')
    assert.equal(capabilities(NETWORKS['arc-testnet']).x402, true)
  })
  test('payment asset resolves per network', () => {
    const arc = requirePaymentAsset(NETWORKS['arc-testnet'])
    assert.equal(arc.kind, 'erc20')
    const hedera = requirePaymentAsset(NETWORKS['hedera-testnet'])
    assert.equal(hedera.kind, 'native')
    if (hedera.kind === 'native') assert.equal(hedera.sdkDecimals, 8)
  })
  test('Hedera x402 resolves to the verified facilitator', () => {
    const x = requireX402(NETWORKS['hedera-testnet'])
    assert.equal(x.network, 'hedera:testnet')
    assert.equal(x.facilitatorUrl, 'https://x402.org/facilitator')
  })
})

describe('validateConfig rejects bad configs', () => {
  const base = NETWORKS['arc-testnet']
  const bad = (patch: Partial<NetworkConfig>) => () => validateConfig({ ...base, ...patch })
  test('chain id', () => assert.throws(bad({ chainId: 0 }), ConfigError))
  test('rpc scheme', () => assert.throws(bad({ rpcUrl: 'wss://x' }), ConfigError))
  test('explorer path shape', () => assert.throws(bad({ explorerTxPath: 'tx' }), ConfigError))
  test('trailing slash on explorer url', () => assert.throws(bad({ explorerUrl: 'https://e.io/' }), ConfigError))
  test('sdk decimals above evm decimals', () => {
    assert.throws(bad({ nativeToken: { ...base.nativeToken, sdkDecimals: 19 } }), ConfigError)
  })
  test('malformed registry address', () => {
    assert.throws(bad({ registries: { identity: '0x1', reputation: ADDR, validation: ADDR } }), ConfigError)
  })
  test('HTS stablecoin without a token id', () => {
    assert.throws(bad({ stablecoin: { ...base.stablecoin, standard: 'HTS', htsTokenId: null } }), ConfigError)
  })
  test('gateway x402 on a chain without gateway', () => {
    const hedera = NETWORKS['hedera-testnet']
    assert.throws(
      () =>
        validateConfig({
          ...hedera,
          x402: { kind: 'gateway-nanopayments', network: 'x', facilitatorUrl: null },
        }),
      ConfigError,
    )
  })
})

describe('explorer links come from config', () => {
  test('Arc', () => {
    assert.equal(txUrl(NETWORKS['arc-testnet'], HASH), `https://explorer.testnet.arc.io/tx/${HASH}`)
    assert.equal(addressUrl(NETWORKS['arc-testnet'], ADDR), `https://explorer.testnet.arc.io/address/${ADDR}`)
  })
  test('Hedera', () => {
    assert.equal(txUrl(NETWORKS['hedera-testnet'], HASH), `https://hashscan.io/testnet/transaction/${HASH}`)
    assert.equal(addressUrl(NETWORKS['hedera-testnet'], ADDR), `https://hashscan.io/testnet/contract/${ADDR}`)
  })
  test('local has no explorer', () => {
    assert.equal(txUrl(NETWORKS.local, HASH), null)
  })
  test('rejects values that are not a hash or address', () => {
    assert.throws(() => txUrl(NETWORKS['arc-testnet'], '../evil'), ConfigError)
    assert.throws(() => addressUrl(NETWORKS['arc-testnet'], 'javascript:alert(1)'), ConfigError)
  })
})

describe('capabilities', () => {
  test('Arc and Hedera both have identity and reputation', () => {
    for (const n of ['arc-testnet', 'hedera-testnet'] as const) {
      const c = capabilities(NETWORKS[n])
      assert.equal(c.identity, true)
      assert.equal(c.reputation, true)
      assert.equal(c.approvals, true)
    }
  })
  test('only Arc has Gateway nanopayments', () => {
    assert.equal(capabilities(NETWORKS['arc-testnet']).gatewayNanopayments, true)
    assert.equal(capabilities(NETWORKS['hedera-testnet']).gatewayNanopayments, false)
  })
  test('local has none of the registry features', () => {
    const c = capabilities(NETWORKS.local)
    assert.equal(c.identity, false)
    assert.equal(c.x402, false)
  })
})

describe('no chain values outside config', () => {
  test('the loader contains no hardcoded RPC URL or chain id', () => {
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(src, /hashio|rpc\.testnet|5042002|\b296\b/)
  })
})
