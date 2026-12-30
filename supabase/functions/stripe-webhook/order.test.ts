import { assertEquals } from 'jsr:@std/assert@1'
import type Stripe from 'npm:stripe@^14.0.0'
import { buildItemsPayload, buildOrderPayload, orderLanguage } from './order.ts'

const address = {
  line1: 'Weg 1',
  line2: null,
  postal_code: '8000',
  city: 'Zürich',
  country: 'CH',
  state: null,
}

function session(
  overrides: Record<string, unknown> = {}
): Stripe.Checkout.Session {
  return {
    id: 'cs_1',
    payment_intent: 'pi_1',
    customer_details: {
      name: 'Karl Karteninhaber',
      email: 'karl@example.com',
      phone: null,
      address,
    },
    shipping_details: { name: 'Eva Empfängerin', address },
    amount_total: 5900,
    shipping_cost: { amount_total: 900 },
    currency: 'chf',
    payment_status: 'paid',
    locale: 'fr',
    ...overrides,
  } as unknown as Stripe.Checkout.Session
}

const noRisk = { riskLevel: null, threeDSecure: null }

Deno.test('language comes from the checkout locale', () => {
  assertEquals(orderLanguage('it'), 'it')
  assertEquals(orderLanguage('de-CH'), 'de')
  assertEquals(orderLanguage('auto'), null)
  assertEquals(orderLanguage('pl'), null)
  assertEquals(orderLanguage(null), null)
})

Deno.test('order payload keeps billing and shipping name apart', () => {
  const order = buildOrderPayload(session(), {
    riskLevel: 'normal',
    threeDSecure: 'authenticated',
  })
  assertEquals(order.customer_name, 'Karl Karteninhaber')
  assertEquals(order.shipping_name, 'Eva Empfängerin')
  assertEquals(order.shipping_address, 'Weg 1, 8000 Zürich, CH')
  assertEquals(order.payment_intent_id, 'pi_1')
  assertEquals(order.shipping_amount_cents, 900)
  assertEquals(order.language, 'fr')
  assertEquals(order.risk_level, 'normal')
})

Deno.test(
  'newer API versions report shipping under collected_information',
  () => {
    const order = buildOrderPayload(
      session({
        shipping_details: undefined,
        collected_information: { shipping_details: { name: 'Eva', address } },
      }),
      noRisk
    )
    assertEquals(order.shipping_name, 'Eva')
    assertEquals(order.shipping_address, 'Weg 1, 8000 Zürich, CH')
  }
)

Deno.test('a missing email is null, not a placeholder text', () => {
  const order = buildOrderPayload(session({ customer_details: null }), noRisk)
  assertEquals(order.customer_email, null)
})

Deno.test('items carry the paid unit price and a product fallback', () => {
  assertEquals(
    buildItemsPayload([
      {
        description: 'Klikkr',
        quantity: 2,
        amount_total: 9000,
        price: { product: 'prod_1' },
      } as unknown as Stripe.LineItem,
      {
        description: null,
        quantity: null,
        amount_total: 500,
        price: null,
      } as unknown as Stripe.LineItem,
    ]),
    [
      {
        name: 'Klikkr',
        sku: 'prod_1',
        unit: 'Stk.',
        quantity: 2,
        unit_price_cents: 4500,
      },
      {
        name: 'Unbekanntes Produkt',
        sku: 'unknown-sku',
        unit: 'Stk.',
        quantity: 1,
        unit_price_cents: 500,
      },
    ]
  )
})
