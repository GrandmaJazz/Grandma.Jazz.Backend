const assert=require('node:assert/strict');
const {test}=require('node:test');
const {PILOT,quotePilot,startPilotOrder,reconcilePilot,updatePilotStock}=require('../src/services/garmentsPilot');
const {pickupPaymentConfig}=require('../src/services/garmentsPickupPayment');
const a='edition-9ae373fc', b='edition-fc27c3d8';
const basket=(...ids)=>({fulfillment:'cafe_pickup',orderItems:ids.map(garment=>({garment,quantity:1}))});
const deps={enabled:true,catalogEnabled:true,Stock:{exists:async f=>f._id===PILOT||f.catalogOpen===true}};
test('catalogue stays off by default, respects per-edition settings, excludes sold-only editions and forces pickup',async()=>{
  await assert.rejects(quotePilot(basket(a),'fixture',{...deps,catalogEnabled:false}),{status:400});
  await assert.rejects(quotePilot(basket(a),'fixture',{...deps,Stock:{exists:async()=>false}}),{status:409});
  await assert.rejects(quotePilot(basket('edition-d56e8996'),'fixture',deps),{status:400});
  await assert.rejects(quotePilot(basket(a,a),'fixture',deps),{status:400});
  await assert.rejects(quotePilot({...basket(a),fulfillment:'shipping',shippingAddress:'Fixture',destinationCountry:'Thailand'},'fixture',deps),{status:400});
  await assert.rejects(quotePilot(basket(a,PILOT),'fixture',{...deps,enabled:false}),{status:503});
  const quote=await quotePilot(basket(a,b,PILOT),'fixture',deps);
  assert.deepEqual(quote.orderItems.map(r=>[r.edition,r.quantity,r.unitMinor]),[['013',1,100000],['010',1,150000],['011',1,200000]]);
  assert.equal(quote.totalCents,450000);assert.equal(quote.shipping.shippingCents,0);
});
test('two competing carts cannot claim the same piece; settlement and release affect all and only their own stock',async()=>{
  let rows=new Map([[a,{state:'available',catalogOpen:true}],[b,{state:'available',catalogOpen:true}]]), claims=new Map(), orders=new Map();
  const tx={inTransaction:()=>true};let sequence=0, queue=Promise.resolve();
  const transaction=work=>{const result=queue.then(async()=>{
    const snapshot=[structuredClone(rows),structuredClone(claims),new Map(orders)];
    try{return await work(tx);}catch(e){[rows,claims,orders]=snapshot;throw e;}
  });queue=result.catch(()=>{});return result;};
  const Stock={updateOne:async(f,u,o)=>{
    if(o?.session)assert.equal(o.session,tx);
    if(u.$setOnInsert){if(!rows.has(f._id))rows.set(f._id,{...u.$setOnInsert});return {matchedCount:1};}
    const x=rows.get(f._id);
    if(!x||(f.catalogOpen&&!x.catalogOpen)||(f.order&&x.order!==f.order)||
      (typeof f.state==='string'&&f.state!==x.state)||(f.state?.$in&&!f.state.$in.includes(x.state)))return {matchedCount:0,modifiedCount:0};
    Object.assign(x,u.$set);if(u.$unset)delete x.order;return {matchedCount:1,modifiedCount:1};
  }};
  const Order={create:async([doc])=>{const row={...doc,_id:'order-'+(++sequence),set:function(p){Object.assign(this,p);},async save(){}};orders.set(row._id,row);return [row];},
    findById:id=>({session:async()=>orders.get(id)})};
  const Lock={
    insertMany:async(values)=>{for(const x of values){if(claims.has(x._id))throw Object.assign(Error('duplicate'),{code:11000});claims.set(x._id,{...x});}},
    countDocuments:({order,_id})=>({session:async()=>_id.$in.filter(id=>claims.get(id)?.order===order).length}),
    updateMany:async({order,_id},change)=>{for(const id of _id.$in)if(claims.get(id)?.order===order)Object.assign(claims.get(id),change.$set);},
    deleteMany:async({order,_id})=>{for(const id of _id.$in)if(claims.get(id)?.order===order)claims.delete(id);},
  };
  const io={transaction,Stock,Order,Lock};
  const quote=await quotePilot(basket(a,b),'fixture',deps);
  const orderDetails={checkoutQuote:quote,status:'pending',checkoutSessionId:'cs_test_catalog'};
  const attempts=await Promise.allSettled([startPilotOrder(orderDetails,io),startPilotOrder(orderDetails,io)]);
  const winner=attempts.find(x=>x.status==='fulfilled').value;
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);assert.equal(orders.size,1);
  assert.deepEqual([rows.get(a).state,rows.get(b).state],['held','held']);
  await assert.rejects(updatePilotStock(Stock,'sold',a),{status:409});
  const base={id:'cs_test_catalog',mode:'payment',currency:'thb',amount_total:350000,metadata:pickupPaymentConfig(quote,winner._id,'https://example.invalid').metadata};
  await assert.rejects(reconcilePilot({...base,amount_total:999,status:'complete',payment_status:'paid',payment_intent:'pi_test'},winner,io),{status:409});
  await reconcilePilot({...base,status:'expired',payment_status:'unpaid'},winner,io);
  assert.deepEqual([rows.get(a).state,rows.get(b).state],['available','available']);assert.equal(claims.size,0);
  await updatePilotStock(Stock,'withdrawn',b);await updatePilotStock(Stock,'available',b);
  assert.equal(rows.get(b).catalogOpen,false);
  await assert.rejects(startPilotOrder(orderDetails,io),{status:409});assert.equal(rows.get(a).state,'available');
  rows.get(b).catalogOpen=true;
  const yes=await startPilotOrder(orderDetails,io);
  const paid={...base,metadata:pickupPaymentConfig(quote,yes._id,'https://example.invalid').metadata,status:'complete',payment_status:'paid',payment_intent:'pi_test'};
  assert.equal((await reconcilePilot(paid,yes,io)).success,true);
  assert.equal((await reconcilePilot(paid,yes,io)).success,true);
  assert.deepEqual([rows.get(a).state,rows.get(b).state],['sold','sold']);
});
