import {
  mkdirSync, readdirSync, readFileSync,
  openSync, closeSync, writeFileSync,
  fsyncSync, renameSync, unlinkSync, existsSync
} from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { parseBatch, type Batch } from './protocol'

type Entry = {
  order: number
  id: string
  receivedAt: number
  batch: Batch
}

type Ack = {
  boot_id: string
  ack_seq: number
}

type Sink = (batch: Batch, receivedAt: number) => Promise<Ack>

function digest(batch: Batch) {
  return createHash('sha256')
    .update(JSON.stringify(batch)).digest('hex')
}

export class CloudOutbox {
  private entries = new Map<number, Entry>()
  private sizes = new Map<number, number>()
  private order = 0
  private bytes = 0
  private running = false

  constructor(
    private readonly directory: string,
    private readonly maxBytes = 128 * 1024 * 1024
  ) {
    mkdirSync(directory, { recursive: true })

    for (const name of readdirSync(directory)
      .filter(n => /^\d{12}\.json$/.test(n)).sort()) {

      const raw = readFileSync(join(directory, name))
      const entry = JSON.parse(raw.toString('utf8')) as Entry

      parseBatch(entry.batch)

      if (entry.order !== Number(name.slice(0,-5)) ||
          entry.id !== digest(entry.batch) ||
          !Number.isSafeInteger(entry.receivedAt))
        throw new Error('Invalid outbox entry')

      this.entries.set(entry.order, entry)
      this.sizes.set(entry.order, raw.length)
      this.order = Math.max(this.order, entry.order)
      this.bytes += raw.length
    }
  }

  private filename(order: number) {
    return join(this.directory,
      String(order).padStart(12,'0') + '.json')
  }

  enqueue(input: unknown, receivedAt = Date.now()) {
    const batch = parseBatch(input)

    if (!Number.isSafeInteger(receivedAt))
      throw new Error('Invalid receipt time')

    if (Buffer.byteLength(JSON.stringify(batch)) > 32768)
      throw new Error('Payload too large')

    const id = digest(batch)

    for (const entry of this.entries.values()) {
      if (entry.id === id) return entry.id
    }

    const entry: Entry = {
      order: this.order + 1, id, receivedAt, batch
    }

    const raw = JSON.stringify(entry)
    const size = Buffer.byteLength(raw)

    if (this.bytes + size > this.maxBytes)
      throw new Error('Cloud outbox full')

    const target = this.filename(entry.order)
    const temp = target + '.' + randomUUID() + '.tmp'

    if (existsSync(target))
      throw new Error('Outbox writer conflict')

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

    this.order = entry.order
    this.entries.set(entry.order, JSON.parse(raw))
    this.sizes.set(entry.order, size)
    this.bytes += size

    return id
  }

  stats() {
    return {
      pending: this.entries.size,
      bytes: this.bytes
    }
  }

  async flushOne(send: Sink): Promise<boolean> {
    if (this.running) return false

    const entry = this.entries.values().next().value
    if (!entry) return false

    this.running = true

    try {
      const ack = await send(
        structuredClone(entry.batch),
        entry.receivedAt
      )

      if (ack.boot_id !== entry.batch.boot_id ||
          ack.ack_seq !== entry.batch.records.at(-1)!.seq)
        throw new Error('Invalid cloud acknowledgement')

      unlinkSync(this.filename(entry.order))

      this.entries.delete(entry.order)
      this.bytes -= this.sizes.get(entry.order)!
      this.sizes.delete(entry.order)

      return true
    } finally {
      this.running = false
    }
  }
}