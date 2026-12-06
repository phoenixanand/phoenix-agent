import { SCORE_CONFIG_V1, type ScoreConfig } from './scoreConfig'

// A deterministic 0 to 1000 reputation score. This file has no clock, no network and no randomness:
// the same input always gives the same score. Chain reads live in reputation.ts.

export interface FeedbackItem {
  client: string
  /** The reviewer's rating, 0 (worst) to 1 (best). */
  rating: number
  /** Unix seconds when it was posted. Null when it is older than the window or could not be dated. */
  at: number | null
}

export interface ValidationItem {
  validator: string
  /** The validator's answer, 0 to 100. */
  response: number
}

export interface ScoreInput {
  /** Unix seconds "now", passed in so the score can be reproduced. */
  now: number
  feedback: FeedbackItem[]
  validations: ValidationItem[]
  /** Unix seconds the agent was registered. Null when it could not be found. */
  registeredAt: number | null
  /** Addresses whose feedback and validations never count: the agent's owner and its own wallet. */
  excluded: string[]
  /** When set, only these reviewers count. */
  trustedClients: string[] | null
  /** Feedback entries skipped before scoring because their tag is not one the method understands. */
  unrecognized: number
  /** False when the recent-activity lookup failed, so no feedback could be dated. */
  recencyKnown: boolean
}

export type Confidence = 'none' | 'low' | 'medium' | 'high'

export interface ScoreResult {
  version: number
  /** 0 to 1000. */
  score: number
  confidence: Confidence
  /** Points from each part. They add up to `score` (before rounding). */
  components: { quality: number; confidence: number; age: number; validation: number }
  counted: { reviewers: number; feedback: number; validators: number }
  /** The feedback tags this score read. Feedback with any other tag was ignored. */
  tagsRead: string[]
  ignored: { fromOwnerOrWallet: number; notTrusted: number; unrecognized: number }
  /** Plain sentences saying what drove the score. */
  reasons: string[]
}

const lower = (a: string) => a.toLowerCase()
const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

function recencyWeight(at: number | null, now: number, cfg: ScoreConfig['recency']): number {
  if (at === null) return cfg.olderWeight
  const hours = Math.max(0, now - at) / 3600
  if (hours > cfg.windowHours) return cfg.olderWeight
  return Math.max(cfg.olderWeight, Math.pow(0.5, hours / cfg.halfLifeHours))
}

function confidenceLabel(reviewers: number): Confidence {
  if (reviewers === 0) return 'none'
  if (reviewers < 3) return 'low'
  if (reviewers < 10) return 'medium'
  return 'high'
}

