import type { Address, PublicClient, WalletClient } from 'viem'
import { requirePaymentAsset, type NetworkConfig } from '@config'
import { Erc20UsdcAdapter } from './Erc20UsdcAdapter'
import { NativeHbarAdapter } from './NativeHbarAdapter'
import type { PaymentAdapter } from './types'

export * from './types'
export * from './units'
export * from './category'
export * from './approval'
export * from './revert'
export * from './state'
export { startAnvil, deploy, setupErc20Vault, type Anvil, type Erc20Fixture } from './anvil'
export { chainFor } from './chain'
export { Erc20UsdcAdapter, type Erc20AdapterDeps } from './Erc20UsdcAdapter'
export { NativeHbarAdapter, type NativeAdapterDeps } from './NativeHbarAdapter'
export { erc20VaultAbi, nativeVaultAbi } from './generated/abis'

export interface CreateAdapterDeps {
  cfg: NetworkConfig
  vault: Address
  publicClient: PublicClient
  operatorClient?: WalletClient
  funderClient?: WalletClient
  receiptTimeoutMs?: number
}

/** Pick the adapter from the active network config: ERC-20 on Arc, native HBAR on Hedera. */
export function createAdapter(deps: CreateAdapterDeps): PaymentAdapter {
  return requirePaymentAsset(deps.cfg).kind === 'native' ? new NativeHbarAdapter(deps) : new Erc20UsdcAdapter(deps)
}
