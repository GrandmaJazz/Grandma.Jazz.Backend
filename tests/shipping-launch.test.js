const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculateShipping, buildQuote, defaultConfig: config } = require('../src/services/checkoutQuote');
const now = new Date('2026-10-19T05:00:00Z');
const tee = '6aaa37d4af0110889be25e6c';
const coffee = '6aaa3a0faf0110889be25f00';
const products = [tee, coffee].map(_id => ({_id, name:_id===tee?'T-shirt':'Coffee beans',price:40,weight:0.25,images:['https://example.com/product.jpg']}));
const deps = {now,findProducts:async()=>products,findDiscount:async()=>null};

test('reviewed UK/DE/FR/AU carrier cells and BOT conversion match the published sources', () => {
  // Current linked EMS table, merchandise 250/500/1000/2000g columns; one 200g allowance.
  for (const [country, expected] of [['United Kingdom',[1190,1280,1380,1730]],['Germany',[1190,1280,1380,1730]],['France',[1760,1840,2020,2390]],['Australia',[1760,1840,2020,2390]]]) {
    for (const [i, weight] of [50,300,800,1800].entries()) {
      const q = calculateShipping(country,weight,config,now);
      assert.equal(q.rateThb,expected[i]);
      assert.equal(q.shippingCents,Math.round(expected[i]*100/33.541));
    }
  }
  assert.equal(calculateShipping('United Kingdom',29800,config,now).packedWeightGrams,30000);
  assert.equal(calculateShipping('Australia',19800,config,now).packedWeightGrams,20000);
  assert.throws(()=>calculateShipping('Australia',19801,config,now),/weight limit/);
});
test('unreviewed destinations, import-sensitive items and expired overseas rates cannot reach payment', async () => {
  for (const country of ['United States of America','Argentina','Israel','Slovakia','Singapore']) assert.throws(()=>calculateShipping(country,100,config,now),/contact the shop/);
  await assert.rejects(buildQuote({orderItems:[{product:coffee,quantity:1}],destinationCountry:'United Kingdom'},'user',deps),/contents check/);
  assert.throws(()=>calculateShipping('United Kingdom',100,config,new Date('2026-11-19T00:00:00Z')),/review/);
  assert.equal(calculateShipping('Thailand',100,config,new Date('2026-11-20T00:00:00Z')).rateThb,50);
});
test('T-shirt variants are stocked authoritatively and retained in separate quote lines', async () => {
  const base={destinationCountry:'United Kingdom'};
  const teeLine=(size,colour,quantity=1)=>({product:tee,quantity,size,colour});
  for (const size of [undefined,'XS','XXXL','m','<script>'])
    await assert.rejects(buildQuote({...base,orderItems:[teeLine(size,'Black')]},'user',deps),/Choose a T-shirt size/);
  for (const [colour,size] of [['Black','XL'],['Black','XXL'],['Beige','S'],['Beige','M'],['Beige','L'],['Beige','XL'],['Beige','XXL']])
    await assert.rejects(buildQuote({...base,orderItems:[teeLine(size,colour)]},'user',deps),{status:409,message:/sold out/});
  const q=await buildQuote({...base,orderItems:[teeLine('S','Black'),teeLine('M','Black'),teeLine('S','Black',2),teeLine('L','Black')]},'user',deps);
  assert.deepEqual(q.orderItems.map(line=>[line.name,line.colour,line.size,line.quantity]),[
    ['T-shirt · Black / L','Black','L',1],['T-shirt · Black / M','Black','M',1],['T-shirt · Black / S','Black','S',3]]);
  assert.equal(q.subtotalCents,20000);
  const legacy=await buildQuote({...base,orderItems:[teeLine('S')]},'user',deps);
  assert.equal(legacy.orderItems[0].name,'T-shirt · S');
  assert.equal(legacy.orderItems[0].colour,undefined);
  await assert.rejects(buildQuote({...base,orderItems:[teeLine('XL')]},'user',deps),/sold out/);
  const restocked={...deps,findProducts:async()=>[{...products[0],shirtAvailableVariants:['Beige:XL'],images:['main','beige','black']}]};
  const restock=await buildQuote({...base,orderItems:[teeLine('XL','Beige')]},'user',restocked);
  assert.equal(restock.orderItems[0].image,'beige');
  assert.equal(restock.orderItems[0].colour,'Beige');
  await assert.rejects(buildQuote({...base,orderItems:[teeLine('XL')]},'user',restocked),/Black.*sold out/);
});

