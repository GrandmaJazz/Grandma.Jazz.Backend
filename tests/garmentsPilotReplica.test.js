const { test } = require('node:test');
const assert = require('node:assert/strict');
const enabled = process.env.GARMENTS_LOCAL_REPLICA === '1';

test('real Mongo replica: shared basket, concurrent buyers, signed Stripe fixtures, cancel and repeat delivery', { skip: !enabled }, async () => {
  // Honor the local-only guard. A throwaway database, synthetic accounts and
  // signed fake Stripe events are used; no real Stripe, FX or email request.
  process.env.STRIPE_SECRET_KEY = 'sk_test_local_fixture_only';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_local_fixture_only';
  process.env.CLIENT_URL = 'https://example.com';
  process.env.GARMENTS_013_PILOT = 'true';
  delete process.env.ORDER_EMAIL_ENABLED;
  const mongoose = require('mongoose');
  const express = require('express');
  const Stripe = require('stripe');
  const signing = Stripe(process.env.STRIPE_SECRET_KEY).webhooks;
  const sessions = new Map();
  const fakeStripe = { webhooks: signing, checkout: { sessions: {
    async create(config, options) {
      for (const entry of sessions.values()) if (entry.key === options.idempotencyKey) return entry;
      const id = 'cs_test_garments_' + (sessions.size + 1);
      const entry = { id, key: options.idempotencyKey, metadata: config.metadata, mode: 'payment', status:'open',
        amount_total: config.line_items.reduce((sum, l) => sum + l.quantity * l.price_data.unit_amount, 0),
        currency: config.line_items[0].price_data.currency, payment_status:'unpaid', url:'https://example.com/pay/' + id };
      assert(config.line_items.every(l => l.price_data.currency === entry.currency));
      sessions.set(id, entry); return entry;
    },
    async retrieve(id) { return sessions.get(id); },
    async expire(id) { const s = sessions.get(id); s.status = 'expired'; return s; },
  } } };
  require.cache[require.resolve('stripe')].exports = () => fakeStripe;
  const authPath = require.resolve('../src/middleware/authMiddleware');
  require.cache[authPath] = { id:authPath, filename:authPath, loaded:true, exports:{
    protect(req, res, next) {
      if (!req.headers.authorization) return res.sendStatus(401);
      req.user = { _id: req.headers.authorization.includes('second') ? 'cccccccccccccccccccccccc' : 'bbbbbbbbbbbbbbbbbbbbbbbb' };
      next();
    },
    admin(req, res, next) { if (req.headers.authorization !== 'Bearer admin') return res.sendStatus(403); next(); },
    completeProfile(_req, _res, next) { next(); },
  } };
  const fxPath = require.resolve('../src/services/openExchangeRates');
  require.cache[fxPath] = { id:fxPath, filename:fxPath, loaded:true, exports:{
    createOpenExchangeRates: () => async () => ({ base:'USD', timestamp:Math.floor(Date.now()/1000), rates:{THB:32,GBP:0.8} }),
  } };
  // Freeze the fixture timestamp so quote recomputation is deterministic.
  const fx = require(fxPath);
  const snapshot = { base:'USD', timestamp:Math.floor(Date.now()/1000), rates:{THB:32,GBP:.8} };
  fx.createOpenExchangeRates = () => async () => snapshot;
  const notify = require.resolve('../src/services/emailService');
  require.cache[notify] = {id:notify,filename:notify,loaded:true,exports:{
    sendOrderNotificationToAdmins: () => assert.fail('Unexpected email'),
    sendOrderConfirmationToCustomer: () => assert.fail('Unexpected email'),
  }};
  const Order = require('../src/models/Order');
  const Product = require('../src/models/Product');
  const User = require('../src/models/User');
  const Stock = require('../src/models/GarmentStock');
  const Lock = require('../src/models/GarmentPurchaseLock');
  const Discount = require('../src/models/Discount');
  const merch = '123456789012345678901234';
  User.findById = async () => ({ profileComplete: true, phone: '+66000000000' });
  Product.find = async () => [{ _id:merch, price:10, name:'Canvas merchandise fixture', weight:0.3, images:['https://example.com/fan.jpg'] }];
  const app = express();
  app.use('/api/webhook', require('../src/routes/webhookRoutes'));
  app.use(express.json());
  app.use('/api/orders', require('../src/routes/orderRoutes'));
  app.use(require('../src/middleware/errorMiddleware').errorHandler);
  await mongoose.connect('mongodb://127.0.0.1:27997/?replicaSet=gjPilot', { autoIndex:false, dbName:'garments_fixture_' + process.pid, serverSelectionTimeoutMS:10000 });
  const server = app.listen(0, '127.0.0.1');
  try {
    await Promise.all([Order.init(), Stock.init(), Lock.init(), Discount.init()]);
    const base = 'http://127.0.0.1:' + server.address().port;
    async function request(path, body, { method, user = 'first' } = {}) {
      const res = await fetch(base + '/api/orders' + path, {
        method:method || (body ? 'POST' : 'GET'), headers:{authorization:'Bearer ' + user,'content-type':'application/json'},
        body:body ? JSON.stringify(body) : undefined,
      });
      return { status:res.status, data: (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text() };
    }
    const slug = 'edition-141715bd';
    const inputs = { orderItems:[{ garment:slug,quantity:1 }, { product:merch,quantity:1 }], currency:'GBP',
      fulfillment:'shipping', destinationCountry:'Thailand', shippingAddress:'12 Fixture Road, Kamala' };
    assert.equal((await request('/garments-pilot', {state:'available'}, {method:'PUT',user:'admin'})).status, 200);
    async function quote(user) {
      const q = await request('/quote', inputs, { user });
      assert.equal(q.status, 200);
      assert.equal(q.data.quote.totalCents, 3425);
      return q.data.quote.quoteId;
    }
    const [quoteId1,quoteId2] = await Promise.all([quote('first'),quote('second')]);
    const both = await Promise.all([request('', {...inputs, quoteId:quoteId1}), request('', {...inputs, quoteId:quoteId2}, {user:'second'})]);
    assert.deepEqual(both.map(r=>r.status).sort(), [201,409]);
    const winner = both.findIndex(r=>r.status===201);
    const first = both[winner].data;
    const buyer = winner === 0 ? 'first' : 'second';
    const rejected = winner === 0 ? 'second' : 'first';
    assert.equal(await Order.countDocuments(), 1);
    assert.equal((await Stock.findById(slug)).state, 'held');
    assert.equal((await request('/garments-pilot', {state:'sold'}, {method:'PUT',user:'admin'})).status,409);
    assert.equal((await request('/verify-payment/'+first.sessionId, null, {user:rejected})).status,403);
    assert.equal((await request('/'+first.order._id+'/cancel',null,{method:'PUT',user:buyer})).status,200);
    assert.equal((await Stock.findById(slug)).state,'available');
    const second = await request('',{...inputs,quoteId:await quote('first')});
    assert.equal(second.status,201);
    const paid = sessions.get(second.data.sessionId);
    paid.status='complete'; paid.payment_status='paid'; paid.payment_intent='pi_garments_fixture';
    const service = require('../src/services/stripeService');
    const payload=JSON.stringify({type:'checkout.session.completed',data:{object:paid}});
    const signature=signing.generateTestHeaderString({payload,secret:process.env.STRIPE_WEBHOOK_SECRET});
    await Promise.all([service.handleWebhook(Buffer.from(payload),signature),
      request('/verify-payment/'+paid.id,null,{user:'first'}), service.handleWebhook(Buffer.from(payload),signature)]);
    const order = await Order.findById(second.data.order._id).lean();
    assert.equal(order.currency,'GBP');
    assert.equal(order.totalAmount,34.25);
    assert.equal(order.isPaid,true);
    assert.equal((await Stock.findById(slug)).state,'sold');
    assert.equal((await Lock.findById(slug)).state,'sold');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
