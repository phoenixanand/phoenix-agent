import { parseAbi, type Account, type Address, type PublicClient, type WalletClient } from 'viem'
import { requirePaymentAsset, type NetworkConfig } from '@config'
import { categoryId } from './category'
import { erc20VaultAbi } from './generated/abis'
import { AdapterError, explainRevert, isContractRevert } from './revert'
import { vaultUnits, type ApprovedPayment, type DryRunResult, type PaymentAdapter, type TxResult, type VaultUnits } from './types'

const tokenAbi = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
])

export interface Erc20AdapterDeps {
  cfg: NetworkConfig
  vault: Address
  publicClient: PublicClient
  /** Signs pay(). Must be the vault operator. */
  operatorClient?: WalletClient
  /** Signs approve() and fund(). Any account that holds the token. */
  funderClient?: WalletClient
  receiptTimeoutMs?: number
}

/** Arc: pays and funds through the USDC ERC-20 interface. Amounts are 6-decimal token units. */
export class Erc20UsdcAdapter implements PaymentAdapter {
  readonly kind = 'erc20' as const
  private readonly token: Address
  private readonly decimals: number
  private verified: Promise<void> | null = null

  constructor(private readonly deps: Erc20AdapterDeps) {
    const asset = requirePaymentAsset(deps.cfg)
    if (asset.kind !== 'erc20') {
      throw new AdapterError(`${deps.cfg.name} pays in ${asset.symbol} natively; use NativeHbarAdapter`)
    }
    this.token = asset.address as Address
    this.decimals = asset.decimals
  }

  async pay(to: Address, amount: VaultUnits, category: string): Promise<TxResult> {
    const { wallet, account } = this.signer(this.deps.operatorClient, 'operator')
    await this.verify()
    const { publicClient, vault } = this.deps
    try {
      const { request } = await publicClient.simulateContract({
        address: vault,
        abi: erc20VaultAbi,
        functionName: 'pay',
        args: [to, amount, categoryId(category)],
        account,
      })
      return await this.send(() => wallet.writeContract(request))
    } catch (err) {
      throw this.wrap('pay', err)
    }
  }

  async dryRun(to: Address, amount: VaultUnits, category: string): Promise<DryRunResult> {
    const { account } = this.signer(this.deps.operatorClient, 'operator')
    await this.verify()
    try {
      await this.deps.publicClient.simulateContract({
        address: this.deps.vault,
        abi: erc20VaultAbi,
        functionName: 'pay',
        args: [to, amount, categoryId(category)],
        account,
      })
      return { ok: true }
    } catch (err) {
      if (isContractRevert(err)) return { ok: false, revert: explainRevert(err) }
      throw this.wrap('dry-run', err)
    }
  }

  async payApproved(approval: ApprovedPayment): Promise<TxResult> {
    const { wallet, account } = this.signer(this.deps.operatorClient, 'operator')
    await this.verify()
    const { publicClient, vault } = this.deps
    try {
      const { request } = await publicClient.simulateContract({
        address: vault,
        abi: erc20VaultAbi,
        functionName: 'payApproved',
        args: [approval.to, approval.amount, categoryId(approval.category), approval.nonce, approval.deadline, approval.signature],
        account,
      })
      return await this.send(() => wallet.writeContract(request))
    } catch (err) {
      throw this.wrap('payApproved', err)
    }
  }

  async dryRunApproved(approval: ApprovedPayment): Promise<DryRunResult> {
    const { account } = this.signer(this.deps.operatorClient, 'operator')
    await this.verify()
    try {
      await this.deps.publicClient.simulateContract({
        address: this.deps.vault,
        abi: erc20VaultAbi,
        functionName: 'payApproved',
        args: [approval.to, approval.amount, categoryId(approval.category), approval.nonce, approval.deadline, approval.signature],
        account,
      })
      return { ok: true }
    } catch (err) {
      if (isContractRevert(err)) return { ok: false, revert: explainRevert(err) }
      throw this.wrap('dry-run', err)
    }
  }

