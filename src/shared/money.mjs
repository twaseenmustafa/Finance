// Money and date helpers. Amounts are integers in the currency's minor unit; floats never get stored.

export class FinanceError extends Error {
  constructor(message, code = 'FINANCE_INVALID') {
    super(message);
    this.code = code;
  }
}

export const invalid = (message) => new FinanceError(message);

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

export function currencyCode(value) {
  const code = String(value ?? '').trim().toUpperCase();
  if (!CURRENCIES.has(code)) throw invalid(`unknown currency "${value}" (use a code such as BDT or USD)`);
  return code;
}

export const decimals = (currency) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;

/** "1,250.5" or 1250.5 -> 125050 for a two-decimal currency. Refuses extra decimals instead of rounding. */
export function toMinor(value, currency, field = 'amount') {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim().replaceAll(',', '');
  const match = /^(-?)(\d{1,13})(?:\.(\d+))?$/.exec(text);
  if (!match) throw invalid(`${field} must be a number, got "${value ?? ''}"`);
  const places = decimals(currency);
  const fraction = match[3] ?? '';
  if (fraction.length > places) throw invalid(`${field}: ${currency} allows ${places} decimal places`);
  const minor = Number(match[2] + fraction.padEnd(places, '0'));
  if (!Number.isSafeInteger(minor)) throw invalid(`${field} is too large`);
  return match[1] && minor !== 0 ? -minor : minor;
}

export function positiveMinor(value, currency, field = 'amount') {
  const minor = toMinor(value, currency, field);
  if (minor <= 0) throw invalid(`${field} must be greater than 0`);
  return minor;
}

export const fromMinor = (minor, currency) => minor / 10 ** decimals(currency);

const pad = (n) => String(n).padStart(2, '0');

/** The machine's local calendar day, YYYY-MM-DD. */
export const localDate = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
export const localTime = (now = new Date()) => `${pad(now.getHours())}:${pad(now.getMinutes())}`;

const iso = (utcMillis) => new Date(utcMillis).toISOString().slice(0, 10);
const parts = (date) => date.split('-').map(Number);

export function dateValue(value, field = 'date') {
  const text = String(value ?? '');
  const [y, m, d] = parts(text);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || y < 1970 || iso(Date.UTC(y, m - 1, d)) !== text) {
    throw invalid(`${field} must be a real date as YYYY-MM-DD, got "${value}"`);
  }
  return text;
}

export function monthValue(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw invalid(`month must be YYYY-MM, got "${value}"`);
  return text;
}

export function addDays(date, days) {
  const [y, m, d] = parts(date);
  return iso(Date.UTC(y, m - 1, d + days));
}

/** Moves by whole months, keeping `anchorDay` where the month is long enough (31 Jan -> 28 Feb -> 31 Mar). */
export function addMonths(date, months, anchorDay = parts(date)[2]) {
  const [y, m] = parts(date);
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return iso(Date.UTC(y, m - 1 + months, Math.min(anchorDay, lastDay)));
}

export const shiftMonth = (month, by) => addMonths(`${month}-01`, by).slice(0, 7);
export const monthRange = (month) => ({ from: `${month}-01`, to: addDays(`${shiftMonth(month, 1)}-01`, -1) });

export function periodRange(period, date) {
  if (period === 'monthly') return monthRange(date.slice(0, 7));
  if (period === 'yearly') return { from: `${date.slice(0, 4)}-01-01`, to: `${date.slice(0, 4)}-12-31` };
  const [y, m, d] = parts(date);
  // shortcut: weeks start on Monday, make it a setting if someone needs another day
  const from = addDays(date, -((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7));
  return { from, to: addDays(from, 6) };
}
