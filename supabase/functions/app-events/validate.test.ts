// Run: deno test --no-config supabase/functions/app-events/validate.test.ts
// (--no-config: the Astro tsconfig.json at the repo root is not meant for Deno)
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { parseOccurredAt, validatePayload } from './validate.ts'

const NOW = new Date('2026-12-22T18:00:00Z')

function payload(overrides: Record<string, unknown> = {}) {
  return {
    device_day_id: '3f1c2a5e-8b7d-4c3a-9e21-0d6f5b4a7c19',
    platform: 'ios',
    app_version: '2.4.0',
    locale: 'de',
    events: [
      {
        name: 'match_started',
        occurred_at: '2026-12-22T19:04:11+01:00',
        props: {
          sport: 'padel',
          input_mode: 'duelMode',
          team_format: 'doubles',
          countdown: true,
          tournament: false,
        },
      },
    ],
    ...overrides,
  }
}

function event(name: string, props?: unknown, occurred_at = '2026-12-22T10:00:00+01:00') {
  return props === undefined ? { name, occurred_at } : { name, occurred_at, props }
}

function errorOf(body: unknown): string {
  const result = validatePayload(body, NOW)
  assert(!result.ok, 'expected validation to fail')
  return result.error
}

Deno.test('valid batch maps to rows', () => {
  const result = validatePayload(payload(), NOW)
  assert(result.ok)
  assertEquals(result.deviceDayId, '3f1c2a5e-8b7d-4c3a-9e21-0d6f5b4a7c19')
  assertEquals(result.rows, [
    {
      occurred_at: '2026-12-22T18:04:11.000Z',
      local_hour: 19,
      local_weekday: 2,
      platform: 'ios',
      app_version: '2.4.0',
      locale: 'de',
      name: 'match_started',
      sport: 'padel',
      input_mode: 'duelMode',
      team_format: 'doubles',
      countdown: true,
      tournament: false,
      duration_min: null,
    },
  ])
})

Deno.test('all event names with their props are accepted', () => {
  const result = validatePayload(
    payload({
      events: [
        event('app_opened', {}),
        event('app_opened'),
        event('match_finished', { sport: 'tennis', duration_min: 600 }),
        event('match_finished', { duration_min: 0 }),
        event('tournament_started', { sport: 'tableTennis' }),
        event('mirror_connected', {}),
        event('klikkr_paired', null),
        event('match_started', { sport: null }),
      ],
    }),
    NOW
  )
  assert(result.ok)
  assertEquals(result.rows.length, 8)
  assertEquals(result.rows[2].duration_min, 600)
  assertEquals(result.rows[7].sport, null)
})

Deno.test('build suffix is stripped from app_version', () => {
  const result = validatePayload(payload({ app_version: '2.4.0+57' }), NOW)
  assert(result.ok)
  assertEquals(result.rows[0].app_version, '2.4.0')
})

Deno.test('uppercase uuid is normalised', () => {
  const result = validatePayload(
    payload({ device_day_id: '3F1C2A5E-8B7D-4C3A-9E21-0D6F5B4A7C19' }),
    NOW
  )
  assert(result.ok)
  assertEquals(result.deviceDayId, '3f1c2a5e-8b7d-4c3a-9e21-0d6f5b4a7c19')
})

Deno.test('local hour and weekday come from the timestamp offset', () => {
  // Sunday 23:30 in New York is Monday 04:30 UTC.
  assertEquals(parseOccurredAt('2026-12-20T23:30:00-05:00'), {
    iso: '2026-12-21T04:30:00.000Z',
    epochMs: Date.UTC(2026, 11, 21, 4, 30),
    localHour: 23,
    localWeekday: 7,
  })
  const utc = parseOccurredAt('2026-12-21T00:15:00.123456Z')
  assertEquals(utc?.iso, '2026-12-21T00:15:00.123Z')
  assertEquals(utc?.localWeekday, 1)
  assertEquals(parseOccurredAt('2026-12-22T05:45:00+05:45')?.localHour, 5)
})

Deno.test('invalid timestamps are rejected', () => {
  for (const ts of [
    '2026-12-22T19:04:11', // no offset
    '2026-12-22 19:04:11+01:00',
    '2026-02-30T10:00:00+01:00',
    '2026-12-22T24:00:00+01:00',
    '2026-12-22T10:00:00+15:00',
    '2026-12-22T10:00:00+0100',
    'yesterday',
  ]) {
    assertEquals(parseOccurredAt(ts), null, ts)
  }
})

