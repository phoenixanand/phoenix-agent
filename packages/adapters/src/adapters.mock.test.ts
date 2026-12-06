import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address, PublicClient, WalletClient } from 'viem'
import { NETWORKS, loadNetwork } from '@config'
import { AdapterError, Erc20UsdcAdapter, NativeHbarAdapter, UnitError, createAdapter, vaultUnits } from './index'
import { categoryId } from './category'

const VAULT = ('0x' + '11'.repeat(20)) as Address
const PAYEE = ('0x' + '22'.repeat(20)) as Address
const OPERATOR = ('0x' + '33'.repeat(20)) as Address
const FUNDER = ('0x' + '44'.repeat(20)) as Address
const HASH = ('0x' + 'ab'.repeat(32)) as `0x${string}`

interface Call {
  fn: string
  args?: unknown
  value?: bigint
}

interface Setup {
  chainId?: number
  reads?: Record<string, unknown>
  simulateError?: Error
  receiptStatus?: 'success' | 'reverted'
}

function fakes(setup: Setup) {
  const calls: Call[] = []
  const reads = setup.reads ?? {}
  const publicClient = {
    getChainId: () => {
      calls.push({ fn: 'getChainId' })
      return Promise.resolve(setup.chainId ?? 0)
    },
    readContract: ({ functionName, args }: { functionName: string; args?: unknown }) => {
      calls.push({ fn: `read:${functionName}`, args })
      if (!(functionName in reads)) throw new Error(`unexpected read ${functionName}`)
      return Promise.resolve(reads[functionName])
    },
    simulateContract: (p: { functionName: string; args?: unknown; value?: bigint }) => {
      calls.push({ fn: `simulate:${p.functionName}`, args: p.args, value: p.value })
      if (setup.simulateError) return Promise.reject(setup.simulateError)
      return Promise.resolve({ request: { functionName: p.functionName, args: p.args, value: p.value } })
    },
    waitForTransactionReceipt: () =>
      Promise.resolve({ status: setup.receiptStatus ?? 'success', blockNumber: 7n }),
  } as unknown as PublicClient
  const wallet = (address: Address) =>
    ({
      account: { address },
      chain: undefined,
      writeContract: (r: { functionName: string; args?: unknown; value?: bigint }) => {
        calls.push({ fn: `write:${r.functionName}`, args: r.args, value: r.value })
        return Promise.resolve(HASH)
      },
    }) as unknown as WalletClient
  return { calls, publicClient, operatorClient: wallet(OPERATOR), funderClient: wallet(FUNDER) }
}

const arc = NETWORKS['arc-testnet']
const hedera = NETWORKS['hedera-testnet']
const usdc = (n: number) => vaultUnits(BigInt(n) * 10n ** BigInt(arc.stablecoin.decimals))
const names = (calls: Call[]) => calls.map((c) => c.fn)

const arcReads = { token: arc.stablecoin.address, decimals: arc.stablecoin.decimals, balance: 5_000_000n }
// Inside a Hedera contract everything is tinybar: 3 HBAR = 3e8, and the unit-multiple check is off (1).
const hederaReads = { unitScale: 1n, balance: 3n * 10n ** 8n }

describe('adapter selection', () => {
  test('Arc gets the ERC-20 adapter and Hedera gets the native adapter', () => {
    const f = fakes({})
    assert.ok(createAdapter({ cfg: arc, vault: VAULT, publicClient: f.publicClient }) instanceof Erc20UsdcAdapter)
    assert.ok(createAdapter({ cfg: hedera, vault: VAULT, publicClient: f.publicClient }) instanceof NativeHbarAdapter)
  })
  test('the wrong adapter for a network is refused', () => {
    const f = fakes({})
    assert.throws(() => new Erc20UsdcAdapter({ cfg: hedera, vault: VAULT, publicClient: f.publicClient }), AdapterError)
    assert.throws(() => new NativeHbarAdapter({ cfg: arc, vault: VAULT, publicClient: f.publicClient }), AdapterError)
  })
  test('local has no token until PHOENIX_STABLECOIN_ADDRESS is set', () => {
    const f = fakes({})
    assert.throws(() => createAdapter({ cfg: NETWORKS.local, vault: VAULT, publicClient: f.publicClient }))
    const withToken = loadNetwork({ PHOENIX_NETWORK: 'local', PHOENIX_STABLECOIN_ADDRESS: PAYEE })
    assert.ok(createAdapter({ cfg: withToken, vault: VAULT, publicClient: f.publicClient }))
  })
})

