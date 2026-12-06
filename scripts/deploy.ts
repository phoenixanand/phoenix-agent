// Deploy a PhoenixVault to the active network, using your own key as the owner.
//
//   bun run deploy --network arc-testnet [--dry-run] [--fund-operator 5] [--fund-guardian 1] [--force]
//
// Reads DEPLOYER_PRIVATE_KEY from .env (never from the command line). Generates the operator and
// guardian keys the first time and saves them to .env. Keys are never printed.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, http, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { formatUnitsExact, parseUnitsExact } from '@/onchain-money'
import {
  NETWORK_NAMES,
  addressUrl,
  isNetworkName,
  loadNetwork,
  requirePaymentAsset,
  txUrl,
  type NetworkName,
} from '@config'
import { assertWholeUnits, chainFor, erc20VaultAbi, formatVaultAmount, rpcValueScale, vaultUnits } from '@phoenix/adapters'
import { loadArtifact } from '../packages/adapters/src/artifacts'
import { DeployInputError, ensureRoleKey, loadValues, readKey, sessionExpiry } from './deploy-lib'

export interface DeployOptions {
  network: NetworkName
  dryRun?: boolean
  force?: boolean
  fundOperator?: string
  fundGuardian?: string
  env?: Record<string, string | undefined>
  log?: (line: string) => void
  envPath?: URL
  valuesPath?: URL
  outDir?: URL
}

export interface DeploymentRecord {
  network: NetworkName
  chainId: number
  kind: 'erc20' | 'native'
  vault: Address
  owner: Address
  operator: Address
  guardian: Address
  token: Address | null
  unitScale: string | null
  deployTxHash: Hex
  blockNumber: string
  deployedAt: string
  settings: {
    ceiling: string
    hourlyCap: string
    dailyCap: string
    sessionExpiry: number
    categories: { name: string; cap: string }[]
    payees: Address[]
  }
  links: { vault: string | null; deployTx: string | null }
}

const ROOT = new URL('../', import.meta.url)

export function deploymentPath(network: NetworkName, outDir = new URL('deployments/', ROOT)): URL {
  return new URL(`${network}.json`, outDir)
}

