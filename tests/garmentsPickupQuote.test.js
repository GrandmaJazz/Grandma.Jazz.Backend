const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pickupPaymentConfig, pickupSessionOutcome } = require('../src/services/garmentsPickupPayment');
const { buildGarmentsPickupQuote } = require('../src/services/garmentsPickupQuote');
const shirt = 'edition-141715bd';
const merch = '123456789012345678901234';
const now = new Date('2026-12-03T12:00:00Z');
const rates = { timestamp: now.getTime() / 1000, base: 'USD', rates: { THB: 32, GBP: .8 } };
const deps = {
  now, getRates: async () => rates,
  availableGarments: async slugs => new Set(slugs),
  findProducts: async () => [{ _id: merch, price: 10, name: 'Grandma Jazz merchandise', weight: 1, images: ['https://www.grandmajazz.com/test.webp'] }],
  findDiscount: async () => ({ code: 'FAMILY', discountType: 'percentage', value: 10, isValid: () => ({ valid: true }), hasUserUsed: () => false }),
};
const pickup = (orderItems, fields = {}) => ({ fulfillment: 'cafe_pickup', orderItems, ...fields });
test('013 stays exactly 1000 baht, including a mixed basket and merchandise discount', async () => {
  const input = pickup([{ garment: shirt, quantity: 1, unitMinor: 100 }, { product: merch, quantity: 2, price: 0.01 }], { discountCode: 'FAMILY' });
  const q = await buildGarmentsPickupQuote(input, 'customer', deps);
  assert.equal(q.currency, 'THB');
  assert.equal(q.orderItems.find(item => item.garment === shirt).unitMinor, 100000);
  assert.equal(q.orderItems.find(item => item.product === merch).unitMinor, 32000);
  assert.equal(q.shipping.shippingCents, 0);
  assert.equal(q.totalCents, 100000 + 32000 * 2 - q.discountCents);
  const reversed = await buildGarmentsPickupQuote({ ...input, orderItems: [...input.orderItems].reverse() }, 'customer', deps);
  assert.equal(reversed.quoteId, q.quoteId);
  assert.notEqual((await buildGarmentsPickupQuote(input, 'another-customer', deps)).quoteId, q.quoteId);
});
test('rejects duplicates, larger quantities, unknown and sold editions, and unavailable stock', async () => {
  for (const list of [[{ garment: shirt, quantity: 2 }], [{ garment: shirt, quantity: 1 }, { garment: shirt, quantity: 1 }], [{ garment: 'edition-c9fa7107', quantity: 1 }], [{ garment: 'toString', quantity: 1 }]])
    await assert.rejects(buildGarmentsPickupQuote(pickup(list), 'customer', deps), { status: 400 });
  await assert.rejects(buildGarmentsPickupQuote(pickup([{ garment: shirt, quantity: 1 }]), 'customer', { ...deps, availableGarments: async () => new Set() }), { status: 409 });
});
test('pickup cannot be relabeled as shipping; a garment-only basket does not apply merch discounts', async () => {
  const line = { garment: shirt, quantity: 1 };
  await assert.rejects(buildGarmentsPickupQuote(pickup([line], { fulfillment: 'shipping' }), 'customer', deps), { status: 400 });
  await assert.rejects(buildGarmentsPickupQuote(pickup([line], { discountCode: 'FAMILY' }), 'customer', deps), { status: 400 });
});

test('GBP, USD and THB use one exact checkout currency and preserve source prices', async () => {
  for (const [currency,expected] of [['THB',100000],['USD',3125],['GBP',2500]]) {
    const quote = await buildGarmentsPickupQuote(pickup([{ garment: shirt, quantity: 1 }], { currency }), 'customer', deps);
    assert.equal(quote.orderItems[0].baseUnitMinor, 100000);
    assert.equal(quote.totalCents, expected);
    const config = pickupPaymentConfig(quote, 'order', 'https://www.grandmajazz.com');
    assert.equal(config.line_items[0].price_data.currency, currency.toLowerCase());
    assert.equal(config.line_items[0].price_data.unit_amount, expected);
    assert.equal(config.adaptive_pricing.enabled, false);
    assert.equal(config.shipping_options, undefined);
    const order = { _id: 'order', checkoutQuote: quote, checkoutSessionId: 'cs_test_mock' };
    const session = { id: 'cs_test_mock', mode: 'payment', metadata: config.metadata, currency: currency.toLowerCase(), amount_total: expected, status:'complete', payment_status:'paid', payment_intent:'pi_mock' };
    assert.equal(pickupSessionOutcome(session, order), 'paid');
    assert.equal(pickupSessionOutcome({ ...session, amount_total: expected + 1 }, order), 'mismatch');
    assert.equal(pickupSessionOutcome({ ...session, status:'open', payment_status:'unpaid' }, order), 'hold');
    assert.equal(pickupSessionOutcome({ ...session, status:'expired', payment_status:'unpaid' }, order), 'release');
  }
});
test('missing or stale rate cannot create a non-baht price', async () => {
  const input = pickup([{ garment: shirt, quantity: 1 }], { currency:'GBP' });
  await assert.rejects(buildGarmentsPickupQuote(input, 'customer', { ...deps, getRates: async () => ({ ...rates, timestamp: rates.timestamp - 7201 }) }), { status:503 });
  await assert.rejects(buildGarmentsPickupQuote(input, 'customer', { ...deps, getRates: undefined }), { status:503 });
});

