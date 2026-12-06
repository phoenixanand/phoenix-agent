import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { computeScore, type FeedbackItem, type ScoreInput } from './score'
import { SCORE_CONFIG_V1 } from './scoreConfig'
import { decide } from './verdict'
import type { Kya } from './kya'

const NOW = 1_000_000_000
const DAY = 86_400
const HOUR = 3600
const OWNER = '0x549748Fa715A6639c143f33D94f335ebfB8bA19f'
const WALLET = '0xCd0A4015FCf356b71B5d8C257DeC25d1d29aeD82'
const client = (n: number) => `0x${n.toString(16).padStart(40, '0')}`

const base = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  now: NOW,
  feedback: [],
  validations: [],
  registeredAt: null,
  excluded: [OWNER, WALLET],
  trustedClients: null,
  unrecognized: 0,
  recencyKnown: true,
  ...over,
})
const review = (n: number, rating: number, at: number | null): FeedbackItem => ({ client: client(n), rating, at })

describe('the weights add up', () => {
  test('to 1000, so the top score is 1000', () => {
    const w = SCORE_CONFIG_V1.weights
    assert.equal(w.quality + w.confidence + w.age + w.validation, 1000)
  })
})

// Golden vectors: fixed inputs with scores worked out by hand from docs/scoring-method.md.
// If one of these changes, the method changed, and the config version must change with it.
describe('golden vectors (config version 1)', () => {
  test('1. an unknown agent sits at the neutral midpoint, 300', () => {
    const r = computeScore(base())
    assert.equal(r.score, 300) // quality 0.5 x 600
    assert.equal(r.confidence, 'none')
    assert.deepEqual(r.counted, { reviewers: 0, feedback: 0, validators: 0 })
  })

  test('2. ten reviewers, undated feedback, 30 days old, no validators: 577', () => {
    const feedback = Array.from({ length: 10 }, (_, i) => review(i + 1, 0.9, null))
    const r = computeScore(base({ feedback, registeredAt: NOW - 30 * DAY }))
    // weight 0.25 each, total 2.5. quality (2.25 + 1.5) / 5.5 = 0.6818 -> 409.09.
    // confidence 0.5, earned at the 0.9 average rating: 150 x 0.5 x 0.9 = 67.5. age 100.
    assert.equal(r.score, 577)
    assert.equal(r.confidence, 'high')
  })

  test('3. the same reviewers with fresh feedback and one perfect validator: 870', () => {
    const feedback = Array.from({ length: 10 }, (_, i) => review(i + 1, 0.9, NOW))
    const r = computeScore(base({ feedback, registeredAt: NOW - 30 * DAY, validations: [{ validator: client(500), response: 100 }] }))
    // total weight 10. quality (9 + 1.5) / 13 = 0.8077 -> 484.6. confidence 1 x 0.9 -> 135. age 100. validation 150.
    assert.equal(r.score, 870)
  })

  test('4. feedback from the owner and the agent wallet is ignored: 288', () => {
    const feedback = [
      ...Array.from({ length: 20 }, () => ({ client: OWNER, rating: 1, at: NOW })),
      ...Array.from({ length: 5 }, () => ({ client: WALLET.toLowerCase(), rating: 1, at: NOW })),
      review(1, 0.2, null),
    ]
    const r = computeScore(base({ feedback }))
    // one reviewer, weight 0.25, rating 0.2: quality 1.55 / 3.25 = 0.4769 -> 286.2. confidence 0.05 x 0.2 -> 1.5.
    assert.equal(r.score, 288)
    assert.equal(r.ignored.fromOwnerOrWallet, 25)
    assert.equal(r.counted.reviewers, 1)
  })

  test('5. one reviewer posting a hundred times still counts once: 405', () => {
    const feedback = Array.from({ length: 100 }, () => review(1, 1, NOW))
    const r = computeScore(base({ feedback }))
    // capped to weight 1. quality 2.5 / 4 = 0.625 -> 375. confidence 0.2 x 1.0 -> 30.
    assert.equal(r.score, 405)
    assert.equal(r.counted.reviewers, 1)
    assert.equal(r.counted.feedback, 100)
  })

  test('6. recent feedback outweighs old feedback: 335', () => {
    const feedback = [review(1, 1, NOW - 3 * HOUR), review(2, 0, NOW - 24 * HOUR)]
    const r = computeScore(base({ feedback }))
    // A is half a half-life old: weight 0.5. B is outside the window: weight 0.25. total 0.75, weighted rating 0.5.
    // quality 2 / 3.75 = 0.5333 -> 320. confidence 0.15 x (0.5 / 0.75) -> 15.
    assert.equal(r.score, 335)
  })

  test('7. validators count once each and the owner is not a validator: 400', () => {
    const r = computeScore(
      base({
        validations: [
          { validator: client(7), response: 100 },
          { validator: client(7), response: 50 },
          { validator: OWNER, response: 100 },
        ],
      }),
    )
    // validator 7 averages 75 -> 0.75 x 150 = 112.5, added to the neutral 300. The owner's answer is ignored.
    assert.equal(r.score, 413)
    assert.equal(r.counted.validators, 1)
    assert.equal(r.ignored.fromOwnerOrWallet, 1)
  })
})

