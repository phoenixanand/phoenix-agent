import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knownSecrets, scan } from './secret-scan'

const dirs: string[] = []
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'phoenix-scan-'))
  dirs.push(root)
  const ignore = ['.env', '.env.*', 'recovery_file*', '*.pem', '*.key', '!.env.example'].join('\n')
  for (const [name, text] of Object.entries({ '.gitignore': ignore, ...files })) {
    const path = join(root, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }
  return root
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('secret scan', () => {
  test('a clean project passes', () => {
    const root = project({ 'src/a.ts': 'export const x = 1\n', '.env.example': 'OPERATOR_PRIVATE_KEY=\n' })
    assert.deepEqual(scan(root, []), [])
  })

  test('a value that is also a secret in .env is found, and not printed', () => {
    const secret = 'sk_test_1234567890abcdef'
    const root = project({ '.env': `API_AGENT_TOKEN=${secret}\n`, 'src/a.ts': `const t = '${secret}'\n` })
    const findings = scan(root)
    assert.equal(findings.length, 1)
    assert.equal(findings[0]?.file, 'src/a.ts')
    assert.equal(findings[0]?.line, 1)
    assert.ok(!JSON.stringify(findings).includes(secret))
  })

  test('the .env file itself is not flagged', () => {
    const root = project({ '.env': 'OPERATOR_PRIVATE_KEY=0x' + 'ab'.repeat(32) + '\n' })
    assert.deepEqual(scan(root), [])
  })

  test('private key blocks and secret-like assignments are found', () => {
    const root = project({
      'a.txt': '-----BEGIN PRIVATE KEY-----\n', // secret-scan:allow
      'b.ts': 'const OPERATOR_PRIVATE_KEY = "' + 'q'.repeat(30) + '"\n',
    })
    const rules = scan(root, []).map((f) => f.rule)
    assert.ok(rules.includes('private key block'))
    assert.ok(rules.includes('secret-like assignment'))
  })

  test('a transaction hash on its own is fine, a hex key on a "private" line is not', () => {
    const hash = '0x' + 'cd'.repeat(32)
    assert.deepEqual(scan(project({ 'a.json': `{"deployTxHash":"${hash}"}\n` }), []), [])
    const rules = scan(project({ 'a.ts': `// private ${hash}\n` }), []).map((f) => f.rule)
    assert.ok(rules.includes('long hex value on a line about a key or secret'))
  })

  test('the allow marker skips a fake test value', () => {
    const root = project({ 'a.ts': 'const API_KEY = "' + 'z'.repeat(30) + '" // secret-scan:allow\n' })
    assert.deepEqual(scan(root, []), [])
  })

  test('a missing ignore rule and a stray key file are reported', () => {
    const root = project({ '.gitignore': '.env\n', 'recovery_file.dat': 'x' })
    const rules = scan(root, []).map((f) => f.rule)
    assert.ok(rules.includes('does not ignore recovery_file*'))
    assert.ok(rules.includes('a key or recovery file is inside the project folder'))
  })

  test('knownSecrets reads only secret-looking, long-enough values', () => {
    const root = project({ '.env': 'PHOENIX_NETWORK=arc-testnet\nAPI_AGENT_TOKEN=short\nGUARDIAN_PRIVATE_KEY=abcdefabcdef123456\n' })
    assert.deepEqual(knownSecrets(root), ['abcdefabcdef123456'])
  })
})
