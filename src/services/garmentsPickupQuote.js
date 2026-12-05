const { createHash } = require('node:crypto');
const { buildQuote, calculateShipping, validateConfig, defaultConfig, CheckoutError } = require('./checkoutQuote');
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
const DOMESTIC_PILOT_EDITION = 'edition-141715bd';
// Keep capacity for the unweighed shirt in a mixed parcel. This is not a
// measured or declared weight; staff weigh the finished parcel before dispatch.
const PILOT_RESERVED_CAPACITY_GRAMS = 2000;
const reject = (message, status = 400) => { throw new CheckoutError(message, status); };

async function buildGarmentsQuote(input, userId, dependencies = {}) {
  const { availableGarments, config = defaultConfig } = dependencies;
  const lines = input?.orderItems;
  const fulfillment = input?.fulfillment;
  if (!userId || !['cafe_pickup', 'shipping'].includes(fulfillment) || !Array.isArray(lines) || !lines.length || lines.length > 100)
    reject('Choose café pickup or shipping and review your basket.');
  const destinationCountry = fulfillment === 'shipping' ? input.destinationCountry : 'Thailand';
  if (typeof availableGarments !== 'function') reject('GARMENTS checkout availability is offline.', 503);
  const currency = input.currency ?? 'THB';
  if (!currencyChoices.includes(currency)) reject('Choose a supported payment currency.');
  const merchandise = [];
  const garments = new Set();
  for (const line of lines) {
    if (line?.garment === undefined) { merchandise.push(line); continue; }
    if (!catalogue.has(line.garment) || line.quantity !== 1 || line.product != null ||
        line.size != null || line.colour != null || garments.has(line.garment))
      reject('Each available GARMENTS piece can only be added once.');
    garments.add(line.garment);
  }
  if (!garments.size) reject('This quote needs a GARMENTS piece.');
  if (!merchandise.length && input.discountCode) reject('Shop discounts apply to Grandma Jazz merchandise only.');
  const availability = await availableGarments([...garments]);
  if (!(availability instanceof Set)) reject('GARMENTS checkout availability is offline.', 503);
  for (const slug of garments) if (!availability.has(slug)) reject('A GARMENTS piece is no longer available. Review your basket.', 409);

  const shop = merchandise.length ? await buildQuote({
    orderItems: merchandise, destinationCountry: 'Thailand', discountCode: input.discountCode,
  }, userId, { ...dependencies, config, pickupMerchandiseOnly: true }) : undefined;
  let postage;
  if (fulfillment === 'shipping') {
    if (typeof dependencies.loadGarmentShipping !== 'function') reject('GARMENTS shipping is unavailable.', 503);
    const shippingRecords = await dependencies.loadGarmentShipping([...garments]);
    if (!(shippingRecords instanceof Map)) reject('GARMENTS shipping is unavailable.', 503);
    let weightGrams = (shop?.orderItems || []).reduce((sum, item) => sum + Math.ceil(item.weight * 1000) * item.quantity, 0);
    if (destinationCountry !== 'Thailand' && shop?.orderItems.some(item =>
      !config.internationalProductIds?.includes(item.product)))
      reject('This basket needs a destination and contents check. Contact the shop before overseas delivery.');
    let requiresDispatchWeight = false;
    for (const slug of garments) {
      const record = shippingRecords.get(slug);
      if (record && record.packedItemGrams == null && record.domesticFlatPilot === true &&
          slug === DOMESTIC_PILOT_EDITION && garments.size === 1 && destinationCountry === 'Thailand' &&
          Array.isArray(record.approvedDestinations) && record.approvedDestinations.includes('Thailand')) {
        requiresDispatchWeight = true;
        continue;
      }
      if (!Number.isSafeInteger(record?.packedItemGrams) || record.packedItemGrams <= 0)
        reject('A GARMENTS piece needs a confirmed packed weight before it can ship.', 409);
      if (!Array.isArray(record.approvedDestinations) || !record.approvedDestinations.includes(destinationCountry))
        reject('A GARMENTS piece needs a delivery quote for this destination.');
      // Individual item wrapping is weighed with the piece. The store rate
      // calculator adds one shared outer packaging allowance per shipment.
      weightGrams += record.packedItemGrams;
    }
    if (requiresDispatchWeight) {
      validateConfig(config);
      // Use the existing rate calculator for country enablement and capacity.
      // The pilot capacity is never written to the quote as a parcel weight.
      const domestic = calculateShipping('Thailand', weightGrams + PILOT_RESERVED_CAPACITY_GRAMS, config, dependencies.now);
      postage = { service: domestic.service, rateVersion: domestic.rateVersion, rateThb: domestic.rateThb,
        packedWeightGrams: null, bracketGrams: null, requiresDispatchWeight: true };
    } else {
      postage = calculateShipping(destinationCountry, weightGrams, config, dependencies.now);
    }
  }
  const needsFx = currency !== 'THB' || merchandise.length > 0;
  if (needsFx && typeof dependencies.getRates !== 'function') reject('Exchange rates are unavailable.', 503);
  const fx = needsFx ? makeUsdFxSnapshot(await dependencies.getRates(), dependencies.now ?? new Date(), ['USD','GBP','THB'].includes(currency) ? [] : [currency]) : null;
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
  const shipping = postage
    ? { service: postage.service, rateVersion: postage.rateVersion, packedWeightGrams: postage.packedWeightGrams,
      bracketGrams: postage.bracketGrams, ...(postage.requiresDispatchWeight ? { requiresDispatchWeight: true } : {}),
      baseCurrency: 'THB', baseMinor: postage.rateThb * 100,
      shippingCents: convert(postage.rateThb * 100, 'THB') }
    : { service: 'Café pickup', shippingCents: 0 };
  const quote = {
    currency, fulfillment, destinationCountry, orderItems, shipping, fx,
    ...(['th','ru'].includes(input.language) ? { language: input.language } : {}),
    subtotalCents, discountCents, discountCode: shop?.discountCode || null,
    totalCents: subtotalCents - discountCents + shipping.shippingCents,
  };
  return { ...quote, quoteId: createHash('sha256').update(JSON.stringify({ userId: String(userId), ...quote })).digest('hex') };
}

async function buildGarmentsPickupQuote(input, userId, dependencies) {
  if (input?.fulfillment !== 'cafe_pickup') reject('Choose café pickup and review your basket.');
  return buildGarmentsQuote(input, userId, dependencies);
}
module.exports = { buildGarmentsQuote, buildGarmentsPickupQuote, garmentEdition: slug => catalogue.get(slug) };
