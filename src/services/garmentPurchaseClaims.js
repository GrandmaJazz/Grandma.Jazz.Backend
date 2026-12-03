const { pickupSessionOutcome } = require('./garmentsPickupPayment');

function getSlugs(order) {
  const slugs = order.checkoutQuote?.orderItems?.filter(x => x.source === 'garments').map(x => x.garment) || [];
  if (!slugs.length || new Set(slugs).size !== slugs.length ||
      slugs.some(slug => typeof slug !== 'string' || !/^[a-z\d][a-z\d-]{1,63}$/.test(slug)))
    throw Object.assign(new Error('The order does not identify unique GARMENTS pieces.'), { status: 409 });
  return slugs;
}

function requireTransaction(session) {
  if (!session?.inTransaction()) throw new Error('The order and GARMENTS claims must use one database transaction.');
}

// Call in the same transaction as the new Order. Mongo's unique _id makes
// competing checkout attempts mutually exclusive, even across processes.
async function claimGarments(Lock, order, session) {
  requireTransaction(session);
  try {
    return await Lock.insertMany(getSlugs(order).map(_id => ({ _id, order: order._id, state: 'held' })), { session });
  } catch (err) {
    if (err?.code === 11000 || err?.writeErrors?.some(x => x.code === 11000))
      throw Object.assign(new Error('A GARMENTS piece is already in another checkout or sold.'), { status: 409 });
    throw err;
  }
}

// Call only with an authenticated Stripe API response or a verified webhook,
// in the same transaction as the corresponding order-state change.
async function settleGarmentClaims(Lock, order, verifiedStripeSession, session, now = new Date()) {
  requireTransaction(session);
  const outcome = pickupSessionOutcome(verifiedStripeSession, order);
  if (outcome === 'hold' || outcome === 'mismatch') return outcome;
  const slugs = getSlugs(order);
  const identity = { _id: { $in: slugs }, order: order._id };
  if (outcome === 'paid') {
    const filter = { ...identity, $or: [
      { state: 'held' }, { state: 'sold', sessionId: verifiedStripeSession.id },
    ] };
    const present = await Lock.countDocuments(filter).session(session);
    if (present !== slugs.length) throw Object.assign(new Error('GARMENTS stock could not be reconciled with this order.'), { status: 409 });
    await Lock.updateMany({ ...identity, state: 'held' }, {
      $set: { state: 'sold', sessionId: verifiedStripeSession.id, paidAt: now },
    }, { session });
  } else {
    await Lock.deleteMany({ ...identity, state: 'held' }, { session });
  }
  return outcome;
}
module.exports = { claimGarments, settleGarmentClaims };