  async balance(): Promise<VaultUnits> {
    await this.verify()
    const raw = await this.deps.publicClient.readContract({
      address: this.deps.vault,
      abi: erc20VaultAbi,
      functionName: 'balance',
    })
    return vaultUnits(raw)
  }

  /** Approves exactly `amount` when the allowance is short, then funds. Never approves more. */
  async fund(amount: VaultUnits): Promise<TxResult> {
    const { wallet, account } = this.signer(this.deps.funderClient, 'funder')
    await this.verify()
    const { publicClient, vault } = this.deps
    const funder = account.address
    try {
      const held = await publicClient.readContract({
        address: this.token,
        abi: tokenAbi,
        functionName: 'balanceOf',
        args: [funder],
      })
      if (held < amount) throw new AdapterError(`funder holds ${held} but needs ${amount}`)

      const allowance = await publicClient.readContract({
        address: this.token,
        abi: tokenAbi,
        functionName: 'allowance',
        args: [funder, vault],
      })
      let approvalTxHash: TxResult['txHash'] | undefined
      if (allowance < amount) {
        const approveHash = await wallet.writeContract({
          address: this.token,
          abi: tokenAbi,
          functionName: 'approve',
          args: [vault, amount],
          account,
          chain: wallet.chain,
        })
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: approveHash,
          timeout: this.deps.receiptTimeoutMs,
        })
        if (receipt.status !== 'success') throw new AdapterError('approval transaction failed')
        approvalTxHash = approveHash
      }

      const { request } = await publicClient.simulateContract({
        address: vault,
        abi: erc20VaultAbi,
        functionName: 'fund',
        args: [amount],
        account,
      })
      const result = await this.send(() => wallet.writeContract(request))
      return approvalTxHash ? { ...result, approvalTxHash } : result
    } catch (err) {
      throw this.wrap('fund', err)
    }
  }

  /** Fail closed: the vault, token and chain must all match config before any money moves. */
  private verify(): Promise<void> {
    this.verified ??= this.runVerify().catch((err: unknown) => {
      this.verified = null
      throw err
    })
    return this.verified
  }

  private async runVerify(): Promise<void> {
    const { publicClient, vault, cfg } = this.deps
    const chainId = await publicClient.getChainId()
    if (chainId !== cfg.chainId) {
      throw new AdapterError(`RPC is on chain ${chainId}, config says ${cfg.chainId} (${cfg.name})`)
    }
    const vaultToken = await publicClient.readContract({ address: vault, abi: erc20VaultAbi, functionName: 'token' })
    if (vaultToken.toLowerCase() !== this.token.toLowerCase()) {
      throw new AdapterError(`vault pays ${vaultToken}, config expects ${this.token}`)
    }
    const decimals = await publicClient.readContract({ address: this.token, abi: tokenAbi, functionName: 'decimals' })
    if (decimals !== this.decimals) {
      throw new AdapterError(`token has ${decimals} decimals, config expects ${this.decimals}`)
    }
  }

  private async send(submit: () => Promise<`0x${string}`>): Promise<TxResult> {
    const txHash = await submit()
    const receipt = await this.deps.publicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: this.deps.receiptTimeoutMs,
    })
    if (receipt.status !== 'success') throw new AdapterError(`transaction ${txHash} reverted onchain`)
    return { txHash, blockNumber: receipt.blockNumber }
  }

  private signer(wallet: WalletClient | undefined, role: string): { wallet: WalletClient; account: Account } {
    if (!wallet?.account) throw new AdapterError(`no ${role} account configured`)
    return { wallet, account: wallet.account }
  }

  private wrap(action: string, err: unknown): AdapterError {
    if (err instanceof AdapterError) return err
    const revert = explainRevert(err)
    return new AdapterError(`${action} failed: ${revert.name ?? revert.message}`, revert)
  }
}
