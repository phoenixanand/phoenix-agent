// The owner-signed payment path, against the real vault contract on a local Anvil node.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { hashTypedData, type Account } from 'viem'
import { startAnvil, setupErc20Vault, type Anvil, type Erc20Fixture } from './anvil'
import { approvalTypedData, rejectionTypedData, jsonTypedData } from './approval'
import { createAdapter, erc20VaultAbi, vaultUnits, type ApprovedPayment, type PaymentAdapter } from './index'

let anvil: Anvil

before(async () => {
  anvil = await startAnvil(31337)
})
after(() => anvil.stop())

interface Setup {
  fx: Erc20Fixture
  adapter: PaymentAdapter
  chainId: number
  sign: (signer: Account, a: { to?: `0x${string}`; amount: bigint; category?: string; nonce: bigint; deadline: bigint }) => Promise<ApprovedPayment>
}

async function setup(o: Parameters<typeof setupErc20Vault>[1] = {}): Promise<Setup> {
  const fx = await setupErc20Vault(anvil, o)
  const adapter = createAdapter({ cfg: fx.cfg, vault: fx.vault, publicClient: anvil.publicClient, operatorClient: anvil.walletFor(fx.operator) })
  const chainId = anvil.chain.id
  const sign: Setup['sign'] = async (signer, a) => {
    const to = a.to ?? fx.payees[0]
    const category = a.category ?? fx.category
    const typed = approvalTypedData({ chainId, vault: fx.vault, operator: fx.operator.address, to, amount: a.amount, category, nonce: a.nonce, deadline: a.deadline })
    const signature = await anvil.walletFor(signer).signTypedData({ account: signer, ...typed })
    return { to, amount: vaultUnits(a.amount), category, nonce: a.nonce, deadline: a.deadline, signature }
  }
  return { fx, adapter, chainId, sign }
}

const later = async (seconds = 3600): Promise<bigint> => (await anvil.publicClient.getBlock()).timestamp + BigInt(seconds)

const revertOf = async (adapter: PaymentAdapter, a: ApprovedPayment): Promise<string | null> => {
  const r = await adapter.dryRunApproved(a)
  return r.ok ? null : (r.revert.name ?? 'Unknown')
}

