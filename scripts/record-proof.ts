// Writes the proof page data: docs/proof/<network>.json.
//
//   bun run proof --network arc-testnet [--live]
//   bun run proof --all [--live]
//   bun run proof --all --check        (CI: fail if a proof file is out of date; nothing is written)
//
// The proof is built from deployments/<network>.json and its smoke test result, with explorer links
// from config. With --live it also reads the vault from the chain and records what it found, and it
// fails (writes nothing) if the chain disagrees with the deployment record.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createPublicClient, http, type Address, type Hex } from 'viem'
import { NETWORK_NAMES, addressUrl, isNetworkName, loadNetwork, txUrl, type NetworkConfig, type NetworkName } from '@config'
import { chainFor, erc20VaultAbi, nativeVaultAbi } from '@phoenix/adapters'
import type { DeploymentRecord } from './deploy'

export interface SmokeFile {
  network: string
  vault: string
  ranAt: string
  steps: { name: string; ok: boolean; detail: string; txHash?: Hex }[]
}

export interface LiveCheck {
  checkedAt: string
  blockNumber: string
  codePresent: boolean
  deployTxSucceeded: boolean
  owner: Address
  operator: Address
  guardian: Address
  frozen: boolean
}

export interface Proof {
  network: NetworkName
  chainId: number
  kind: 'erc20' | 'native'
  unit: string
  vault: { address: Address; url: string | null }
  roles: { owner: Address; operator: Address; guardian: Address }
  deployment: { txHash: Hex; txUrl: string | null; block: string; at: string }
  limits: { perPaymentCeiling: string; hourlyCap: string; dailyCap: string; categories: { name: string; cap: string }[]; sessionExpiry: number }
  smoke: null | {
    ranAt: string
    passed: boolean
    steps: { name: string; ok: boolean; detail: string; txHash?: Hex; txUrl?: string | null }[]
  }
  live: LiveCheck | null
}

const ROOT = new URL('../', import.meta.url)
const proofUrl = (network: NetworkName) => new URL(`docs/proof/${network}.json`, ROOT)

export function buildProof(record: DeploymentRecord, smoke: SmokeFile | null, cfg: NetworkConfig, live: LiveCheck | null): Proof {
  if (record.network !== cfg.name) throw new Error('deployment record and config are for different networks')
  if (smoke && smoke.vault.toLowerCase() !== record.vault.toLowerCase()) {
    throw new Error('the smoke test result is for a different vault than the deployment record')
  }
  const unit = cfg.paymentAsset === 'native' ? cfg.nativeToken.symbol : cfg.stablecoin.symbol
  return {
    network: record.network,
    chainId: record.chainId,
    kind: record.kind,
    unit,
    vault: { address: record.vault, url: addressUrl(cfg, record.vault) },
    roles: { owner: record.owner, operator: record.operator, guardian: record.guardian },
    deployment: { txHash: record.deployTxHash, txUrl: txUrl(cfg, record.deployTxHash), block: record.blockNumber, at: record.deployedAt },
    limits: {
      perPaymentCeiling: record.settings.ceiling,
      hourlyCap: record.settings.hourlyCap,
      dailyCap: record.settings.dailyCap,
      categories: record.settings.categories,
      sessionExpiry: record.settings.sessionExpiry,
    },
    smoke: smoke && {
      ranAt: smoke.ranAt,
      passed: smoke.steps.length > 0 && smoke.steps.every((s) => s.ok),
      steps: smoke.steps.map((s) => ({ ...s, ...(s.txHash ? { txUrl: txUrl(cfg, s.txHash) } : {}) })),
    },
    live,
  }
}

