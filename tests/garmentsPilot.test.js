const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PILOT, quotePilot, startPilotOrder, updatePilotStock, reconcilePilot } = require('../src/services/garmentsPilot');
const { pickupPaymentConfig } = require('../src/services/garmentsPickupPayment');
const body = { fulfillment: 'shipping', destinationCountry: 'Thailand', shippingAddress: '12 Example Road, Kamala',
  orderItems: [{ garment: PILOT, quantity: 1 }] };
const qDeps = { enabled: true, Stock: { exists: async () => true } };
test('pilot is disabled by default, limits delivery to Thailand and binds address to accepted price', async () => {
  await assert.rejects(quotePilot(body, 'customer', { ...qDeps, enabled: false }), { status:503 });
  await assert.rejects(quotePilot({ ...body, destinationCountry:'United Kingdom' }, 'customer', qDeps), { status:400 });
  await assert.rejects(quotePilot({ ...body, shippingAddress:' ' }, 'customer', qDeps), { status:400 });
  await assert.rejects(quotePilot(body, 'customer', { ...qDeps, Stock:{ exists:async () => false } }), { status:409 });
  const quote = await quotePilot(body, 'customer', qDeps);
  const changed = await quotePilot({ ...body, shippingAddress:'14 Example Road, Kamala' }, 'customer', qDeps);
  assert.equal(quote.totalCents, 105000);
  assert.notEqual(quote.quoteId, changed.quoteId);
  const pickup = await quotePilot({ ...body, fulfillment:'cafe_pickup', shippingAddress:undefined }, 'customer', qDeps);
  assert.equal(pickup.totalCents, 100000);
  assert.notEqual(pickup.quoteId, quote.quoteId);
});
test('confirmed payment commits the stock and order together; staff cannot sell a held piece', async () => {
  const quote = await quotePilot(body, 'customer', qDeps);
  const db = { state:'available', order:null, lock:null };
  const tx = { inTransaction: () => true };
  const transaction = async fn => fn(tx);
  const Stock = {
    updateOne: async (filter, change, options) => {
      if (change.$setOnInsert) return { matchedCount:1 };
      if (options) assert.equal(options.session, tx);
      if (filter.state?.$in && !filter.state.$in.includes(db.state)) return { matchedCount:0 };
      if (typeof filter.state === 'string' && filter.state !== db.state) return { modifiedCount:0 };
      db.state = change.$set.state; return { modifiedCount:1, matchedCount:1 };
    },
  };
  const Order = {
    create: async ([details], options) => {
      assert.equal(options.session, tx);
      return [{ ...details, _id:'507f1f77bcf86cd799439011', set(fields) { Object.assign(this, fields); },
        async save(options) { assert.equal(options.session, tx); } }];
    },
    findById: () => ({ session: async session => { assert.equal(session, tx); return db.order; } }),
  };
  const Lock = {
    insertMany: async ([line], options) => { assert.equal(options.session, tx); db.lock = line.state; },
    countDocuments: () => ({ session: async session => { assert.equal(session, tx); return 1; } }),
    updateMany: async (_filter, change, options) => { assert.equal(options.session, tx); db.lock = change.$set.state; },
    deleteMany: async (_filter, options) => { assert.equal(options.session, tx); db.lock = null; },
  };
  const deps = { transaction, Stock, Order, Lock };
  db.order = await startPilotOrder({ checkoutQuote:quote, status:'pending', checkoutSessionId:'cs_test_mock' }, deps);
  assert.equal(db.state, 'held');
  await assert.rejects(startPilotOrder({ checkoutQuote:quote }, deps), { status:409 });
  await assert.rejects(updatePilotStock(Stock, 'sold'), { status:409 });
  const stripe = { id:'cs_test_mock', mode:'payment', metadata:pickupPaymentConfig(quote, db.order._id, 'https://www.grandmajazz.com').metadata,
    currency:'thb', amount_total:105000, status:'complete', payment_status:'paid', payment_intent:'pi_mock' };
  await assert.rejects(reconcilePilot({ ...stripe, amount_total:100000 }, db.order, deps), { status:409 });
  assert.equal((await reconcilePilot(stripe, db.order, deps)).success, true);
  assert.equal((await reconcilePilot(stripe, db.order, deps)).success, true);
  assert.equal(db.state, 'sold');
  assert.equal(db.lock, 'sold');
  await assert.rejects(updatePilotStock(Stock, 'available'), { status:409 });
  db.state = 'available'; db.lock = null;
  db.order = await startPilotOrder({ checkoutQuote:quote, status:'pending', checkoutSessionId:'cs_test_mock' }, deps);
  assert.equal((await reconcilePilot({ ...stripe, status:'expired', payment_status:'unpaid' }, db.order, deps)).success, false);
  assert.equal(db.state, 'available');
  assert.equal(db.order.status, 'canceled');
});

test('additional currencies lock shipping and item amounts in the same card charge', async () => {
  const now = new Date('2026-12-04T07:00:00Z');
  const raw = { base:'USD', timestamp:Math.floor(+now / 1000),
    rates:{THB:32,GBP:.8,AUD:1.5,HKD:7.8,AED:3.6725,RUB:80} };
  const deps = {...qDeps, now, getRates: async () => raw};
  for (const [currency, item, shipping] of [['AUD',4688,234],['HKD',24375,1219],['AED',11477,574]]) {
    const input = {...body,currency,language:'ru'};
    const quote = await quotePilot({...input,showRubleEstimate:true},'fixture',deps);
    assert.equal(quote.quoteId,(await quotePilot(input,'fixture',deps)).quoteId);
    assert.equal(quote.orderItems[0].unitMinor,item);
    assert.equal(quote.shipping.shippingCents,shipping);
    assert.equal(quote.totalCents,item+shipping);
    const payment=pickupPaymentConfig(quote,'fixture','https://example.com');
    assert.equal(payment.locale,'ru');
    assert.deepEqual(payment.line_items.map(line=>[line.price_data.currency,line.price_data.unit_amount]),[[currency.toLowerCase(),item],[currency.toLowerCase(),shipping]]);
    assert.equal(payment.adaptive_pricing.enabled,false);
    assert.ok(quote.rubleEstimate.amountMinor > 260000 && quote.rubleEstimate.amountMinor < 265000);
  }
  await assert.rejects(quotePilot({...body,currency:'RUB'},'fixture',deps),{status:400});
  const unavailable = await quotePilot({...body,showRubleEstimate:true},'fixture',{
    ...deps,getRates:async()=>{throw Error('no rates')}});
  assert.equal(unavailable.rubleEstimate,undefined);
  assert.equal(unavailable.totalCents,105000);
  const withEstimate = await quotePilot({...body,showRubleEstimate:true},'fixture',deps);
  assert.equal(withEstimate.rubleEstimate.amountMinor,262500);
  assert.equal(withEstimate.totalCents,105000);
});
