import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { PublicClient } from 'viem'
import { erc20VaultAbi, setupErc20Vault, startAnvil, type Anvil } from '@phoenix/adapters'
import { isFrozen, kinds, makeMonitor, memoryChannel, pay, tempStateFile } from './testkit'

let anvil: Anvil
before(async () => {
  anvil = await startAnvil(31337)
})
after(() => anvil.stop())

describe('budget warnings', () => {
  test('a BudgetWarning produces exactly one alert, across repeats, restarts and replays', async () => {
    const fx = await setupErc20Vault(anvil, { hourly: 10n, daily: 100n, categoryCap: 100n, ceiling: 20n })
    const stateFile = tempStateFile()
    const channel = memoryChannel()
    const { monitor, store } = makeMonitor(fx, { stateFile, channel })

    await pay(fx, fx.payees[0], 8n) // 8 of 10 = exactly 80%
    await monitor.tick()
    assert.equal(kinds(channel, 'budget_warning').length, 1)
    assert.equal(kinds(channel, 'payment').length, 1)
    const warning = kinds(channel, 'budget_warning')[0]
    assert.equal(warning?.severity, 'warning')

    await monitor.tick()
    await monitor.tick()
    assert.equal(kinds(channel, 'budget_warning').length, 1, 'polling again must not repeat it')

    // A new process with the same state file sends nothing again.
    const restarted = memoryChannel()
    await makeMonitor(fx, { stateFile, channel: restarted }).monitor.tick()
    assert.equal(restarted.sent.length, 0)

    // Even if the cursor is lost and the whole history is read again, the saved keys stop repeats.
    store.data.cursor = '-1'
    store.save()
    const replayed = memoryChannel()
    await makeMonitor(fx, { stateFile, channel: replayed }).monitor.tick()
    assert.equal(replayed.sent.length, 0)
  })

  test('the next window alerts again', async () => {
    const fx = await setupErc20Vault(anvil, { hourly: 10n, daily: 100n, categoryCap: 100n, ceiling: 20n })
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel })
    await pay(fx, fx.payees[0], 8n)
    await monitor.tick()
    await anvil.increaseTime(3601)
    await pay(fx, fx.payees[0], 8n)
    await monitor.tick()
    const warnings = kinds(channel, 'budget_warning')
    assert.equal(warnings.length, 2)
    assert.notEqual(warnings[0]?.key, warnings[1]?.key)
  })

  test('below 80% there is no warning', async () => {
    const fx = await setupErc20Vault(anvil, { hourly: 10n, daily: 100n, categoryCap: 100n, ceiling: 20n })
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel })
    await pay(fx, fx.payees[0], 7n)
    await monitor.tick()
    assert.equal(kinds(channel, 'budget_warning').length, 0)
  })
})

describe('freeze alerts', () => {
  test('a freeze is critical and an unfreeze is info, each once', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel })
    const send = async (who: 'guardian' | 'owner', fn: 'freeze' | 'unfreeze') => {
      const account = fx[who]
      const hash = await anvil.walletFor(account).writeContract({ address: fx.vault, abi: erc20VaultAbi, functionName: fn, account, chain: anvil.chain })
      await anvil.publicClient.waitForTransactionReceipt({ hash })
    }
    await send('guardian', 'freeze')
    await send('owner', 'unfreeze')
    await monitor.tick()
    await monitor.tick()
    assert.equal(kinds(channel, 'frozen').length, 1)
    assert.equal(kinds(channel, 'frozen')[0]?.severity, 'critical')
    assert.equal(kinds(channel, 'unfrozen').length, 1)
    assert.equal(kinds(channel, 'unfrozen')[0]?.severity, 'info')
  })
})

describe('auto-freeze', () => {
  const rule = { enabled: true, n: 2, windowMinutes: 5, onBlocked: false }

  test('more than N payments to a new payee inside M minutes freezes the vault', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel, withFreezer: true, settings: { autoFreeze: rule } })
    for (let i = 0; i < 3; i++) await pay(fx, fx.payees[0], 1n)
    await monitor.tick()
    assert.equal(await isFrozen(fx), true)
    assert.equal(kinds(channel, 'auto_freeze').length, 1)
    assert.equal(kinds(channel, 'auto_freeze')[0]?.severity, 'critical')
    assert.match(kinds(channel, 'auto_freeze')[0]?.title ?? '', /frozen automatically/)
    await monitor.tick()
    assert.equal(kinds(channel, 'auto_freeze').length, 1, 'no second auto-freeze alert')
    assert.equal(kinds(channel, 'frozen').length, 1, 'the Frozen event itself alerts once')
  })

  test('exactly N payments does not freeze', async () => {
    const fx = await setupErc20Vault(anvil)
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel: memoryChannel(), withFreezer: true, settings: { autoFreeze: rule } })
    for (let i = 0; i < 2; i++) await pay(fx, fx.payees[0], 1n)
    await monitor.tick()
    assert.equal(await isFrozen(fx), false)
  })

  test('an established payee is not "new"', async () => {
    const fx = await setupErc20Vault(anvil)
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel: memoryChannel(), withFreezer: true, settings: { autoFreeze: rule } })
    await pay(fx, fx.payees[1], 1n)
    await anvil.increaseTime(400) // longer than the 5 minute window
    for (let i = 0; i < 3; i++) await pay(fx, fx.payees[1], 1n)
    await monitor.tick()
    assert.equal(await isFrozen(fx), false)
  })

  test('the rule stays off when disabled', async () => {
    const fx = await setupErc20Vault(anvil)
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel: memoryChannel(), withFreezer: true, settings: { autoFreeze: { ...rule, enabled: false } } })
    for (let i = 0; i < 4; i++) await pay(fx, fx.payees[0], 1n)
    await monitor.tick()
    assert.equal(await isFrozen(fx), false)
  })
})

