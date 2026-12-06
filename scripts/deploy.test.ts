// Runs the real deploy and smoke scripts against throwaway local nodes (one posing as Arc's
// ERC-20 path, one as Hedera's native path on chain 296). No live network, no real keys.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from 'viem'
import { NETWORKS } from '@config'
import { erc20VaultAbi, nativeVaultAbi, categoryId } from '@phoenix/adapters'
import { deploy, startAnvil, type Anvil } from '../packages/adapters/src/anvil'
import { parseValues, DeployInputError, ensureRoleKey, readKey } from './deploy-lib'
import { runDeploy } from './deploy'
import { runSmoke } from './smoke'

const arcTestnet = NETWORKS['arc-testnet']
const hederaTestnet = NETWORKS['hedera-testnet']
const local = NETWORKS.local
const dir = (name: string) => pathToFileURL(join(mkdtempSync(join(tmpdir(), `phoenix-${name}-`)), '/'))

describe('values file validation', () => {
  const ok = { ceiling: '5', hourlyCap: '10', dailyCap: '15', sessionDays: 7, categories: [{ name: 'api-calls', cap: '15' }], payees: [] }
  test('accepts the shipped shape on both networks', () => {
    assert.equal(parseValues(arcTestnet, ok).dailyCap, 15_000_000n)
    assert.equal(parseValues(hederaTestnet, ok).dailyCap, 15n * 10n ** 8n)
  })
  test('rejects bad input before anything is sent', () => {
    const bad = (patch: object, cfg = arcTestnet) => assert.throws(() => parseValues(cfg, { ...ok, ...patch }), DeployInputError)
    bad({ ceiling: '0' })
    bad({ ceiling: '-1' })
    bad({ hourlyCap: '20' })
    bad({ sessionDays: 0 })
    bad({ sessionDays: 400 })
    bad({ categories: [{ name: '', cap: '1' }] })
    bad({ categories: [{ name: 'a', cap: '1' }, { name: 'a', cap: '2' }] })
    bad({ categories: [{ name: 'x'.repeat(33), cap: '1' }] })
    bad({ payees: ['0x0000000000000000000000000000000000000000'] })
    bad({ payees: ['not-an-address'] })
    bad({ ceiling: '0.0000001' }) // seventh decimal on a 6-decimal token
    bad({ ceiling: '0.000000001' }, hederaTestnet) // below one tinybar
  })
})

describe('role keys', () => {
  test('are generated once, saved to the env file, and never returned in text', () => {
    const d = dir('keys')
    const envPath = new URL('.env', d)
    writeFileSync(envPath, 'EXISTING=1\n')
    const env: Record<string, string | undefined> = {}
    const first = ensureRoleKey('OPERATOR_PRIVATE_KEY', envPath, env)
    const second = ensureRoleKey('OPERATOR_PRIVATE_KEY', envPath, env)
    assert.equal(first, second)
    const file = readFileSync(envPath, 'utf8')
    assert.equal(file.split('OPERATOR_PRIVATE_KEY=').length, 2)
    assert.ok(file.includes('EXISTING=1'))
    assert.equal(readKey('OPERATOR_PRIVATE_KEY', env), first)
  })
  test('a malformed key is refused', () => {
    assert.throws(() => readKey('K', { K: 'not-a-key' }), DeployInputError)
  })
})

interface Setup {
  anvil: Anvil
  env: Record<string, string | undefined>
  owner: Address
  envPath: URL
  outDir: URL
  token?: Address
}

async function setup(chainId: number, withToken: boolean): Promise<Setup> {
  const anvil = await startAnvil(chainId)
  const key = generatePrivateKey()
  const account = privateKeyToAccount(key)
  await anvil.setBalance(account.address, 10n ** 21n)
  const d = dir('deploy')
  const envPath = new URL('.env', d)
  writeFileSync(envPath, '')
  const env: Record<string, string | undefined> = { DEPLOYER_PRIVATE_KEY: key, PHOENIX_RPC_URL: anvil.url }
  let token: Address | undefined
  if (withToken) {
    token = await deploy(anvil, account, 'MockUSDC', [6])
    env.PHOENIX_STABLECOIN_ADDRESS = token
    const w = anvil.walletFor(account)
    await w.writeContract({
      address: token,
      abi: loadMockAbi,
      functionName: 'mint',
      args: [account.address, 10_000_000_000n],
      account,
      chain: anvil.chain,
    })
  }
  return { anvil, env, owner: account.address, envPath, outDir: new URL('out/', d), token }
}

const loadMockAbi = [
  {
    type: 'function',
    name: 'mint',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [],
  },
] as const

