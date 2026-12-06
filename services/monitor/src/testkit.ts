// Shared helpers for the monitor's tests: a vault on Anvil, a memory alert channel, a monitor factory.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Address, PublicClient } from 'viem'
import { categoryId, erc20VaultAbi, type Erc20Fixture } from '@phoenix/adapters'
import { JsonStore, createLogger, silentLogger } from '@phoenix/common'
import { AlertDispatcher } from './dispatcher'
import { Freezer } from './freezer'
import { Monitor, type MonitorSettings } from './monitor'
import { emptyState, type Alert, type Channel, type MonitorState } from './types'

export interface MemoryChannel extends Channel {
  sent: Alert[]
}

export function memoryChannel(name = 'memory'): MemoryChannel {
  const sent: Alert[] = []
  return { name, sent, send: (alert) => (sent.push(alert), Promise.resolve()) }
}

export const kinds = (channel: MemoryChannel, kind: Alert['kind']) => channel.sent.filter((a) => a.kind === kind)

export function tempStateFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'phoenix-monitor-')), 'state.json')
}

export function settingsFor(fx: Erc20Fixture, over: Partial<MonitorSettings> = {}): MonitorSettings {
  return {
    maxLogRange: 1000,
    infoMin: fx.unit,
    alertMaxAgeSeconds: 86_400,
    autoFreeze: { enabled: false, n: 5, windowMinutes: 10, onBlocked: false },
    blocked: { n: 3, windowMinutes: 10 },
    coldStartLookback: 5000n,
    confirmations: 0n,
    maxChunksPerTick: 50,
    ...over,
  }
}

export function makeMonitor(
  fx: Erc20Fixture,
  o: {
    stateFile: string
    channel: Channel
    settings?: Partial<MonitorSettings>
    publicClient?: PublicClient
    withFreezer?: boolean
    now?: () => number
    logLines?: string[]
  },
) {
  const publicClient = o.publicClient ?? fx.anvil.publicClient
  const logger = o.logLines ? createLogger({ sink: (l) => o.logLines?.push(l) }) : silentLogger
  const store = new JsonStore<MonitorState>(o.stateFile, emptyState)
  const dispatcher = new AlertDispatcher([o.channel], () => store.data, logger, o.now)
  const freezer = o.withFreezer
    ? new Freezer({ publicClient, wallet: fx.anvil.walletFor(fx.guardian), account: fx.guardian, vault: fx.vault, logger })
    : null
  const monitor = new Monitor({
    cfg: fx.cfg,
    vault: fx.vault,
    startBlock: null,
    publicClient,
    store,
    dispatcher,
    freezer,
    logger,
    settings: settingsFor(fx, o.settings),
    now: o.now,
  })
  return { monitor, store, dispatcher, freezer }
}

/** Operator pays `to` whole tokens under the fixture's category and waits for the block. */
export async function pay(fx: Erc20Fixture, to: Address, whole: bigint): Promise<void> {
  const hash = await fx.anvil.walletFor(fx.operator).writeContract({
    address: fx.vault,
    abi: erc20VaultAbi,
    functionName: 'pay',
    args: [to, whole * fx.unit, categoryId(fx.category)],
    account: fx.operator,
    chain: fx.anvil.chain,
  })
  await fx.anvil.publicClient.waitForTransactionReceipt({ hash })
}

export async function isFrozen(fx: Erc20Fixture): Promise<boolean> {
  return fx.anvil.publicClient.readContract({ address: fx.vault, abi: erc20VaultAbi, functionName: 'frozen' })
}
