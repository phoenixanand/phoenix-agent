import type { Account, Address, Hex, PublicClient, WalletClient } from 'viem'
import { erc20VaultAbi } from '@phoenix/adapters'
import type { Logger } from '@phoenix/common'

export type FreezeOutcome = { status: 'frozen'; txHash: Hex } | { status: 'already_frozen' }

/** Freezes the vault with the guardian key. Simulates first and fails closed on any doubt. */
export class Freezer {
  constructor(
    private readonly deps: {
      publicClient: PublicClient
      wallet: WalletClient
      account: Account
      vault: Address
      logger: Logger
    },
  ) {}

  get guardianAddress(): Address {
    return this.deps.account.address
  }

  async isFrozen(): Promise<boolean> {
    return this.deps.publicClient.readContract({ address: this.deps.vault, abi: erc20VaultAbi, functionName: 'frozen' })
  }

  async freeze(reason: string): Promise<FreezeOutcome> {
    const { publicClient, wallet, account, vault, logger } = this.deps
    if (await this.isFrozen()) return { status: 'already_frozen' }
    const { request } = await publicClient.simulateContract({ address: vault, abi: erc20VaultAbi, functionName: 'freeze', account })
    const txHash = await wallet.writeContract(request)
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash })
    if (receipt.status !== 'success') throw new Error('freeze transaction reverted')
    logger.warn('vault frozen by guardian', { reason, txHash })
    return { status: 'frozen', txHash }
  }
}
