// Runs both adapters against the real vault contracts on a local Anvil node.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAbi, type Account, type Address } from 'viem'
import { NETWORKS, loadNetwork } from '@config'
import { deploy, startAnvil, type Anvil } from './anvil'
import {
  AdapterError,
  Erc20UsdcAdapter,
  NativeHbarAdapter,
  categoryId,
  erc20VaultAbi,
  nativeVaultAbi,
  vaultUnits,
} from './index'

const tokenAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
])

async function revertName(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
  } catch (err) {
    assert.ok(err instanceof AdapterError, 'expected an AdapterError')
    return err.revert?.name ?? null
  }
  assert.fail('expected a revert')
}

interface Actors {
  owner: Account
  operator: Account
  guardian: Account
  funder: Account
  payee: Address
}

async function actors(anvil: Anvil): Promise<Actors> {
  return {
    owner: await anvil.newAccount(),
    operator: await anvil.newAccount(),
    guardian: await anvil.newAccount(),
    funder: await anvil.newAccount(),
    payee: (await anvil.newAccount(0n)).address,
  }
}

async function expiry(anvil: Anvil): Promise<bigint> {
  const block = await anvil.publicClient.getBlock()
  return block.timestamp + 86_400n
}

describe('Erc20UsdcAdapter on a local node (6-decimal token)', () => {
  let anvil: Anvil
  let a: Actors
  let vault: Address
  let token: Address
  let adapter: Erc20UsdcAdapter
  const decimals = NETWORKS.local.stablecoin.decimals
  const unit = 10n ** BigInt(decimals)

  before(async () => {
    anvil = await startAnvil(NETWORKS.local.chainId)
    a = await actors(anvil)
    token = await deploy(anvil, a.owner, 'MockUSDC', [decimals])
    vault = await deploy(anvil, a.owner, 'PhoenixVaultErc20', [
      a.owner.address,
      a.operator.address,
      a.guardian.address,
      5n * unit, // ceiling
      await expiry(anvil),
      8n * unit, // hourly
      20n * unit, // daily
      token,
    ])
    const owner = anvil.walletFor(a.owner)
    const base = { address: vault, abi: erc20VaultAbi, account: a.owner, chain: anvil.chain } as const
    await owner.writeContract({ ...base, functionName: 'setAllowed', args: [a.payee, true] })
    await owner.writeContract({ ...base, functionName: 'setCategory', args: [categoryId('api'), 10n * unit] })
    const mint = await anvil.walletFor(a.funder).writeContract({
      address: token,
      abi: tokenAbi,
      functionName: 'mint',
      args: [a.funder.address, 100n * unit],
      account: a.funder,
      chain: anvil.chain,
    })
    await anvil.publicClient.waitForTransactionReceipt({ hash: mint })

    const cfg = loadNetwork({ PHOENIX_NETWORK: 'local', PHOENIX_STABLECOIN_ADDRESS: token })
    adapter = new Erc20UsdcAdapter({
      cfg,
      vault,
      publicClient: anvil.publicClient,
      operatorClient: anvil.walletFor(a.operator),
      funderClient: anvil.walletFor(a.funder),
    })
  })
  after(() => anvil.stop())

  const tokenBalance = (who: Address) =>
    anvil.publicClient.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [who] })

  test('fund approves exactly the amount, pulls it, and leaves no allowance behind', async () => {
    const res = await adapter.fund(vaultUnits(10n * unit))
    assert.ok(res.approvalTxHash)
    assert.equal(await adapter.balance(), 10n * unit)
    const left = await anvil.publicClient.readContract({
      address: token,
      abi: tokenAbi,
      functionName: 'allowance',
      args: [a.funder.address, vault],
    })
    assert.equal(left, 0n)
  })

  test('pay moves exact token units to the payee', async () => {
    const res = await adapter.pay(a.payee, vaultUnits(2n * unit), 'api')
    assert.ok(res.txHash)
    assert.equal(await tokenBalance(a.payee), 2n * unit)
    assert.equal(await adapter.balance(), 8n * unit)
  })

  test('each rule surfaces as a named error and moves nothing', async () => {
    const before = await tokenBalance(a.payee)
    assert.equal(await revertName(adapter.pay(a.payee, vaultUnits(6n * unit), 'api')), 'AboveCeiling')
    assert.equal(await revertName(adapter.pay(a.payee, vaultUnits(unit), 'nope')), 'UnknownCategory')
    const stranger = (await anvil.newAccount(0n)).address
    assert.equal(await revertName(adapter.pay(stranger, vaultUnits(unit), 'api')), 'PayeeNotAllowed')
    assert.equal(await tokenBalance(a.payee), before)
  })

  test('the hourly cap stops the payment that would exceed it', async () => {
    await adapter.pay(a.payee, vaultUnits(3n * unit), 'api') // 2 + 3 = 5
    await adapter.pay(a.payee, vaultUnits(3n * unit), 'api') // 8, at the cap
    assert.equal(await revertName(adapter.pay(a.payee, vaultUnits(unit), 'api')), 'HourlyCapExceeded')
  })

  test('a frozen vault refuses payments, and the guardian can freeze it', async () => {
    await anvil.walletFor(a.guardian).writeContract({
      address: vault,
      abi: erc20VaultAbi,
      functionName: 'freeze',
      account: a.guardian,
      chain: anvil.chain,
    })
    assert.equal(await revertName(adapter.pay(a.payee, vaultUnits(unit), 'api')), 'VaultFrozen')
  })

  test('refuses to run when config names a different chain', async () => {
    const wrong = { ...NETWORKS.local, chainId: 999, stablecoin: { ...NETWORKS.local.stablecoin, address: token } }
    const other = new Erc20UsdcAdapter({
      cfg: wrong,
      vault,
      publicClient: anvil.publicClient,
      operatorClient: anvil.walletFor(a.operator),
    })
    await assert.rejects(other.pay(a.payee, vaultUnits(unit), 'api'), /chain/)
  })
})

