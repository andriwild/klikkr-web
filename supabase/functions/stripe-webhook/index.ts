// This enables autocomplete, go to definition, etc. in a Deno environment
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import Stripe from 'npm:stripe@^14.0.0'
import {
  buildItemsPayload,
  buildOrderPayload,
  paymentIntentIdOf,
  type RiskSignals,
} from './order.ts'

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') as string, {
  apiVersion: '2024-11-20.acacia',
  httpClient: Stripe.createFetchHttpClient(),
})

const cryptoProvider = Stripe.createSubtleCryptoProvider()

type SupabaseClient = ReturnType<typeof createClient>

function getSupabase(): SupabaseClient | null {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !supabaseServiceKey) {
    console.error('Missing Supabase environment variables')
    return null
  }
  return createClient(supabaseUrl, supabaseServiceKey)
}

// Risk-Signale der Zahlung von Stripe holen (Radar-Einstufung + 3DS-Resultat)
async function getRiskSignals(
  paymentIntentId: string | null
): Promise<RiskSignals> {
  let riskLevel: string | null = null
  let threeDSecure: string | null = null
  if (!paymentIntentId) return { riskLevel, threeDSecure }
  try {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge'],
    })
    const charge = pi.latest_charge as Stripe.Charge | null
    riskLevel = charge?.outcome?.risk_level ?? null
    threeDSecure =
      charge?.payment_method_details?.card?.three_d_secure?.result ?? null
  } catch (err) {
    console.error('Failed to fetch risk signals:', (err as Error).message)
  }
  return { riskLevel, threeDSecure }
}

async function handleCheckoutSession(
  session: Stripe.Checkout.Session,
  supabase: SupabaseClient
): Promise<Response> {
  // Zuerst alles von Stripe laden, dann in einer Transaktion speichern. So
  // gibt es keine Bestellung ohne Positionen, und Stripe darf jederzeit
  // wiederholen: record_order() ist pro Session nur einmal wirksam.
  const risk = await getRiskSignals(paymentIntentIdOf(session))
  const lineItems = await stripe.checkout.sessions
    .listLineItems(session.id, { limit: 100 })
    .autoPagingToArray({ limit: 1000 })

  const { data, error } = await supabase
    .rpc('record_order', {
      p_order: buildOrderPayload(session, risk),
      p_items: buildItemsPayload(lineItems),
    })
    .single()

  if (error) {
    console.error('Error recording order:', error.code, error.message)
    return new Response('Database error', { status: 500 })
  }

  const { order_id: orderId, created } = data as {
    order_id: string
    created: boolean
  }
  console.log(
    created
      ? `Order ${orderId} recorded`
      : `Order ${orderId} already recorded, event ignored`
  )
  return new Response(JSON.stringify({ received: true }), { status: 200 })
}

// Bestellung zum Charge eines Fraud-Events finden. Fallback über die
// Checkout-Session deckt Bestellungen ab, die vor der Einführung von
// payment_intent_id angelegt wurden.
async function findOrder(supabase: SupabaseClient, paymentIntentId: string) {
  const { data } = await supabase
    .from('orders')
    .select('id, shipping_status')
    .eq('payment_intent_id', paymentIntentId)
    .maybeSingle()
  if (data) return data as { id: string; shipping_status: string | null }

  const sessions = await stripe.checkout.sessions.list({
    payment_intent: paymentIntentId,
    limit: 1,
  })
  const sessionId = sessions.data[0]?.id
  if (!sessionId) return null

  const { data: bySession } = await supabase
    .from('orders')
    .select('id, shipping_status')
    .eq('stripe_session_id', sessionId)
    .maybeSingle()
  return bySession as { id: string; shipping_status: string | null } | null
}

