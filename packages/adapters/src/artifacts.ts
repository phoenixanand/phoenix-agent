// Node-only: reads Foundry build output. Not exported from index.ts, so browser code never imports it.
import { readFileSync } from 'node:fs'
import type { Abi, Hex } from 'viem'

export interface Artifact {
  abi: Abi
  bytecode: { object: Hex }
}

export function loadArtifact(contract: string, file = contract): Artifact {
  const path = new URL(`../../../contracts/out/${file}.sol/${contract}.json`, import.meta.url)
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Artifact
  } catch {
    throw new Error(`Missing artifact for ${contract}. Run "forge build" first.`)
  }
}
