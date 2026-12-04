const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createGarmentRefresh}=require('../src/services/garmentReconciliationRefresh');
test('pending one-off stock refresh is throttled and reconciles only actual terminal Stripe sessions',async()=>{
 let calls=0,done=0,at=100;
 const refresh=createGarmentRefresh({now:()=>at,findHeld:async()=>({order:'order'}),
  findOrder:async()=>({checkoutSessionId:'cs_test_example'}),retrieve:async()=>{
   calls++;return calls===1?{status:'open'}:{status:'expired',payment_status:'unpaid'};
  },reconcile:async()=>{done++;}});
 await Promise.all([refresh(),refresh()]);
 assert.deepEqual([calls,done],[1,0]);
 await refresh();assert.equal(calls,1);
 at+=45001;await refresh();
 assert.deepEqual([calls,done],[2,1]);
});