describe('Erc20UsdcAdapter', () => {
  const make = (setup: Setup) => {
    const f = fakes({ chainId: arc.chainId, reads: arcReads, ...setup })
    const adapter = new Erc20UsdcAdapter({ cfg: arc, vault: VAULT, ...f })
    return { adapter, ...f }
  }

  test('pay dry-runs, then sends with the category id and exact amount', async () => {
    const { adapter, calls } = make({})
    const res = await adapter.pay(PAYEE, usdc(2), 'api-calls')
    assert.equal(res.txHash, HASH)
    const simulate = calls.find((c) => c.fn === 'simulate:pay')
    assert.deepEqual(simulate?.args, [PAYEE, 2_000_000n, categoryId('api-calls')])
    assert.ok(names(calls).indexOf('simulate:pay') < names(calls).indexOf('write:pay'))
  })

  test('refuses everything when the RPC is on another chain', async () => {
    const { adapter, calls } = make({ chainId: 1 })
    await assert.rejects(adapter.pay(PAYEE, usdc(1), 'x'), AdapterError)
    assert.equal(names(calls).includes('simulate:pay'), false)
    assert.equal(names(calls).includes('write:pay'), false)
  })

  test('refuses when the vault pays a different token than config', async () => {
    const { adapter, calls } = make({ reads: { ...arcReads, token: PAYEE } })
    await assert.rejects(adapter.pay(PAYEE, usdc(1), 'x'), /config expects/)
    assert.equal(names(calls).includes('write:pay'), false)
  })

  test('refuses when the token has different decimals than config', async () => {
    const { adapter } = make({ reads: { ...arcReads, decimals: 18 } })
    await assert.rejects(adapter.pay(PAYEE, usdc(1), 'x'), /decimals/)
  })

  test('a failed dry-run means nothing is sent', async () => {
    const { adapter, calls } = make({ simulateError: new Error('boom') })
    await assert.rejects(adapter.pay(PAYEE, usdc(1), 'x'), AdapterError)
    assert.equal(names(calls).includes('write:pay'), false)
  })

  test('an onchain revert is an error, not a success', async () => {
    const { adapter } = make({ receiptStatus: 'reverted' })
    await assert.rejects(adapter.pay(PAYEE, usdc(1), 'x'), /reverted onchain/)
  })

  test('no operator account means no payment', async () => {
    const f = fakes({ chainId: arc.chainId, reads: arcReads })
    const adapter = new Erc20UsdcAdapter({ cfg: arc, vault: VAULT, publicClient: f.publicClient })
    await assert.rejects(adapter.pay(PAYEE, usdc(1), 'x'), /no operator account/)
  })

  test('verification is cached after it succeeds', async () => {
    const { adapter, calls } = make({})
    await adapter.pay(PAYEE, usdc(1), 'x')
    await adapter.pay(PAYEE, usdc(1), 'x')
    assert.equal(calls.filter((c) => c.fn === 'getChainId').length, 1)
  })

  test('balance is returned in token units', async () => {
    const { adapter } = make({})
    assert.equal(await adapter.balance(), 5_000_000n)
  })

  test('fund approves exactly the amount when the allowance is short', async () => {
    const { adapter, calls } = make({ reads: { ...arcReads, balanceOf: usdc(100), allowance: 0n } })
    const res = await adapter.fund(usdc(10))
    const approve = calls.find((c) => c.fn === 'write:approve')
    assert.deepEqual(approve?.args, [VAULT, 10_000_000n])
    assert.equal(res.approvalTxHash, HASH)
    assert.ok(names(calls).indexOf('write:approve') < names(calls).indexOf('write:fund'))
  })

  test('fund skips the approval when the allowance already covers it', async () => {
    const { adapter, calls } = make({ reads: { ...arcReads, balanceOf: usdc(100), allowance: usdc(50) } })
    const res = await adapter.fund(usdc(10))
    assert.equal(names(calls).includes('write:approve'), false)
    assert.equal(res.approvalTxHash, undefined)
  })

  test('fund refuses when the funder holds too little', async () => {
    const { adapter, calls } = make({ reads: { ...arcReads, balanceOf: usdc(1), allowance: 0n } })
    await assert.rejects(adapter.fund(usdc(10)), /needs/)
    assert.equal(names(calls).includes('write:approve'), false)
  })
})

