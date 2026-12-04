const { makeUsdFxSnapshot, rateChoices } = require('./checkoutFx');

// The key is supplied at runtime, never passed to the buyer or logged.
// A short cache avoids making every cart view a provider request.
function createOpenExchangeRates({ appId, fetchImpl = fetch, now = () => new Date(), cacheMs = 5 * 60 * 1000 } = {}) {
  let cached, pending;
  function getRates() {
    if (cached && now().getTime() < cached.until) return Promise.resolve(cached.raw);
    if (pending) return pending;
    pending = (async () => {
      try {
        if (typeof appId !== 'string' || !/^[a-z0-9_-]{16,100}$/i.test(appId)) throw new Error('FX provider not configured');
        const endpoint = new URL('https://openexchangerates.org/api/latest.json');
        endpoint.search = new URLSearchParams({ app_id: appId, symbols: ['USD', ...rateChoices].join(',') }).toString();
        const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(3500), headers: { Accept: 'application/json' }, redirect: 'error' });
        if (!response.ok) throw new Error('FX provider returned an error');
        const raw = await response.json();
        makeUsdFxSnapshot(raw, now());
        const safe = Object.freeze({ base: raw.base, timestamp: raw.timestamp, rates: Object.freeze({ USD: 1, ...Object.fromEntries(rateChoices.map(code => [code, raw.rates[code]])) }) });
        cached = { raw: safe, until: now().getTime() + cacheMs };
        return safe;
      } catch {
        throw Object.assign(new Error('Current exchange rates are unavailable. Please try again.'), { status: 503 });
      } finally {
        // The microtask avoids retaining a rejected promise if configuration
        // validation throws synchronously before the first await.
        queueMicrotask(() => { pending = undefined; });
      }
    })();
    return pending;
  }
  return getRates;
}
module.exports = { createOpenExchangeRates };
