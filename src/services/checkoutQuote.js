const { createHash } = require('node:crypto');
const defaultConfig = require('../config/shipping-rates.json');
const HAT_ID = '69296a1cbe2f425d5baed4a7';
const HAT_COLOURS = ['Cream', 'Black', 'Brown'];
const BAG_ID = '6aaa37a3af0110889be25e65';
const COLOURS = { [HAT_ID]: HAT_COLOURS, [BAG_ID]: ['Black', 'White'] };
const { SHIRT_ID, SHIRT_SIZES, SHIRT_COLOURS, SHIRT_IMAGE_INDEX, shirtCanSell, shirtStockMessage } = require('./shirtStock');

class CheckoutError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new CheckoutError(message, status); };

function validateConfig(config) {
  if (!config.version || !Number.isFinite(config.thbPerUsd) || config.thbPerUsd <= 0 ||
      !Number.isSafeInteger(config.packagingGrams) || config.packagingGrams < 0 ||
      !Number.isSafeInteger(config.maxWeightGrams) || config.maxWeightGrams <= 0 ||
      !Number.isSafeInteger(config.domesticFlatThb) || config.domesticFlatThb <= 0 ||
      !Number.isFinite(Date.parse(config.reviewDueAt))) fail('Shipping configuration is invalid', 503);
  let previous = 0;
  for (const row of config.rates) {
    if (!Number.isSafeInteger(row.upToGrams) || row.upToGrams <= previous || row.thb.length !== 19 ||
        row.thb.some(rate => !Number.isSafeInteger(rate) || rate < 0)) fail('Shipping rate table is invalid', 503);
    previous = row.upToGrams;
  }
  if (previous !== config.maxWeightGrams || Object.values(config.countryZones).some(zone =>
    !Number.isInteger(zone) || zone < 0 || zone > 19)) fail('Shipping zones are invalid', 503);
}
validateConfig(defaultConfig);

function calculateShipping(country, productWeightGrams, config = defaultConfig, now = new Date()) {
  validateConfig(config);
  if (country !== 'Thailand' && now >= new Date(`${config.reviewDueAt}T00:00:00Z`)) fail('Shipping rates need review. Please contact the shop.', 503);
  if (typeof country !== 'string' || !Object.hasOwn(config.countryZones, country) || (config.enabledDestinations && !config.enabledDestinations.includes(country))) fail('Please contact the shop for a delivery quote to this destination.');
  if (!Number.isSafeInteger(productWeightGrams) || productWeightGrams <= 0) fail('Cart weight is invalid.');
  const packedWeightGrams = productWeightGrams + config.packagingGrams;
  if (packedWeightGrams > config.maxWeightGrams) fail('Packed order exceeds the 30 kg shipping limit.');
  if (packedWeightGrams > (config.countryMaxWeightGrams?.[country] || config.maxWeightGrams))
    fail('Shipping is unavailable above the destination weight limit.');
  const zone = config.countryZones[country];
  const bracket = config.rates.find(row => packedWeightGrams <= row.upToGrams);
  const rateThb = country === 'Thailand' ? config.domesticFlatThb : bracket?.thb[zone - 1];
  if (!rateThb) fail('Shipping is unavailable for this destination and packed weight.');
  return {
    service: country === 'Thailand' ? 'Domestic shipping' : config.service,
    rateVersion: config.version, thbPerUsd: config.thbPerUsd,
    productWeightGrams, packagingGrams: config.packagingGrams, packedWeightGrams,
    bracketGrams: country === 'Thailand' ? config.maxWeightGrams : bracket.upToGrams,
    rateThb, shippingCents: Math.round(rateThb * 100 / config.thbPerUsd),
  };
}

