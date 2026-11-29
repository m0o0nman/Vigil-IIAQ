import { owner } from '../../../src/http'
import { Failure } from '../../../src/protocol'
import { localSnapshot } from '../../../src/local-shadow'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  if (!process.env.VIGIL_SHADOW_DIR || process.env.VERCEL) {
    return new Response('Local feed disabled', { status: 404 })
  }

  try {
    await owner(request)
  } catch (error) {
    return new Response('Authorization required', {
      status: error instanceof Failure ? error.status : 503
    })
  }

  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setInterval> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  let cleanup = () => {}

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false

      const stop = (close: boolean) => {
        if (closed) return
        closed = true
        clearInterval(timer)
        clearTimeout(expiry)
        request.signal.removeEventListener('abort', abort)
        if (close) {
          try { controller.close() } catch {}
        }
      }

      const abort = () => stop(true)
      cleanup = () => stop(false)

      const send = () => {
        if (closed || (controller.desiredSize ?? 0) <= 0)
          return
        try {
          const value = JSON.stringify(localSnapshot())
          controller.enqueue(
            encoder.encode(`data: ${value}\n\n`)
          )
        } catch {
          stop(true)
        }
      }

      if (request.signal.aborted) {
        stop(true)
        return
      }

      request.signal.addEventListener('abort', abort)
      timer = setInterval(send, 1000)
      expiry = setTimeout(() => stop(true), 300000)
      send()
    },
    cancel() { cleanup() }
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'X-Accel-Buffering': 'no'
    }
  })
}