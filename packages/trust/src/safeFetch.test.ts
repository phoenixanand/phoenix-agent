import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchRegistrationJson, isPrivateAddress, parseRegistrationUri, toCard, UnsafeUriError } from './safeFetch'

const PUBLIC = ['93.184.216.34']
const resolveTo = (map: Record<string, string[]>) => (host: string) => Promise.resolve(map[host] ?? PUBLIC)
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

describe('private addresses', () => {
  test('refuses loopback, private, link-local and metadata addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']) {
      assert.equal(isPrivateAddress(ip), true, ip)
    }
  })
  test('refuses private IPv6 and IPv4 hidden inside IPv6', () => {
    for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '2001:db8::1']) {
      assert.equal(isPrivateAddress(ip), true, ip)
    }
  })
  test('allows ordinary public addresses', () => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      assert.equal(isPrivateAddress(ip), false, ip)
    }
  })
  test('treats nonsense as private', () => {
    assert.equal(isPrivateAddress('not-an-ip'), true)
  })
})

describe('registration addresses', () => {
  test('accepts https, ipfs and data', () => {
    assert.equal(parseRegistrationUri('https://agent.example.com/card.json').kind, 'https')
    const ipfs = parseRegistrationUri('ipfs://bafkreibdi6623n3xpf7ymk62ckb4bo75o3qemwkpfvp5i25j66itxvsoei')
    assert.equal(ipfs.kind === 'https' && ipfs.url.hostname, 'ipfs.io')
    const b64 = Buffer.from('{"name":"a"}').toString('base64')
    assert.deepEqual(parseRegistrationUri(`data:application/json;base64,${b64}`), { kind: 'data', json: '{"name":"a"}' })
    assert.deepEqual(parseRegistrationUri('data:application/json,%7B%22name%22%3A%22a%22%7D'), { kind: 'data', json: '{"name":"a"}' })
  })

  test('refuses everything else', () => {
    const bad = [
      'http://agent.example.com/card.json',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://agent.example.com/x',
      'https://localhost/x',
      'https://127.0.0.1/x',
      'https://[::1]/x',
      'https://169.254.169.254/latest/meta-data',
      'https://2130706433/x',
      'https://intranet/x',
      'https://printer.local/x',
      'https://metadata.internal/x',
      'https://user:pass@agent.example.com/x',
      'https://agent.example.com:8080/x',
      'ipfs://notacid',
      'data:text/html;base64,PGgxPmhpPC9oMT4=',
      '',
      '   ',
    ]
    for (const uri of bad) assert.throws(() => parseRegistrationUri(uri), UnsafeUriError, uri)
  })

  test('refuses a gateway that is not https', () => {
    assert.throws(() => parseRegistrationUri('ipfs://bafkreibdi6623n3xpf7ymk62ckb4bo75o3qemwkpfvp5i25j66itxvsoei', 'http://gw.example.com/ipfs/'), UnsafeUriError)
  })
})