// Only IDs and quantities are accepted as cart input. Everything chargeable is reloaded.
async function buildQuote(input, userId, { findProducts, findDiscount, hasPaidOrder, config = defaultConfig, now, pickupMerchandiseOnly = false } = {}) {
  if (!input || !Array.isArray(input.orderItems) || !input.orderItems.length || input.orderItems.length > 100)
    fail('Choose between 1 and 100 product lines.');
  const quantities = new Map();
  for (const item of input.orderItems) {
    if (!item || typeof item.product !== 'string' || !/^[a-f\d]{24}$/i.test(item.product) ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 99)
      fail('Each product needs a valid ID and a whole quantity from 1 to 99.');
    const id = item.product.toLowerCase();
    if (id === SHIRT_ID && !SHIRT_SIZES.includes(item.size)) fail('Choose a T-shirt size: S, M, L, XL or XXL.');
    if (id !== SHIRT_ID && item.size != null) fail('This product does not use a size selection.');
    const size = id === SHIRT_ID ? item.size : undefined;
    if (COLOURS[id] && !COLOURS[id].includes(item.colour)) fail(`Choose a ${id === HAT_ID ? 'hat' : 'bag'} colour: ${COLOURS[id].join(', ')}.`);
    if (id === SHIRT_ID && item.colour != null && !SHIRT_COLOURS.includes(item.colour)) fail('Choose a T-shirt colour: Black or Beige.');
    if (id !== SHIRT_ID && !COLOURS[id] && item.colour != null) fail('This product does not use a colour selection.');
    const colour = id === SHIRT_ID ? item.colour ?? undefined : COLOURS[id] ? item.colour : undefined;
    // Legacy carts without a colour mean Black only; never substitute another colour.
    const key = id === SHIRT_ID ? `${id}:${colour ?? 'Black'}:${size}` : colour ? `${id}:${colour}` : id;
    const quantity = (quantities.get(key)?.quantity || 0) + item.quantity;
    if (quantity > 99) fail('Maximum quantity is 99 per product.');
    quantities.set(key, { id, quantity, size, colour: colour ?? quantities.get(key)?.colour });
  }
  const products = await findProducts([...new Set([...quantities.values()].map(item => item.id))]);
  const orderItems = [...quantities.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, { id, quantity, size, colour }]) => {
    const product = products.find(p => String(p._id) === id);
    if (!product) fail('A product in your cart no longer exists.', 404);
    if (product.isOutOfStock) fail(`${product.name} is out of stock.`);
    if (id === SHIRT_ID && !shirtCanSell(product, size, colour)) fail(shirtStockMessage(size, colour), 409);
    if (!Number.isFinite(product.price) || product.price < 0 || product.price > 100000 ||
        !Number.isFinite(product.weight) || product.weight <= 0 || product.weight > 30)
      fail(`${product.name} needs a valid store price and weight.`, 503);
    const options = [colour, size].filter(Boolean).join(' / ');
    const imageIndex = colour ? (id === SHIRT_ID ? SHIRT_IMAGE_INDEX[colour] : COLOURS[id].indexOf(colour)) : 0;
    return { product: id, name: options ? `${product.name} · ${options}` : product.name, ...(size ? { size } : {}), ...(colour ? { colour } : {}), quantity, price: Math.round(product.price * 100) / 100,
      weight: product.weight, image: product.images[imageIndex] || product.images[0] };
  });
  if (!pickupMerchandiseOnly && input.destinationCountry !== 'Thailand' && config.internationalProductIds && orderItems.some(item => !config.internationalProductIds.includes(item.product))) {
    fail('This basket includes an item that needs a destination and contents check. Contact the shop before overseas delivery.');
  }
  const productWeightGrams = orderItems.reduce((sum, item) => sum + Math.ceil(item.weight * 1000) * item.quantity, 0);
  const shipping = pickupMerchandiseOnly
    ? { service: 'Café pickup', shippingCents: 0 }
    : calculateShipping(input.destinationCountry, productWeightGrams, config, now);
  const subtotalCents = orderItems.reduce((sum, item) => sum + Math.round(item.price * 100) * item.quantity, 0);
  let discountCents = 0;
  let discountCode = null;
  if (input.discountCode != null && input.discountCode !== '') {
    if (typeof input.discountCode !== 'string' || input.discountCode.length > 100) fail('Invalid discount code.');
    const discount = await findDiscount(input.discountCode.trim().toUpperCase());
    if (!discount) fail('Discount code not found.');
    const validity = discount.isValid();
    if (!validity.valid) fail(validity.message);
    if (discount.firstOrderOnly) {
      if (typeof hasPaidOrder !== 'function') fail('First-order eligibility is unavailable. Please retry.', 503);
      if (await hasPaidOrder(userId)) fail('This discount is for your first order only.');
    }
    if (discount.hasUserUsed(userId)) fail('You have already used this discount code.');
    if (!Number.isFinite(discount.value) || discount.value < 0 ||
        !['percentage', 'fixed'].includes(discount.discountType)) fail('Invalid discount configuration.', 503);
    discountCents = Math.min(subtotalCents, Math.round(discount.discountType === 'percentage'
      ? subtotalCents * discount.value / 100 : discount.value * 100));
    discountCode = discount.code;
  }
  const quote = { currency: 'USD', destinationCountry: input.destinationCountry, orderItems,
    subtotalCents, discountCents, discountCode, shipping,
    totalCents: subtotalCents - discountCents + shipping.shippingCents };
  const quoteId = createHash('sha256').update(JSON.stringify({ userId: String(userId), ...quote })).digest('hex');
  return { ...quote, quoteId };
}

function assertQuoteAccepted(quote, quoteId) {
  if (typeof quoteId !== 'string' || quote.quoteId !== quoteId)
    fail('Your checkout total changed. Refresh the quote and review it before payment.', 409);
}
module.exports = { buildQuote, calculateShipping, validateConfig, assertQuoteAccepted, CheckoutError, defaultConfig };
