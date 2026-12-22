// Pure validation for the app-events function. No I/O, so it can be unit
// tested without a Supabase stack (see validate.test.ts).

export const MAX_BODY_BYTES = 16 * 1024
export const MAX_EVENTS_PER_REQUEST = 50
export const DAILY_EVENT_LIMIT = 500

const MAX_PAST_MS = 7 * 24 * 60 * 60 * 1000
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000
const MAX_APP_VERSION_LENGTH = 32

export const PLATFORMS = ['ios', 'android'] as const
export const LOCALES = ['de', 'en', 'fr', 'it'] as const
export const SPORTS = [
  'tennis',
  'padel',
  'squash',
  'tableTennis',
  'badminton',
  'pickleball',
] as const
export const INPUT_MODES = [
  'swipeMode',
  'oneKlikkrMode',
  'duelMode',
  'tournamentMode',
] as const
export const TEAM_FORMATS = ['singles', 'doubles'] as const

type PropKey =
  | 'sport'
  | 'input_mode'
  | 'team_format'
  | 'countdown'
  | 'tournament'
  | 'duration_min'

// Allowed props per event name. Every prop is optional; anything not listed
// here is rejected.
export const EVENT_PROPS: Readonly<Record<string, readonly PropKey[]>> = {
  app_opened: [],
  match_started: ['sport', 'input_mode', 'team_format', 'countdown', 'tournament'],
  match_finished: ['sport', 'duration_min'],
  tournament_started: ['sport'],
  mirror_connected: [],
  klikkr_paired: [],
}

const TOP_LEVEL_KEYS = ['device_day_id', 'platform', 'app_version', 'locale', 'events']
const EVENT_KEYS = ['name', 'occurred_at', 'props']

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const APP_VERSION = /^(\d+\.\d+\.\d+)(\+[0-9A-Za-z.-]+)?$/
// RFC 3339 with a mandatory offset ("Z" counts as +00:00).
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/

/** One row for public.app_events, as passed to app_events_ingest(). */
export interface EventRow {
  occurred_at: string
  local_hour: number
  local_weekday: number
  platform: string
  app_version: string
  locale: string
  name: string
  sport: string | null
  input_mode: string | null
  team_format: string | null
  countdown: boolean | null
  tournament: boolean | null
  duration_min: number | null
}

export type ValidationResult =
  | { ok: true; deviceDayId: string; rows: EventRow[] }
  | { ok: false; error: string }

export interface ParsedTimestamp {
  /** UTC instant as ISO string. */
  iso: string
  epochMs: number
  /** Hour 0..23 in the timestamp's own offset. */
  localHour: number
  /** ISO weekday 1 (Mon)..7 (Sun) in the timestamp's own offset. */
  localWeekday: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
}

function firstUnknownKey(obj: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(obj).find((key) => !allowed.includes(key))
}

/**
 * Parses an RFC 3339 timestamp with offset. Returns null if the format is
 * wrong, a field is out of range or the date does not exist (e.g. Feb 30).
 */
export function parseOccurredAt(value: string): ParsedTimestamp | null {
  const m = TIMESTAMP.exec(value)
  if (!m) return null
  const [, ys, mos, ds, hs, mis, ss, frac, zone, sign, ohs, oms] = m
  const year = Number(ys)
  const month = Number(mos)
  const day = Number(ds)
  const hour = Number(hs)
  const minute = Number(mis)
  const second = Number(ss)
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null
  }

  const localDate = new Date(Date.UTC(year, month - 1, day))
  if (
    localDate.getUTCFullYear() !== year ||
    localDate.getUTCMonth() !== month - 1 ||
    localDate.getUTCDate() !== day
  ) {
    return null
  }

  let offsetMinutes = 0
  if (zone !== 'Z') {
    const oh = Number(ohs)
    const om = Number(oms)
    if (oh > 14 || om > 59 || (oh === 14 && om > 0)) return null
    offsetMinutes = (sign === '-' ? -1 : 1) * (oh * 60 + om)
  }

  const ms = frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0
  const epochMs =
    Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMinutes * 60_000
  const jsWeekday = localDate.getUTCDay() // 0 = Sunday

  return {
    iso: new Date(epochMs).toISOString(),
    epochMs,
    localHour: hour,
    localWeekday: jsWeekday === 0 ? 7 : jsWeekday,
  }
}

