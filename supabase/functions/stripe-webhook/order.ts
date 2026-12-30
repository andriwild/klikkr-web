// Bildet eine Stripe-Checkout-Session auf die Argumente der DB-Funktion
// record_order() ab. Ohne Netzwerk und Datenbank, damit es testbar bleibt.
import type Stripe from 'npm:stripe@^14.0.0'

const SHOP_LANGUAGES = ['de', 'en', 'fr', 'it']

// Neuere API-Versionen; in den Typen von stripe@14 noch nicht enthalten.
type SessionWithCollectedInformation = Stripe.Checkout.Session & {
  collected_information?: {
    shipping_details?: Stripe.Checkout.Session.ShippingDetails | null
  } | null
}

export type RiskSignals = {
  riskLevel: string | null
  threeDSecure: string | null
}

/** Shop-Sprache aus der Checkout-Locale; null, wenn wir sie nicht anbieten. */
export function orderLanguage(
  locale: string | null | undefined
): string | null {
  const language = locale?.split('-')[0].toLowerCase() ?? ''
  return SHOP_LANGUAGES.includes(language) ? language : null
}

export function paymentIntentIdOf(
  session: Stripe.Checkout.Session
): string | null {
  return typeof session.payment_intent === 'string'
    ? session.payment_intent
    : (session.payment_intent?.id ?? null)
}

function formatAddress(addr: Stripe.Address | null | undefined): string | null {
  if (!addr) return null
  const street = [addr.line1, addr.line2].filter(Boolean).join(', ')
  return `${street}, ${addr.postal_code || ''} ${addr.city || ''}, ${addr.country || ''}`.trim()
}

export function buildOrderPayload(
  session: Stripe.Checkout.Session,
  risk: RiskSignals
) {
  // Je nach API-Version liegt die Lieferadresse an einem anderen Ort.
  const shipping =
    session.shipping_details ??
    (session as SessionWithCollectedInformation).collected_information
      ?.shipping_details

  return {
    stripe_session_id: session.id,
    payment_intent_id: paymentIntentIdOf(session),
    customer_email: session.customer_details?.email || null,
    customer_name:
      session.customer_details?.name || shipping?.name || 'Unknown',
    customer_phone: session.customer_details?.phone || null,
    billing_address:
      formatAddress(session.customer_details?.address) ||
      'Keine Rechnungsadresse hinterlegt',
    // customer_details.name is the billing name (cardholder). The parcel goes
    // to the name the customer entered with the shipping address.
    shipping_name: shipping?.name || null,
    shipping_address:
      formatAddress(shipping?.address) || 'Keine Lieferadresse hinterlegt',
    amount_total: session.amount_total,
    shipping_amount_cents: session.shipping_cost?.amount_total ?? null,
    currency: session.currency,
    payment_status: session.payment_status,
    risk_level: risk.riskLevel,
    three_d_secure: risk.threeDSecure,
    language: orderLanguage(session.locale),
  }
}

export function buildItemsPayload(lineItems: Stripe.LineItem[]) {
  return lineItems.map((item) => {
    const quantity = item.quantity || 1
    return {
      name: item.description || 'Unbekanntes Produkt',
      // Stripe Product ID als SKU (Stock Keeping Unit) nutzen
      sku:
        typeof item.price?.product === 'string'
          ? item.price.product
          : 'unknown-sku',
      unit: 'Stk.',
      quantity,
      // Preis in Cents für 1 Stück, nach Rabatt
      unit_price_cents: Math.round(item.amount_total / quantity),
    }
  })
}