test('new empty water flasks receive one authoritative mixed-cart overseas charge', async () => {
  const black='6adf460929ffe1205c26b732', white='6adf464229ffe1205c26b741';
  const catalogue=[...products,...[black,white].map(_id=>({_id,name:'Water flask',price:26,weight:0.35,images:[]}))];
  const dependencies={...deps,findProducts:async()=>catalogue};
  const quote=await buildQuote({destinationCountry:'United Kingdom',shippingCost:0,orderItems:[
    {product:black,quantity:1,price:0,weight:0},{product:white,quantity:2,price:0,weight:0}
  ]},'user',dependencies);
  assert.equal(quote.subtotalCents,7800);
  assert.equal(quote.shipping.productWeightGrams,1050);
  assert.equal(quote.shipping.packedWeightGrams,1250);
  assert.equal(quote.shipping.rateThb,1550);
  assert.equal(quote.totalCents,7800+Math.round(1550*100/33.541));
  for(const product of ['6aaa4bb3c0aa59589723292a','6adf464529ffe1205c26b74c','6adf464829ffe1205c26b757']) {
    await assert.rejects(buildQuote({destinationCountry:'United Kingdom',orderItems:[{product,quantity:1}]},'user',{
      ...deps,findProducts:async()=>[{_id:product,name:'Storage jar',price:7,weight:0.12,images:[]}]
    }),/contents check/);
  }
});

test('hat colours are server-validated, distinct order lines with their matching images', async () => {
  const hat='69296a1cbe2f425d5baed4a7';
  const dependencies={...deps,findProducts:async()=>[{_id:hat,name:'Smoking Hat',price:12,weight:0.3,images:['cream.jpg','black.jpg','brown.jpg']}]};
  const input={destinationCountry:'Thailand',orderItems:[{product:hat,quantity:1,colour:'Black',price:0,weight:0},{product:hat,quantity:2,colour:'Brown'}]};
  const q=await buildQuote(input,'user',dependencies);
  assert.equal(q.subtotalCents,3600);assert.equal(q.shipping.productWeightGrams,900);
  assert.deepEqual(q.orderItems.map(x=>[x.name,x.colour,x.image]),[['Smoking Hat · Black','Black','black.jpg'],['Smoking Hat · Brown','Brown','brown.jpg']]);
  for(const colour of [undefined,'red','brown','<script>']) await assert.rejects(buildQuote({...input,orderItems:[{product:hat,quantity:1,colour}]},'user',dependencies),/hat colour/);
  await assert.rejects(buildQuote({...input,orderItems:[{product:tee,quantity:1,size:'M',colour:'Brown'}]},'user',deps),/T-shirt colour/);
  const changed=await buildQuote({...input,orderItems:[{product:hat,quantity:3,colour:'Cream'}]},'user',dependencies);
  assert.notEqual(changed.quoteId,q.quoteId);
});


test('white and black canvas bags retain independent quantities, images and quote identity', async () => {
  const bag='6aaa37a3af0110889be25e65';
  const dependencies={...deps,findProducts:async()=>[{_id:bag,name:'Smoking bag',price:5,weight:0.3,images:['black.jpg','white.jpg']}]};
  const base={destinationCountry:'Thailand',orderItems:[{product:bag,quantity:1,colour:'White'},{product:bag,quantity:2,colour:'Black'}]};
  const quote=await buildQuote(base,'user',dependencies);
  assert.equal(quote.subtotalCents,1500);
  assert.deepEqual(quote.orderItems.map(item=>[item.colour,item.quantity,item.image]),[['Black',2,'black.jpg'],['White',1,'white.jpg']]);
  for(const colour of [undefined,'Cream','white']) await assert.rejects(buildQuote({...base,orderItems:[{product:bag,quantity:1,colour}]},'user',dependencies),/bag colour/);
});
