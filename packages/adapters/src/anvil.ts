// Test helper: start a throwaway Anvil node and deploy the real vault contracts to it.
import { spawn, type ChildProcess } from 'node:child_process'
import { createPublicClient, createTestClient, createWalletClient, defineChain, http } from 'viem'
import type { Account, Address, Chain, PublicClient, WalletClient } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { loadNetwork, type NetworkConfig } from '@config'
import { loadArtifact } from './artifacts'
import { categoryId } from './category'
import { erc20VaultAbi } from './generated/abis'

export interface Anvil {
  url: string
  chain: Chain
  publicClient: PublicClient
  stop: () => void
  newAccount: (ethBalance?: bigint) => Promise<Account>
  setBalance: (address: Address, value: bigint) => Promise<void>
  walletFor: (account: Account) => WalletClient
  /** Move chain time forward and mine one block so the new time takes effect. */
  increaseTime: (seconds: number) => Promise<void>
}

export async function startAnvil(chainId: number): Promise<Anvil> {
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  const url = `http://127.0.0.1:${port}`
  const proc: ChildProcess = spawn('anvil', ['--port', String(port), '--chain-id', String(chainId), '--silent'], {
    stdio: 'ignore',
  })
  const chain = defineChain({
    id: chainId,
    name: `anvil-${chainId}`,
    nativeCurrency: { name: 'Test', symbol: 'TST', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  })
  const publicClient = createPublicClient({ chain, transport: http(url) }) as PublicClient
  const testClient = createTestClient({ chain, mode: 'anvil', transport: http(url) })

  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      await publicClient.getChainId()
      break
    } catch {
      if (Date.now() > deadline) {
        proc.kill()
        throw new Error('anvil did not start. Is it installed?')
      }
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  return {
    url,
    chain,
    publicClient,
    stop: () => proc.kill(),
    setBalance: (address, value) => testClient.setBalance({ address, value }),
    newAccount: async (ethBalance = 10n ** 21n) => {
      const account = privateKeyToAccount(generatePrivateKey())
      await testClient.setBalance({ address: account.address, value: ethBalance })
      return account
    },
    walletFor: (account) => createWalletClient({ account, chain, transport: http(url) }),
    increaseTime: async (seconds) => {
      await testClient.increaseTime({ seconds })
      await testClient.mine({ blocks: 1 })
    },
  }
}

export async function deploy(
  anvil: Anvil,
  deployer: Account,
  contract: string,
  args: readonly unknown[],
): Promise<Address> {
  const artifact = loadArtifact(contract)
  const hash = await anvil.walletFor(deployer).deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args,
    account: deployer,
    chain: anvil.chain,
  })
  const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash })
  if (!receipt.contractAddress) throw new Error(`${contract} deployment failed`)
  return receipt.contractAddress
}

export interface Erc20Fixture {
  anvil: Anvil
  cfg: NetworkConfig
  owner: Account
  operator: Account
  guardian: Account
  funder: Account
  /** Two allowlisted payees. */
  payees: [Address, Address]
  token: Address
  vault: Address
  /** One whole token in smallest units. */
  unit: bigint
  category: string
}

/** A funded ERC-20 vault on Anvil with a category and two allowlisted payees. Amounts are whole tokens. */
export async function setupErc20Vault(
  anvil: Anvil,
  o: { ceiling?: bigint; hourly?: bigint; daily?: bigint; categoryCap?: bigint; funded?: bigint } = {},
): Promise<Erc20Fixture> {
  const owner = await anvil.newAccount()
  const operator = await anvil.newAccount()
  const guardian = await anvil.newAccount()
  const funder = await anvil.newAccount()
  const payees: [Address, Address] = [(await anvil.newAccount(0n)).address, (await anvil.newAccount(0n)).address]
  const decimals = loadNetwork({ PHOENIX_NETWORK: 'local' }).stablecoin.decimals
  const unit = 10n ** BigInt(decimals)
  const token = await deploy(anvil, owner, 'MockUSDC', [decimals])
  const cfg = loadNetwork({ PHOENIX_NETWORK: 'local', PHOENIX_STABLECOIN_ADDRESS: token })
  const block = await anvil.publicClient.getBlock()
  const vault = await deploy(anvil, owner, 'PhoenixVaultErc20', [
    owner.address,
    operator.address,
    guardian.address,
    (o.ceiling ?? 5n) * unit,
    block.timestamp + 86_400n * 30n,
    (o.hourly ?? 10n) * unit,
    (o.daily ?? 15n) * unit,
    token,
  ])
  const ownerWallet = anvil.walletFor(owner)
  const send = async (hash: `0x${string}`) => anvil.publicClient.waitForTransactionReceipt({ hash })
  const category = 'api-calls'
  await send(
    await ownerWallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'setCategory', args: [categoryId(category), (o.categoryCap ?? 15n) * unit], account: owner, chain: anvil.chain }),
  )
  for (const payee of payees) {
    await send(await ownerWallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'setAllowed', args: [payee, true], account: owner, chain: anvil.chain }))
  }
  const tokenAbi = [
    { type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [] },
    { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  ] as const
  const funded = (o.funded ?? 100n) * unit
  const funderWallet = anvil.walletFor(funder)
  await send(await funderWallet.writeContract({ address: token, abi: tokenAbi, functionName: 'mint', args: [funder.address, funded], account: funder, chain: anvil.chain }))
  await send(await funderWallet.writeContract({ address: token, abi: tokenAbi, functionName: 'approve', args: [vault, funded], account: funder, chain: anvil.chain }))
  await send(await funderWallet.writeContract({ address: vault, abi: erc20VaultAbi, functionName: 'fund', args: [funded], account: funder, chain: anvil.chain }))
  return { anvil, cfg, owner, operator, guardian, funder, payees, token, vault, unit, category }
}
