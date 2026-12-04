// Payment is only accepted from an authenticated Stripe retrieval. If the
// provider is slow, shoppers see the existing safe held/unavailable state.
function createGarmentRefresh({ findHeld, findOrder, retrieve, reconcile, warn=() => {}, now=Date.now, minInterval=45000 }) {
  let checkedAt=-Infinity, current;
  return function refresh() {
    if (current) return current;
    if (now()-checkedAt<minInterval) return Promise.resolve();
    checkedAt=now();
    current=Promise.resolve().then(async()=>{
      const stock=await findHeld();
      if(!stock?.order) return;
      const order=await findOrder(stock.order);
      if(!order?.checkoutSessionId) return;
      const session=await retrieve(order.checkoutSessionId);
      if(session?.status==='expired'||(session?.status==='complete'&&session.payment_status==='paid')) await reconcile(session);
    }).catch(error=>warn(error?.type||error?.name||'Error')).finally(()=>{current=undefined;});
    return current;
  };
}
module.exports={createGarmentRefresh};
