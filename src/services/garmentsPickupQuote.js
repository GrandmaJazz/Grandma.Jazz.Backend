const { createHash } = require('node:crypto');
const { buildQuote, defaultConfig, CheckoutError } = require('./checkoutQuote');
const { currencyChoices, makeUsdFxSnapshot, convertMinor } = require('./checkoutFx');

// Published editorial selections. Commercial availability must still come
// from the shop inventory, never from this list or browser data.
const catalogue = new Map([
  ["test-a8092e48", Object.freeze({ edition: "001", name: "Floral piece", unitMinor: 100000 })],
  ["tweet-2-c862541f", Object.freeze({ edition: "002", name: "Rust sleeveless vest", unitMinor: 150000 })],
  ["test-3-34381f47", Object.freeze({ edition: "003", name: "Yellow open-weave piece", unitMinor: 100000 })],
  ["test-4-f97a777a", Object.freeze({ edition: "004", name: "Rust-flecked textured piece", unitMinor: 150000 })],
  ["edition-6e5e699d", Object.freeze({ edition: "006", name: "Patterned knit jumper", unitMinor: 150000 })],
  ["edition-16603c1b", Object.freeze({ edition: "008", name: "Blue plaid shirt", unitMinor: 100000 })],
  ["edition-a51c41e3", Object.freeze({ edition: "009", name: "Brown patterned shirt", unitMinor: 100000 })],
  ["edition-9ae373fc", Object.freeze({ edition: "010", name: "Olive piece", unitMinor: 150000 })],
  ["edition-fc27c3d8", Object.freeze({ edition: "011", name: "Oversized brown coat", unitMinor: 200000 })],
  ["edition-0d2760c0", Object.freeze({ edition: "012", name: "Blue knit vest", unitMinor: 150000 })],
  ["edition-141715bd", Object.freeze({ edition: "013", name: "Light-blue short-sleeve shirt", unitMinor: 100000 })],
]);
const reject = (message, status = 400) => { throw new CheckoutError(message, status); };

async function buildGarmentsPickupQuote(input, userId, dependencies = {}) {
  const { availableGarments, config = defaultConfig } = dependencies;
  const lines = input?.orderItems;
  if (!userId || input?.fulfillment !== 'cafe_pickup' || !Array.isArray(lines) || !lines.length || lines.length > 100)
    reject('Choose café pickup and review your basket.');
  if (typeof availableGarments !== 'function') reject('GARMENTS checkout availability is offline.', 503);
  const currency = input.currency ?? 'THB';
  if (!currencyChoices.includes(currency)) reject('Choose Thai baht, US dollars or British pounds.');
  const merchandise = [];
  const garments = new Set();
  for (const line of lines) {
    if (line?.garment === undefined) { merchandise.push(line); continue; }
    if (!catalogue.has(line.garment) || line.quantity !== 1 || line.product != null ||
        line.size != null || line.colour != null || garments.has(line.garment))
      reject('Each available GARMENTS piece can only be added once.');
    garments.add(line.garment);
  }
  if (!garments.size) reject('This pickup quote needs a GARMENTS piece.');
  if (!merchandise.length && input.discountCode) reject('Shop discounts apply to Grandma Jazz merchandise only.');
  const availability = await availableGarments([...garments]);
  if (!(availability instanceof Set)) reject('GARMENTS checkout availability is offline.', 503);
  for (const slug of garments) if (!availability.has(slug)) reject('A GARMENTS piece is no longer available. Review your basket.', 409);

  const shop = merchandise.length ? await buildQuote({
    orderItems: merchandise, destinationCountry: 'Thailand', discountCode: input.discountCode,
  }, userId, { ...dependencies, config, pickupMerchandiseOnly: true }) : undefined;
  const needsFx = currency !== 'THB' || merchandise.length > 0;
  if (needsFx && typeof dependencies.getRates !== 'function') reject('Exchange rates are unavailable.', 503);
  const fx = needsFx ? makeUsdFxSnapshot(await dependencies.getRates(), dependencies.now ?? new Date()) : null;
  const convert = (minor, from = 'USD') => convertMinor(minor, from, currency, fx);
  const orderItems = [
    ...(shop?.orderItems || []).map(({ price, weight, ...item }) => ({
      ...item, source: 'grandma_jazz', baseCurrency: 'USD', baseUnitMinor: Math.round(price * 100), unitMinor: convert(Math.round(price * 100)),
    })),
    ...[...garments].sort().map(garment => {
      const item = catalogue.get(garment);
      return { garment, ...item, baseCurrency: 'THB', baseUnitMinor: item.unitMinor, unitMinor: convert(item.unitMinor, 'THB'), source: 'garments', quantity: 1 };
    }),
  ];
  const merchandiseSubtotal = orderItems.filter(item => item.source === 'grandma_jazz')
    .reduce((s, item) => s + item.unitMinor * item.quantity, 0);
  const subtotalCents = orderItems.reduce((s, item) => s + item.unitMinor * item.quantity, 0);
  const discountCents = shop?.discountCents ? Math.min(merchandiseSubtotal, convert(shop.discountCents)) : 0;
  const quote = {
    currency, fulfillment: 'cafe_pickup', destinationCountry: 'Thailand', orderItems,
    shipping: { service: 'Café pickup', shippingCents: 0 }, fx,
    subtotalCents, discountCents, discountCode: shop?.discountCode || null,
    totalCents: subtotalCents - discountCents,
  };
  return { ...quote, quoteId: createHash('sha256').update(JSON.stringify({ userId: String(userId), ...quote })).digest('hex') };
}

module.exports = { buildGarmentsPickupQuote };
