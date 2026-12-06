import type { Address, PublicClient } from 'viem'
import { decide, kyaFor, readIdentity, readReputation, SCORE_CONFIG_V1, type ScoreConfig, type ScoreResult, type Verdict } from '@phoenix/trust'

/** Raised when a payment cannot be checked. The caller must refuse the payment, never guess. */
export class TrustUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TrustUnavailableError'
  }
}

export interface GateRequest {
  to: Address
  amount: bigint
  /** The ERC-8004 agent the caller says is being paid, if any. */
  payeeAgentId: bigint | null
}

export interface TrustGate {
  evaluate(req: GateRequest): Promise<Verdict>
  /**
   * The same agent checks for someone the vault is about to be paid BY, not to pay: is this agent registered,
   * is `wallet` its registered wallet, and does its record pass. Throws when the registry cannot be read.
   */
  evaluateSeller(req: { wallet: Address; agentId: bigint }): Promise<Verdict>
}

export interface GateDeps {
  client: PublicClient
  registries: { identity: Address; reputation: Address; validation: Address } | null
  maxLogRange: number
  requireAgent: boolean
  trustedClients: Address[] | null
  /** Scoring and verdict settings. Defaults to the current version of the method. */
  config?: ScoreConfig
  /** The vault's per-payment ceiling, read fresh each time. */
  ceiling: () => Promise<bigint>
  /** True when the vault has never paid this address. */
  isNewPayee: (to: Address) => Promise<boolean>
  now?: () => number
  /** How long a computed score is reused. */
  cacheMs?: number
}

/**
 * The check in front of every payment. It reads the payee's registry entry fresh each time (a wallet
 * can change at any moment), reuses a computed score for a few minutes (a score needs many reads), and
 * throws if any needed read fails, so the caller refuses the payment instead of guessing.
 */
export function createTrustGate(d: GateDeps): TrustGate {
  const now = d.now ?? Date.now
  const cacheMs = d.cacheMs ?? 5 * 60_000
  const config = d.config ?? SCORE_CONFIG_V1
  const scores = new Map<string, { at: number; result: ScoreResult }>()

  /** The agent's wallet check and score, read fresh (wallet) and cached (score). Throws when a read fails. */
  const checkAgent = async (agentId: bigint, wallet: Address) => {
    if (!d.registries) throw new TrustUnavailableError('this network has no agent registry, so an agent id cannot be checked')
    try {
      const identity = await readIdentity(d.client, d.registries.identity, agentId)
      const kya = kyaFor(identity, wallet, 'payee')
      if (!identity.exists || !kya.verified) return { kya, score: null }
      const key = agentId.toString()
      const cached = scores.get(key)
      let result = cached && now() - cached.at < cacheMs ? cached.result : undefined
      if (!result) {
        result = await readReputation({ client: d.client, ...d.registries, maxLogRange: d.maxLogRange }, identity, { trustedClients: d.trustedClients, config })
        if (scores.size >= 200) scores.clear()
        scores.set(key, { at: now(), result })
      }
      return { kya, score: result }
    } catch (err) {
      if (err instanceof TrustUnavailableError) throw err
      throw new TrustUnavailableError('could not read the agent registries to check this agent')
    }
  }

  return {
    async evaluateSeller(req) {
      const agent = await checkAgent(req.agentId, req.wallet)
      return decide({ requireAgent: true, agent, payeeNew: false, amount: 0n, ceiling: 0n }, config)
    },

    async evaluate(req) {
      let ceiling: bigint
      let payeeNew: boolean
      try {
        ;[ceiling, payeeNew] = await Promise.all([d.ceiling(), d.isNewPayee(req.to)])
      } catch {
        throw new TrustUnavailableError('could not read the vault to check this payment')
      }

      if (req.payeeAgentId === null) {
        return decide({ requireAgent: d.requireAgent, agent: null, payeeNew, amount: req.amount, ceiling }, config)
      }
      const agent = await checkAgent(req.payeeAgentId, req.to)
      return decide({ requireAgent: d.requireAgent, agent, payeeNew, amount: req.amount, ceiling }, config)
    },
  }
}
