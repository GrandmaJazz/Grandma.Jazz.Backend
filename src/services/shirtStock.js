const SHIRT_ID = '6aaa37d4af0110889be25e6c';
const SHIRT_SIZES = ['S', 'M', 'L', 'XL', 'XXL'];
const SHIRT_COLOURS = ['Black', 'Beige'];
const SHIRT_VARIANTS = SHIRT_COLOURS.flatMap(colour => SHIRT_SIZES.map(size => `${colour}:${size}`));
// Current café stock. An explicit empty admin list means every variant is sold out.
const INITIAL_SHIRT_STOCK = Object.freeze(['Black:S', 'Black:M', 'Black:L']);
const SHIRT_IMAGE_INDEX = { Black: 2, Beige: 1 };

function validShirtStock(value) {
  return Array.isArray(value) && value.length <= SHIRT_VARIANTS.length &&
    value.every(key => SHIRT_VARIANTS.includes(key)) && new Set(value).size === value.length;
}

function shirtStock(product) {
  const saved = product.shirtAvailableVariants;
  if (saved === undefined) return [...INITIAL_SHIRT_STOCK];
  return validShirtStock(saved) ? Array.from(saved) : [];
}

function shirtCanSell(product, size, colour = 'Black') {
  return Boolean(product && !product.isOutOfStock && shirtStock(product).includes(`${colour}:${size}`));
}

const shirtStockMessage = (size, colour = 'Black') =>
  `T-shirt · ${colour} / ${size} is sold out. Return to the T-shirt page to choose an available size and colour.`;

module.exports = { SHIRT_ID, SHIRT_SIZES, SHIRT_COLOURS, SHIRT_IMAGE_INDEX, validShirtStock, shirtStock, shirtCanSell, shirtStockMessage };
