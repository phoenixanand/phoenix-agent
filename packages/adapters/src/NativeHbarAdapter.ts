import type { Account, Address, PublicClient, WalletClient } from 'viem'
import { requirePaymentAsset, type NetworkConfig } from '@config'
import { categoryId } from './category'
import { nativeVaultAbi } from './generated/abis'
import { AdapterError, explainRevert, isContractRevert } from './revert'
import { vaultUnits, type ApprovedPayment, type DryRunResult, type PaymentAdapter, type TxResult, type VaultUnits, type Weibar } from './types'
import { rpcValueScale, vaultUnitsToWeibar, weibarToVaultUnits } from './units'

export interface NativeAdapterDeps {
  cfg: NetworkConfig
  vault: Address
  publicClient: PublicClient
  /** Signs pay(). Must be the vault operator. */
  operatorClient?: WalletClient
  /** Signs fund(). Any account that holds HBAR. */
  funderClient?: WalletClient
  receiptTimeoutMs?: number
}

/**
 * Hedera: pays and funds in native HBAR.
 *
 * Inside a Hedera contract, msg.value and address.balance are in tinybar (8 decimals). The
 * JSON-RPC relay shows the same money as weibar (18 decimals, 1e10 times larger) to outside
 * callers. The vault counts in tinybar, so every amount here is tinybar ("vault units"), and the
 * one place a weibar value is needed, a transaction's `value`, is converted explicitly by
 * `toWeibar`. Nothing is rounded: a weibar value that is not a whole tinybar is refused.
 */
export class NativeHbarAdapter implements PaymentAdapter {
  readonly kind = 'native' as const
  readonly scale: bigint
  private verified: Promise<void> | null = null

  constructor(private readonly deps: NativeAdapterDeps) {
    const asset = requirePaymentAsset(deps.cfg)
    if (asset.kind !== 'native') {
      throw new AdapterError(`${deps.cfg.name} pays in the ${asset.symbol} token; use Erc20UsdcAdapter`)
    }
    this.scale = rpcValueScale(deps.cfg)
  }

  async pay(to: Address, amount: VaultUnits, category: string): Promise<TxResult> {
    const { wallet, account } = this.signer(this.deps.operatorClient, 'operator')
    await this.verify()
    const { publicClient, vault } = this.deps
    try {
      const { request } = await publicClient.simulateContract({
        address: vault,
        abi: nativeVaultAbi,
        functionName: 'pay',
        args: [to, amount, categoryId(category)],
        account,
      })
      return await this.send(() => wallet.writeContract(request))
    } catch (err) {
      throw this.wrap('pay', err)
    }
  }

  /** The vault's balance in tinybar, read inside the contract (not the JSON-RPC weibar view). */
  async dryRun(to: Address, amount: VaultUnits, category: string): Promise<DryRunResult> {
    const { account } = this.signer(this.deps.operatorClient, 'operator')
    await this.verify()
    try {
      await this.deps.publicClient.simulateContract({
        address: this.deps.vault,
        abi: nativeVaultAbi,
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
        abi: nativeVaultAbi,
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
        abi: nativeVaultAbi,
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
      abi: nativeVaultAbi,
      functionName: 'balance',
    })
    return vaultUnits(raw)
  }

  /** The value a JSON-RPC transaction must carry for this many tinybar. */
  toWeibar(amount: VaultUnits): Weibar {
    return vaultUnitsToWeibar(amount, this.scale)
  }

  /** A JSON-RPC value back to tinybar. Throws if it is not a whole tinybar. */
  fromWeibar(weibar: bigint): VaultUnits {
    return weibarToVaultUnits(weibar, this.scale)
  }

  async fund(amount: VaultUnits): Promise<TxResult> {
    const { wallet, account } = this.signer(this.deps.funderClient, 'funder')
    await this.verify()
    const { publicClient, vault } = this.deps
    try {
      const { request } = await publicClient.simulateContract({
        address: vault,
        abi: nativeVaultAbi,
        functionName: 'fund',
        value: this.toWeibar(amount),
        account,
      })
      return await this.send(() => wallet.writeContract(request))
    } catch (err) {
      throw this.wrap('fund', err)
    }
  }

  /** Fail closed: the chain must match config and the vault must count in the EVM's own unit. */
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
    // The vault's optional unit-multiple check must be off: it already counts in the EVM's unit.
    const multiple = await publicClient.readContract({ address: vault, abi: nativeVaultAbi, functionName: 'unitScale' })
    if (multiple !== 1n) {
      throw new AdapterError(`vault enforces a unit multiple of ${multiple}; expected 1 (it counts in the EVM's own unit)`)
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
