import type { Address, PublicClient } from 'viem'
import { readIdentity } from './erc8004'
import { kyaFor, type Kya } from './kya'
import { readReputation, type ReputationSources } from './reputation'
import type { ScoreConfig } from './scoreConfig'
import type { ScoreResult } from './score'
import { fetchRegistrationJson, toCard, UnsafeUriError, type RegistrationCard, type SafeFetchDeps } from './safeFetch'

export type RegistrationOutcome =
  | { status: 'none' }
  | { status: 'ok'; card: RegistrationCard }
  | { status: 'rejected'; reason: string }
  | { status: 'unavailable'; reason: string }

export type ReputationOutcome =
  | { status: 'none' }
  | { status: 'ok'; result: ScoreResult }
  | { status: 'unavailable'; reason: string }

export interface Passport {
  agentId: string
  /** CAIP-style registry id: eip155:<chainId>:<address>. */
  agentRegistry: string
  exists: boolean
  owner: Address | null
  agentWallet: Address | null
  agentURI: string | null
  /** The vault operator this agent was checked against. */
  operator: Address
  kya: Kya
  registration: RegistrationOutcome
  reputation: ReputationOutcome
}

export interface PassportInput {
  client: PublicClient
  chainId: number
  registry: Address
  agentId: bigint
  operator: Address
  fetchDeps?: SafeFetchDeps
  /** Where to read reputation from. Leave out to skip the score. */
  reputation?: { sources: ReputationSources; trustedClients?: Address[] | null; timeoutMs?: number; config?: ScoreConfig }
}

/** Only messages written in this package are shown. Anything from the network is replaced by a fixed sentence. */
function unavailableReason(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'The file took too long to load.'
    if (/^The (file could not be loaded \(HTTP \d{3}\)|host name)/.test(err.message)) return err.message
  }
  return 'The file could not be loaded.'
}

/**
 * Everything the dashboard shows about an agent: who owns it, which wallet the registry vouches for,
 * whether that wallet is this vault's operator, its reputation score, and (as plain text) what the
 * agent says about itself. A registration file or a score that cannot be loaded never changes the
 * KYA answer.
 */
export async function getPassport(i: PassportInput): Promise<Passport> {
  const identity = await readIdentity(i.client, i.registry, i.agentId)
  const kya = kyaFor(identity, i.operator)

  const loadRegistration = async (): Promise<RegistrationOutcome> => {
    if (!identity.exists || !identity.agentURI) return { status: 'none' }
    try {
      return { status: 'ok', card: toCard(await fetchRegistrationJson(identity.agentURI, i.fetchDeps)) }
    } catch (err) {
      return err instanceof UnsafeUriError ? { status: 'rejected', reason: err.message } : { status: 'unavailable', reason: unavailableReason(err) }
    }
  }
  const loadReputation = async (): Promise<ReputationOutcome> => {
    if (!identity.exists || !i.reputation) return { status: 'none' }
    // Reading a score takes many node calls. If it is slow the passport still comes back, and the
    // work keeps going in the background so the next lookup is faster.
    const work = readReputation(i.reputation.sources, identity, { trustedClients: i.reputation.trustedClients ?? null, config: i.reputation.config })
    work.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), i.reputation?.timeoutMs ?? 20_000)
    })
    try {
      const winner = await Promise.race([work, late])
      if (winner === 'late') return { status: 'unavailable', reason: 'The score took too long to read. Try again in a moment.' }
      return { status: 'ok', result: winner }
    } catch {
      return { status: 'unavailable', reason: 'The reputation registries could not be read.' }
    } finally {
      clearTimeout(timer)
    }
  }
  const [registration, reputation] = await Promise.all([loadRegistration(), loadReputation()])

  return {
    agentId: i.agentId.toString(),
    agentRegistry: `eip155:${i.chainId}:${i.registry}`,
    exists: identity.exists,
    owner: identity.owner,
    agentWallet: identity.agentWallet,
    agentURI: identity.agentURI,
    operator: i.operator,
    kya,
    registration,
    reputation,
  }
}
