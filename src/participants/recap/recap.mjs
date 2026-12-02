// Recap text, Telegram delivery and the "what is due" rule. Ledger reads happen before the first await,
// while the BrudOS call chain that resolved the handle is certainly alive.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { addDays, dateValue, localDate, localTime, monthRange, monthValue, shiftMonth } from '../../shared/money.mjs';

const fail = (message, code = 'RECAP_INVALID') => Object.assign(new Error(message), { code });
const RETRY_AFTER_MS = 5 * 60_000;

const DEFAULTS = () => ({
  token: null, botName: null, linkCode: null, chatId: null, chatName: null,
  daily: { enabled: true, time: '21:00' }, monthly: { enabled: true, time: '09:00' },
  lastDaily: null, lastMonthly: null, lastError: null,
});

/** The newest day whose daily recap should already have gone out. */
export const dueDay = (now, time) => (localTime(now) >= time ? localDate(now) : addDays(localDate(now), -1));

/** The newest month whose recap (sent on the 1st of the next month) should already have gone out. */
export function dueMonth(now, time) {
  const today = localDate(now);
  const passed = today.slice(8) !== '01' || localTime(now) >= time;
  return shiftMonth(today.slice(0, 7), passed ? -1 : -2);
}

// ---------------------------------------------------------------- text

const money = (amount, currency) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).format(amount);
const signed = (amount, currency) => `${amount > 0 ? '+' : ''}${money(amount, currency)}`;
const niceDay = (date) => new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  .format(new Date(`${date}T00:00:00Z`));
const niceMonth = (month) => new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  .format(new Date(`${month}-01T00:00:00Z`));

const totals = (s) => [`💚 In: ${money(s.income, s.currency)}`, `🔴 Out: ${money(s.expense, s.currency)}`, `⚖️ Net: ${signed(s.net, s.currency)}`];

const budgetLines = (budgets) => budgets.map((b) =>
  `${b.percent >= 100 ? '🚨' : b.percent >= 80 ? '⚠️' : '✅'} ${b.category} (${b.period}): ${money(b.spent, b.currency)} of ${money(b.amount, b.currency)} (${b.percent}%)`);

function balanceLines(ledger) {
  const overview = ledger.overview({});
  const wallets = overview.wallets.filter((w) => !w.archived || w.balance !== 0);
  return [`🏦 Balance now: ${money(overview.total, overview.currency)}`, ...wallets.map((w) => `  ${w.icon} ${w.name}: ${money(w.balance, w.currency)}`)];
}

const missingNote = (currencies) => (currencies.length ? [`ℹ️ Totals leave out ${currencies.join(', ')}: add an exchange rate in Settings.`] : []);

const section = (title, lines) => (lines.length ? ['', title, ...lines] : []);

function dailyText(ledger, date) {
  const day = ledger.summary({ from: date, to: date });
  const month = ledger.summary({ from: monthRange(date.slice(0, 7)).from, to: date });
  const { items, count } = ledger.transactions({ from: date, to: date, limit: 20 });
  const entries = items.map((t) => {
    const label = t.type === 'transfer' ? `${t.wallet} → ${t.toWallet}` : t.category ?? 'Uncategorized';
    const detail = [t.project, t.note].filter(Boolean).join(' · ');
    const mark = t.type === 'income' ? '➕' : t.type === 'expense' ? '➖' : '🔁';
    return `${mark} ${money(t.amount, t.currency)} ${label}${detail ? ` · ${detail}` : ''}`;
  });
  if (count > items.length) entries.push(`…and ${count - items.length} more`);
  return [
    `📒 Daily recap · ${niceDay(date)}`, '',
    ...(count ? totals(day) : ['No entries today.']),
    ...section('Entries', entries),
    ...section(`${niceMonth(date.slice(0, 7))} so far`, totals(month)),
    ...section('Budgets', budgetLines(ledger.budgets({ date }))),
    '', ...balanceLines(ledger), ...missingNote(month.missingRates),
  ].join('\n');
}