// A local node has no Hedera relay, so contract-side and RPC-side values are the same number.
// This config says exactly that (decimals equal sdkDecimals, scale 1) to test the adapter's own
// logic against the real native vault. The real 1e10 relay scaling is covered with fake clients
// in adapters.mock.test.ts and live by `bun run smoke --network hedera-testnet`.
describe('NativeHbarAdapter against the real native vault (local node, no relay scaling)', () => {
  const hedera = NETWORKS['hedera-testnet']
  const cfg = { ...hedera, nativeToken: { ...hedera.nativeToken, decimals: 18, sdkDecimals: 18 } }
  const HBAR = 10n ** 18n
  let anvil: Anvil
  let a: Actors
  let vault: Address
  let adapter: NativeHbarAdapter

  before(async () => {
    anvil = await startAnvil(cfg.chainId)
    a = await actors(anvil)
    vault = await deploy(anvil, a.owner, 'PhoenixVaultNative', [
      a.owner.address,
      a.operator.address,
      a.guardian.address,
      2n * HBAR, // ceiling
      await expiry(anvil),
      5n * HBAR, // hourly
      10n * HBAR, // daily
      1n, // no unit-multiple constraint: the vault counts in the unit the EVM reports
    ])
    const owner = anvil.walletFor(a.owner)
    const base = { address: vault, abi: nativeVaultAbi, account: a.owner, chain: anvil.chain } as const
    await owner.writeContract({ ...base, functionName: 'setAllowed', args: [a.payee, true] })
    await owner.writeContract({ ...base, functionName: 'setCategory', args: [categoryId('api'), 4n * HBAR] })
    adapter = new NativeHbarAdapter({
      cfg,
      vault,
      publicClient: anvil.publicClient,
      operatorClient: anvil.walletFor(a.operator),
      funderClient: anvil.walletFor(a.funder),
    })
  })
  after(() => anvil.stop())

  test('the scale is 1 when contract and RPC units match', () => {
    assert.equal(adapter.scale, 1n)
  })

  test('fund and pay move native value and the balance is the contract-side figure', async () => {
    await adapter.fund(vaultUnits(6n * HBAR))
    assert.equal(await adapter.balance(), 6n * HBAR)
    await adapter.pay(a.payee, vaultUnits(HBAR), 'api')
    assert.equal(await anvil.publicClient.getBalance({ address: a.payee }), HBAR)
    assert.equal(await adapter.balance(), 5n * HBAR)
  })

  test('rules surface as named errors', async () => {
    assert.equal(await revertName(adapter.pay(a.payee, vaultUnits(3n * HBAR), 'api')), 'AboveCeiling')
    assert.equal(await revertName(adapter.pay(a.payee, vaultUnits(HBAR), 'nope')), 'UnknownCategory')
  })

  test('the smallest payable amount is one vault unit', async () => {
    const before = await anvil.publicClient.getBalance({ address: a.payee })
    await adapter.pay(a.payee, vaultUnits(1n), 'api')
    assert.equal((await anvil.publicClient.getBalance({ address: a.payee })) - before, 1n)
  })

  test('refuses a vault that enforces a unit multiple', async () => {
    const strict = await deploy(anvil, a.owner, 'PhoenixVaultNative', [
      a.owner.address,
      a.operator.address,
      a.guardian.address,
      2n * HBAR,
      await expiry(anvil),
      5n * HBAR,
      10n * HBAR,
      10_000_000_000n,
    ])
    const other = new NativeHbarAdapter({ cfg, vault: strict, publicClient: anvil.publicClient, operatorClient: anvil.walletFor(a.operator) })
    await assert.rejects(other.pay(a.payee, vaultUnits(1n), 'api'), /unit multiple/)
  })
})
