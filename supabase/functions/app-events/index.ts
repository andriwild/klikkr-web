// Anonymous usage events from the Klikkr app. Called by the native app
// without a Supabase JWT (verify_jwt = false in config.toml). Validation lives
// in validate.ts; the insert and the per-device daily limit run atomically in
// the DB function public.app_events_ingest().
//
// Privacy: never read, store or log the IP address or the user agent.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { DAILY_EVENT_LIMIT, MAX_BODY_BYTES, validatePayload } from './validate.ts'

function makeClient(url: string, serviceKey: string) {
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

let client: ReturnType<typeof makeClient> | null = null

function getSupabase() {
  if (client) return client
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !supabaseServiceKey) {
    console.error('Missing Supabase environment variables')
    return null
  }
  client = makeClient(supabaseUrl, supabaseServiceKey)
  return client
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Reads the body but stops as soon as it exceeds `max` bytes, so a large or
// chunked upload without Content-Length cannot exhaust memory.
async function readBodyLimited(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > max) return null
  if (!req.body) return new Uint8Array()

  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

Deno.serve(async (req) => {
  // Native app, no CORS needed. Answer preflights harmlessly anyway.
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { Allow: 'POST, OPTIONS' } })
  }
  if (req.method !== 'POST') {
    return json(405, { error: 'method not allowed' })
  }

  try {
    const raw = await readBodyLimited(req, MAX_BODY_BYTES)
    if (raw === null) return json(413, { error: 'payload too large' })

    let body: unknown
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
    } catch {
      return json(400, { error: 'invalid json' })
    }

    const result = validatePayload(body, new Date())
    if (!result.ok) return json(400, { error: result.error })

    const supabase = getSupabase()
    if (!supabase) return json(500, { error: 'internal error' })

    const { data, error } = await supabase.rpc('app_events_ingest', {
      p_device_day_id: result.deviceDayId,
      p_events: result.rows,
      p_daily_limit: DAILY_EVENT_LIMIT,
    })
    if (error) {
      console.error('app_events_ingest failed:', error.code, error.message)
      return json(500, { error: 'internal error' })
    }
    if (data !== true) return json(429, { error: 'daily event limit reached' })

    return new Response(null, { status: 204 })
  } catch (err) {
    console.error('app-events error:', (err as Error).message)
    return json(500, { error: 'internal error' })
  }
})
