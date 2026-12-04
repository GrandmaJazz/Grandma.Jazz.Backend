const { makeUsdFxSnapshot } = require('./checkoutFx');

function createFrankfurterRates({ fetchImpl = fetch, now = () => new Date(), cacheMs = 15 * 60 * 1000 } = {}) {
  let cached, pending;
  return async function getRates() {
    if (cached && +now() < cached.until) {
      makeUsdFxSnapshot(cached.raw, now());
      return cached.raw;
    }
    if (pending) return pending;
    pending = Promise.resolve().then(async () => {
      try {
        const url = 'https://api.frankfurter.dev/v2/rates?base=USD&quotes=GBP,THB';
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(5000), headers: { Accept:'application/json' }, redirect:'error' });
        if (!response.ok) throw Error('Rate service unavailable');
        const rows = await response.json();
        if (!Array.isArray(rows) || rows.length !== 2 || new Set(rows.map(row=>row.quote)).size !== 2 ||
            rows.some(row=>row.base !== 'USD' || !['GBP','THB'].includes(row.quote))) throw Error('Unexpected rate data');
        const published = Object.freeze(Object.fromEntries(rows.map(row=>[row.quote,row.date])));
        const rates = Object.freeze(Object.fromEntries(rows.map(row=>[row.quote,row.rate])));
        const timestamp = Math.min(...Object.values(published).map(date=>Date.parse(date+'T00:00:00Z'))) / 1000;
        const raw = Object.freeze({ source:'frankfurter', base:'USD', timestamp, published, rates });
        makeUsdFxSnapshot(raw, now());
        cached = { raw, until:+now()+cacheMs };
        return raw;
      } catch {
        throw Object.assign(new Error('Current reference rates are unavailable. Please try again.'), { status:503 });
      }
    }).finally(()=>{ pending=undefined; });
    return pending;
  };
}

module.exports = { createFrankfurterRates };
