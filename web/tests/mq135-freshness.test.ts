import {it,expect} from 'vitest'
import {statusOf} from '../ui/state'

const now=1000000

function snapshot(
  delay=0,
  mqAge=200,
  fresh=true,
  valid=true,
  ready=true,
  alert=false,
  gasStatus=alert?'UNUSUAL_RESPONSE':'NO_CONFIRMED_RESPONSE'
){
  return {
    received_at:now-delay,
    sample:{
      uptime_ms:100000,
      scd40:{
        at_ms:98000,
        valid:true,
        control_fresh:true,
        co2_ppm:615,
        temperature_c:26.5,
        rh_pct:64
      },
      mq135:{
        at_ms:100000-mqAge,
        fresh,
        valid,
        rs_kohm:28.163025
      }
    },
    gas_ready:ready,
    gas:{status:gasStatus,alert},
    occupancy_ready:false
  } as Parameters<typeof statusOf>[0]
}

it('MQ freshness: normal during five-second delivery interval',()=>{
  expect(statusOf(snapshot(5000),now,true).fumes)
    .toBe('Normal')
})

it('MQ freshness: retains a valid elevated inference',()=>{
  expect(statusOf(snapshot(5000,200,true,true,true,true),now,true).fumes)
    .toBe('Elevated')
})

it('MQ freshness: rejects stale ADC acquisition',()=>{
  expect(statusOf(snapshot(0,1501),now,true).fumes)
    .toBe('Unavailable')
})

it('MQ freshness: rejects expired delivered measurements',()=>{
  expect(statusOf(snapshot(9800),now,true).fumes)
    .toBe('Normal')

  expect(statusOf(snapshot(9801),now,true).fumes)
    .toBe('Unavailable')
})

it('MQ freshness: rejects invalid or nonfresh sensor data',()=>{
  expect(statusOf(snapshot(0,200,false),now,true).fumes)
    .toBe('Unavailable')

  expect(statusOf(snapshot(0,200,true,false),now,true).fumes)
    .toBe('Unavailable')
})

it('MQ freshness: rejects inference that is not ready',()=>{
  expect(statusOf(snapshot(0,200,true,true,false),now,true).fumes)
    .toBe('Unavailable')
})

it('MQ freshness: rejects disconnected and expired devices',()=>{
  expect(statusOf(snapshot(),now,false).fumes)
    .toBe('Unavailable')

  expect(statusOf(snapshot(16000),now,true).fumes)
    .toBe('Unavailable')
})

it('MQ freshness: preserves calibration and warmup statuses',()=>{
  expect(statusOf(
    snapshot(0,200,true,true,false,false,'BASELINE_REQUIRED'),
    now,true
  ).fumes).toBe('Needs calibration')

  for(const status of ['WARMING_UP','VOTE_WARMUP']){
    expect(statusOf(
      snapshot(0,200,true,true,false,false,status),
      now,true
    ).fumes).toBe('Warming up')
  }
})