function change(now, before) {
  if (before === 0) return now === 0 ? 'no change' : 'new';
  const percent = Math.round(((now - before) / before) * 100);
  return `${percent > 0 ? '+' : ''}${percent}%`;
}

function monthlyText(ledger, month) {
  const range = monthRange(month);
  const current = ledger.summary(range);
  const previous = ledger.summary(monthRange(shiftMonth(month, -1)));
  const top = (type) => current.categories.filter((c) => c.type === type).slice(0, 5)
    .map((c) => `${c.icon} ${c.name}: ${money(c.amount, current.currency)}`);
  return [
    `📊 Monthly recap · ${niceMonth(month)}`, '',
    ...totals(current),
    `Compared with ${niceMonth(shiftMonth(month, -1))}: in ${change(current.income, previous.income)}, out ${change(current.expense, previous.expense)}`,
    ...section('Top spending', top('expense')),
    ...section('Income', top('income')),
    ...section('Projects', current.projects.slice(0, 10).map((p) =>
      `💼 ${p.project}: in ${money(p.income, current.currency)}, out ${money(p.expense, current.currency)}, net ${signed(p.net, current.currency)}`)),
    ...section('Budgets', budgetLines(ledger.budgets({ date: range.to }).filter((b) => b.period === 'monthly'))),
    '', ...balanceLines(ledger), ...missingNote(current.missingRates),
  ].join('\n');
}

// ---------------------------------------------------------------- instance

