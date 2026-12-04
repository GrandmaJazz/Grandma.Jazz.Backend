const { createHash } = require('node:crypto');
const { makeUsdFxSnapshot, convertMinor } = require('./checkoutFx');
const { buildGarmentsQuote } = require('./garmentsPickupQuote');
const { claimGarments, settleGarmentClaims } = require('./garmentPurchaseClaims');
const { pickupSessionOutcome } = require('./garmentsPickupPayment');

const PILOT = 'edition-141715bd';
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
const isGarmentsQuote = quote => ['shipping', 'cafe_pickup'].includes(quote?.fulfillment) &&
  quote.orderItems?.some(item => item.source === 'garments');
const includesGarments = items => Array.isArray(items) && items.some(item => item?.garment !== undefined);

function pilotAddress(body) {
  if (body.fulfillment === 'cafe_pickup') return 'Grandma Jazz café pickup, Kamala';
  if (body.fulfillment !== 'shipping' || body.destinationCountry !== 'Thailand')
    fail('For the first release, choose Thailand delivery or café pickup.', 400);
  if (typeof body.shippingAddress !== 'string' || body.shippingAddress.length > 2000 || !body.shippingAddress.trim())
    fail('Enter your full delivery address in Thailand.', 400);
  return body.shippingAddress.trim().replace(/\r\n/g, '\n');
}

async function quotePilot(body, userId, dependencies) {
  if (!dependencies.enabled) fail('GARMENTS checkout is not open yet.', 503);
  if (body.orderItems?.filter(x => x?.garment !== undefined).some(x => x.garment !== PILOT))
    fail('Only Edition 013 is in this pilot.', 400);
  const address = pilotAddress(body);
  const quote = await buildGarmentsQuote(body, userId, {
    ...dependencies,
    availableGarments: async () => new Set(await dependencies.Stock.exists({ _id: PILOT, state: 'available' }) ? [PILOT] : []),
    loadGarmentShipping: async () => new Map([[PILOT, { domesticFlatPilot: true, approvedDestinations: ['Thailand'] }]]),
  });
  if (quote.orderItems.length + (quote.fulfillment === 'shipping' ? 1 : 0) > 100)
    fail('Please reduce the number of lines in this basket before checkout.', 400);
  const quoteId = createHash('sha256').update(JSON.stringify([quote.quoteId, address])).digest('hex');
  let rubleEstimate;
  if (body.showRubleEstimate === true && typeof dependencies.getRates === 'function') {
    try {
      const snapshot = makeUsdFxSnapshot(await dependencies.getRates(), dependencies.now ?? new Date(), [quote.currency, 'RUB']);
      rubleEstimate = { amountMinor: convertMinor(quote.totalCents, quote.currency, 'RUB', snapshot), published: snapshot.published?.RUB || snapshot.asOf.slice(0, 10) };
    } catch { /* An unavailable estimate never changes or blocks the payment. */ }
  }
  return { ...quote, quoteId, ...(rubleEstimate ? { rubleEstimate } : {}) };
}

async function startPilotOrder(document, { transaction, Stock, Lock, Order, requirePilotOpen = false }) {
  return transaction(async tx => {
    const [order] = await Order.create([document], { session: tx });
    const claimed = await Stock.updateOne({ _id: PILOT, state: 'available', ...(requirePilotOpen ? { pilotOpen: true } : {}) },
      { $set: { state: 'held', order: order._id } }, { session: tx });
    if (claimed.modifiedCount !== 1) fail('Edition 013 is already held or sold.');
    await claimGarments(Lock, order, tx);
    return order;
  });
}

async function reconcilePilot(session, order, { transaction, Stock, Lock, Order, Discount, now = () => new Date() }) {
  const outcome = pickupSessionOutcome(session, order);
  if (outcome === 'mismatch') fail('Payment details do not match the saved GARMENTS order.');
  if (outcome === 'hold') return { success: false };
  if (outcome === 'release' && order.status === 'canceled') return { success: false, order };
  const paymentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  if (outcome === 'paid' && !paymentId) fail('Payment intent is missing.');
  const at = now();
  return transaction(async tx => {
    const fresh = await Order.findById(order._id).session(tx);
    if (!fresh || fresh.checkoutSessionId !== session.id) fail('This order changed; retry verification.');
    if (fresh.isPaid) {
      if (outcome !== 'paid' || fresh.paymentId !== paymentId) fail('A different payment is already recorded.');
      return { success: true, order: fresh };
    }
    if (fresh.status === 'canceled' && outcome === 'release') return { success: false, order: fresh };
    if (fresh.status !== 'pending') fail('This GARMENTS order is no longer pending.');
    await settleGarmentClaims(Lock, fresh, session, tx, at);
    const paid = outcome === 'paid';
    const stock = await Stock.updateOne({ _id: PILOT, state: 'held', order: fresh._id }, paid
      ? { $set: { state: 'sold' } }
      : { $set: { state: 'available' }, $unset: { order: '' } }, { session: tx });
    if (stock.modifiedCount !== 1) fail('GARMENTS stock could not be reconciled.');
    fresh.set(paid ? { isPaid: true, paymentId, paidAt: at, status: 'paid' } : { status: 'canceled' });
    await fresh.save({ session: tx });
    if (paid && fresh.discountCode)
      await Discount.updateOne({ code: fresh.discountCode }, { $addToSet: { usedBy: fresh.user } }, { session: tx });
    return { success: paid, order: fresh };
  });
}

async function updatePilotStock(Stock, state) {
  if (!['available', 'withdrawn', 'sold'].includes(state)) fail('Choose available, withdrawn or sold.', 400);
  // Initialize a physically verified item as withdrawn; no edit may overwrite a
  // Stripe order's hold, or reopen any sold item.
  await Stock.updateOne({ _id: PILOT }, { $setOnInsert: { state: 'withdrawn' } }, { upsert: true });
  const result = await Stock.updateOne({ _id: PILOT, state: { $in: ['available', 'withdrawn'] } }, { $set: { state } });
  if (result.matchedCount !== 1) fail('This item is held in checkout or already sold.');
  return state;
}

module.exports = { PILOT, isGarmentsQuote, includesGarments, pilotAddress, quotePilot, startPilotOrder, reconcilePilot, updatePilotStock };
