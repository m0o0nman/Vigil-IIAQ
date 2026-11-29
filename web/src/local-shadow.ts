import { gatePilotFan } from './pilot-fan'
import { FAN_REQUEST_PATH, parseFanRequest } from './fan-mailbox'
import { existsSync } from 'node:fs'
import { CloudOutbox } from './cloud-outbox'
import { LocalIngress } from './local-ingress'
import { firebaseStore } from './firebase'
import { ownerChange } from './service'
import { join } from 'node:path'

import { LocalStore } from './checkpoint-store'
import { ingest } from './service'
import type { Batch } from './protocol'

const cache = globalThis as typeof globalThis & {
  __vigilShadow?: {
    directory: string
    store: LocalStore
  }
}

export async function shadowTelemetry(batch: Batch) {
  const directory = process.env.VIGIL_SHADOW_DIR
  if (!directory) return

  if (!cache.__vigilShadow) {
    cache.__vigilShadow = {
      directory,
      store: new LocalStore(directory)
    }
  }

  if (cache.__vigilShadow.directory !== directory) {
    throw new Error('Shadow directory changed; restart required')
  }

  const store = cache.__vigilShadow.store
  const started = performance.now()

  await ingest(store, batch)

  const elapsed = performance.now() - started
  const view = store.projection()
  const latest = view.latest

  console.log(
    `[VIGIL-SHADOW] ` +
    `Boot=${batch.boot_id.slice(0,8)} ` +
    `First=${batch.records[0].seq} ` +
    `Last=${batch.records.at(-1)!.seq} ` +
    `LocalMs=${elapsed.toFixed(2)} ` +
    `LiveSeq=${latest?.sample.seq ?? 0} ` +
    `CO2=${latest?.sample.scd40.co2_ppm ?? 'NA'} ` +
    `OccupancyReady=${latest?.occupancy_ready ?? false} ` +
    `DustReady=${latest?.dust.ready ?? false}`
  )
}

let lastHistoryRevision = -1

export function localSnapshot() {
  const directory = process.env.VIGIL_SHADOW_DIR
  if (!directory || cache.__vigilShadow?.directory !== directory)
    return null

  const store = cache.__vigilShadow.store
  const original = store.projection()
  const view = store.historyProjection()

  const recovered = Object.keys(view.buffer)
    .filter(key => !(key in original.buffer)).length

  if (lastHistoryRevision !== view.revision) {
    lastHistoryRevision = view.revision

    console.log(
      `[VIGIL-HISTORY] ` +
      `Seq=${view.latest?.sample.seq ?? 0} ` +
      `Original=${Object.keys(original.buffer).length} ` +
      `Recovered=${recovered} ` +
      `Total=${Object.keys(view.buffer).length}`
    )
  }

  return {
    revision: view.revision,
    requested: view.command,
    manualEnabled:
      !process.env.VERCEL &&
      process.env.VIGIL_LOCAL_PILOT === '1' &&
      process.env.VIGIL_LOCAL_AUTO === '1' &&
      process.env.VIGIL_LOCAL_MANUAL === '1',
    latest: view.latest ? {
      ...view.latest,
      boot_id: view.boot,
      received_at: view.observed,
      dropped_total: view.drops,
      missing_records: view.gaps,
      decision_reason: view.reason
    } : null,
    buffer: view.buffer
  }
}

const pilotCache = globalThis as typeof globalThis & {
  __vigilPilot?: Promise<LocalIngress>
}