test('stock claims require a transaction and conflicts fail closed', async () => {
  const { claimGarments, settleGarmentClaims } = require('../src/services/garmentPurchaseClaims');
  const quote = await buildGarmentsPickupQuote(pickup([{ garment: shirt, quantity: 1 }]), 'customer', deps);
  const order = { _id: 'order', checkoutQuote: quote, checkoutSessionId: 'cs_mock' };
  let deletes = 0, claims = 0;
  const tx = { inTransaction: () => true };
  const Lock = {
    async insertMany(lines, { session }) { assert.equal(session, tx); assert.equal(lines[0]._id, shirt); if (++claims > 1) throw { code: 11000 }; },
    async deleteMany(filter) { assert.equal(filter.order, 'order'); assert.equal(filter.state, 'held'); deletes++; },
  };
  await assert.rejects(claimGarments(Lock, order, null), /transaction/);
  await claimGarments(Lock, order, tx);
  await assert.rejects(claimGarments(Lock, order, tx), { status: 409 });
  const stripe = { id:'cs_mock', mode:'payment', metadata:pickupPaymentConfig(quote, 'order', 'https://www.grandmajazz.com').metadata,
    currency:'thb', amount_total:100000, status:'open', payment_status:'unpaid' };
  assert.equal(await settleGarmentClaims(Lock, order, stripe, tx), 'hold');
  assert.equal(await settleGarmentClaims(Lock, order, { ...stripe, id:'other', status:'expired' }, tx), 'mismatch');
  assert.equal(deletes, 0);
  assert.equal(await settleGarmentClaims(Lock, order, { ...stripe, status:'expired' }, tx), 'release');
  assert.equal(deletes, 1);
});

test('FX provider caches a timestamped snapshot and fails safely without a key', async () => {
  const { createOpenExchangeRates } = require('../src/services/openExchangeRates');
  let calls = 0;
  const get = createOpenExchangeRates({ appId:'fake-placeholder-test-only', now:() => now,
    fetchImpl:async url => { calls++; assert.equal(url.hostname, 'openexchangerates.org'); return { ok:true, json:async () => rates }; } });
  const [a,b] = await Promise.all([get(),get()]);
  assert.equal(a.rates.GBP, .8);
  assert.equal(a,b);
  await get(); assert.equal(calls,1);
  const invalid = createOpenExchangeRates({ now:()=>now });
  await assert.rejects(invalid(), { status:503 });
  await assert.rejects(invalid(), { status:503 });
});

