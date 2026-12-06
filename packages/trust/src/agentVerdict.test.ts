import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { agentVerdict, computeScore, type AgentOnlyInput } from './index'

const scored = (score: number): AgentOnlyInput['reputation'] => {
  const base = computeScore({ now: 1_000_000, feedback: [], validations: [], registeredAt: null, excluded: [], trustedClients: null, unrecognized: 0, recencyKnown: true })
  return { status: 'ok', result: { ...base, score } }
}
const known = (reputation: AgentOnlyInput['reputation'], agentWallet: string | null = '0x1111111111111111111111111111111111111111'): AgentOnlyInput => ({ exists: true, agentWallet, reputation })

describe('the verdict for one agent', () => {
  test('an unregistered agent is refused', () => {
    const v = agentVerdict({ exists: false, agentWallet: null, reputation: { status: 'none' } })
    assert.equal(v.level, 'DENY')
    assert.equal(v.reasons[0]?.code, 'unregistered')
    assert.equal(v.score, null)
  })

  test('the score decides: below the floor DENY, below the comfort level WARN, above ALLOW', () => {
    assert.equal(agentVerdict(known(scored(150))).level, 'DENY')
    assert.equal(agentVerdict(known(scored(200))).level, 'WARN')
    assert.equal(agentVerdict(known(scored(599))).level, 'WARN')
    const ok = agentVerdict(known(scored(600)))
    assert.equal(ok.level, 'ALLOW')
    assert.equal(ok.score, 600)
  })

  test('a missing or unreadable record is a warning, never a pass', () => {
    assert.equal(agentVerdict(known({ status: 'none' })).reasons[0]?.code, 'no_record')
    assert.equal(agentVerdict(known({ status: 'none' })).level, 'WARN')
    assert.equal(agentVerdict(known({ status: 'unavailable', reason: 'slow' })).level, 'WARN')
  })

  test('no wallet in the registry is a warning even with a good score', () => {
    const v = agentVerdict(known(scored(900), null))
    assert.equal(v.level, 'WARN')
    assert.ok(v.reasons.some((r) => r.code === 'no_wallet'))
  })

  test('every verdict lists its reasons, most serious first', () => {
    const v = agentVerdict(known(scored(400), null))
    assert.deepEqual(v.reasons.map((r) => r.level), ['warn', 'warn'])
    assert.ok(v.reasons.length >= 1)
  })
})