describe('NativeHbarAdapter', () => {
  const make = (setup: Setup) => {
    const f = fakes({ chainId: hedera.chainId, reads: hederaReads, ...setup })
    const adapter = new NativeHbarAdapter({ cfg: hedera, vault: VAULT, ...f })
    return { adapter, ...f }
  }
  const tinybar = (n: bigint) => vaultUnits(n)
  const ONE_HBAR = 10n ** 8n

  test('pay passes the amount through in tinybar, with no scaling', async () => {
    const { adapter, calls } = make({})
    await adapter.pay(PAYEE, tinybar(ONE_HBAR), 'api-calls')
    assert.deepEqual(calls.find((c) => c.fn === 'simulate:pay')?.args, [PAYEE, ONE_HBAR, categoryId('api-calls')])
  })

  test('any whole tinybar can be paid, including a single one', async () => {
    const { adapter, calls } = make({})
    await adapter.pay(PAYEE, tinybar(1n), 'x')
    assert.deepEqual(calls.find((c) => c.fn === 'simulate:pay')?.args, [PAYEE, 1n, categoryId('x')])
  })

  test('refuses when the vault enforces a unit multiple', async () => {
    const { adapter, calls } = make({ reads: { ...hederaReads, unitScale: 10_000_000_000n } })
    await assert.rejects(adapter.pay(PAYEE, tinybar(ONE_HBAR), 'x'), /unit multiple/)
    assert.equal(names(calls).includes('write:pay'), false)
  })

  test('refuses on the wrong chain', async () => {
    const { adapter } = make({ chainId: 5042002 })
    await assert.rejects(adapter.pay(PAYEE, tinybar(ONE_HBAR), 'x'), /chain/)
  })

  test('fund converts tinybar to the weibar value JSON-RPC needs, explicitly', async () => {
    const { adapter, calls } = make({})
    await adapter.fund(tinybar(2n * ONE_HBAR))
    assert.equal(calls.find((c) => c.fn === 'write:fund')?.value, 2n * 10n ** 18n)
    await adapter.fund(tinybar(1n))
    const funds = calls.filter((c) => c.fn === 'write:fund')
    assert.equal(funds[funds.length - 1]?.value, 10_000_000_000n)
  })

  test('balance is the contract-side tinybar figure, not rescaled', async () => {
    const { adapter } = make({})
    assert.equal(await adapter.balance(), 3n * ONE_HBAR)
  })

  test('explicit conversion helpers use the config scale and never round', () => {
    const { adapter } = make({})
    assert.equal(adapter.toWeibar(tinybar(ONE_HBAR)), 10n ** 18n)
    assert.equal(adapter.fromWeibar(10n ** 18n), ONE_HBAR)
    assert.throws(() => adapter.fromWeibar(10n ** 18n + 1n), UnitError)
  })

  test('a failed dry-run means nothing is sent', async () => {
    const { adapter, calls } = make({ simulateError: new Error('boom') })
    await assert.rejects(adapter.pay(PAYEE, tinybar(ONE_HBAR), 'x'), AdapterError)
    assert.equal(names(calls).includes('write:pay'), false)
  })
})
