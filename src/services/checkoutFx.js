// This module consumes a trusted server-side snapshot. Client exchange rates
// or suggested totals are not accepted. All checkout currencies have two decimals.
const currencyChoices = Object.freeze(['THB', 'USD', 'GBP', 'AUD', 'HKD', 'AED']);
const rateChoices = Object.freeze(currencyChoices.filter(code => code !== 'USD').concat('RUB'));
const rateBase = ['GBP', 'THB'];
const moneyError = (message, status = 503) => Object.assign(new Error(message), { status });

function makeUsdFxSnapshot(raw, now = new Date(), extras = []) {
  const needed = [...new Set([...rateBase, ...extras.filter(code => code !== 'USD')])];
  if (needed.some(code => !rateChoices.includes(code))) throw moneyError('Unsupported exchange rate.');
  if (!raw || raw.base !== 'USD' || !Number.isSafeInteger(raw.timestamp))
    throw moneyError('Exchange rates are unavailable.');
  const reference = raw.source === 'frankfurter';
  const ms = reference && extras.length ? Math.min(...needed.map(code => Date.parse(raw.published?.[code] + 'T00:00:00Z'))) : raw.timestamp * 1000;
  const age = now.getTime() - ms;
  if (reference) {
    const stamps = needed.map(code => {
      const value = raw.published?.[code];
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
      const date = new Date(value + 'T00:00:00Z');
      return Number.isFinite(+date) && date.toISOString().slice(0,10) === value ? +date : NaN;
    });
    if (stamps.some(value => !Number.isFinite(value) || value > now.getTime()) || Math.min(...stamps) !== ms)
      throw moneyError('Exchange rate publication dates are unavailable.');
  }
  if (!Number.isFinite(age) || age < -60000 || age > (reference ? 5 * 24 : 2) * 60 * 60 * 1000)
    throw moneyError('Exchange rates need refreshing. Please try again.');
  const rates = { USD: 100000000 };
  for (const currency of needed) {
    const value = raw.rates?.[currency];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= .0001 || value > 1000)
      throw moneyError('Exchange rates are unavailable.');
    rates[currency] = Math.round(value * 100000000);
  }
  return { source: reference ? 'Frankfurter published reference rates' : 'USD reference snapshot', asOf: new Date(ms).toISOString(), ...(reference ? { published: Object.fromEntries(needed.map(code => [code, raw.published[code]])) } : {}), rates };
}

function convertMinor(amount, from, to, snapshot) {
  if (!Number.isSafeInteger(amount) || amount < 0 || !currencyChoices.includes(from) || (!rateChoices.includes(to) && to !== 'USD'))
    throw moneyError('Cannot calculate this currency amount.');
  if (from === to) return amount;
  const a = snapshot?.rates?.[from], b = snapshot?.rates?.[to];
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0)
    throw moneyError('Exchange rates are unavailable.');
  const result = Number((BigInt(amount) * BigInt(b) + BigInt(a) / 2n) / BigInt(a));
  if (!Number.isSafeInteger(result)) throw moneyError('Cannot calculate this currency amount.');
  return result;
}
module.exports = { currencyChoices, rateChoices, makeUsdFxSnapshot, convertMinor };