export function computeScore(input: ScoreInput, cfg: ScoreConfig = SCORE_CONFIG_V1): ScoreResult {
  const excluded = new Set(input.excluded.map(lower))
  const trusted = input.trustedClients ? new Set(input.trustedClients.map(lower)) : null
  const ignored = { fromOwnerOrWallet: 0, notTrusted: 0, unrecognized: input.unrecognized }

  // Reviewers are taken in sorted order so the sums below never depend on the order of the input.
  const byClient = new Map<string, FeedbackItem[]>()
  for (const f of input.feedback) {
    const client = lower(f.client)
    if (excluded.has(client)) {
      ignored.fromOwnerOrWallet += 1
      continue
    }
    if (trusted && !trusted.has(client)) {
      ignored.notTrusted += 1
      continue
    }
    const list = byClient.get(client) ?? []
    list.push({ ...f, client, rating: clamp01(f.rating) })
    byClient.set(client, list)
  }

  // Each reviewer counts once: their rating is the recency-weighted average of their own feedback,
  // and their weight is capped, so one reviewer posting a hundred times is still one reviewer.
  let totalWeight = 0
  let weightedRating = 0
  let feedbackCount = 0
  for (const client of [...byClient.keys()].sort()) {
    const items = (byClient.get(client) ?? []).slice().sort((a, b) => a.rating - b.rating || (a.at ?? -1) - (b.at ?? -1))
    let w = 0
    let wr = 0
    for (const item of items) {
      const weight = recencyWeight(item.at, input.now, cfg.recency)
      w += weight
      wr += weight * item.rating
      feedbackCount += 1
    }
    if (w <= 0) continue
    const clientWeight = Math.min(cfg.perClientCap, w)
    totalWeight += clientWeight
    weightedRating += clientWeight * (wr / w)
  }
  const reviewers = byClient.size

  const quality = (weightedRating + cfg.prior.weight * cfg.prior.mean) / (totalWeight + cfg.prior.weight)
  // Volume of independent reviews only earns points in proportion to how good those reviews are, so a
  // crowd of bad reviews cannot raise a score.
  const averageRating = totalWeight > 0 ? weightedRating / totalWeight : 0
  const confidence = Math.min(1, totalWeight / cfg.confidenceFullWeight)
  const age =
    input.registeredAt === null ? 0 : clamp01(Math.max(0, input.now - input.registeredAt) / (cfg.ageFullDays * 86_400))

  // Validators count once each, by their average answer. The owner and the agent's own wallet are skipped.
  const byValidator = new Map<string, number[]>()
  for (const v of input.validations) {
    const validator = lower(v.validator)
    if (excluded.has(validator)) {
      ignored.fromOwnerOrWallet += 1
      continue
    }
    const list = byValidator.get(validator) ?? []
    list.push(Math.min(100, Math.max(0, v.response)))
    byValidator.set(validator, list)
  }
  let validationSum = 0
  for (const validator of [...byValidator.keys()].sort()) {
    const answers = byValidator.get(validator) ?? []
    validationSum += answers.reduce((s, n) => s + n, 0) / answers.length / 100
  }
  const validators = byValidator.size
  const validation = validators === 0 ? 0 : validationSum / validators

  const components = {
    quality: cfg.weights.quality * quality,
    confidence: cfg.weights.confidence * confidence * averageRating,
    age: cfg.weights.age * age,
    validation: cfg.weights.validation * validation,
  }
  const score = Math.min(1000, Math.max(0, Math.round(components.quality + components.confidence + components.age + components.validation)))

  const reasons: string[] = []
  if (reviewers === 0) reasons.push('No independent feedback yet, so quality starts at the neutral midpoint.')
  else reasons.push(`${reviewers} independent reviewer${reviewers === 1 ? '' : 's'} gave an average rating of ${Math.round(averageRating * 100)} out of 100.`)
  if (ignored.fromOwnerOrWallet > 0) reasons.push(`${ignored.fromOwnerOrWallet} entr${ignored.fromOwnerOrWallet === 1 ? 'y' : 'ies'} from the agent's own owner or wallet ${ignored.fromOwnerOrWallet === 1 ? 'was' : 'were'} ignored.`)
  if (ignored.notTrusted > 0) reasons.push(`${ignored.notTrusted} feedback entr${ignored.notTrusted === 1 ? 'y' : 'ies'} from reviewers not on your trusted list ${ignored.notTrusted === 1 ? 'was' : 'were'} ignored.`)
  if (ignored.unrecognized > 0) reasons.push(`${ignored.unrecognized} feedback entr${ignored.unrecognized === 1 ? 'y uses a tag' : 'ies use tags'} this method does not read, so ${ignored.unrecognized === 1 ? 'it was' : 'they were'} ignored.`)
  if (!input.recencyKnown) reasons.push('Recent activity could not be read, so all feedback counts at the lower, older weight.')
  if (input.registeredAt === null) reasons.push('The registration time could not be found, so the age part is zero.')
  else if (age < 1) reasons.push('The agent is recently registered.')
  if (validators === 0) reasons.push('No independent validations.')
  else reasons.push(`${validators} independent validator${validators === 1 ? '' : 's'} averaged ${Math.round(validation * 100)} out of 100.`)

  return {
    version: cfg.version,
    score,
    confidence: confidenceLabel(reviewers),
    components,
    counted: { reviewers, feedback: feedbackCount, validators },
    tagsRead: Object.keys(cfg.acceptedTags).sort(),
    ignored,
    reasons,
  }
}