export function createRecap(file, apiBase = 'https://api.telegram.org') {
  let memory = DEFAULTS();
  let busy = false;
  let retryAt = 0;

  function load() {
    if (file === ':memory:') return structuredClone(memory);
    try {
      return { ...DEFAULTS(), ...JSON.parse(readFileSync(file, 'utf8')) };
    } catch (error) {
      if (error.code === 'ENOENT') return DEFAULTS();
      throw error;
    }
  }

  function update(change) {
    const state = { ...load(), ...change };
    if (file === ':memory:') memory = state;
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
    return state;
  }

  async function telegram(token, method, body = {}) {
    let reply;
    try {
      const response = await fetch(`${apiBase}/bot${token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      reply = await response.json();
    } catch (error) {
      // The request URL holds the token, so only the error's kind is passed on.
      throw fail(`could not reach Telegram (${error.name})`, 'RECAP_TELEGRAM');
    }
    if (!reply.ok) throw fail(`Telegram refused: ${reply.description ?? 'unknown error'}`, 'RECAP_TELEGRAM');
    return reply.result;
  }

  function connected() {
    const state = load();
    if (!state.token || !state.chatId) throw fail('Telegram is not connected yet. Connect it in Settings.', 'RECAP_NOT_CONNECTED');
    return state;
  }

  const deliver = (state, text) => telegram(state.token, 'sendMessage', { chat_id: state.chatId, text: text.slice(0, 4096) });

  /** What callers may see. The token never leaves this participant, and the pairing link is for the owner only. */
  function status({ pairing = false } = {}) {
    const { token, linkCode, botName, chatId, chatName, daily, monthly, lastDaily, lastMonthly, lastError } = load();
    return {
      hasToken: token !== null, botName, connected: token !== null && chatId !== null, chatName,
      link: pairing && linkCode && botName ? `https://t.me/${botName}?start=${linkCode}` : null,
      daily, monthly, lastDaily, lastMonthly, lastError,
    };
  }

  function compose(ledger, input = {}) {
    if (input.kind === 'monthly') {
      return monthlyText(ledger, input.date ? monthValue(String(input.date).slice(0, 7)) : shiftMonth(localDate().slice(0, 7), -1));
    }
    if (input.kind !== 'daily') throw fail('kind must be "daily" or "monthly"');
    return dailyText(ledger, input.date ? dateValue(input.date) : localDate());
  }

  /** Marks everything already due as sent, so enabling a recap never sends an old one. */
  const markers = (daily, monthly, now = new Date()) => ({ lastDaily: dueDay(now, daily.time), lastMonthly: dueMonth(now, monthly.time) });

  return {
    status,
    compose,

    async send(ledger, input = {}) {
      const state = connected();
      const text = compose(ledger, input);
      await deliver(state, text);
      return { sent: true, text };
    },

    /** Called every minute by the host. Sends what is due; a missed recap goes out once the app runs again. */
    async tick(ledger, input = {}) {
      const now = input.now ? new Date(input.now) : new Date();
      const state = load();
      if (busy || !state.token || !state.chatId || now.getTime() < retryAt) return { sent: [] };
      const due = [];
      const day = dueDay(now, state.daily.time);
      if (state.daily.enabled && !(state.lastDaily >= day)) due.push({ kind: 'daily', marker: 'lastDaily', date: day });
      const month = dueMonth(now, state.monthly.time);
      if (state.monthly.enabled && !(state.lastMonthly >= month)) due.push({ kind: 'monthly', marker: 'lastMonthly', date: month });
      if (due.length === 0) return { sent: [] };

      busy = true;
      const sent = [];
      try {
        const messages = due.map((item) => ({ ...item, text: compose(ledger, item) }));
        for (const message of messages) {
          await deliver(state, message.text);
          update({ [message.marker]: message.date, lastError: null });
          sent.push({ kind: message.kind, date: message.date });
        }
      } catch (error) {
        retryAt = now.getTime() + RETRY_AFTER_MS;
        update({ lastError: `${now.toISOString()} ${error.message}` });
        throw error;
      } finally {
        busy = false;
      }
      return { sent };
    },

    async setToken(input = {}) {
      const token = String(input.token ?? '').trim();
      if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) throw fail('that does not look like a bot token from @BotFather');
      const bot = await telegram(token, 'getMe');
      update({ token, botName: bot.username, linkCode: randomBytes(9).toString('base64url'), chatId: null, chatName: null, lastError: null });
      return status({ pairing: true });
    },

    /** Links the chat that sent `/start <code>`, so a stranger who finds the bot cannot receive your recaps. */
    async verify() {
      const { token, linkCode, daily, monthly } = load();
      if (!token || !linkCode) throw fail('add the bot token first');
      const updates = await telegram(token, 'getUpdates', { offset: -100, timeout: 0 });
      const match = updates.find((item) => item.message?.text?.trim() === `/start ${linkCode}` && item.message.chat.type === 'private');
      if (!match) throw fail('no message yet: open the link, press Start in Telegram, then try again', 'RECAP_NOT_CONNECTED');
      const { chat } = match.message;
      const state = update({
        chatId: chat.id, chatName: [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id),
        linkCode: null, ...markers(daily, monthly),
      });
      await deliver(state, '✅ Connected. Your daily and monthly finance recaps will arrive here.');
      return status();
    },

    schedule(input = {}) {
      const state = load();
      const next = {};
      for (const kind of ['daily', 'monthly']) {
        const change = input[kind] ?? {};
        const time = change.time ?? state[kind].time;
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw fail(`${kind} time must be HH:MM (24 hour)`);
        next[kind] = { enabled: change.enabled === undefined ? state[kind].enabled : change.enabled === true, time };
      }
      const fresh = markers(next.daily, next.monthly);
      const changed = (kind) => next[kind].time !== state[kind].time || (next[kind].enabled && !state[kind].enabled);
      update({ ...next, ...(changed('daily') ? { lastDaily: fresh.lastDaily } : {}), ...(changed('monthly') ? { lastMonthly: fresh.lastMonthly } : {}) });
      retryAt = 0;
      return status();
    },

    disconnect() {
      update({ token: null, botName: null, linkCode: null, chatId: null, chatName: null, lastError: null });
      return status();
    },
  };
}
