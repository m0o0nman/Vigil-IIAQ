type FanReply = {
  mode: string
  fan_cmd: string
  fan_seconds: number
}

export function gatePilotFan<T extends FanReply>(
  reply: T,
  enabled: boolean,
  manual = false
) {
  const validOn =
    reply.fan_cmd === 'on' &&
    Number.isInteger(reply.fan_seconds) &&
    reply.fan_seconds >= 1 &&
    reply.fan_seconds <= 10

  const validOff =
    reply.fan_cmd === 'off' &&
    reply.fan_seconds === 0

  if (
    enabled &&
    (reply.mode === 'auto' ||
     (manual && reply.mode === 'freshen' && validOn)) &&
    (validOn || validOff)
  ) {
    return reply
  }

  return {
    ...reply,
    mode: 'off' as const,
    fan_cmd: 'off' as const,
    fan_seconds: 0
  }
}