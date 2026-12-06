import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, isAddressEqual, parseAbi, zeroAddress, type Address, type PublicClient } from 'viem'

/**
 * The part of the ERC-8004 identity registry Phoenix reads. Checked against the live Arc and Hedera
 * testnet registries (version 2.0.0). Agent ids start at 0.
 */
export const identityAbi = parseAbi([
  'function ownerOf(uint256 agentId) view returns (address)',
  'function tokenURI(uint256 agentId) view returns (string)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function getVersion() view returns (string)',
])

export interface IdentityRecord {
  agentId: bigint
  /** False when the registry has no agent with this id. */
  exists: boolean
  owner: Address | null
  /** The registration file location (https, ipfs or data). Empty or unset reads as null. */
  agentURI: string | null
  /** The wallet the registry vouches for. Null when none is set (it is cleared when the agent is transferred). */
  agentWallet: Address | null
}

/** True for "this call reverted" (an unknown agent), false for "the network did not answer". */
export function isRevert(err: unknown): boolean {
  if (err instanceof BaseError) {
    if (err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError)) return true
  }
  const message = err instanceof Error ? err.message : ''
  return /revert|ERC721NonexistentToken|CONTRACT_REVERT/i.test(message)
}

/**
 * Reads one agent. An unknown id is a normal answer (`exists: false`). Any other failure (RPC down,
 * wrong chain) is thrown, so a caller never mistakes "could not check" for "not registered".
 */
export async function readIdentity(client: PublicClient, registry: Address, agentId: bigint): Promise<IdentityRecord> {
  let owner: Address
  try {
    owner = await client.readContract({ address: registry, abi: identityAbi, functionName: 'ownerOf', args: [agentId] })
  } catch (err) {
    if (isRevert(err)) return { agentId, exists: false, owner: null, agentURI: null, agentWallet: null }
    throw err
  }
  const [uri, wallet] = await Promise.all([
    client.readContract({ address: registry, abi: identityAbi, functionName: 'tokenURI', args: [agentId] }),
    client.readContract({ address: registry, abi: identityAbi, functionName: 'getAgentWallet', args: [agentId] }),
  ])
  return {
    agentId,
    exists: true,
    owner,
    agentURI: uri.length > 0 ? uri : null,
    agentWallet: isAddressEqual(wallet, zeroAddress) ? null : wallet,
  }
}