// Fraud-Warning oder Dispute: Bestellung markieren und Versand stoppen,
// solange sie noch nicht unterwegs ist.
async function flagOrder(
  supabase: SupabaseClient,
  paymentIntentId: string | null,
  timestampField: 'fraud_warning_at' | 'disputed_at',
  context: string
): Promise<Response> {
  if (!paymentIntentId) {
    console.error(`${context}: no payment intent on event`)
    return new Response(JSON.stringify({ received: true }), { status: 200 })
  }

  const order = await findOrder(supabase, paymentIntentId)
  if (!order) {
    console.error(`${context}: no order found for ${paymentIntentId}`)
    return new Response(JSON.stringify({ received: true }), { status: 200 })
  }

  const update: Record<string, string> = {
    [timestampField]: new Date().toISOString(),
  }
  if (!order.shipping_status || order.shipping_status === 'pending') {
    update.shipping_status = 'on_hold'
  }

  const { error } = await supabase
    .from('orders')
    .update(update)
    .eq('id', order.id)
  if (error) {
    console.error(`${context}: failed to flag order:`, error.message)
    return new Response('Database error', { status: 500 })
  }

  console.log(
    `${context}: order ${order.id} flagged` +
      (update.shipping_status ? ', shipping on hold' : '')
  )
  return new Response(JSON.stringify({ received: true }), { status: 200 })
}

Deno.serve(async (req) => {
  const signature = req.headers.get('Stripe-Signature')
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET')

  if (!signature || !webhookSecret) {
    return new Response('Webhook secret or signature missing', { status: 400 })
  }

  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(
      await req.text(),
      signature,
      webhookSecret,
      undefined,
      cryptoProvider
    )
  } catch (err) {
    console.error(`Webhook signature error: ${(err as Error).message}`)
    return new Response('Invalid signature', { status: 400 })
  }

  try {
    const supabase = getSupabase()
    if (!supabase) {
      return new Response('Server configuration error', { status: 500 })
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session
        // Asynchrone Zahlarten (z.B. Banküberweisung) sind hier noch unbezahlt;
        // die Bestellung kommt dann über async_payment_succeeded.
        if (session.payment_status !== 'paid') {
          console.log(
            `Session ${session.id} completed but unpaid, awaiting async payment`
          )
          return new Response(JSON.stringify({ received: true }), {
            status: 200,
          })
        }
        return await handleCheckoutSession(session, supabase)
      }

      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as Stripe.Checkout.Session
        return await handleCheckoutSession(session, supabase)
      }

      case 'radar.early_fraud_warning.created': {
        const warning = event.data.object as Stripe.Radar.EarlyFraudWarning
        let paymentIntentId =
          typeof warning.payment_intent === 'string'
            ? warning.payment_intent
            : (warning.payment_intent?.id ?? null)
        if (!paymentIntentId) {
          const chargeId =
            typeof warning.charge === 'string'
              ? warning.charge
              : warning.charge.id
          const charge = await stripe.charges.retrieve(chargeId)
          paymentIntentId =
            typeof charge.payment_intent === 'string'
              ? charge.payment_intent
              : (charge.payment_intent?.id ?? null)
        }
        console.log(`Early fraud warning: ${warning.fraud_type}`)
        return await flagOrder(
          supabase,
          paymentIntentId,
          'fraud_warning_at',
          'Early fraud warning'
        )
      }

      case 'charge.dispute.created': {
        const dispute = event.data.object as Stripe.Dispute
        const paymentIntentId =
          typeof dispute.payment_intent === 'string'
            ? dispute.payment_intent
            : (dispute.payment_intent?.id ?? null)
        console.log(`Dispute created: ${dispute.reason}`)
        return await flagOrder(
          supabase,
          paymentIntentId,
          'disputed_at',
          'Dispute'
        )
      }

      default:
        console.log(`Unhandled event type: ${event.type}`)
        return new Response(JSON.stringify({ received: true }), {
          status: 200,
        })
    }
  } catch (err) {
    const error = err as Error
    console.error(`Webhook Error: ${error.message}`)
    // Stripe wiederholt das Event bei jedem Status ausser 2xx.
    return new Response('Webhook Error', { status: 500 })
  }
})
