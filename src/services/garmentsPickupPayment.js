const { currencyChoices } = require('./checkoutFx');

// Do not pass this quote directly into the legacy USD payment path.
function pickupPaymentConfig(quote, orderId, clientUrl) {
  if (!['cafe_pickup', 'shipping'].includes(quote?.fulfillment) || !currencyChoices.includes(quote.currency) ||
      !quote.orderItems.some(item => item.source === 'garments') ||
      !Number.isSafeInteger(quote.totalCents) || quote.totalCents <= 0 ||
      !Number.isSafeInteger(quote.shipping?.shippingCents) || quote.shipping.shippingCents < 0 ||
      (quote.fulfillment === 'cafe_pickup' && quote.shipping.shippingCents !== 0) ||
      (quote.fulfillment === 'shipping' && (quote.shipping.shippingCents <= 0 || !quote.shipping.rateVersion)) ||
      !Number.isSafeInteger(quote.discountCents) || quote.discountCents < 0 || quote.orderItems.some(x => !Number.isSafeInteger(x.unitMinor) || x.unitMinor < 0 ||
        !Number.isSafeInteger(x.quantity) || x.quantity < 1 || (x.source === 'garments' && x.quantity !== 1)) ||
      quote.orderItems.reduce((t, x) => t + x.unitMinor * x.quantity, 0) - quote.discountCents + quote.shipping.shippingCents !== quote.totalCents)
    throw Object.assign(new Error('Confirm a valid GARMENTS quote before payment.'), { status: 409 });
  const currency = quote.currency.toLowerCase();
  return {
    ...(['th','ru'].includes(quote.language) ? { locale: quote.language } : {}),
    mode: 'payment', payment_method_types: ['card'], adaptive_pricing: { enabled: false },
    line_items: [...quote.orderItems.map(item => ({
      price_data: { currency, unit_amount: item.unitMinor, product_data: {
        name: item.source === 'garments' ? `GARMENTS ${item.edition} · ${item.name}` : item.name,
      } },
      quantity: item.quantity,
    })), ...(quote.fulfillment === 'shipping' ? [{
      price_data: { currency, unit_amount: quote.shipping.shippingCents, product_data: { name: quote.shipping.service } },
      quantity: 1,
    }] : [])],
    success_url: `${clientUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${clientUrl}/orders/${orderId}`,
    metadata: { type: 'order', fulfillment: quote.fulfillment, orderId: String(orderId), quoteId: quote.quoteId },
  };
}

async function createGarmentsPickupSession(stripe, quote, orderId, clientUrl, attemptKey) {
  if (!attemptKey) throw new Error('Checkout requires a stable payment attempt key.');
  const config = pickupPaymentConfig(quote, orderId, clientUrl);
  if (quote.discountCents > 0) {
    const coupon = await stripe.coupons.create({
      amount_off: quote.discountCents, currency: quote.currency.toLowerCase(), duration: 'once',
    }, { idempotencyKey: `${attemptKey}:coupon` });
    config.discounts = [{ coupon: coupon.id }];
  }
  return stripe.checkout.sessions.create(config, { idempotencyKey: attemptKey, apiVersion: '2024-11-20.acacia' });
}

function pickupSessionOutcome(session, order) {
  const quote = order.checkoutQuote;
  if (!['cafe_pickup', 'shipping'].includes(quote?.fulfillment) ||
      !order.checkoutSessionId || session?.id !== order.checkoutSessionId ||
      session.metadata?.type !== 'order' || session.metadata.fulfillment !== quote.fulfillment ||
      session.metadata.orderId !== String(order._id) || session.metadata.quoteId !== quote.quoteId ||
      session.mode !== 'payment' || session.currency !== quote.currency.toLowerCase() || session.amount_total !== quote.totalCents)
    return 'mismatch';
  if (session.status === 'complete' && session.payment_status === 'paid' && session.payment_intent) return 'paid';
  if (session.status === 'expired' && session.payment_status === 'unpaid') return 'release';
  return 'hold';
}

module.exports = { pickupPaymentConfig, createGarmentsPickupSession, pickupSessionOutcome };
