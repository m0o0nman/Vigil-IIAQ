import type { Mode } from './engine'

export const FAN_REQUEST_PATH = 'system/fan-request'

export const REMOTE_DELIVERY_MS = 30000
export const FRESHEN_MS = 10000

export type FanRequest = {
  id: string
  mode: Mode
  issuedAt: number
  expires: number
}

export function parseFanRequest(
  value: unknown
): FanRequest | null {

  if (!value || typeof value !== 'object' ||
      Array.isArray(value)) return null

  const v = value as Record<string, unknown>

  if (Object.keys(v).length !== 4)
    return null

  if (typeof v.id !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v.id))
    return null

  if (v.mode !== 'auto' &&
      v.mode !== 'off' &&
      v.mode !== 'freshen')
    return null

  if (typeof v.issuedAt !== 'number' ||
      !Number.isSafeInteger(v.issuedAt) ||
      v.issuedAt <= 0)
    return null

  if (typeof v.expires !== 'number' ||
      !Number.isSafeInteger(v.expires))
    return null

  const expected = v.mode === 'freshen'
    ? v.issuedAt + FRESHEN_MS
    : 0

  // Accept persistent requests and older bounded leases.
  if (v.expires !== 0 && v.expires !== expected)
    return null

  return {
    id: v.id,
    mode: v.mode,
    issuedAt: v.issuedAt,
    expires: v.expires
  }
}

export function deliverable(
  request: FanRequest,
  now: number
): boolean {

  if (!Number.isSafeInteger(now) ||
      now < request.issuedAt)
    return false

  if (now - request.issuedAt > REMOTE_DELIVERY_MS)
    return false

  if (request.mode === 'freshen' &&
      request.expires > 0 &&
      request.expires - now < 1000)
    return false

  return true
}