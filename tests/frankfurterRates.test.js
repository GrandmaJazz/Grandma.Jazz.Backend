const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createFrankfurterRates}=require('../src/services/frankfurterRates');
const {makeUsdFxSnapshot,convertMinor}=require('../src/services/checkoutFx');
const date=new Date('2026-12-04T08:00:00Z');
const rows=[{date:'2026-12-04',base:'USD',quote:'GBP',rate:.8},{date:'2026-12-03',base:'USD',quote:'THB',rate:32}];
test('public reference feed preserves dates, caches, and converts accurately',async()=>{
 let requests=0; const get=createFrankfurterRates({now:()=>date,fetchImpl:async url=>{
  requests++; assert.equal(new URL(url).hostname,'api.frankfurter.dev'); return {ok:true,json:async()=>rows};
 }});
 const [a,b]=await Promise.all([get(),get()]);
 assert.equal(a,b); assert.equal(requests,1);
 const fx=makeUsdFxSnapshot(a,date);
 assert.equal(fx.asOf,'2026-12-03T00:00:00.000Z');
 assert.equal(fx.published.GBP,'2026-12-04');
 assert.equal(convertMinor(105000,'THB','GBP',fx),2625);
});
test('reference feed rejects duplicate, stale and future data',async()=>{
 for(const fixture of [[rows[0],rows[0]],rows.map(x=>({...x,date:'2026-11-20'})),rows.map(x=>({...x,date:'2026-12-05'})),rows.map(x=>({...x,date:'2026-11-31'}))]){
  const get=createFrankfurterRates({now:()=>date,fetchImpl:async()=>({ok:true,json:async()=>fixture})});
  await assert.rejects(get(),{status:503});
 }
});
