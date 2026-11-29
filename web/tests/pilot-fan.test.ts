import { expect, it } from 'vitest'
import { gatePilotFan } from '../src/pilot-fan'

const reply = {
  boot_id: 'test-boot',
  ack_seq: 123,
  mode: 'auto',
  fan_cmd: 'on',
  fan_seconds: 10
}

it('disables automatic control by default', () => {
  expect(gatePilotFan(reply, false))
    .toMatchObject({
      mode: 'off',
      fan_cmd: 'off',
      fan_seconds: 0
    })
})

it('allows bounded automatic ON leases', () => {
  expect(gatePilotFan(reply, true)).toEqual(reply)
})

it('allows automatic OFF decisions', () => {
  const off = {
    ...reply,
    fan_cmd: 'off',
    fan_seconds: 0
  }

  expect(gatePilotFan(off, true)).toEqual(off)
})

it('rejects excessively long leases', () => {
  expect(gatePilotFan({
    ...reply,
    fan_seconds: 120
  }, true).fan_cmd).toBe('off')
})

it('rejects invalid lease durations', () => {
  for (const seconds of [0,-1,NaN,Infinity,1.5]) {
    expect(gatePilotFan({
      ...reply,
      fan_seconds: seconds
    }, true).fan_cmd).toBe('off')
  }
})

it('rejects manual freshen commands during this stage', () => {
  expect(gatePilotFan({
    ...reply,
    mode: 'freshen'
  }, true).fan_cmd).toBe('off')
})

it('preserves telemetry acknowledgement identity', () => {
  const result = gatePilotFan(reply, false)

  expect(result.boot_id).toBe(reply.boot_id)
  expect(result.ack_seq).toBe(reply.ack_seq)
})
it('permits manual freshen only when explicitly enabled', () => {
  const manual = {...reply, mode:'freshen'}

  expect(gatePilotFan(manual,true,false).fan_cmd).toBe('off')
  expect(gatePilotFan(manual,true,true)).toEqual(manual)
})

it('rejects manual freshen when local authority is disabled', () => {
  expect(gatePilotFan({
    ...reply, mode:'freshen'
  },false,true).fan_cmd).toBe('off')
})

it('rejects excessive manual leases', () => {
  expect(gatePilotFan({
    ...reply, mode:'freshen', fan_seconds:11
  },true,true).fan_cmd).toBe('off')
})

it('rejects malformed freshen OFF replies', () => {
  expect(gatePilotFan({
    ...reply, mode:'freshen',
    fan_cmd:'off', fan_seconds:0
  },true,true).mode).toBe('off')
})