Deno.test('timestamps outside the window are rejected', () => {
  assertEquals(
    errorOf(payload({ events: [event('app_opened', {}, '2026-12-15T17:59:00Z')] })),
    'events[0].occurred_at: out of range'
  )
  assertEquals(
    errorOf(payload({ events: [event('app_opened', {}, '2026-12-23T18:01:00Z')] })),
    'events[0].occurred_at: out of range'
  )
  assert(validatePayload(payload({ events: [event('app_opened', {}, '2026-12-15T18:00:00Z')] }), NOW).ok)
  assert(validatePayload(payload({ events: [event('app_opened', {}, '2026-12-23T18:00:00Z')] }), NOW).ok)
})

Deno.test('top-level fields are validated', () => {
  assertEquals(errorOf(null), 'body: expected object')
  assertEquals(errorOf([]), 'body: expected object')
  assertEquals(errorOf(payload({ ip: '1.2.3.4' })), 'ip: unknown field')
  assertEquals(errorOf(payload({ device_day_id: 'abc' })), 'device_day_id: expected uuid v4')
  assertEquals(
    errorOf(payload({ device_day_id: '3f1c2a5e-8b7d-1c3a-9e21-0d6f5b4a7c19' })),
    'device_day_id: expected uuid v4'
  )
  assertEquals(errorOf(payload({ platform: 'web' })), 'platform: invalid value')
  assertEquals(errorOf(payload({ locale: 'es' })), 'locale: invalid value')
  for (const v of ['2.4', 'v2.4.0', '2.4.0-beta', '2.4.0+', 2, '1.2.3+' + 'x'.repeat(40)]) {
    assertEquals(errorOf(payload({ app_version: v })), 'app_version: expected x.y.z', String(v))
  }
  const { platform: _omit, ...missingPlatform } = payload()
  assertEquals(errorOf(missingPlatform), 'platform: invalid value')
})

Deno.test('event count must be 1..50', () => {
  assertEquals(errorOf(payload({ events: [] })), 'events: expected 1..50 events')
  assertEquals(errorOf(payload({ events: {} })), 'events: expected 1..50 events')
  const many = Array.from({ length: 51 }, () => event('app_opened', {}))
  assertEquals(errorOf(payload({ events: many })), 'events: expected 1..50 events')
  assert(validatePayload(payload({ events: many.slice(0, 50) }), NOW).ok)
})

Deno.test('events and props are validated', () => {
  assertEquals(errorOf(payload({ events: ['x'] })), 'events[0]: expected object')
  assertEquals(errorOf(payload({ events: [event('crash', {})] })), 'events[0].name: unknown event')
  assertEquals(
    errorOf(payload({ events: [event('toString', {})] })),
    'events[0].name: unknown event'
  )
  assertEquals(
    errorOf(payload({ events: [{ ...event('app_opened', {}), extra: 1 }] })),
    'events[0].extra: unknown field'
  )
  assertEquals(
    errorOf(payload({ events: [event('app_opened', { sport: 'tennis' })] })),
    'events[0].props.sport: unknown prop'
  )
  assertEquals(
    errorOf(payload({ events: [event('match_started', { player: 'Anna' })] })),
    'events[0].props.player: unknown prop'
  )
  assertEquals(
    errorOf(payload({ events: [event('match_started', [])] })),
    'events[0].props: expected object'
  )
  const bad: [string, Record<string, unknown>][] = [
    ['match_started', { sport: 'golf' }],
    ['match_started', { input_mode: 'voice' }],
    ['match_started', { team_format: 'triples' }],
    ['match_started', { countdown: 'yes' }],
    ['match_started', { tournament: 1 }],
    ['match_finished', { duration_min: -1 }],
    ['match_finished', { duration_min: 601 }],
    ['match_finished', { duration_min: 12.5 }],
    ['match_finished', { duration_min: '12' }],
  ]
  for (const [name, props] of bad) {
    const key = Object.keys(props)[0]
    assertEquals(
      errorOf(payload({ events: [event(name, props)] })),
      `events[0].props.${key}: invalid value`
    )
  }
})