export async function runDeploy(opts: DeployOptions): Promise<DeploymentRecord | null> {
  const env = opts.env ?? process.env
  const log = opts.log ?? ((line: string) => console.log(line))
  const envPath = opts.envPath ?? new URL('.env', ROOT)
  const outDir = opts.outDir ?? new URL('deployments/', ROOT)

  const cfg = loadNetwork({ ...env, PHOENIX_NETWORK: opts.network })
  const values = loadValues(cfg, opts.valuesPath ?? new URL(`deploy/${opts.network}.json`, ROOT))
  const asset = requirePaymentAsset(cfg)

  const deployerKey = readKey('DEPLOYER_PRIVATE_KEY', env)
  if (!deployerKey) throw new DeployInputError('DEPLOYER_PRIVATE_KEY is not set. Add it to .env, then run again.')
  const owner = privateKeyToAccount(deployerKey)
  const operator = privateKeyToAccount(ensureRoleKey('OPERATOR_PRIVATE_KEY', envPath, env))
  const guardian = privateKeyToAccount(ensureRoleKey('GUARDIAN_PRIVATE_KEY', envPath, env))
  if (new Set([owner.address, operator.address, guardian.address].map((a) => a.toLowerCase())).size !== 3) {
    throw new DeployInputError('owner, operator and guardian must be three different keys')
  }

  const existing = deploymentPath(opts.network, outDir)
  if (existsSync(existing) && !opts.force && !opts.dryRun) {
    throw new DeployInputError(`${opts.network} is already deployed (see deployments/${opts.network}.json). Use --force to deploy a new vault.`)
  }

  const chain = chainFor(cfg)
  const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl) })
  const wallet = createWalletClient({ account: owner, chain, transport: http(cfg.rpcUrl) })

  log(`network   ${cfg.name} (chain ${cfg.chainId})`)
  const rpcChain = await publicClient.getChainId()
  if (rpcChain !== cfg.chainId) throw new DeployInputError(`RPC is on chain ${rpcChain}, config says ${cfg.chainId}`)
  log(`owner     ${owner.address}`)
  log(`operator  ${operator.address}`)
  log(`guardian  ${guardian.address}`)

  const ownerBalance = await publicClient.getBalance({ address: owner.address })
  // Gas is the chain's native view (18 decimals), which is not the vault's unit on Arc.
  log(`owner gas balance: ${formatUnitsExact(ownerBalance, cfg.nativeToken.decimals)} ${cfg.nativeToken.symbol}`)
  const dec = (v: bigint) => formatVaultAmount(cfg, vaultUnits(v))
  log(
    `limits    ceiling ${dec(values.ceiling)}, hourly ${dec(values.hourlyCap)}, daily ${dec(values.dailyCap)}, session ${values.sessionDays} days`,
  )
  for (const c of values.categories) log(`category  ${c.name} cap ${dec(c.cap)}`)

  if (opts.dryRun) {
    log('dry run: nothing was sent')
    return null
  }
  if (ownerBalance === 0n) {
    throw new DeployInputError(
      `the owner address ${owner.address} has no ${cfg.nativeToken.symbol} for gas.${cfg.faucetUrl ? ` Get some at ${cfg.faucetUrl}` : ''}`,
    )
  }

  const send = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error(`transaction ${hash} failed onchain`)
    return receipt
  }

  // The payment token. A local node has none, so a test token is deployed for it.
  let token: Address | null = null
  if (asset.kind === 'erc20') {
    token = asset.address as Address
  }

  const latest = await publicClient.getBlock()
  const expiry = sessionExpiry(latest.timestamp, values.sessionDays)
  const commonArgs = [
    owner.address,
    operator.address,
    guardian.address,
    values.ceiling,
    expiry,
    values.hourlyCap,
    values.dailyCap,
  ] as const
  const contract = asset.kind === 'erc20' ? 'PhoenixVaultErc20' : 'PhoenixVaultNative'
  const artifact = loadArtifact(contract)
  // The vault already counts in the unit the EVM reports (tinybar on Hedera), so its optional
  // unit-multiple check is switched off with 1.
  const lastArg = asset.kind === 'erc20' ? token : 1n

  log(`deploying ${contract} ...`)
  const deployHash = await wallet.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args: [...commonArgs, lastArg],
  })
  const deployReceipt = await send(deployHash)
  const vault = deployReceipt.contractAddress
  if (!vault) throw new Error('deployment returned no contract address')
  // Some RPCs (Hedera's relay) serve the receipt a moment before they serve the new contract's code.
  let code: Hex | undefined
  for (let attempt = 0; attempt < 10 && (!code || code === '0x'); attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500))
    code = await publicClient.getCode({ address: vault })
  }
  if (!code || code === '0x') throw new Error(`no contract code at ${vault} after waiting`)
  log(`vault     ${vault}`)

  // Read the settings back so a wrong argument is caught now, not on the first payment.
  const read = <F extends 'owner' | 'operator' | 'guardian' | 'perPaymentCeiling' | 'sessionExpiry' | 'hourlyCap' | 'dailyCap'>(
    functionName: F,
  ) => publicClient.readContract({ address: vault, abi: erc20VaultAbi, functionName })
  const onchain = {
    owner: await read('owner'),
    operator: await read('operator'),
    guardian: await read('guardian'),
    ceiling: await read('perPaymentCeiling'),
    expiry: await read('sessionExpiry'),
    hourly: await read('hourlyCap'),
    daily: await read('dailyCap'),
  }
  const same =
    onchain.owner === owner.address &&
    onchain.operator === operator.address &&
    onchain.guardian === guardian.address &&
    onchain.ceiling === values.ceiling &&
    BigInt(onchain.expiry) === expiry &&
    onchain.hourly === values.hourlyCap &&
    onchain.daily === values.dailyCap
  if (!same) throw new Error('the deployed vault does not match the intended settings')
  log('settings read back from the chain match')

  for (const c of values.categories) {
    await send(
      await wallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'setCategory', args: [c.id, c.cap] }),
    )
    log(`category ${c.name} set`)
  }
  for (const p of values.payees) {
    await send(
      await wallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'setAllowed', args: [p, true] }),
    )
    log(`payee ${p} allowed`)
  }

  for (const [label, amount, to] of [
    ['operator', opts.fundOperator, operator.address],
    ['guardian', opts.fundGuardian, guardian.address],
  ] as const) {
    if (!amount) continue
    const value = parseUnitsExact(amount, cfg.nativeToken.decimals)
    assertWholeUnits(value, rpcValueScale(cfg))
    await send(await wallet.sendTransaction({ to, value }))
    log(`sent ${amount} ${cfg.nativeToken.symbol} to the ${label} for gas`)
  }

  const record: DeploymentRecord = {
    network: cfg.name,
    chainId: cfg.chainId,
    kind: asset.kind,
    vault,
    owner: owner.address,
    operator: operator.address,
    guardian: guardian.address,
    token,
    unitScale: asset.kind === 'native' ? '1' : null,
    deployTxHash: deployHash,
    blockNumber: deployReceipt.blockNumber.toString(),
    deployedAt: new Date().toISOString(),
    settings: {
      ceiling: dec(values.ceiling),
      hourlyCap: dec(values.hourlyCap),
      dailyCap: dec(values.dailyCap),
      sessionExpiry: Number(expiry),
      categories: values.categories.map((c) => ({ name: c.name, cap: dec(c.cap) })),
      payees: values.payees,
    },
    links: { vault: addressUrl(cfg, vault), deployTx: txUrl(cfg, deployHash) },
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(deploymentPath(opts.network, outDir), JSON.stringify(record, null, 2) + '\n')
  log(`saved deployments/${opts.network}.json`)
  if (record.links.vault) log(`explorer  ${record.links.vault}`)
  if (record.links.deployTx) log(`deploy tx ${record.links.deployTx}`)

  const opBalance = await publicClient.getBalance({ address: operator.address })
  if (opBalance === 0n) {
    log(`next: send gas to the operator ${operator.address} so it can pay${cfg.faucetUrl ? ` (faucet: ${cfg.faucetUrl})` : ''}`)
  }
  return record
}

type CliArgs = Omit<Partial<DeployOptions>, 'network'> & { network?: string }

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--force') out.force = true
    else if (a === '--network') out.network = argv[++i]
    else if (a === '--fund-operator') out.fundOperator = argv[++i]
    else if (a === '--fund-guardian') out.fundGuardian = argv[++i]
    else throw new DeployInputError(`unknown option ${a}`)
  }
  return out
}

if (process.argv[1]?.endsWith('scripts/deploy.ts')) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const network = args.network ?? process.env.PHOENIX_NETWORK ?? ''
    if (!isNetworkName(network)) {
      throw new DeployInputError(`--network must be one of: ${NETWORK_NAMES.join(', ')}`)
    }
    const { network: _ignored, ...rest } = args
    await runDeploy({ ...rest, network })
  } catch (err) {
    console.error(`deploy failed: ${err instanceof Error ? err.message : 'unknown error'}`)
    process.exit(1)
  }
}