describe('deploy and smoke on the ERC-20 path (Arc-style)', () => {
  let s: Setup
  const lines: string[] = []
  before(async () => {
    s = await setup(31337, true)
  })
  after(() => s?.anvil.stop())

  test('dry run sends nothing', async () => {
    const r = await runDeploy({ network: 'local', dryRun: true, env: s.env, envPath: s.envPath, outDir: s.outDir, log: (l) => lines.push(l) })
    assert.equal(r, null)
    assert.equal(await s.anvil.publicClient.getTransactionCount({ address: s.owner }), 1 + 1) // token deploy + mint only
  })

  test('deploys, reads settings back, sets the category and funds gas', async () => {
    const r = await runDeploy({
      network: 'local',
      env: s.env,
      envPath: s.envPath,
      outDir: s.outDir,
      fundOperator: '1',
      fundGuardian: '1',
      log: (l) => lines.push(l),
    })
    assert.ok(r)
    assert.equal(r.kind, 'erc20')
    assert.equal(r.token, s.token)
    const pc = s.anvil.publicClient
    assert.equal(await pc.readContract({ address: r.vault, abi: erc20VaultAbi, functionName: 'perPaymentCeiling' }), 5_000_000n)
    const cat = await pc.readContract({ address: r.vault, abi: erc20VaultAbi, functionName: 'categories', args: [categoryId('api-calls')] })
    assert.equal(cat[0], true)
    assert.equal(cat[1], 15_000_000n)
    assert.ok((await pc.getBalance({ address: r.operator })) > 0n)
    // The operator and guardian keys were saved and never printed.
    assert.ok(readFileSync(s.envPath, 'utf8').includes('OPERATOR_PRIVATE_KEY=0x'))
    assert.ok(readFileSync(s.envPath, 'utf8').includes('GUARDIAN_PRIVATE_KEY=0x'))
    const printed = lines.join('\n')
    for (const secret of [s.env.DEPLOYER_PRIVATE_KEY, ...Object.values(readEnvFile(s.envPath))]) {
      assert.ok(secret && !printed.includes(secret.replace(/^0x/, '')), 'a private key appeared in the output')
    }
  })

  test('a second deploy is refused without --force', async () => {
    await assert.rejects(() => runDeploy({ network: 'local', env: s.env, envPath: s.envPath, outDir: s.outDir, log: () => {} }), /already deployed/)
  })

  test('the smoke test passes against the deployed vault', async () => {
    const env = { ...s.env, ...readEnvFile(s.envPath) }
    const result = await runSmoke('local', '0.1', env, s.outDir)
    assert.equal(result.failed, 0)
    assert.ok(result.steps.length >= 8)
  })
})

describe('deploy and smoke on the native path (Hedera-style, chain 296)', () => {
  let s: Setup
  before(async () => {
    s = await setup(296, false)
  })
  after(() => s?.anvil.stop())

  test('deploys the native vault counting in tinybar, with no unit-multiple constraint', async () => {
    const r = await runDeploy({
      network: 'hedera-testnet',
      env: s.env,
      envPath: s.envPath,
      outDir: s.outDir,
      fundOperator: '5',
      fundGuardian: '5',
      log: () => {},
    })
    assert.ok(r)
    assert.equal(r.kind, 'native')
    assert.equal(r.unitScale, '1')
    const pc = s.anvil.publicClient
    assert.equal(await pc.readContract({ address: r.vault, abi: nativeVaultAbi, functionName: 'unitScale' }), 1n)
    // 1 HBAR is 1e8 tinybar: the unit a Hedera contract sees.
    assert.equal(await pc.readContract({ address: r.vault, abi: nativeVaultAbi, functionName: 'perPaymentCeiling' }), 10n ** 8n)
  })

  // A local node has no relay, so this exercises the script's flow; the 1e10 scaling is checked live.
  test('the smoke test passes, including the one-tinybar ceiling probe', async () => {
    const env = { ...s.env, ...readEnvFile(s.envPath) }
    const result = await runSmoke('hedera-testnet', '0.1', env, s.outDir)
    assert.equal(result.failed, 0)
  })

  test('a deploy refuses when the chain does not match the config', async () => {
    const wrong = await setup(31337, false)
    try {
      await assert.rejects(
        () => runDeploy({ network: 'hedera-testnet', env: wrong.env, envPath: wrong.envPath, outDir: wrong.outDir, log: () => {} }),
        /RPC is on chain 31337/,
      )
    } finally {
      wrong.anvil.stop()
    }
  })
})

describe('the local config stays usable for deploys', () => {
  test('has no token until one is set, so a bare deploy cannot run', () => {
    assert.equal(local.stablecoin.address, null)
  })
})

function readEnvFile(path: URL): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim())
    if (m?.[1] && m[2] !== undefined) out[m[1]] = m[2]
  }
  return out
}
