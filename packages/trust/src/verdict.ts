import type { Kya } from './kya'
import type { ScoreResult } from './score'
import { SCORE_CONFIG_V1, type ScoreConfig } from './scoreConfig'

export type VerdictLevel = 'ALLOW' | 'WARN' | 'DENY'

export interface Reason {
  code: string
  level: 'info' | 'warn' | 'deny'
  message: string
}

export interface Verdict {
  level: VerdictLevel
  /** The payee agent's score, when one was checked. */
  score: number | null
  /** Every reason, most serious first. There is always at least one. */
  reasons: Reason[]
}

export interface VerdictInput {
  /** True when a payment to a payee with no registered agent must be refused. */
  requireAgent: boolean
  /** The payee's registered agent, when the caller named one. */
  agent: { kya: Kya; score: ScoreResult | null } | null
  /** True when this vault has never paid this address before. */
  payeeNew: boolean
  amount: bigint
  /** The vault's per-payment ceiling. */
  ceiling: bigint
}

const ORDER = { deny: 0, warn: 1, info: 2 } as const

/**
 * ALLOW, WARN or DENY for one payment, with the reasons.
 *   DENY: the agent fails the wallet check, is unknown when policy needs one, or scores below the floor.
 *   WARN: the score is below the comfortable level, the payee is new, or the amount is near the ceiling.
 * It is a pre-check. The vault's own limits are still the authority.
 */
export function decide(input: VerdictInput, cfg: ScoreConfig = SCORE_CONFIG_V1): Verdict {
  const reasons: Reason[] = []
  let score: number | null = null

  if (input.agent === null) {
    if (input.requireAgent) {
      reasons.push({ code: 'agent_required', level: 'deny', message: 'Policy requires a registered agent for every payee, and none was named.' })
    } else {
      reasons.push({ code: 'no_agent', level: 'info', message: 'No agent was named for this payee, so reputation was not checked.' })
    }
  } else {
    const { kya } = input.agent
    if (!kya.verified) {
      reasons.push({ code: `kya_${kya.status}`, level: 'deny', message: kya.reason })
    } else if (input.agent.score !== null) {
      score = input.agent.score.score
      if (score < cfg.verdict.denyBelow) {
        reasons.push({ code: 'score_low', level: 'deny', message: `The agent's score is ${score}, below the floor of ${cfg.verdict.denyBelow}.` })
      } else if (score < cfg.verdict.allowAbove) {
        reasons.push({ code: 'score_medium', level: 'warn', message: `The agent's score is ${score}, below ${cfg.verdict.allowAbove}.` })
      } else {
        reasons.push({ code: 'score_ok', level: 'info', message: `The agent's score is ${score}.` })
      }
    }
  }

  if (input.payeeNew) {
    reasons.push({ code: 'payee_new', level: 'warn', message: 'This vault has not paid this address before.' })
  }
  const ratioPercent = BigInt(Math.round(cfg.verdict.nearCeilingRatio * 100))
  if (input.ceiling > 0n && input.amount * 100n >= input.ceiling * ratioPercent) {
    reasons.push({ code: 'near_ceiling', level: 'warn', message: `The amount is at least ${Math.round(cfg.verdict.nearCeilingRatio * 100)}% of the per-payment limit.` })
  }

  const sorted = reasons.slice().sort((a, b) => ORDER[a.level] - ORDER[b.level])
  const level: VerdictLevel = sorted.some((r) => r.level === 'deny') ? 'DENY' : sorted.some((r) => r.level === 'warn') ? 'WARN' : 'ALLOW'
  if (level === 'ALLOW' && !sorted.some((r) => r.level === 'info')) {
    sorted.push({ code: 'within_policy', level: 'info', message: 'Nothing was flagged.' })
  }
  return { level, score, reasons: sorted }
}

/** The few passport fields an agent-only verdict needs. */
export interface AgentOnlyInput {
  exists: boolean
  agentWallet: string | null
  reputation: { status: 'ok'; result: ScoreResult } | { status: 'none' } | { status: 'unavailable'; reason: string }
}

/**
 * ALLOW, WARN or DENY for one agent on its own, with no payment in view. This is what the paid
 * trust-check answers. An agent that is not registered is refused, one with no wallet or no
 * readable record is a warning, and the rest follow the score floor and comfort level.
 */
export function agentVerdict(input: AgentOnlyInput, cfg: ScoreConfig = SCORE_CONFIG_V1): Verdict {
  const reasons: Reason[] = []
  let score: number | null = null
  if (!input.exists) {
    reasons.push({ code: 'unregistered', level: 'deny', message: 'No agent with this id is registered.' })
  } else {
    if (!input.agentWallet) reasons.push({ code: 'no_wallet', level: 'warn', message: 'The agent has no wallet set in the registry.' })
    if (input.reputation.status === 'ok') {
      score = input.reputation.result.score
      if (score < cfg.verdict.denyBelow) {
        reasons.push({ code: 'score_low', level: 'deny', message: `The agent's score is ${score}, below the floor of ${cfg.verdict.denyBelow}.` })
      } else if (score < cfg.verdict.allowAbove) {
        reasons.push({ code: 'score_medium', level: 'warn', message: `The agent's score is ${score}, below ${cfg.verdict.allowAbove}.` })
      } else {
        reasons.push({ code: 'score_ok', level: 'info', message: `The agent's score is ${score}.` })
      }
    } else if (input.reputation.status === 'none') {
      reasons.push({ code: 'no_record', level: 'warn', message: 'The agent has no reputation record.' })
    } else {
      reasons.push({ code: 'record_unreadable', level: 'warn', message: 'The reputation record could not be read.' })
    }
  }
  const sorted = reasons.slice().sort((a, b) => ORDER[a.level] - ORDER[b.level])
  const level: VerdictLevel = sorted.some((r) => r.level === 'deny') ? 'DENY' : sorted.some((r) => r.level === 'warn') ? 'WARN' : 'ALLOW'
  return { level, score, reasons: sorted }
}
