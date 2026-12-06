import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { matchRoute, type Handler } from './http'

const h = (name: string): Handler => (() => ({ status: 200, body: name }))

describe('route matching', () => {
  const routes = { 'GET /health': h('health'), 'GET /agents/:agentId': h('agent'), 'POST /pay': h('pay'), 'GET /a/:x/b/:y': h('two') }

  test('exact routes win and carry no params', () => {
    const m = matchRoute(routes, 'GET', '/health')
    assert.equal(m?.handler, routes['GET /health'])
    assert.deepEqual(m?.params, {})
  })
  test('a named segment is captured', () => {
    assert.deepEqual(matchRoute(routes, 'GET', '/agents/22')?.params, { agentId: '22' })
    assert.deepEqual(matchRoute(routes, 'GET', '/a/1/b/two')?.params, { x: '1', y: 'two' })
  })
  test('the method must match', () => {
    assert.equal(matchRoute(routes, 'POST', '/agents/22'), null)
  })
  test('extra, missing or empty segments do not match', () => {
    assert.equal(matchRoute(routes, 'GET', '/agents'), null)
    assert.equal(matchRoute(routes, 'GET', '/agents/'), null)
    assert.equal(matchRoute(routes, 'GET', '/agents/1/2'), null)
    assert.equal(matchRoute(routes, 'GET', '/nope'), null)
  })
  test('a bad percent escape does not match', () => {
    assert.equal(matchRoute(routes, 'GET', '/agents/%E0%A4%A'), null)
  })
})