async function liveCheck(record: DeploymentRecord, cfg: NetworkConfig): Promise<LiveCheck> {
  const client = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) })
  const abi = record.kind === 'native' ? nativeVaultAbi : erc20VaultAbi
  const [code, receipt, owner, operator, guardian, frozen, block] = await Promise.all([
    client.getCode({ address: record.vault }),
    client.getTransactionReceipt({ hash: record.deployTxHash }),
    client.readContract({ address: record.vault, abi, functionName: 'owner' }),
    client.readContract({ address: record.vault, abi, functionName: 'operator' }),
    client.readContract({ address: record.vault, abi, functionName: 'guardian' }),
    client.readContract({ address: record.vault, abi, functionName: 'frozen' }),
    client.getBlockNumber({ cacheTime: 0 }),
  ])
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const result: LiveCheck = {
    checkedAt: new Date().toISOString(),
    blockNumber: block.toString(),
    codePresent: code !== undefined && code !== '0x',
    deployTxSucceeded: receipt.status === 'success',
    owner,
    operator,
    guardian,
    frozen,
  }
  const problems = [
    !result.codePresent && 'no contract code at the vault address',
    !result.deployTxSucceeded && 'the deployment transaction did not succeed',
    !same(owner, record.owner) && 'owner on chain differs from the deployment record',
    !same(operator, record.operator) && 'operator on chain differs from the deployment record',
    !same(guardian, record.guardian) && 'guardian on chain differs from the deployment record',
  ].filter((p): p is string => typeof p === 'string')
  if (problems.length > 0) throw new Error(`${record.network}: ${problems.join('; ')}`)
  return result
}

const readJson = <T>(url: URL): T | null => (existsSync(url) ? (JSON.parse(readFileSync(url, 'utf8')) as T) : null)

/** Everything except the live block, which changes on every run. */
const stable = (p: Proof) => JSON.stringify({ ...p, live: p.live && { ...p.live, checkedAt: '', blockNumber: '', frozen: false } })

export async function recordProof(network: NetworkName, o: { live: boolean; check: boolean }): Promise<string> {
  const cfg = loadNetwork({ PHOENIX_NETWORK: network })
  const record = readJson<DeploymentRecord>(new URL(`deployments/${network}.json`, ROOT))
  if (!record) throw new Error(`no deployment for ${network}. Run "bun run deploy --network ${network}" first.`)
  const smoke = readJson<SmokeFile>(new URL(`deployments/${network}.smoke.json`, ROOT))
  const existing = readJson<Proof>(proofUrl(network))
  // Without --live, keep whatever live result is already recorded rather than dropping it.
  const live = o.live ? await liveCheck(record, cfg) : (existing?.live ?? null)
  const proof = buildProof(record, smoke, cfg, live)

  if (o.check) {
    if (!existing) throw new Error(`docs/proof/${network}.json is missing. Run "bun run proof --network ${network}".`)
    if (stable(existing) !== stable(proof)) throw new Error(`docs/proof/${network}.json is out of date. Run "bun run proof --network ${network}".`)
    return `${network}: proof is up to date`
  }
  mkdirSync(new URL('docs/proof/', ROOT), { recursive: true })
  writeFileSync(proofUrl(network), JSON.stringify(proof, null, 2) + '\n')
  return `${network}: wrote docs/proof/${network}.json${live ? ' (checked live)' : ''}`
}

if (process.argv[1]?.endsWith('scripts/record-proof.ts')) {
  const args = process.argv.slice(2)
  const flag = (name: string) => args.includes(name)
  const at = args.indexOf('--network')
  const named = at >= 0 ? args[at + 1] : undefined
  const targets: NetworkName[] = flag('--all') ? NETWORK_NAMES.filter((n) => n !== 'local') : named && isNetworkName(named) ? [named] : []
  if (targets.length === 0) {
    console.error(`usage: bun run proof --network <${NETWORK_NAMES.join('|')}> | --all  [--live] [--check]`)
    process.exit(2)
  }
  let failed = false
  for (const t of targets) {
    try {
      console.log(await recordProof(t, { live: flag('--live'), check: flag('--check') }))
    } catch (err) {
      failed = true
      console.error(`proof failed: ${err instanceof Error ? err.message : 'unknown error'}`)
    }
  }
  if (failed) process.exit(1)
}
