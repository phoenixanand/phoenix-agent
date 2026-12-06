import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * A single JSON file with atomic writes (temp file then rename). A crash can lose the last write
 * but never leaves a half-written file. Values must be JSON-safe (use strings for bigints).
 */
export class JsonStore<T> {
  private value: T

  constructor(
    private readonly file: string,
    initial: () => T,
  ) {
    this.value = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : initial()
  }

  get data(): T {
    return this.value
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.value, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