test('013 ships in baht at the domestic flat rate with one outer pack', async () => {
  const { buildGarmentsQuote } = require('../src/services/garmentsPickupQuote');
  const quote = await buildGarmentsQuote({ fulfillment: 'shipping', destinationCountry: 'Thailand',
    orderItems: [{ garment: shirt, quantity: 1, packedItemGrams: 5, shippingCents: 0 }] }, 'customer', {
    ...deps, getRates: undefined, loadGarmentShipping: async () => new Map([[shirt, { packedItemGrams: 750, approvedDestinations: ['Thailand'] }]]),
  });
  assert.equal(quote.shipping.packedWeightGrams, 950);
  assert.equal(quote.shipping.shippingCents, 5000);
  assert.equal(quote.totalCents, 105000);
  const payment = pickupPaymentConfig(quote, 'order', 'https://www.grandmajazz.com');
  assert.equal(payment.line_items.length, 2);
  assert.equal(payment.line_items[1].price_data.unit_amount, 5000);
  const order = { _id:'order', checkoutQuote:quote, checkoutSessionId:'cs_test_mock' };
  const session = { id:'cs_test_mock', mode:'payment', metadata:payment.metadata, currency:'thb',
    amount_total:105000, status:'complete', payment_status:'paid', payment_intent:'pi_mock' };
  assert.equal(pickupSessionOutcome(session, order), 'paid');
  assert.equal(pickupSessionOutcome({ ...session, metadata:{ ...payment.metadata, fulfillment:'cafe_pickup' } }, order), 'mismatch');
});
test('a mixed overseas basket uses one combined weight and the chosen currency for postage', async () => {
  const { buildGarmentsQuote } = require('../src/services/garmentsPickupQuote');
  const { defaultConfig, calculateShipping } = require('../src/services/checkoutQuote');
  const config = { ...defaultConfig, reviewDueAt:'2027-01-01', internationalProductIds:[merch] };
  const records = async () => new Map([[shirt, { packedItemGrams: 750, approvedDestinations: ['United Kingdom'] }]]);
  const original = { fulfillment:'shipping', destinationCountry:'United Kingdom', currency:'GBP',
    orderItems:[{ garment:shirt, quantity:1 }, { product:merch, quantity:2 }] };
  const quote = await buildGarmentsQuote(original, 'customer', { ...deps, config, loadGarmentShipping:records });
  assert.equal(quote.shipping.packedWeightGrams, 2950);
  const { rateThb } = calculateShipping('United Kingdom', 2750, config, now);
  assert.equal(quote.shipping.shippingCents, Math.round(rateThb * 100 * .8 / 32));
  assert.equal(quote.totalCents, 2500 + 2 * 800 + quote.shipping.shippingCents);
  assert(pickupPaymentConfig(quote, 'order', 'https://www.grandmajazz.com').line_items.every(x => x.price_data.currency === 'gbp'));
  await assert.rejects(buildGarmentsQuote(original, 'customer', { ...deps, config: { ...config, reviewDueAt:'2026-11-19' },
    loadGarmentShipping:records }), { status:503 });
  await assert.rejects(buildGarmentsQuote(original, 'customer', { ...deps, config: { ...config, internationalProductIds:[] },
    loadGarmentShipping:records }), { status:400 });
});
test('unweighed pieces and unapproved destinations cannot enter paid shipping', async () => {
  const { buildGarmentsQuote } = require('../src/services/garmentsPickupQuote');
  const order = { fulfillment:'shipping', destinationCountry:'Thailand', orderItems:[{ garment:shirt, quantity:1 }] };
  await assert.rejects(buildGarmentsQuote(order, 'customer', deps), { status:503 });
  await assert.rejects(buildGarmentsQuote(order, 'customer', { ...deps, loadGarmentShipping:async () => new Map() }), { status:409 });
  await assert.rejects(buildGarmentsQuote(order, 'customer', { ...deps, loadGarmentShipping:async () => new Map([
    [shirt,{ packedItemGrams:750, approvedDestinations:[] }],
  ]) }), { status:400 });
});

test('unweighed Edition 013 uses domestic flat postage without declaring a parcel weight', async () => {
  const { buildGarmentsQuote } = require('../src/services/garmentsPickupQuote');
  const loadGarmentShipping = async () => new Map([[shirt, { domesticFlatPilot: true, approvedDestinations: ['Thailand', 'United Kingdom'] }]]);
  const input = { fulfillment: 'shipping', destinationCountry: 'Thailand', orderItems: [{ garment: shirt, quantity: 1, packedItemGrams: 750 }] };
  const context = { ...deps, loadGarmentShipping };
  const quote = await buildGarmentsQuote(input, 'customer', context);
  assert.equal(quote.totalCents, 105000);
  assert.equal(quote.shipping.packedWeightGrams, null);
  assert.equal(quote.shipping.requiresDispatchWeight, true);
  assert.equal(pickupPaymentConfig(quote, 'order', 'https://www.grandmajazz.com').line_items[1].price_data.unit_amount, 5000);
  const mixed = await buildGarmentsQuote({ ...input, currency:'GBP', orderItems: [...input.orderItems, { product:merch, quantity:1 }] }, 'customer', context);
  assert.equal(mixed.shipping.shippingCents, 125);
  assert.equal(mixed.totalCents, 2500 + 800 + 125);
  await assert.rejects(buildGarmentsQuote({ ...input, destinationCountry:'United Kingdom' }, 'customer', context), { status:409 });
  await assert.rejects(buildGarmentsQuote({ ...input, orderItems:[...input.orderItems, { product:merch, quantity:29 }] }, 'customer', context), { status:400 });
  const other = 'edition-16603c1b';
  await assert.rejects(buildGarmentsQuote({ ...input, orderItems:[{ garment:other, quantity:1 }] }, 'customer',
    { ...context, loadGarmentShipping:async () => new Map([[other, { domesticFlatPilot:true, approvedDestinations:['Thailand'] }]]) }), { status:409 });
});
