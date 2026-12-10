const { test } = require('node:test');
const assert = require('node:assert/strict');
const Product = require('../src/models/Product');
const { productInput } = require('../src/services/productInput');
const { SHIRT_ID, shirtStock, shirtCanSell } = require('../src/services/shirtStock');

test('production record without stored variants uses the owner-confirmed stock', () => {
  const product = new Product({ _id: SHIRT_ID });
  assert.deepEqual(shirtStock(product), ['Black:S','Black:M','Black:L']);
  assert.equal(shirtCanSell(product, 'M', 'Black'), true);
  assert.equal(shirtCanSell(product, 'M', 'Beige'), false);
  product.shirtAvailableVariants = [];
  assert.deepEqual(shirtStock(product), []);
  assert.equal(shirtCanSell(product, 'M', 'Black'), false);
  product.shirtAvailableVariants = ['Beige:M'];
  assert.equal(shirtCanSell(product, 'M', 'Beige'), true);
  product.isOutOfStock = true;
  assert.equal(shirtCanSell(product, 'M', 'Beige'), false);
});

test('admin can edit stock only on this product and malformed lists cannot be saved', () => {
  assert.deepEqual(productInput({shirtAvailableVariants:[]}, true, SHIRT_ID), {shirtAvailableVariants:[]});
  assert.deepEqual(productInput({shirtAvailableVariants:['Beige:XL']}, true, SHIRT_ID), {shirtAvailableVariants:['Beige:XL']});
  assert.deepEqual(productInput({isOutOfStock:true}, true, SHIRT_ID), {isOutOfStock:true});
  for (const stock of [null, 'Black:S', ['Brown:S'], ['Black:S','Black:S'], ['Beige:XXXL']])
    assert.throws(()=>productInput({shirtAvailableVariants:stock}, true, SHIRT_ID), /Invalid T-shirt stock/);
  assert.throws(()=>productInput({shirtAvailableVariants:['Black:S']},true,'a'.repeat(24)), /Invalid T-shirt stock/);
});