describe('the signed approval', () => {
  test('the typed data hashes to exactly what the vault contract computes', async () => {
    const { fx, chainId } = await setup()
    const fields = { chainId, vault: fx.vault, operator: fx.operator.address, to: fx.payees[0], amount: 8n * fx.unit, category: fx.category, nonce: 77n, deadline: await later() }
    const mine = hashTypedData(approvalTypedData(fields))
    const onchain = await anvil.publicClient.readContract({
      address: fx.vault,
      abi: erc20VaultAbi,
      functionName: 'hashApproval',
      args: [fx.operator.address, fields.to, fields.amount, approvalTypedData(fields).message.category, fields.nonce, fields.deadline],
    })
    assert.equal(mine, onchain)
  })

  test('a rejection is a different type, so it can never be used as an approval', async () => {
    const { fx, chainId } = await setup()
    const rejection = rejectionTypedData({ chainId, vault: fx.vault, approvalId: `0x${'ab'.repeat(32)}`, nonce: 5n })
    assert.equal(rejection.primaryType, 'PaymentRejection')
    const asJson = jsonTypedData(rejection)
    assert.equal(asJson.message.nonce, '5')
  })

  test('an approval above the ceiling pays, and the payment is marked approved', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 20n, daily: 30n, categoryCap: 30n, funded: 100n })
    const approval = await sign(fx.owner, { amount: 8n * fx.unit, nonce: 1n, deadline: await later() })
    assert.deepEqual(await adapter.dryRunApproved(approval), { ok: true })
    const before = await adapter.balance()
    const sent = await adapter.payApproved(approval)
    assert.match(sent.txHash, /^0x[0-9a-f]{64}$/)
    assert.equal(before - (await adapter.balance()), 8n * fx.unit)
    // Without an approval the same amount is still refused.
    const plain = await adapter.dryRun(fx.payees[0], vaultUnits(8n * fx.unit), fx.category)
    assert.equal(plain.ok, false)
    assert.equal(plain.ok ? null : plain.revert.name, 'AboveCeiling')
  })

  test('a nonce cannot be used twice', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 40n, daily: 60n, categoryCap: 60n })
    const approval = await sign(fx.owner, { amount: 8n * fx.unit, nonce: 2n, deadline: await later() })
    await adapter.payApproved(approval)
    assert.equal(await revertOf(adapter, approval), 'ApprovalAlreadyUsed')
  })

  test('a signature from anyone but the owner is refused', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 20n, daily: 30n, categoryCap: 30n })
    const byOperator = await sign(fx.operator, { amount: 8n * fx.unit, nonce: 3n, deadline: await later() })
    assert.equal(await revertOf(adapter, byOperator), 'InvalidApprovalSignature')
    const byGuardian = await sign(fx.guardian, { amount: 8n * fx.unit, nonce: 4n, deadline: await later() })
    assert.equal(await revertOf(adapter, byGuardian), 'InvalidApprovalSignature')
  })

  test('changing the payee, amount, category, nonce or deadline voids the signature', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 40n, daily: 60n, categoryCap: 60n })
    const deadline = await later()
    const good = await sign(fx.owner, { amount: 8n * fx.unit, nonce: 5n, deadline })
    assert.equal(await revertOf(adapter, { ...good, to: fx.payees[1] }), 'InvalidApprovalSignature')
    assert.equal(await revertOf(adapter, { ...good, amount: vaultUnits(9n * fx.unit) }), 'InvalidApprovalSignature')
    assert.equal(await revertOf(adapter, { ...good, nonce: 6n }), 'InvalidApprovalSignature')
    assert.equal(await revertOf(adapter, { ...good, deadline: deadline + 1n }), 'InvalidApprovalSignature')
    assert.equal(await revertOf(adapter, { ...good, category: 'something-else' }), 'InvalidApprovalSignature')
    assert.equal(await revertOf(adapter, good), null)
  })

  test('an expired approval is refused', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 20n, daily: 30n, categoryCap: 30n })
    const approval = await sign(fx.owner, { amount: 8n * fx.unit, nonce: 7n, deadline: await later(60) })
    await anvil.increaseTime(120)
    assert.equal(await revertOf(adapter, approval), 'ApprovalExpired')
  })

  test('freeze, the allowlist, the session and every budget still apply', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 10n, daily: 12n, categoryCap: 30n })
    // Over the hourly budget even with an approval.
    const tooBig = await sign(fx.owner, { amount: 11n * fx.unit, nonce: 8n, deadline: await later() })
    assert.equal(await revertOf(adapter, tooBig), 'HourlyCapExceeded')
    // A payee that is not on the allowlist.
    const stranger = (await anvil.newAccount(0n)).address
    const toStranger = await sign(fx.owner, { to: stranger, amount: 8n * fx.unit, nonce: 9n, deadline: await later() })
    assert.equal(await revertOf(adapter, toStranger), 'PayeeNotAllowed')
    // Frozen.
    const ok = await sign(fx.owner, { amount: 8n * fx.unit, nonce: 10n, deadline: await later() })
    assert.equal(await revertOf(adapter, ok), null)
    const guardian = anvil.walletFor(fx.guardian)
    const frozen = await guardian.writeContract({ address: fx.vault, abi: erc20VaultAbi, functionName: 'freeze', account: fx.guardian, chain: anvil.chain })
    await anvil.publicClient.waitForTransactionReceipt({ hash: frozen })
    assert.equal(await revertOf(adapter, ok), 'VaultFrozen')
  })

  test('the owner can cancel an approval that has not been used', async () => {
    const { fx, adapter, sign } = await setup({ ceiling: 5n, hourly: 20n, daily: 30n, categoryCap: 30n })
    const approval = await sign(fx.owner, { amount: 8n * fx.unit, nonce: 11n, deadline: await later() })
    const hash = await anvil.walletFor(fx.owner).writeContract({ address: fx.vault, abi: erc20VaultAbi, functionName: 'cancelApproval', args: [11n], account: fx.owner, chain: anvil.chain })
    await anvil.publicClient.waitForTransactionReceipt({ hash })
    assert.equal(await revertOf(adapter, approval), 'ApprovalAlreadyUsed')
  })
})