describe('determinism and input handling', () => {
  const feedback = Array.from({ length: 12 }, (_, i) => review(i + 1, (i % 5) / 4, i % 3 === 0 ? null : NOW - i * HOUR))

  test('the same input gives the same score every time', () => {
    const first = computeScore(base({ feedback, registeredAt: NOW - 9 * DAY }))
    for (let i = 0; i < 25; i++) assert.deepEqual(computeScore(base({ feedback, registeredAt: NOW - 9 * DAY })), first)
  })

  test('the order of the input does not matter', () => {
    const forward = computeScore(base({ feedback }))
    const reversed = computeScore(base({ feedback: [...feedback].reverse() }))
    assert.deepEqual(reversed, forward)
  })

  test('addresses match without regard to case', () => {
    const r = computeScore(base({ feedback: [{ client: OWNER.toUpperCase().replace('0X', '0x'), rating: 1, at: null }] }))
    assert.equal(r.counted.reviewers, 0)
  })

  test('a trusted list keeps only those reviewers', () => {
    const r = computeScore(base({ feedback: [review(1, 1, NOW), review(2, 0, NOW)], trustedClients: [client(1)] }))
    assert.equal(r.counted.reviewers, 1)
    assert.equal(r.ignored.notTrusted, 1)
  })

  test('ratings outside 0 to 1 and junk numbers are clamped', () => {
    const r = computeScore(base({ feedback: [review(1, 7, NOW), review(2, -3, NOW), review(3, Number.NaN, NOW)] }))
    assert.ok(r.score >= 0 && r.score <= 1000)
  })

  test('every result has reasons, and reasons mention what was ignored', () => {
    const r = computeScore(base({ feedback: [{ client: OWNER, rating: 1, at: NOW }], unrecognized: 2, recencyKnown: false }))
    assert.ok(r.reasons.length >= 3)
    assert.ok(r.reasons.some((s) => /own owner or wallet/.test(s)))
    assert.ok(r.reasons.some((s) => /tags this method does not read/.test(s)))
    assert.ok(r.reasons.some((s) => /Recent activity could not be read/.test(s)))
  })

  test('the score stays between 0 and 1000', () => {
    const best = computeScore(base({ feedback: Array.from({ length: 50 }, (_, i) => review(i + 1, 1, NOW)), registeredAt: 0, validations: [{ validator: client(900), response: 100 }] }))
    assert.ok(best.score <= 1000 && best.score > 900)
    const worst = computeScore(base({ feedback: Array.from({ length: 50 }, (_, i) => review(i + 1, 0, NOW)) }))
    assert.ok(worst.score >= 0 && worst.score < 30)
  })
})

describe('verdict', () => {
  const OK: Kya = { status: 'verified', verified: true, reason: 'ok' }
  const BAD: Kya = { status: 'wallet_mismatch', verified: false, reason: 'The wallet the registry lists for this agent is not the address being paid.' }
  const scored = (score: number) => ({ score: { ...computeScore(base()), score } })
  const input = (over: Partial<Parameters<typeof decide>[0]> = {}): Parameters<typeof decide>[0] => ({
    requireAgent: false,
    agent: null,
    payeeNew: false,
    amount: 1n,
    ceiling: 100n,
    ...over,
  })

  test('a known payee with nothing flagged is allowed, with a reason', () => {
    const v = decide(input())
    assert.equal(v.level, 'ALLOW')
    assert.ok(v.reasons.length >= 1)
  })

  test('a good score is allowed and the score is reported', () => {
    const v = decide(input({ agent: { kya: OK, ...scored(700) } }))
    assert.equal(v.level, 'ALLOW')
    assert.equal(v.score, 700)
  })

  test('a wallet that does not match is denied, with the reason', () => {
    const v = decide(input({ agent: { kya: BAD, score: null } }))
    assert.equal(v.level, 'DENY')
    assert.equal(v.reasons[0]?.code, 'kya_wallet_mismatch')
  })

  test('an unregistered id is denied', () => {
    const v = decide(input({ agent: { kya: { status: 'unregistered', verified: false, reason: 'No agent with this id is registered.' }, score: null } }))
    assert.equal(v.level, 'DENY')
  })

  test('policy that requires an agent denies a payee with none', () => {
    assert.equal(decide(input({ requireAgent: true })).level, 'DENY')
    assert.equal(decide(input({ requireAgent: false })).level, 'ALLOW')
  })

  test('the score floor and the comfort level are exact', () => {
    const at = (n: number) => decide(input({ agent: { kya: OK, ...scored(n) } })).level
    assert.equal(at(199), 'DENY')
    assert.equal(at(200), 'WARN')
    assert.equal(at(599), 'WARN')
    assert.equal(at(600), 'ALLOW')
  })

  test('a new payee warns', () => {
    const v = decide(input({ payeeNew: true }))
    assert.equal(v.level, 'WARN')
    assert.equal(v.reasons[0]?.code, 'payee_new')
  })

  test('an amount near the ceiling warns, exactly at 80%', () => {
    assert.equal(decide(input({ amount: 79n })).level, 'ALLOW')
    assert.equal(decide(input({ amount: 80n })).level, 'WARN')
  })

  test('a deny outranks warnings, and reasons are listed most serious first', () => {
    const v = decide(input({ agent: { kya: BAD, score: null }, payeeNew: true, amount: 100n }))
    assert.equal(v.level, 'DENY')
    assert.deepEqual(v.reasons.map((r) => r.level), ['deny', 'warn', 'warn'])
  })
})
