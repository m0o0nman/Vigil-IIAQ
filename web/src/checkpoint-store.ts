import type { Control, Minute } from './service'
import {
  mkdirSync, readdirSync, readFileSync,
  openSync, closeSync, writeFileSync,
  fsyncSync, renameSync, existsSync, unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { blank, type Store, type Tx, type Projection } from './store'

type Row = [string, object]

function merge(old: object, update: object): object {
  const out: Record<string, unknown> = { ...old }

  for (const [key, value] of Object.entries(update)) {
    const prior = out[key]
    out[key] =
      prior && typeof prior === 'object' &&
      !Array.isArray(prior) &&
      value && typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length
        ? merge(prior, value) : value
  }

  return out
}

function checksum(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex')
}

function validateRows(rows: unknown): asserts rows is Row[] {
  if (!Array.isArray(rows))
    throw new Error('Invalid transaction rows')

  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 ||
        typeof row[0] !== 'string' ||
        !row[1] || typeof row[1] !== 'object' ||
        Array.isArray(row[1]))
      throw new Error('Corrupted transaction rows')
  }
}

function persist(target: string, raw: string) {
  const temp = target + '.' + randomUUID() + '.tmp'

  if (existsSync(target))
    throw new Error('Local writer conflict')

  try {
    const fd = openSync(temp, 'wx')
    try {
      writeFileSync(fd, raw, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, target)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

export class LocalStore implements Store {
  private docs = new Map<string, object>()
  private queue: Promise<unknown> = Promise.resolve()
  private revision = 0
  private checkpointRevision = 0
  private bytes = 0

  constructor(
    private readonly directory: string,
    private readonly maxBytes = 64 * 1024 * 1024
  ) {
    mkdirSync(directory, { recursive: true })

    const files = readdirSync(directory)

    const checkpoint = files
      .filter(n => /^checkpoint-\d{12}\.json$/.test(n))
      .sort().at(-1)

    if (checkpoint) {
      const raw = readFileSync(join(directory, checkpoint))
      const saved = JSON.parse(raw.toString('utf8'))
      const payload = saved.payload

      if (!payload ||
          saved.sha256 !== checksum(payload) ||
          !Number.isSafeInteger(payload.revision) ||
          payload.revision !== Number(checkpoint.slice(11, -5)))
        throw new Error('Invalid checkpoint integrity')

      validateRows(payload.rows)

      for (const [key, value] of payload.rows)
        this.docs.set(key, value)

      this.revision = payload.revision
      this.checkpointRevision = this.revision
      this.bytes = raw.length
    }

    for (const file of files
      .filter(n => /^\d{12}\.json$/.test(n)).sort()) {

      const revision = Number(file.slice(0, -5))

      if (revision <= this.checkpointRevision) continue

      if (revision !== this.revision + 1)
        throw new Error('Missing local transaction')

      const raw = readFileSync(join(directory, file))
      const rows = JSON.parse(raw.toString('utf8'))

      validateRows(rows)

      for (const [key, value] of rows)
        this.docs.set(key, value)

      this.bytes += raw.length
      this.revision++
    }

    this.cleanupCovered()
  }

  private cleanupCovered() {
    if (!this.checkpointRevision) return

    for (const name of readdirSync(this.directory)) {
      if (/^\d{12}\.json$/.test(name) &&
          Number(name.slice(0,-5)) <= this.checkpointRevision)
        unlinkSync(join(this.directory, name))

      if (/^checkpoint-\d{12}\.json$/.test(name) &&
          Number(name.slice(11,-5)) < this.checkpointRevision)
        unlinkSync(join(this.directory, name))
    }
  }

  private checkpoint() {
    if (this.revision <= this.checkpointRevision) return

    const payload = {
      revision: this.revision,
      rows: [...this.docs]
    }

    const raw = JSON.stringify({
      payload, sha256: checksum(payload)
    })

    const size = Buffer.byteLength(raw)

    if (size > this.maxBytes)
      throw new Error('Local storage limit reached')

    const name = 'checkpoint-' +
      String(this.revision).padStart(12, '0') + '.json'

    const before = this.bytes

    persist(join(this.directory, name), raw)

    this.checkpointRevision = this.revision
    this.bytes = size

    this.cleanupCovered()

    console.log(
      `[VIGIL-CHECKPOINT] Revision=${this.revision} ` +
      `BeforeMB=${(before/1048576).toFixed(3)} ` +
      `AfterMB=${(size/1048576).toFixed(3)}`
    )
  }

  atomic<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      this.cleanupCovered()

      const staged = new Map<string, object>()

      const tx: Tx = {
        read: async <V>(path: string) =>
          structuredClone(
            this.docs.get(path) ?? null
          ) as V | null,

        put: (path, value, combine = false) => {
          const prior = staged.get(path) ??
            this.docs.get(path) ?? {}

          staged.set(path, structuredClone(
            combine ? merge(prior, value) : value
          ))
        }
      }

      const output = await work(tx)

      if (!staged.size) return output

      const raw = JSON.stringify([...staged])
      const size = Buffer.byteLength(raw)

      if (this.revision - this.checkpointRevision >= 32 ||
          this.bytes + size > this.maxBytes)
        this.checkpoint()

      if (this.bytes + size > this.maxBytes)
        throw new Error('Local storage limit reached')

      const name = String(this.revision + 1)
        .padStart(12, '0') + '.json'

      persist(join(this.directory, name), raw)

      for (const [key, value] of JSON.parse(raw))
        this.docs.set(key, value)

      this.revision++
      this.bytes += size

      return output
    })

    this.queue = result.catch(() => {})
    return result
  }

  projection(): Projection {
    const control = this.docs.get('system/projection') as
      { view: Projection } | undefined

    return structuredClone(control?.view ?? blank())
  }

  historyProjection(): Projection {
    const view = this.projection()

    const control = this.docs.get('system/projection') as
      Control | undefined

    if (!view.boot || !view.latest || !control?.active)
      return view

    const latest = view.latest
    const end = latest.capture_ms
    const start = Math.max(0, end - 300000)

    const buffer: Projection['buffer'] = {
      ...view.buffer
    }

    const restore = (minute: Minute | null | undefined) => {
      if (!minute) return

      for (const result of Object.values(minute.rows)) {
        const seq = result.sample.seq
        const t = result.capture_ms

        if (seq > latest.sample.seq ||
            t < start || t > end ||
            result.versions !== latest.versions)
          continue

        buffer[String(seq)] = {
          t,
          ppm: result.sample.scd40.control_fresh
            ? result.sample.scd40.co2_ppm
            : null,
          fan: result.sample.fan_on
        }
      }
    }

    // Read only archived minutes in the current window.
    for (
      let minute = Math.floor(start / 60000);
      minute <= Math.floor(end / 60000);
      minute++
    ) {
      const key = `sessions/${view.boot}/minutes/${minute}`

      restore(this.docs.get(key) as Minute | undefined)
    }

    // Include the current unsealed minute.
    restore(control.active.open)

    for (const [key, row] of Object.entries(buffer)) {
      if (row.t < start || row.t > end ||
          Number(key) > latest.sample.seq)
        delete buffer[key]
    }

    // Only the returned graph changes.
    // The authoritative live projection stays untouched.
    return { ...view, buffer }
  }
  async publish(view: Projection): Promise<number> {
    const current = this.projection()

    if (current.revision < view.revision)
      throw new Error('Projection not committed locally')

    return current.revision
  }
}