import { ingestRoute } from '../../../src/http'
import { shadowTelemetry, localPilotAccept } from '../../../src/local-shadow'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  if (process.env.VIGIL_LOCAL_PILOT === '1' &&
      !process.env.VERCEL)
    return ingestRoute(
      request, undefined, undefined, localPilotAccept
    )

  return ingestRoute(
    request, undefined,
    !process.env.VERCEL && process.env.VIGIL_SHADOW_DIR
      ? shadowTelemetry : undefined
  )
}