function validateProps(
  name: string,
  props: Record<string, unknown>,
  path: string
): { ok: true; props: Partial<Record<PropKey, unknown>> } | { ok: false; error: string } {
  const allowed = EVENT_PROPS[name]
  const unknown = firstUnknownKey(props, allowed)
  if (unknown !== undefined) {
    return { ok: false, error: `${path}.${unknown}: unknown prop` }
  }

  const out: Partial<Record<PropKey, unknown>> = {}
  for (const key of allowed) {
    const value = props[key]
    // null is treated like a missing prop.
    if (value === undefined || value === null) continue
    let valid: boolean
    switch (key) {
      case 'sport':
        valid = oneOf(SPORTS, value)
        break
      case 'input_mode':
        valid = oneOf(INPUT_MODES, value)
        break
      case 'team_format':
        valid = oneOf(TEAM_FORMATS, value)
        break
      case 'countdown':
      case 'tournament':
        valid = typeof value === 'boolean'
        break
      case 'duration_min':
        valid =
          typeof value === 'number' &&
          Number.isInteger(value) &&
          value >= 0 &&
          value <= 600
        break
    }
    if (!valid) return { ok: false, error: `${path}.${key}: invalid value` }
    out[key] = value
  }
  return { ok: true, props: out }
}

/**
 * Validates a parsed request body. Any invalid field rejects the whole
 * request; nothing is dropped silently.
 */
export function validatePayload(body: unknown, now: Date): ValidationResult {
  if (!isPlainObject(body)) return { ok: false, error: 'body: expected object' }

  const unknownTop = firstUnknownKey(body, TOP_LEVEL_KEYS)
  if (unknownTop !== undefined) {
    return { ok: false, error: `${unknownTop}: unknown field` }
  }

  const { device_day_id, platform, app_version, locale, events } = body

  if (typeof device_day_id !== 'string' || !UUID_V4.test(device_day_id)) {
    return { ok: false, error: 'device_day_id: expected uuid v4' }
  }
  if (!oneOf(PLATFORMS, platform)) {
    return { ok: false, error: 'platform: invalid value' }
  }
  if (
    typeof app_version !== 'string' ||
    app_version.length > MAX_APP_VERSION_LENGTH ||
    !APP_VERSION.test(app_version)
  ) {
    return { ok: false, error: 'app_version: expected x.y.z' }
  }
  if (!oneOf(LOCALES, locale)) {
    return { ok: false, error: 'locale: invalid value' }
  }
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS_PER_REQUEST) {
    return { ok: false, error: `events: expected 1..${MAX_EVENTS_PER_REQUEST} events` }
  }

  const version = APP_VERSION.exec(app_version)![1]
  const earliest = now.getTime() - MAX_PAST_MS
  const latest = now.getTime() + MAX_FUTURE_MS
  const rows: EventRow[] = []

  for (let i = 0; i < events.length; i++) {
    const path = `events[${i}]`
    const event = events[i]
    if (!isPlainObject(event)) return { ok: false, error: `${path}: expected object` }

    const unknownKey = firstUnknownKey(event, EVENT_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, error: `${path}.${unknownKey}: unknown field` }
    }

    const { name, occurred_at, props } = event
    if (typeof name !== 'string' || !Object.hasOwn(EVENT_PROPS, name)) {
      return { ok: false, error: `${path}.name: unknown event` }
    }

    if (typeof occurred_at !== 'string') {
      return { ok: false, error: `${path}.occurred_at: expected timestamp with offset` }
    }
    const ts = parseOccurredAt(occurred_at)
    if (!ts) {
      return { ok: false, error: `${path}.occurred_at: expected timestamp with offset` }
    }
    if (ts.epochMs < earliest || ts.epochMs > latest) {
      return { ok: false, error: `${path}.occurred_at: out of range` }
    }

    let checked: Partial<Record<PropKey, unknown>> = {}
    if (props !== undefined && props !== null) {
      if (!isPlainObject(props)) {
        return { ok: false, error: `${path}.props: expected object` }
      }
      const result = validateProps(name, props, `${path}.props`)
      if (!result.ok) return { ok: false, error: result.error }
      checked = result.props
    }

    rows.push({
      occurred_at: ts.iso,
      local_hour: ts.localHour,
      local_weekday: ts.localWeekday,
      platform,
      app_version: version,
      locale,
      name,
      sport: (checked.sport as string | undefined) ?? null,
      input_mode: (checked.input_mode as string | undefined) ?? null,
      team_format: (checked.team_format as string | undefined) ?? null,
      countdown: (checked.countdown as boolean | undefined) ?? null,
      tournament: (checked.tournament as boolean | undefined) ?? null,
      duration_min: (checked.duration_min as number | undefined) ?? null,
    })
  }

  return { ok: true, deviceDayId: device_day_id.toLowerCase(), rows }
}
