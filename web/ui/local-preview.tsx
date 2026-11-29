'use client'

import { useEffect, useState } from 'react'
import { getAuth } from 'firebase/auth'
import { Dashboard } from './dashboard'
import { VigilContext, useVigil } from './live'
import { observationTime, type Latest } from './state'
import type { Projection } from '../src/store'

type Snapshot = {
  revision: number
  requested: Projection['command']
  manualEnabled: boolean
  latest: Latest | null
  buffer: Projection['buffer']
}

export function LocalPreview() {
  const cloud = useVigil()

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [connected, setConnected] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState(false)
  const [lastValid, setLastValid] = useState<number | null>(null)

  useEffect(() => {
    if (cloud.access !== 'owner') return

    let active = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const abort = new AbortController()

    async function connect() {
      try {
        const user = getAuth().currentUser
        if (!user) throw new Error('Sign-in required')

        const token = await user.getIdToken()
        if (!active) return

        const response = await fetch('/api/local-live', {
          headers: { Authorization: 'Bearer ' + token },
          signal: abort.signal,
          cache: 'no-store'
        })

        if (!response.ok || !response.body)
          throw new Error('Local feed unavailable')

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let pending = ''

        try {
          while (active) {
            const { done, value } = await reader.read()
            if (done) break

            pending += decoder.decode(value, { stream: true })

            let boundary: number

            while ((boundary = pending.indexOf('\n\n')) >= 0) {
              const message = pending.slice(0, boundary)
              pending = pending.slice(boundary + 2)

              if (!message.startsWith('data: ') || !active)
                continue

              const next = JSON.parse(
                message.slice(6)
              ) as Snapshot | null

              setSnapshot(next)
              setConnected(true)
              setReady(true)
              setError(false)

              if (next?.latest?.sample.scd40.valid &&
                  typeof next.latest.sample.scd40.co2_ppm === 'number') {
                const time = observationTime(next.latest)
                setLastValid(previous =>
                  Math.max(previous ?? time, time)
                )
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => {})
          reader.releaseLock()
        }
      } catch {
        if (active) {
          setError(true)
          setReady(true)
        }
      } finally {
        if (active) {
          setConnected(false)
          retry = setTimeout(connect, 2000)
        }
      }
    }

    void connect()

    return () => {
      active = false
      abort.abort()
      clearTimeout(retry)
    }
  }, [cloud.access])

  if (cloud.access !== 'owner') return null

  return (
    <VigilContext.Provider value={{
      ...cloud,
      latest: snapshot?.latest ?? null,
      recent: snapshot?.buffer ?? null,
      requested: snapshot?.requested ?? null,
      connected,
      liveReady: ready,
      liveError: error,
      lastValid
    }}>
      <div className="notice" role="status">
        LOCAL PROCESSOR PREVIEW — {connected
          ? 'Feed connected'
          : 'Connecting'}
        {' · '}Experimental model state.
        {' '}Fan commands use the local controller when enabled. Calibration remains restricted.
      </div>

      <Dashboard localPreview localCommands={snapshot?.manualEnabled === true} />
    </VigilContext.Provider>
  )
}