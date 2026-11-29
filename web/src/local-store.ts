import {
  mkdirSync, readdirSync, readFileSync,
  openSync, closeSync, writeFileSync,
  fsyncSync, renameSync, existsSync, unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { blank, type Store, type Tx, type Projection } from './store'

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
        ? merge(prior, value)
        : value
  }

  return out
}

export class LocalStore implements Store {
  private docs = new Map<string, object>()
  private queue: Promise<unknown> = Promise.resolve()
  private revision = 0
  private bytes = 0

  constructor(
    private readonly directory: string,
    private readonly maxBytes = 64 * 1024 * 1024
  ) {
    mkdirSync(directory, { recursive: true })

    const files = readdirSync(directory)
      .filter(n => /^\d{12}\.json$/.test(n))
      .sort()

    for (const file of files) {
      if (Number(file.slice(0, -5)) !== this.revision + 1) {
        throw new Error('Missing local transaction')
      }

      const raw = readFileSync(join(directory, file))
      const rows = JSON.parse(raw.toString('utf8'))

      if (!Array.isArray(rows)) {
        throw new Error('Invalid local transaction')
      }

      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 2 ||
            typeof row[0] !== 'string' ||
            !row[1] || typeof row[1] !== 'object') {
          throw new Error('Corrupted local transaction')
        }

        this.docs.set(row[0], row[1])
      }

      this.bytes += raw.length
      this.revision++
    }
  }

  atomic<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const staged = new Map<string, object>()

      const tx: Tx = {
        read: async <V>(path: string) =>
          structuredClone(this.docs.get(path) ?? null) as V | null,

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

      if (this.bytes + size > this.maxBytes) {
        throw new Error('Local storage limit reached')
      }

      const name = String(this.revision + 1)
        .padStart(12, '0') + '.json'

      const target = join(this.directory, name)
      const temp = target + '.' + randomUUID() + '.tmp'

      if (existsSync(target)) {
        throw new Error('Local writer conflict')
      }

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

      for (const [path, value] of JSON.parse(raw)) {
        this.docs.set(path, value)
      }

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

  async publish(view: Projection): Promise<number> {
    const current = this.projection()

    if (current.revision < view.revision) {
      throw new Error('Projection not committed locally')
    }

    return current.revision
  }
}