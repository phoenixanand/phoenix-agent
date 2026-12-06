// The scoring method's numbers, in one place. Changing any value means a new version, because the same
// inputs must always give the same score. The method is written out in docs/scoring-method.md.

export type TagKind = 'percent' | 'binary'

export interface ScoreConfig {
  version: number
  /** Points each part can add. They add up to 1000. */
  weights: { quality: number; confidence: number; age: number; validation: number }
  /** Quality starts here and moves toward the reviewers' rating as independent reviews arrive. */
  prior: { mean: number; weight: number }
  recency: {
    /** Only feedback from this many hours back can be dated. Older or undated feedback gets `olderWeight`. */
    windowHours: number
    halfLifeHours: number
    olderWeight: number
  }
  /** The most one reviewer can count for, however much feedback they give. */
  perClientCap: number
  /** Total reviewer weight at which confidence is full. */
  confidenceFullWeight: number
  /** Days of registration at which the age part is full. */
  ageFullDays: number
  /** Feedback tags the method understands, and how their value is read. Other tags are ignored. */
  acceptedTags: Record<string, TagKind>
  /** Reviewers considered per agent (the most recent ones). */
  maxClients: number
  maxValidations: number
  verdict: {
    denyBelow: number
    allowAbove: number
    /** A payment at or above this share of the per-payment ceiling is flagged. */
    nearCeilingRatio: number
  }
}

export const SCORE_CONFIG_V1: ScoreConfig = {
  version: 1,
  weights: { quality: 600, confidence: 150, age: 100, validation: 150 },
  prior: { mean: 0.5, weight: 3 },
  recency: { windowHours: 6, halfLifeHours: 3, olderWeight: 0.25 },
  perClientCap: 1,
  confidenceFullWeight: 5,
  ageFullDays: 30,
  acceptedTags: { starred: 'percent', successRate: 'percent', uptime: 'percent', reachable: 'binary' },
  maxClients: 300,
  maxValidations: 50,
  verdict: { denyBelow: 200, allowAbove: 600, nearCeilingRatio: 0.8 },
}
