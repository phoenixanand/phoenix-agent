// Looks for secrets that must never be committed. Prints where a problem is and which rule found it,
// never the secret itself.
//
//   bun run secret-scan
//
// Checks:
//   1. .gitignore keeps .env files, keys and recovery files out of the repository.
//   2. No file holds a value that is also a secret in .env (the strongest check).
//   3. No file looks like it holds a private key, token, webhook or password.
// A line can opt out with "secret-scan:allow" (use it only for fake test values).
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export interface Finding {
  file: string
  line: number | null
  rule: string
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'lib', 'out', 'cache', 'broadcast', 'dist', '.state', '.phoenix-state', '.vite'])
const SKIP_FILES = new Set(['bun.lock'])
const MAX_BYTES = 2 * 1024 * 1024
const SECRET_NAME = /(PRIVATE_KEY|SECRET|TOKEN|PASSWORD|API_KEY|WEBHOOK|SMTP_URL)/i
const REQUIRED_IGNORES = ['.env', '.env.*', 'recovery_file*', '*.pem', '*.key']

const RULES: { rule: string; test: (line: string) => boolean }[] = [
  { rule: 'private key block', test: (l) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(l) },
  { rule: 'long hex value on a line about a key or secret', test: (l) => /0x[0-9a-fA-F]{64}\b/.test(l) && /(private|secret|mnemonic|seed)/i.test(l) },
  { rule: 'secret-like assignment', test: (l) => /(PRIVATE_KEY|API_KEY|_SECRET|_TOKEN|PASSWORD)\w*["']?\s*[=:]\s*["']?[A-Za-z0-9+/_=-]{20,}/.test(l) },
  { rule: 'Telegram bot token', test: (l) => /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/.test(l) },
  { rule: 'Discord webhook URL', test: (l) => /discord(app)?\.com\/api\/webhooks\/\d+\/[\w-]+/.test(l) },
  { rule: 'URL with a password', test: (l) => /\b(smtps?|postgres(ql)?|redis|mongodb):\/\/[^:\s/@]+:[^@\s]+@/.test(l) },
]

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw)
    if (!m) continue
    let value = (m[2] ?? '').trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    if (m[1]) out[m[1]] = value
  }
  return out
}

/** Secret values from the .env files next to the project (the sandbox keeps one a level up). */
export function knownSecrets(root: string, extraEnvFiles: string[] = []): string[] {
  const files = [join(root, '.env'), join(root, '..', '.env'), ...extraEnvFiles]
  const values = new Set<string>()
  for (const f of files) {
    if (!existsSync(f)) continue
    for (const [name, value] of Object.entries(parseEnv(readFileSync(f, 'utf8')))) {
      if (SECRET_NAME.test(name) && value.length >= 12) values.add(value)
    }
  }
  return [...values]
}

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const st = lstatSync(path)
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* walk(path)
    } else if (st.isFile() && st.size <= MAX_BYTES && !SKIP_FILES.has(name)) {
      yield path
    }
  }
}

const isEnvFile = (name: string) => name === '.env' || (name.startsWith('.env.') && name !== '.env.example')

export function scan(root: string, secrets: string[] = knownSecrets(root)): Finding[] {
  const findings: Finding[] = []

  const ignorePath = join(root, '.gitignore')
  const ignored = existsSync(ignorePath) ? new Set(readFileSync(ignorePath, 'utf8').split('\n').map((l) => l.trim())) : new Set<string>()
  for (const entry of REQUIRED_IGNORES) {
    if (!ignored.has(entry)) findings.push({ file: '.gitignore', line: null, rule: `does not ignore ${entry}` })
  }

  for (const path of walk(root)) {
    const rel = relative(root, path).split(sep).join('/')
    const base = rel.split('/').pop() ?? rel
    if (isEnvFile(base)) continue // local secrets file: the source of truth, kept out of git by .gitignore
    if (base.startsWith('recovery_file') || base.endsWith('.pem')) {
      findings.push({ file: rel, line: null, rule: 'a key or recovery file is inside the project folder' })
      continue
    }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    if (text.includes('\u0000')) continue
    const lines = text.split('\n')
    lines.forEach((line, i) => {
      if (line.includes('secret-scan:allow')) return
      if (secrets.some((s) => line.includes(s))) findings.push({ file: rel, line: i + 1, rule: 'contains a value that is also a secret in .env' })
      for (const r of RULES) if (r.test(line)) findings.push({ file: rel, line: i + 1, rule: r.rule })
    })
  }
  return findings
}

if (process.argv[1]?.endsWith('scripts/secret-scan.ts')) {
  const root = new URL('../', import.meta.url).pathname
  const findings = scan(root)
  if (findings.length === 0) {
    console.log('secret scan: clean')
  } else {
    console.error(`secret scan: ${findings.length} problem(s). The values are not shown.`)
    for (const f of findings) console.error(`  ${f.file}${f.line === null ? '' : `:${f.line}`}  ${f.rule}`)
    process.exit(1)
  }
}