function startRemoteFan(
  pilot: LocalIngress,
  directory: string
) {
  let failed = false

  async function poll() {
    try {

      if (existsSync(join(
        directory,'simulate-cloud-outage.flag'
      ))) {
        throw new Error('Simulated Firebase outage')
      }

      const input = await firebaseStore.atomic(
        tx => tx.read<unknown>(FAN_REQUEST_PATH)
      )

      const request = parseFanRequest(input)

      if (request && await pilot.remoteCommand(request)) {
        console.log(
          '[VIGIL-REMOTE-FAN] Applied ' +
          request.mode +
          ' ID=' + request.id +
          ' Expires=' + request.expires
        )
      }

      if (failed) {
        console.log(
          '[VIGIL-REMOTE-FAN] Cloud connection recovered'
        )
      }

      failed = false

    } catch {
      if (!failed) {
        console.warn(
          '[VIGIL-REMOTE-FAN] Cloud unavailable; local control retained'
        )
      }

      failed = true

    } finally {
      setTimeout(poll,1000).unref()
    }
  }

  console.log('[VIGIL-REMOTE-FAN] Cloud command polling enabled')
  void poll()
}

async function initializePilot() {
  const directory = process.env.VIGIL_SHADOW_DIR

  if (!directory || process.env.VERCEL ||
      process.env.VIGIL_LOCAL_PILOT !== '1')
    throw new Error('Local pilot disabled')

  if (!cache.__vigilShadow) {
    cache.__vigilShadow = {
      directory,
      store: new LocalStore(directory)
    }
  }

  if (cache.__vigilShadow.directory !== directory)
    throw new Error('Shadow directory mismatch')

  const store = cache.__vigilShadow.store

  if (store.projection().calibration)
    throw new Error('Calibration active')

  const previous = store.projection().command.mode

  const mode = process.env.VIGIL_LOCAL_AUTO !== '1'
    ? 'off'
    : process.env.VIGIL_LOCAL_MANUAL === '1'
      ? previous === 'freshen' ? 'off' : previous
      : 'auto'

  if (store.projection().command.mode !== mode)
    await ownerChange(store, 'command', {mode})

  const queue = new CloudOutbox(
    join(directory, 'cloud-outbox')
  )

  const pilot = new LocalIngress(
    store,
    queue,
    (batch, receivedAt) =>
            (() => {
        if (existsSync(join(directory, 'simulate-cloud-outage.flag')))
          throw new Error('Simulated Firebase outage')

        return ingest(firebaseStore, batch, receivedAt)
      })()
  )

  await pilot.recover()
  pilot.start()

  if (
    process.env.VIGIL_REMOTE_FAN === '1' &&
    process.env.VIGIL_LOCAL_AUTO === '1' &&
    process.env.VIGIL_LOCAL_MANUAL === '1'
  ) {
    startRemoteFan(pilot,directory)
  }

  console.log(
    '[VIGIL-PILOT] Local-first ingestion active; backend fan mode ' + mode.toUpperCase()
  )

  return pilot
}

export async function localPilotAccept(batch: Batch) {
  pilotCache.__vigilPilot ??= initializePilot()

  const pilot = await pilotCache.__vigilPilot
  const reply = await pilot.accept(batch)

  // Accept only bounded automatic leases from local inference.
  // Firebase replies never enter the physical command path.
  const safe = gatePilotFan(
    reply,
    process.env.VIGIL_LOCAL_AUTO === '1',
    process.env.VIGIL_LOCAL_MANUAL === '1'
  )

  console.log(
    `[VIGIL-FAN] Seq=${safe.ack_seq}` +
    ` Mode=${safe.mode}` +
    ` Command=${safe.fan_cmd}` +
    ` Lease=${safe.fan_seconds}s`
  )

  return safe
}
export async function localPilotCommand(
  input: Record<string, unknown>,
  key: string
) {
  if (
    process.env.VERCEL ||
    process.env.VIGIL_LOCAL_PILOT !== '1' ||
    process.env.VIGIL_LOCAL_AUTO !== '1' ||
    process.env.VIGIL_LOCAL_MANUAL !== '1'
  ) throw new Error('Local commands disabled')

  pilotCache.__vigilPilot ??= initializePilot()
  const pilot = await pilotCache.__vigilPilot

  return pilot.command(input, key)
}