describe('history and restarts', () => {
  test('old events fill the state but do not alert', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const stateFile = tempStateFile()
    await pay(fx, fx.payees[0], 2n)
    const twoHoursLater = () => Date.now() + 2 * 3600_000
    const { monitor, store } = makeMonitor(fx, { stateFile, channel, now: twoHoursLater, settings: { alertMaxAgeSeconds: 60 } })
    await monitor.tick()
    assert.equal(channel.sent.length, 0)
    assert.ok(store.data.payees[fx.payees[0].toLowerCase()], 'the payee is still learned')
    assert.notEqual(store.data.cursor, null)
  })

  test('after a restart only new blocks are read', async () => {
    const fx = await setupErc20Vault(anvil)
    const stateFile = tempStateFile()
    const calls: bigint[] = []
    const counting = {
      ...anvil.publicClient,
      getLogs: (args: Parameters<PublicClient['getLogs']>[0]) => {
        calls.push((args as { fromBlock: bigint }).fromBlock)
        return anvil.publicClient.getLogs(args)
      },
    } as PublicClient
    const first = makeMonitor(fx, { stateFile, channel: memoryChannel(), publicClient: counting })
    await pay(fx, fx.payees[0], 1n)
    await first.monitor.tick()
    const cursor = BigInt(first.store.data.cursor ?? '0')

    calls.length = 0
    const second = makeMonitor(fx, { stateFile, channel: memoryChannel(), publicClient: counting })
    await second.monitor.tick()
    assert.equal(calls.length, 0, 'nothing new, so no log query')
    await pay(fx, fx.payees[0], 1n)
    await second.monitor.tick()
    assert.deepEqual(calls, [cursor + 1n])
  })

  test('a log range the RPC refuses is shrunk until it is accepted', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const strict = {
      ...anvil.publicClient,
      getLogs: (args: Parameters<PublicClient['getLogs']>[0]) => {
        const { fromBlock, toBlock } = args as { fromBlock: bigint; toBlock: bigint }
        if (toBlock - fromBlock > 3n) return Promise.reject(new Error('block range exceeded the limit'))
        return anvil.publicClient.getLogs(args)
      },
    } as PublicClient
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel, publicClient: strict, settings: { maxLogRange: 40, maxChunksPerTick: 1000 } })
    for (let i = 0; i < 3; i++) await pay(fx, fx.payees[0], 2n)
    const { events } = await monitor.tick()
    assert.equal(kinds(channel, 'payment').length, 3)
    assert.ok(events >= 3)
  })
})

describe('blocked payment reports', () => {
  test('each one alerts, and a burst raises one critical alert', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel, settings: { blocked: { n: 3, windowMinutes: 10 } } })
    for (let i = 0; i < 4; i++) {
      await monitor.reportBlocked({ id: `r${i}`, to: fx.payees[0], amount: '9 USDC', category: 'api-calls', reason: 'AboveCeiling', message: 'AboveCeiling', at: Date.now() })
    }
    assert.equal(kinds(channel, 'blocked').length, 4)
    assert.equal(kinds(channel, 'blocked')[0]?.severity, 'warning')
    assert.equal(kinds(channel, 'blocked_repeated').length, 1)
    assert.equal(kinds(channel, 'blocked_repeated')[0]?.severity, 'critical')
  })

  test('the same report id alerts once', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel })
    const report = { id: 'same', to: fx.payees[0], amount: '1 USDC', category: 'x', reason: 'VaultFrozen', message: '', at: Date.now() }
    await monitor.reportBlocked(report)
    await monitor.reportBlocked(report)
    assert.equal(kinds(channel, 'blocked').length, 1)
  })
})

describe('payments waiting for the owner', () => {
  test('each request alerts once, with what it is and why, and never counts as blocked', async () => {
    const fx = await setupErc20Vault(anvil)
    const channel = memoryChannel()
    const { monitor } = makeMonitor(fx, { stateFile: tempStateFile(), channel, settings: { blocked: { n: 2, windowMinutes: 10 } } })
    const report = { id: '0xabc', to: fx.payees[0], amount: '8 USDC', category: 'api-calls', reasons: ['above_ceiling', 'verdict_warn'], expiresAt: '2026-12-06T16:00:00.000Z' }
    for (let i = 0; i < 3; i++) await monitor.reportApproval(report)
    await monitor.reportApproval({ ...report, id: '0xdef' })
    const alerts = kinds(channel, 'approval')
    assert.equal(alerts.length, 2)
    assert.equal(alerts[0]?.severity, 'warning')
    assert.match(alerts[0]?.body ?? '', /above the per-payment limit and the trust check flagged it/)
    // Asking for approval is not a refused payment: it must not feed the blocked-burst rule.
    assert.equal(kinds(channel, 'blocked').length, 0)
    assert.equal(kinds(channel, 'blocked_repeated').length, 0)
  })
})