describe('fetching', () => {
  test('loads a public file', async () => {
    const out = await fetchRegistrationJson('https://agent.example.com/c.json', { fetch: () => Promise.resolve(json({ name: 'x' })), resolve: resolveTo({}) })
    assert.deepEqual(out, { name: 'x' })
  })

  test('never connects when the host name points inside the network', async () => {
    let called = false
    await assert.rejects(
      fetchRegistrationJson('https://evil.example.com/c.json', {
        fetch: () => ((called = true), Promise.resolve(json({}))),
        resolve: resolveTo({ 'evil.example.com': ['10.0.0.5'] }),
      }),
      UnsafeUriError,
    )
    assert.equal(called, false)
  })

  test('refuses when any one of several addresses is private', async () => {
    await assert.rejects(
      fetchRegistrationJson('https://mixed.example.com/c.json', { fetch: () => Promise.resolve(json({})), resolve: resolveTo({ 'mixed.example.com': ['93.184.216.34', '127.0.0.1'] }) }),
      UnsafeUriError,
    )
  })

  test('checks every redirect, and refuses one that leads inside', async () => {
    const seen: string[] = []
    const fetcher = ((url: URL) => {
      seen.push(url.hostname)
      return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://inner.example.com/x' } }))
    }) as unknown as typeof fetch
    await assert.rejects(
      fetchRegistrationJson('https://a.example.com/c.json', { fetch: fetcher, resolve: resolveTo({ 'inner.example.com': ['192.168.0.9'] }) }),
      UnsafeUriError,
    )
    assert.deepEqual(seen, ['a.example.com'])
  })

  test('refuses a redirect to plain http', async () => {
    const fetcher = (() => Promise.resolve(new Response(null, { status: 301, headers: { location: 'http://a.example.com/x' } }))) as unknown as typeof fetch
    await assert.rejects(fetchRegistrationJson('https://a.example.com/c.json', { fetch: fetcher, resolve: resolveTo({}) }), UnsafeUriError)
  })

  test('stops after too many redirects', async () => {
    const fetcher = (() => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://a.example.com/again' } }))) as unknown as typeof fetch
    await assert.rejects(fetchRegistrationJson('https://a.example.com/c.json', { fetch: fetcher, resolve: resolveTo({}) }), /redirects/)
  })

  test('refuses a file that is too large, declared or streamed', async () => {
    const declared = () => Promise.resolve(new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '999999' } }))
    await assert.rejects(fetchRegistrationJson('https://a.example.com/c.json', { fetch: declared as unknown as typeof fetch, resolve: resolveTo({}) }), /too large/)
    const streamed = () => Promise.resolve(new Response('x'.repeat(5000), { headers: { 'content-type': 'application/json' } }))
    await assert.rejects(
      fetchRegistrationJson('https://a.example.com/c.json', { fetch: streamed as unknown as typeof fetch, resolve: resolveTo({}), limits: { maxBytes: 1000 } }),
      /too large/,
    )
  })

  test('refuses a file that is not JSON', async () => {
    const html = () => Promise.resolve(new Response('<h1>hi</h1>', { headers: { 'content-type': 'text/html' } }))
    await assert.rejects(fetchRegistrationJson('https://a.example.com/c.json', { fetch: html as unknown as typeof fetch, resolve: resolveTo({}) }), UnsafeUriError)
    const broken = () => Promise.resolve(new Response('{nope', { headers: { 'content-type': 'application/json' } }))
    await assert.rejects(fetchRegistrationJson('https://a.example.com/c.json', { fetch: broken as unknown as typeof fetch, resolve: resolveTo({}) }), /not valid JSON/)
  })

  test('reads a data address without touching the network', async () => {
    const uri = `data:application/json;base64,${Buffer.from('{"name":"inline"}').toString('base64')}`
    const out = await fetchRegistrationJson(uri, { fetch: () => Promise.reject(new Error('no network')) })
    assert.deepEqual(out, { name: 'inline' })
  })

  test('a failed lookup is an error, not a pass', async () => {
    await assert.rejects(fetchRegistrationJson('https://a.example.com/c.json', { fetch: () => Promise.resolve(json({})), resolve: () => Promise.reject(new Error('dns')) }), /resolved/)
  })
})

describe('card', () => {
  test('keeps only known fields as short plain text', () => {
    const card = toCard({
      name: '  Agent\u202e Smith\n',
      description: 'x'.repeat(900),
      image: 'javascript:alert(1)',
      services: [{ name: 'web', endpoint: 'https://a.example.com' }, { name: 'bad' }, 'junk'],
      x402Support: true,
      active: 'yes',
      supportedTrust: ['reputation', 5, 'tee-attestation'],
      evil: '<script>alert(1)</script>',
    })
    assert.equal(card.name, 'Agent Smith')
    assert.equal(card.description?.length, 500)
    assert.equal(card.image, null)
    assert.deepEqual(card.services, [{ name: 'web', endpoint: 'https://a.example.com' }])
    assert.equal(card.x402Support, true)
    assert.equal(card.active, null)
    assert.deepEqual(card.supportedTrust, ['reputation', 'tee-attestation'])
    assert.ok(!('evil' in card))
  })

  test('accepts an https or ipfs image address as text', () => {
    assert.equal(toCard({ image: 'https://a.example.com/i.png' }).image, 'https://a.example.com/i.png')
    assert.equal(toCard({ image: 'ipfs://bafyabc' }).image, 'ipfs://bafyabc')
  })

  test('survives a file that is not an object', () => {
    for (const raw of [null, 5, 'str', [], [1, 2]]) assert.equal(toCard(raw).name, null)
  })
})
