// This module consumes a trusted server-side snapshot. Client exchange rates
// or suggested totals are not accepted. All three currencies have two decimals.
const currencyChoices = ['THB', 'USD', 'GBP'];
const moneyError = (message, status = 503) => Object.assign(new Error(message), { status });

function makeUsdFxSnapshot(raw, now = new Date()) {
  if (!raw || raw.base !== 'USD' || !Number.isSafeInteger(raw.timestamp))
    throw moneyError('Exchange rates are unavailable.');
  const ms = raw.timestamp * 1000;
  const age = now.getTime() - ms;
  const reference = raw.source === 'frankfurter';
  if (reference) {
    const stamps = ['GBP', 'THB'].map(code => {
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
  for (const currency of ['GBP', 'THB']) {
    const value = raw.rates?.[currency];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= .0001 || value > 1000)
      throw moneyError('Exchange rates are unavailable.');
    rates[currency] = Math.round(value * 100000000);
  }
  return { source: reference ? 'Frankfurter published reference rates' : 'USD reference snapshot', asOf: new Date(ms).toISOString(), ...(reference ? { published: { GBP: raw.published.GBP, THB: raw.published.THB } } : {}), rates };
}

function convertMinor(amount, from, to, snapshot) {
  if (!Number.isSafeInteger(amount) || amount < 0 || !currencyChoices.includes(from) || !currencyChoices.includes(to))
    throw moneyError('Cannot calculate this currency amount.');
  if (from === to) return amount;
  const a = snapshot?.rates?.[from], b = snapshot?.rates?.[to];
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0)
    throw moneyError('Exchange rates are unavailable.');
  const result = Number((BigInt(amount) * BigInt(b) + BigInt(a) / 2n) / BigInt(a));
  if (!Number.isSafeInteger(result)) throw moneyError('Cannot calculate this currency amount.');
  return result;
}
module.exports = { currencyChoices, makeUsdFxSnapshot, convertMinor };
