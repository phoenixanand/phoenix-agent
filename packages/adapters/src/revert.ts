import { BaseError, ContractFunctionRevertedError, decodeErrorResult, type Hex } from 'viem'
import { erc20VaultAbi } from './generated/abis'

export interface VaultRevert {
  /** Custom error name, e.g. HourlyCapExceeded. Null when the revert had no known reason. */
  name: string | null
  args: readonly unknown[]
  message: string
}

/**
 * Turn any failure from a vault call into a name a person can act on. Both vault variants
 * share the same custom errors, so one ABI decodes either.
 */
export function explainRevert(err: unknown): VaultRevert {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError)
    if (reverted instanceof ContractFunctionRevertedError) {
      const data = reverted.data
      if (data) {
        return { name: data.errorName, args: data.args ?? [], message: `${data.errorName}` }
      }
      return { name: null, args: [], message: reverted.reason ?? reverted.shortMessage }
    }
    return { name: null, args: [], message: err.shortMessage }
  }
  return { name: null, args: [], message: err instanceof Error ? err.message : 'unknown error' }
}

/** Decode raw revert data (for example from an eth_call result). */
export function decodeVaultRevert(data: Hex): VaultRevert {
  try {
    const decoded = decodeErrorResult({ abi: erc20VaultAbi, data })
    return { name: decoded.errorName, args: decoded.args ?? [], message: decoded.errorName }
  } catch {
    return { name: null, args: [], message: 'unrecognised revert data' }
  }
}

/** True when the failure is the contract refusing the call, not the network failing. */
export function isContractRevert(err: unknown): boolean {
  return err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError
}

export class AdapterError extends Error {
  readonly revert: VaultRevert | null
  constructor(message: string, revert: VaultRevert | null = null) {
    super(message)
    this.name = 'AdapterError'
    this.revert = revert
  }
}
