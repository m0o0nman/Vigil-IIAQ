import { CloudOutbox } from './cloud-outbox'
import { ingest, ownerChange, applyRemoteFan } from './service'
import { parseBatch, type Batch } from './protocol'
import type { Store } from './store'

type Ack = {
  boot_id: string
  ack_seq: number
}

type Sink = (
  batch: Batch,
  receivedAt: number
) => Promise<Ack>

export class LocalIngress {
  private serial: Promise<unknown> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private enabled = false
  private busy = false
  private failures = 0

  constructor(
    private readonly store: Store,
    private readonly outbox: CloudOutbox,
    private readonly sink: Sink
  ) {}

  command(input: Record<string, unknown>, key: string) {
    const result = this.serial.then(() =>
      ownerChange(this.store, 'command', input, Date.now(), key)
    )
    this.serial = result.catch(() => {})
    return result
  }

  remoteCommand(input: unknown) {
    const result = this.serial.then(() =>
      applyRemoteFan(this.store,input)
    )

    this.serial = result.catch(() => {})
    return result
  }

  accept(input: unknown, receivedAt = Date.now()) {
    const result = this.serial.then(async () => {
      const started = performance.now()
      const batch = parseBatch(input)

      await this.recoverPending()

      // Save the pending cloud upload in the
      // same transaction as local inference.
      const durable: Store = {
        atomic: work => this.store.atomic(async tx => {
          const result = await work(tx)

          tx.put('system/pending-upload', {
            batch, receivedAt
          })

          return result
        }),

        publish: view => this.store.publish(view)
      }

      const reply = await ingest(
        durable, batch, receivedAt
      )

      await this.recoverPending()

      console.log(
        `[VIGIL-LOCAL-ACK] ` +
        `Seq=${reply.ack_seq} ` +
        `LocalMs=${(performance.now()-started).toFixed(2)} ` +
        `Pending=${this.outbox.stats().pending}`
      )

      this.schedule(0)

      return reply
    })

    this.serial = result.catch(() => {})
    return result
  }

  private async recoverPending() {
    const pending = await this.store.atomic(tx =>
      tx.read<{
        batch: Batch | null
        receivedAt: number
      }>('system/pending-upload')
    )

    if (!pending?.batch) return

    this.outbox.enqueue(
      pending.batch, pending.receivedAt
    )

    this.schedule(0)

    await this.store.atomic(async tx => {
      tx.put('system/pending-upload', {
        batch: null,
        receivedAt: 0
      })
    })
  }

  recover() {
    const result = this.serial.then(
      () => this.recoverPending()
    )

    this.serial = result.catch(() => {})
    return result
  }
  start() {
    this.enabled = true
    this.schedule(0)
  }

  stop() {
    this.enabled = false
    clearTimeout(this.timer)
    this.timer = undefined
  }

  stats() {
    return {
      ...this.outbox.stats(),
      busy: this.busy,
      failures: this.failures
    }
  }

  private schedule(delay: number) {
    if (!this.enabled || this.busy ||
        this.timer !== undefined ||
        !this.outbox.stats().pending)
      return

    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.sync()
    }, delay)
  }

  private async sync() {
    if (!this.enabled || this.busy) return

    this.busy = true
    let delay = 0

    try {
      const started = performance.now()

      const uploaded = await this.outbox.flushOne(
        this.sink
      )

      if (uploaded) {
        this.failures = 0

        console.log(
          `[VIGIL-CLOUD] Synced ` +
          `CloudMs=${(performance.now()-started).toFixed(2)} ` +
          `Pending=${this.outbox.stats().pending}`
        )
      }
    } catch {
      this.failures++

      delay = Math.min(
        30000,
        1000 * 2 ** Math.min(this.failures-1, 5)
      )

      console.warn(
        `[VIGIL-CLOUD] RetryMs=${delay} ` +
        `Pending=${this.outbox.stats().pending}`
      )
    } finally {
      this.busy = false
      this.schedule(delay)
    }
  }
}