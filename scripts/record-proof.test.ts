import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { NETWORKS } from '@config'
import type { DeploymentRecord } from './deploy'
import { buildProof, type SmokeFile } from './record-proof'

const root = new URL('../', import.meta.url)
const read = <T>(path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8')) as T

describe('proof data', () => {
  for (const network of ['arc-testnet', 'hedera-testnet'] as const) {
    test(`${network}: built from the real deployment and smoke files`, () => {
      const record = read<DeploymentRecord>(`deployments/${network}.json`)
      const smoke = read<SmokeFile>(`deployments/${network}.smoke.json`)
      const proof = buildProof(record, smoke, NETWORKS[network], null)
      assert.equal(proof.vault.address, record.vault)
      assert.equal(proof.vault.url, record.links.vault)
      assert.equal(proof.deployment.txUrl, record.links.deployTx)
      assert.equal(proof.smoke?.passed, true)
      for (const step of proof.smoke?.steps ?? []) {
        if (step.txHash) assert.ok(step.txUrl?.includes(step.txHash))
      }
    })
  }

  test('a smoke result for another vault is refused', () => {
    const record = read<DeploymentRecord>('deployments/arc-testnet.json')
    const smoke = { ...read<SmokeFile>('deployments/arc-testnet.smoke.json'), vault: '0x' + '11'.repeat(20) }
    assert.throws(() => buildProof(record, smoke, NETWORKS['arc-testnet'], null), /different vault/)
  })

  test('a deployment from another network is refused', () => {
    const record = read<DeploymentRecord>('deployments/arc-testnet.json')
    assert.throws(() => buildProof(record, null, NETWORKS['hedera-testnet'], null), /different networks/)
  })

  test('one failed smoke step means the proof does not pass', () => {
    const record = read<DeploymentRecord>('deployments/arc-testnet.json')
    const smoke = read<SmokeFile>('deployments/arc-testnet.smoke.json')
    const broken = { ...smoke, steps: smoke.steps.map((s, i) => (i === 0 ? { ...s, ok: false } : s)) }
    assert.equal(buildProof(record, broken, NETWORKS['arc-testnet'], null).smoke?.passed, false)
  })
})
