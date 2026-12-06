// Live check of a deployed vault with small amounts: fund, pay, blocked payments, freeze, unfreeze.
//
//   bun run smoke --network arc-testnet [--amount 0.1]
//
// Needs gas in the owner, operator and guardian accounts. Cleans up after itself (withdraws the
// remaining funds and removes the test payee). Never prints keys.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, http, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { formatUnitsExact } from '@/onchain-money'
import { NETWORK_NAMES, isNetworkName, loadNetwork, txUrl } from '@config'
import {
  AdapterError,
  chainFor,
  createAdapter,
  erc20VaultAbi,
  parseVaultAmount,
  vaultUnits,
} from '@phoenix/adapters'
import { DeployInputError, readKey } from './deploy-lib'
import { deploymentPath, type DeploymentRecord } from './deploy'

interface Step {
  name: string
  ok: boolean
  detail: string
  txHash?: Hex
}

export async function runSmoke(
  network: string,
  amountText = '0.1',
  env: Record<string, string | undefined> = process.env,
  outDir?: URL,
) {
  if (!isNetworkName(network)) throw new DeployInputError(`--network must be one of: ${NETWORK_NAMES.join(', ')}`)
  const cfg = loadNetwork({ ...env, PHOENIX_NETWORK: network })
  const file = deploymentPath(network, outDir)
  if (!existsSync(file)) throw new DeployInputError(`no deployment for ${network}. Run the deploy first.`)
  const record = JSON.parse(readFileSync(file, 'utf8')) as DeploymentRecord

  const keys = ['DEPLOYER_PRIVATE_KEY', 'OPERATOR_PRIVATE_KEY', 'GUARDIAN_PRIVATE_KEY'].map((n) => {
    const k = readKey(n, env)
    if (!k) throw new DeployInputError(`${n} is not set in .env`)
    return privateKeyToAccount(k)
  })
  const [owner, operator, guardian] = keys as [(typeof keys)[0], (typeof keys)[0], (typeof keys)[0]]
  if (owner.address !== record.owner || operator.address !== record.operator || guardian.address !== record.guardian) {
    throw new DeployInputError('the keys in .env do not match the deployed vault roles')
  }

  const chain = chainFor(cfg)
  const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl) })
  const wallet = (account: typeof owner) => createWalletClient({ account, chain, transport: http(cfg.rpcUrl) })
  const gas = async (label: string, a: typeof owner) => {
    const bal = await publicClient.getBalance({ address: a.address })
    if (bal === 0n) throw new DeployInputError(`the ${label} ${a.address} has no ${cfg.nativeToken.symbol} for gas`)
    console.log(`${label} gas: ${formatUnitsExact(bal, cfg.nativeToken.decimals)} ${cfg.nativeToken.symbol}`)
  }
  await gas('owner', owner)
  await gas('operator', operator)
  await gas('guardian', guardian)

  const adapter = createAdapter({
    cfg,
    vault: record.vault,
    publicClient,
    operatorClient: wallet(operator),
    funderClient: wallet(owner),
  })
  const amount = parseVaultAmount(cfg, amountText)
  const ceilingPlusOne = vaultUnits(parseVaultAmount(cfg, record.settings.ceiling) + 1n)
  const category = record.settings.categories[0]?.name
  if (!category) throw new DeployInputError('the vault has no category to test with')

  const steps: Step[] = []
  const record_ = (s: Step) => {
    steps.push(s)
    const link = s.txHash ? txUrl(cfg, s.txHash) : null
    console.log(`${s.ok ? 'PASS' : 'FAIL'}  ${s.name}: ${s.detail}${link ? `  ${link}` : ''}`)
  }
  const confirmed = async (send: () => Promise<Hex>, what: string) => {
    const hash = await send()
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error(`${what} failed onchain`)
    return hash
  }
  const ownerWallet = wallet(owner)
  const vault = record.vault
  const setAllowed = (allowed: boolean) =>
    confirmed(
      () => ownerWallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'setAllowed', args: [owner.address, allowed] }),
      'setAllowed',
    )
  const expectBlocked = async (name: string, expected: string, run: () => Promise<unknown>) => {
    try {
      await run()
      record_({ name, ok: false, detail: `expected ${expected} but the payment went through` })
    } catch (err) {
      const got = err instanceof AdapterError ? (err.revert?.name ?? err.message) : 'unexpected error'
      record_({ name, ok: got === expected, detail: `refused with ${got}` })
    }
  }

  try {
    const allow = await setAllowed(true)
    record_({ name: 'allow test payee', ok: true, detail: owner.address, txHash: allow })

    const fund = await adapter.fund(vaultUnits(amount * 4n))
    record_({ name: 'fund vault', ok: true, detail: `${amountText} x 4`, txHash: fund.txHash })

    const before = await adapter.balance()
    const paid = await adapter.pay(owner.address, amount, category)
    const after = await adapter.balance()
    record_({ name: 'pay within limits', ok: before - after === amount, detail: `vault balance fell by ${amountText}`, txHash: paid.txHash })

    await expectBlocked('payment above the ceiling', 'AboveCeiling', () => adapter.pay(owner.address, ceilingPlusOne, category))
    await expectBlocked('unknown category', 'UnknownCategory', () => adapter.pay(owner.address, amount, 'not-a-category'))
    await expectBlocked('payee not on the allowlist', 'PayeeNotAllowed', () => adapter.pay(guardian.address, amount, category))

    const freeze = await confirmed(
      () => wallet(guardian).writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'freeze' }),
      'freeze',
    )
    record_({ name: 'guardian freezes the vault', ok: true, detail: 'frozen', txHash: freeze })
    await expectBlocked('payment while frozen', 'VaultFrozen', () => adapter.pay(owner.address, amount, category))

    const unfreeze = await confirmed(
      () => ownerWallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'unfreeze' }),
      'unfreeze',
    )
    record_({ name: 'owner unfreezes the vault', ok: true, detail: 'unfrozen', txHash: unfreeze })
    const again = await adapter.pay(owner.address, amount, category)
    record_({ name: 'pay after unfreeze', ok: true, detail: 'accepted', txHash: again.txHash })
  } finally {
    // Always try to leave the vault clean, even after a failure.
    try {
      const left = await adapter.balance()
      if (left > 0n) {
        await confirmed(
          () => ownerWallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'withdraw', args: [owner.address, left] }),
          'withdraw',
        )
      }
      await setAllowed(false)
      console.log('cleanup: withdrew remaining funds and removed the test payee')
    } catch (err) {
      console.error(`cleanup failed: ${err instanceof Error ? err.message : 'unknown error'}`)
    }
  }

  const out = { network, vault: record.vault, ranAt: new Date().toISOString(), steps }
  writeFileSync(new URL(`${network}.smoke.json`, new URL('./', file)), JSON.stringify(out, null, 2) + '\n')
  const failed = steps.filter((s) => !s.ok).length
  console.log(failed === 0 ? `all ${steps.length} checks passed` : `${failed} of ${steps.length} checks FAILED`)
  return { steps, failed }
}

if (process.argv[1]?.endsWith('scripts/smoke.ts')) {
  try {
    const argv = process.argv.slice(2)
    const get = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined)
    const result = await runSmoke(get('--network') ?? process.env.PHOENIX_NETWORK ?? '', get('--amount'))
    process.exit(result.failed === 0 ? 0 : 1)
  } catch (err) {
    console.error(`smoke test failed: ${err instanceof Error ? err.message : 'unknown error'}`)
    process.exit(1)
  }
}
