import {
  mkdirSync, existsSync, openSync, closeSync,
  writeFileSync, fsyncSync, renameSync,
  readFileSync, readdirSync, unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { parseBatch, type Batch } from './protocol'

export type InboxEntry = {
  id: string
  receivedAt: number
  batch: Batch
}

function digest(batch: Batch) {
  return createHash('sha256')
    .update(JSON.stringify(batch))
    .digest('hex')
}

export class LocalInbox {
  constructor(private readonly directory: string) {
    mkdirSync(directory, { recursive: true })
  }

  enqueue(input: unknown): InboxEntry {
    const batch = parseBatch(input)
    const body = JSON.stringify(batch)

    if (Buffer.byteLength(body) > 32768) {
      throw new Error('Payload exceeds local inbox limit')
    }

    const id = digest(batch)
    const target = join(this.directory, id + '.json')

    if (existsSync(target)) return this.read(id)

    const entry: InboxEntry = {
      id,
      receivedAt: Date.now(),
      batch
    }

    const temporary = target + '.' + randomUUID() + '.tmp'

    try {
      const fd = openSync(temporary, 'wx')
      try {
        writeFileSync(fd, JSON.stringify(entry), 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }

      renameSync(temporary, target)
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary)
    }

    return entry
  }

  read(id: string): InboxEntry {
    if (!/^[0-9a-f]{64}$/.test(id)) {
      throw new Error('Invalid inbox identity')
    }

    const entry = JSON.parse(
      readFileSync(join(this.directory, id + '.json'), 'utf8')
    ) as InboxEntry

    const batch = parseBatch(entry.batch)

    if (entry.id !== id || digest(batch) !== id ||
        !Number.isSafeInteger(entry.receivedAt)) {
      throw new Error('Invalid stored telemetry')
    }

    return entry
  }

  pending(): InboxEntry[] {
    return readdirSync(this.directory)
      .filter(name => /^[0-9a-f]{64}\.json$/.test(name))
      .map(name => this.read(name.slice(0, -5)))
      .sort((a, b) => a.receivedAt - b.receivedAt ||
        a.id.localeCompare(b.id))
  }
}