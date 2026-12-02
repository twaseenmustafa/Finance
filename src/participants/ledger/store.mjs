// The ledger: SQLite storage and the rules for wallets, categories, transactions, budgets and recurring entries.
// Every method is synchronous (BrudOS handles die with their call chain) and returns plain JSON.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  FinanceError, addDays, addMonths, currencyCode, dateValue, decimals, fromMinor, invalid, localDate,
  monthRange, monthValue, periodRange, positiveMinor, shiftMonth, toMinor,
} from '../../shared/money.mjs';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, currency TEXT NOT NULL,
  opening INTEGER NOT NULL DEFAULT 0, icon TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE,
  type TEXT NOT NULL CHECK (type IN ('income','expense')), icon TEXT NOT NULL, color TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0, UNIQUE (name, type));
CREATE TABLE IF NOT EXISTS recurring (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL CHECK (type IN ('income','expense')),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id), category_id INTEGER REFERENCES categories(id),
  amount INTEGER NOT NULL CHECK (amount > 0), note TEXT NOT NULL, project TEXT NOT NULL, frequency TEXT NOT NULL,
  next_date TEXT NOT NULL, anchor_day INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL CHECK (type IN ('income','expense','transfer')),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id), to_wallet_id INTEGER REFERENCES wallets(id),
  category_id INTEGER REFERENCES categories(id), amount INTEGER NOT NULL CHECK (amount > 0), to_amount INTEGER,
  date TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', recurring_id INTEGER);
CREATE INDEX IF NOT EXISTS transactions_date ON transactions (date);
CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER REFERENCES categories(id), period TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0), currency TEXT NOT NULL);
`;

const DEFAULT_CATEGORIES = {
  expense: [['Food', '🍔', '#f97316'], ['Groceries', '🛒', '#84cc16'], ['Transport', '🚌', '#0ea5e9'], ['Home', '🏠', '#8b5cf6'],
    ['Bills', '💡', '#eab308'], ['Shopping', '🛍️', '#ec4899'], ['Health', '💊', '#ef4444'], ['Entertainment', '🎬', '#6366f1'],
    ['Education', '📚', '#14b8a6'], ['Software', '💻', '#64748b'], ['Other', '📦', '#a8a29e']],
  income: [['Project', '💼', '#10b981'], ['Salary', '💰', '#22c55e'], ['Gift', '🎁', '#f43f5e'], ['Other income', '💵', '#0d9488']],
};

const TYPES = ['income', 'expense', 'transfer'];
const PERIODS = ['weekly', 'monthly', 'yearly'];
const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];

const given = (value) => value !== undefined && value !== null && value !== '';

function text(value, field, max = 200) {
  if (!given(value)) return '';
  if (typeof value !== 'string') throw invalid(`${field} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${field} is longer than ${max} characters`);
  return trimmed;
}

function requiredText(value, field, max) {
  const result = text(value, field, max);
  if (result === '') throw invalid(`${field} is required`);
  return result;
}

function oneOf(value, list, field) {
  if (!list.includes(value)) throw invalid(`${field} must be one of: ${list.join(', ')}`);
  return value;
}

function idValue(value, field = 'id') {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw invalid(`${field} must be a positive whole number`);
  return id;
}

const flag = (value) => (value === true || value === 1 || value === 'true' ? 1 : 0);

export function openLedger(path, defaultCurrency = 'BDT') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);

  // Rows are copied because only plain objects may cross a participant boundary.
  const all = (sql, ...params) => db.prepare(sql).all(...params).map((row) => ({ ...row }));
  const get = (sql, ...params) => {
    const row = db.prepare(sql).get(...params);
    return row === undefined ? null : { ...row };
  };
  const run = (sql, ...params) => db.prepare(sql).run(...params);

  function atomic(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const setSetting = (key, value) =>
    run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);

  if (get("SELECT value FROM settings WHERE key = 'currency'") === null) {
    atomic(() => {
      const currency = currencyCode(defaultCurrency);
      setSetting('currency', currency);
      setSetting('rates', '{}');
      run('INSERT INTO wallets (name, currency, icon) VALUES (?, ?, ?)', 'Cash', currency, '👛');
      for (const [type, list] of Object.entries(DEFAULT_CATEGORIES)) {
        for (const [name, icon, color] of list) {
          run('INSERT INTO categories (name, type, icon, color) VALUES (?, ?, ?, ?)', name, type, icon, color);
        }
      }
    });
  }

  const settings = () => ({
    currency: get("SELECT value FROM settings WHERE key = 'currency'").value,
    rates: JSON.parse(get("SELECT value FROM settings WHERE key = 'rates'").value),
  });

  /** A converter into the main currency. It records currencies that have no rate instead of guessing one. */
  function converter() {
    const { currency: main, rates } = settings();
    const missing = new Set();
    const convert = (minor, currency) => {
      if (currency === main) return minor;
      if (!Object.hasOwn(rates, currency)) {
        missing.add(currency);
        return null;
      }
      return Math.round(fromMinor(minor, currency) * rates[currency] * 10 ** decimals(main));
    };
    return { main, rates, missing, convert, out: (minor) => fromMinor(minor, main) };
  }

  function lookup(table, id, name, label, type) {
    let row = null;
    if (given(id)) row = get(`SELECT * FROM ${table} WHERE id = ?`, idValue(id, `${label} id`));
    else if (type) row = get(`SELECT * FROM ${table} WHERE name = ? AND type = ?`, String(name), type);
    else row = get(`SELECT * FROM ${table} WHERE name = ?`, String(name));
    if (row === null) {
      const names = all(`SELECT name FROM ${table} WHERE archived = 0 ${type ? 'AND type = ?' : ''}`, ...(type ? [type] : []));
      throw invalid(`unknown ${label} "${given(id) ? id : name}". Available: ${names.map((item) => item.name).join(', ')}`);
    }
    return row;
  }

  function walletFor(id, name) {
    if (given(id) || given(name)) return lookup('wallets', id, name, 'wallet');
    const active = all('SELECT * FROM wallets WHERE archived = 0');
    if (active.length !== 1) throw invalid(`wallet is required. Available: ${active.map((item) => item.name).join(', ')}`);
    return active[0];
  }

  function categoryFor(input, type) {
    if (!given(input.categoryId) && !given(input.category)) return null;
    const category = lookup('categories', input.categoryId, input.category, 'category', given(input.categoryId) ? undefined : type);
    if (category.type !== type) throw invalid(`category "${category.name}" is for ${category.type}, not ${type}`);
    return category;
  }

  // ---------------------------------------------------------------- recurring entries

  const step = (date, frequency, anchorDay) => {
    if (frequency === 'daily') return addDays(date, 1);
    if (frequency === 'weekly') return addDays(date, 7);
    return addMonths(date, frequency === 'monthly' ? 1 : 12, anchorDay);
  };

  /** Writes every recurring entry that has come due. Safe to call before any read. */
  function applyDue() {
    const today = localDate();
    if (get('SELECT 1 AS due FROM recurring WHERE active = 1 AND next_date <= ? LIMIT 1', today) === null) return;
    atomic(() => {
      for (const rule of all('SELECT * FROM recurring WHERE active = 1 AND next_date <= ?', today)) {
        let date = rule.next_date;
        // shortcut: at most 1000 back-entries per rule per call; the next call continues
        for (let count = 0; date <= today && count < 1000; count += 1) {
          run(`INSERT INTO transactions (type, wallet_id, category_id, amount, date, note, project, recurring_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          rule.type, rule.wallet_id, rule.category_id, rule.amount, date, rule.note, rule.project, rule.id);
          date = step(date, rule.frequency, rule.anchor_day);
        }
        run('UPDATE recurring SET next_date = ? WHERE id = ?', date, rule.id);
      }
    });
  }

  // ---------------------------------------------------------------- reading

  const TX_SELECT = `SELECT t.*, w.name AS wallet, w.currency AS currency, tw.name AS toWallet, tw.currency AS toCurrency,
      c.name AS category, c.icon AS icon, c.color AS color
    FROM transactions t JOIN wallets w ON w.id = t.wallet_id
    LEFT JOIN wallets tw ON tw.id = t.to_wallet_id LEFT JOIN categories c ON c.id = t.category_id`;

  function query(filter = {}) {
    const where = [];
    const params = [];
    const add = (clause, ...values) => {
      where.push(clause);
      params.push(...values);
    };
    if (given(filter.id)) add('t.id = ?', idValue(filter.id));
    if (given(filter.from)) add('t.date >= ?', dateValue(filter.from, 'from'));
    if (given(filter.to)) add('t.date <= ?', dateValue(filter.to, 'to'));
    if (given(filter.type)) add('t.type = ?', oneOf(filter.type, TYPES, 'type'));
    if (given(filter.walletId) || given(filter.wallet)) {
      const { id } = lookup('wallets', filter.walletId, filter.wallet, 'wallet');
      add('(t.wallet_id = ? OR t.to_wallet_id = ?)', id, id);
    }
    if (given(filter.categoryId)) add('t.category_id = ?', idValue(filter.categoryId, 'categoryId'));
    if (given(filter.category)) add('c.name = ?', String(filter.category));
    if (given(filter.project)) add('t.project = ? COLLATE NOCASE', text(filter.project, 'project'));
    if (given(filter.search)) {
      const like = `%${text(filter.search, 'search').replace(/[\\%_]/g, '\\$&')}%`;
      add(`(t.note LIKE ? ESCAPE '\\' OR t.project LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR w.name LIKE ? ESCAPE '\\')`,
        like, like, like, like);
    }
    return all(`${TX_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.date DESC, t.id DESC`, ...params);
  }

  const view = (row) => ({
    id: row.id,
    type: row.type,
    date: row.date,
    amount: fromMinor(row.amount, row.currency),
    currency: row.currency,
    walletId: row.wallet_id,
    wallet: row.wallet,
    toWalletId: row.to_wallet_id,
    toWallet: row.toWallet,
    toAmount: row.to_amount === null ? null : fromMinor(row.to_amount, row.toCurrency),
    toCurrency: row.toCurrency,
    categoryId: row.category_id,
    category: row.category,
    icon: row.icon,
    color: row.color,
    note: row.note,
    project: row.project,
    recurringId: row.recurring_id,
  });

  function summarize(range) {
    const money = converter();
    let income = 0;
    let expense = 0;
    const categories = new Map();
    const projects = new Map();
    const days = new Map();
    for (const row of query(range)) {
      if (row.type === 'transfer') continue;
      const value = money.convert(row.amount, row.currency);
      if (value === null) continue;
      if (row.type === 'income') income += value;
      else expense += value;

      const key = `${row.type}:${row.category_id ?? 0}`;
      const category = categories.get(key) ?? {
        categoryId: row.category_id, name: row.category ?? 'Uncategorized', icon: row.icon ?? '•', color: row.color ?? '#a8a29e',
        type: row.type, amount: 0, count: 0,
      };
      category.amount += value;
      category.count += 1;
      categories.set(key, category);

      if (row.project !== '') {
        const projectKey = row.project.toLowerCase();
        const project = projects.get(projectKey) ?? { project: row.project, income: 0, expense: 0, count: 0, lastDate: row.date };
        project[row.type] += value;
        project.count += 1;
        projects.set(projectKey, project);
      }

      const day = days.get(row.date) ?? { date: row.date, income: 0, expense: 0 };
      day[row.type] += value;
      days.set(row.date, day);
    }
    return {
      currency: money.main,
      income: money.out(income),
      expense: money.out(expense),
      net: money.out(income - expense),
      categories: [...categories.values()].sort((a, b) => b.amount - a.amount)
        .map((item) => ({ ...item, amount: money.out(item.amount) })),
      projects: [...projects.values()].sort((a, b) => b.lastDate.localeCompare(a.lastDate))
        .map((item) => ({ ...item, income: money.out(item.income), expense: money.out(item.expense), net: money.out(item.income - item.expense) })),
      days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date))
        .map((item) => ({ date: item.date, income: money.out(item.income), expense: money.out(item.expense) })),
      missingRates: [...money.missing],
    };
  }

  /** Wallets with their balance today. Future-dated entries do not count until their day. */
  function walletList() {
    const today = localDate();
    return all(`SELECT w.*,
        w.opening
        + COALESCE((SELECT SUM(CASE type WHEN 'income' THEN amount ELSE -amount END) FROM transactions WHERE wallet_id = w.id AND date <= ?), 0)
        + COALESCE((SELECT SUM(to_amount) FROM transactions WHERE to_wallet_id = w.id AND date <= ?), 0) AS balance
      FROM wallets w ORDER BY w.archived, w.id`, today, today)
      .map((row) => ({
        id: row.id, name: row.name, currency: row.currency, icon: row.icon, archived: row.archived === 1,
        opening: fromMinor(row.opening, row.currency), balance: fromMinor(row.balance, row.currency),
      }));
  }

  function budgetList(date) {
    const day = given(date) ? dateValue(date) : localDate();
    return all(`SELECT b.*, c.name AS category, c.icon AS icon, c.color AS color FROM budgets b
        LEFT JOIN categories c ON c.id = b.category_id ORDER BY b.id`)
      .map((row) => {
        const range = periodRange(row.period, day);
        const money = converter();
        let spentMain = 0;
        for (const tx of query({ ...range, type: 'expense', categoryId: row.category_id })) {
          spentMain += money.convert(tx.amount, tx.currency) ?? 0;
        }
        const rate = row.currency === money.main ? 1 : money.rates[row.currency];
        if (rate === undefined) money.missing.add(row.currency);
        const amount = fromMinor(row.amount, row.currency);
        const places = decimals(row.currency);
        const spent = rate === undefined ? 0 : Number((money.out(spentMain) / rate).toFixed(places));
        return {
          id: row.id, categoryId: row.category_id, category: row.category ?? 'All spending', icon: row.icon ?? '🎯',
          color: row.color ?? '#6366f1', period: row.period, amount, currency: row.currency, spent,
          left: Number((amount - spent).toFixed(places)), percent: Math.round((spent / amount) * 100), ...range,
          missingRates: [...money.missing],
        };
      });
  }

  const recurringList = () => all(`SELECT r.*, w.name AS wallet, w.currency AS currency, c.name AS category, c.icon AS icon
      FROM recurring r JOIN wallets w ON w.id = r.wallet_id LEFT JOIN categories c ON c.id = r.category_id
      ORDER BY r.active DESC, r.next_date`)
    .map((row) => ({
      id: row.id, type: row.type, amount: fromMinor(row.amount, row.currency), currency: row.currency,
      walletId: row.wallet_id, wallet: row.wallet, categoryId: row.category_id, category: row.category, icon: row.icon,
      note: row.note, project: row.project, frequency: row.frequency, nextDate: row.next_date, active: row.active === 1,
    }));

  const categoryList = () => all('SELECT * FROM categories ORDER BY archived, type, id')
    .map((row) => ({ ...row, archived: row.archived === 1 }));

  function overview(input = {}) {
    const today = localDate();
    const month = given(input.month) ? monthValue(input.month) : today.slice(0, 7);
    const range = monthRange(month);
    const money = converter();
    const wallets = walletList();
    let total = 0;
    for (const wallet of wallets) total += money.convert(toMinor(wallet.balance.toFixed(decimals(wallet.currency)), wallet.currency), wallet.currency) ?? 0;
    const current = summarize(range);
    const previous = summarize(monthRange(shiftMonth(month, -1)));
    const trend = [];
    for (let back = 5; back >= 0; back -= 1) {
      const name = shiftMonth(month, -back);
      const { income, expense } = summarize(monthRange(name));
      trend.push({ month: name, income, expense });
    }
    return {
      ...current,
      month,
      today,
      total: money.out(total),
      wallets,
      previous: { income: previous.income, expense: previous.expense },
      trend,
      budgets: budgetList(month === today.slice(0, 7) ? today : range.to),
      recent: query(range).slice(0, 8).map(view),
      upcoming: recurringList().filter((rule) => rule.active).slice(0, 5),
      missingRates: [...new Set([...money.missing, ...current.missingRates])],
    };
  }

  function transactions(filter = {}) {
    const rows = query(filter);
    const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), 1000);
    const offset = Math.max(Number(filter.offset) || 0, 0);
    const money = converter();
    let income = 0;
    let expense = 0;
    for (const row of rows) {
      if (row.type === 'transfer') continue;
      const value = money.convert(row.amount, row.currency) ?? 0;
      if (row.type === 'income') income += value;
      else expense += value;
    }
    return {
      items: rows.slice(offset, offset + limit).map(view),
      count: rows.length,
      currency: money.main,
      income: money.out(income),
      expense: money.out(expense),
      net: money.out(income - expense),
      missingRates: [...money.missing],
    };
  }

  function exportCsv(filter = {}) {
    const columns = ['date', 'type', 'amount', 'currency', 'wallet', 'toWallet', 'toAmount', 'toCurrency', 'category', 'project', 'note'];
    const cell = (value) => {
      let result = value === null || value === undefined ? '' : String(value);
      // A spreadsheet runs cells that start with these as formulas.
      if (typeof value === 'string' && /^[=+\-@\t\r]/.test(result)) result = `'${result}`;
      return `"${result.replaceAll('"', '""')}"`;
    };
    return [columns.join(','), ...query(filter).map(view).map((row) => columns.map((name) => cell(row[name])).join(','))].join('\r\n');
  }

  // ---------------------------------------------------------------- writing

  function unique(work) {
    try {
      return work();
    } catch (error) {
      if (/UNIQUE constraint/.test(error.message)) throw invalid('that name is already used (it may belong to an archived item)');
      throw error;
    }
  }

  function existing(table, id, label) {
    const row = get(`SELECT * FROM ${table} WHERE id = ?`, idValue(id));
    if (row === null) throw new FinanceError(`${label} ${id} does not exist`, 'FINANCE_NOT_FOUND');
    return row;
  }

  /** Lays a partial update over the stored values. Naming a wallet or category replaces the stored id. */
  function merge(base, input) {
    const merged = { ...base, ...input };
    for (const [name, id] of [['wallet', 'walletId'], ['toWallet', 'toWalletId'], ['category', 'categoryId']]) {
      if (input[name] !== undefined && input[id] === undefined) delete merged[id];
      if (input[name] === null || input[name] === '') delete merged[id];
    }
    return merged;
  }

  function saveTransaction(input = {}) {
    const old = given(input.id) ? query({ id: input.id })[0] : undefined;
    if (given(input.id) && old === undefined) throw new FinanceError(`transaction ${input.id} does not exist`, 'FINANCE_NOT_FOUND');
    let data = input;
    if (old !== undefined) {
      const stored = view(old);
      const base = {
        type: stored.type, walletId: stored.walletId, toWalletId: stored.toWalletId, categoryId: stored.categoryId,
        amount: stored.amount.toFixed(decimals(stored.currency)), date: stored.date, note: stored.note, project: stored.project,
        toAmount: stored.toAmount === null ? null : stored.toAmount.toFixed(decimals(stored.toCurrency)),
      };
      if (input.type !== undefined && input.type !== old.type) delete base.categoryId;
      const walletChanged = ['wallet', 'walletId', 'toWallet', 'toWalletId'].some((key) => input[key] !== undefined
        && input[key] !== base[key]);
      if (walletChanged) delete base.toAmount;
      data = merge(base, input);
    }

    const type = oneOf(data.type, TYPES, 'type');
    const wallet = walletFor(data.walletId, data.wallet);
    const amount = positiveMinor(data.amount, wallet.currency);
    let target = null;
    let toAmount = null;
    let category = null;
    if (type === 'transfer') {
      if (!given(data.toWalletId) && !given(data.toWallet)) throw invalid('a transfer needs a destination wallet (toWallet)');
      target = lookup('wallets', data.toWalletId, data.toWallet, 'wallet');
      if (target.id === wallet.id) throw invalid('a transfer needs two different wallets');
      if (target.currency === wallet.currency) toAmount = amount;
      else if (given(data.toAmount)) toAmount = positiveMinor(data.toAmount, target.currency, 'toAmount');
      else throw invalid(`the amount received (toAmount) is required, in ${target.currency}`);
    } else {
      category = categoryFor(data, type);
    }
    if (old === undefined && (wallet.archived || target?.archived || category?.archived)) {
      throw invalid('that wallet or category is archived');
    }
    const values = [type, wallet.id, target?.id ?? null, category?.id ?? null, amount, toAmount,
      given(data.date) ? dateValue(data.date) : localDate(), text(data.note, 'note', 500), text(data.project, 'project', 100)];
    let id = old?.id;
    if (old === undefined) {
      id = Number(run(`INSERT INTO transactions (type, wallet_id, to_wallet_id, category_id, amount, to_amount, date, note, project)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...values).lastInsertRowid);
    } else {
      run(`UPDATE transactions SET type = ?, wallet_id = ?, to_wallet_id = ?, category_id = ?, amount = ?, to_amount = ?,
        date = ?, note = ?, project = ? WHERE id = ?`, ...values, id);
    }
    return view(query({ id })[0]);
  }

  function removeTransaction(input = {}) {
    const row = existing('transactions', input.id, 'transaction');
    const removed = view(query({ id: row.id })[0]);
    run('DELETE FROM transactions WHERE id = ?', row.id);
    return { removed };
  }

  function saveWallet(input = {}) {
    const old = given(input.id) ? existing('wallets', input.id, 'wallet') : null;
    const name = requiredText(input.name ?? old?.name, 'name', 60);
    const currency = currencyCode(input.currency ?? old?.currency ?? settings().currency);
    if (old && currency !== old.currency
      && (get('SELECT 1 AS used FROM transactions WHERE wallet_id = ? OR to_wallet_id = ? LIMIT 1', old.id, old.id)
        || get('SELECT 1 AS used FROM recurring WHERE wallet_id = ? LIMIT 1', old.id))) {
      throw invalid('the currency of a wallet with entries cannot change');
    }
    const opening = given(input.opening) ? toMinor(input.opening, currency, 'opening balance')
      : old && currency === old.currency ? old.opening : 0;
    const icon = text(input.icon, 'icon', 8) || old?.icon || '👛';
    const archived = input.archived === undefined ? old?.archived ?? 0 : flag(input.archived);
    const id = unique(() => (old
      ? (run('UPDATE wallets SET name = ?, currency = ?, opening = ?, icon = ?, archived = ? WHERE id = ?',
        name, currency, opening, icon, archived, old.id), old.id)
      : Number(run('INSERT INTO wallets (name, currency, opening, icon, archived) VALUES (?, ?, ?, ?, ?)',
        name, currency, opening, icon, archived).lastInsertRowid)));
    return walletList().find((wallet) => wallet.id === id);
  }

  function removeWallet(input = {}) {
    return atomic(() => {
      const wallet = existing('wallets', input.id, 'wallet');
      if (!wallet.archived && get('SELECT COUNT(*) AS n FROM wallets WHERE archived = 0').n <= 1) {
        throw invalid('keep at least one wallet');
      }
      const used = get('SELECT 1 AS used FROM transactions WHERE wallet_id = ? OR to_wallet_id = ? LIMIT 1', wallet.id, wallet.id)
        || get('SELECT 1 AS used FROM recurring WHERE wallet_id = ? LIMIT 1', wallet.id);
      if (used) {
        // History stays; the balance still counts toward the total.
        run('UPDATE wallets SET archived = 1 WHERE id = ?', wallet.id);
        run('UPDATE recurring SET active = 0 WHERE wallet_id = ?', wallet.id);
        return { archived: true };
      }
      run('DELETE FROM wallets WHERE id = ?', wallet.id);
      return { deleted: true };
    });
  }

  function saveCategory(input = {}) {
    const old = given(input.id) ? existing('categories', input.id, 'category') : null;
    const name = requiredText(input.name ?? old?.name, 'name', 60);
    const type = oneOf(input.type ?? old?.type, ['income', 'expense'], 'type');
    if (old && type !== old.type) throw invalid('the type of a category cannot change');
    const icon = text(input.icon, 'icon', 8) || old?.icon || '🏷️';
    const color = text(input.color, 'color', 7) || old?.color || '#6366f1';
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw invalid('color must look like #1a2b3c');
    const archived = input.archived === undefined ? old?.archived ?? 0 : flag(input.archived);
    const id = unique(() => (old
      ? (run('UPDATE categories SET name = ?, icon = ?, color = ?, archived = ? WHERE id = ?', name, icon, color, archived, old.id), old.id)
      : Number(run('INSERT INTO categories (name, type, icon, color, archived) VALUES (?, ?, ?, ?, ?)',
        name, type, icon, color, archived).lastInsertRowid)));
    return categoryList().find((category) => category.id === id);
  }

  function removeCategory(input = {}) {
    return atomic(() => {
      const category = existing('categories', input.id, 'category');
      run('DELETE FROM budgets WHERE category_id = ?', category.id);
      const used = get('SELECT 1 AS used FROM transactions WHERE category_id = ? LIMIT 1', category.id)
        || get('SELECT 1 AS used FROM recurring WHERE category_id = ? LIMIT 1', category.id);
      if (used) {
        run('UPDATE categories SET archived = 1 WHERE id = ?', category.id);
        return { archived: true };
      }
      run('DELETE FROM categories WHERE id = ?', category.id);
      return { deleted: true };
    });
  }

  function saveBudget(input = {}) {
    const old = given(input.id) ? existing('budgets', input.id, 'budget') : null;
    let categoryId = old?.category_id ?? null;
    if (input.categoryId !== undefined || input.category !== undefined) categoryId = categoryFor(input, 'expense')?.id ?? null;
    const period = oneOf(input.period ?? old?.period ?? 'monthly', PERIODS, 'period');
    const currency = currencyCode(input.currency ?? old?.currency ?? settings().currency);
    if (old && currency !== old.currency && !given(input.amount)) throw invalid('give the amount in the new currency');
    const amount = given(input.amount) ? positiveMinor(input.amount, currency) : old?.amount;
    if (amount === undefined) throw invalid('amount is required');
    let id = old?.id;
    if (old) {
      run('UPDATE budgets SET category_id = ?, period = ?, amount = ?, currency = ? WHERE id = ?', categoryId, period, amount, currency, id);
    } else {
      id = Number(run('INSERT INTO budgets (category_id, period, amount, currency) VALUES (?, ?, ?, ?)',
        categoryId, period, amount, currency).lastInsertRowid);
    }
    return budgetList().find((budget) => budget.id === id);
  }

  function removeBudget(input = {}) {
    run('DELETE FROM budgets WHERE id = ?', existing('budgets', input.id, 'budget').id);
    return { deleted: true };
  }

  function saveRecurring(input = {}) {
    const old = given(input.id) ? existing('recurring', input.id, 'recurring entry') : null;
    let data = input;
    if (old) {
      const stored = recurringList().find((rule) => rule.id === old.id);
      const base = { ...stored, amount: stored.amount.toFixed(decimals(stored.currency)) };
      delete base.wallet;
      delete base.category;
      if (input.type !== undefined && input.type !== old.type) delete base.categoryId;
      data = merge(base, input);
    }
    const type = oneOf(data.type, ['income', 'expense'], 'type');
    const wallet = walletFor(data.walletId, data.wallet);
    const category = categoryFor(data, type);
    const amount = positiveMinor(data.amount, wallet.currency);
    const frequency = oneOf(data.frequency, FREQUENCIES, 'frequency');
    const nextDate = given(data.nextDate) ? dateValue(data.nextDate, 'nextDate') : localDate();
    const anchor = old && nextDate === old.next_date ? old.anchor_day : Number(nextDate.slice(8));
    const active = data.active === undefined ? 1 : flag(data.active);
    if (active && wallet.archived) throw invalid('that wallet is archived');
    const values = [type, wallet.id, category?.id ?? null, amount, text(data.note, 'note', 500), text(data.project, 'project', 100),
      frequency, nextDate, anchor, active];
    let id = old?.id;
    if (old) {
      run(`UPDATE recurring SET type = ?, wallet_id = ?, category_id = ?, amount = ?, note = ?, project = ?, frequency = ?,
        next_date = ?, anchor_day = ?, active = ? WHERE id = ?`, ...values, id);
    } else {
      id = Number(run(`INSERT INTO recurring (type, wallet_id, category_id, amount, note, project, frequency, next_date, anchor_day, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...values).lastInsertRowid);
    }
    applyDue();
    return recurringList().find((rule) => rule.id === id);
  }

  function removeRecurring(input = {}) {
    // Entries it already created stay in the history.
    run('DELETE FROM recurring WHERE id = ?', existing('recurring', input.id, 'recurring entry').id);
    return { deleted: true };
  }

  function saveSettings(input = {}) {
    return atomic(() => {
      const old = settings();
      const currency = given(input.currency) ? currencyCode(input.currency) : old.currency;
      // Rates are quoted against the main currency, so a new main currency starts with none.
      let rates = currency === old.currency ? old.rates : {};
      if (input.rates !== undefined) {
        if (input.rates === null || typeof input.rates !== 'object' || Array.isArray(input.rates)) {
          throw invalid('rates must be an object such as {"USD": 120}');
        }
        rates = {};
        for (const [code, value] of Object.entries(input.rates)) {
          const rate = Number(value);
          if (!Number.isFinite(rate) || rate <= 0) throw invalid(`rate for ${code} must be greater than 0`);
          if (currencyCode(code) !== currency) rates[currencyCode(code)] = rate;
        }
      }
      setSetting('currency', currency);
      setSetting('rates', JSON.stringify(rates));
      return { currency, rates };
    });
  }

  const reading = (method) => (input) => {
    applyDue();
    return method(input ?? {});
  };

  return {
    read: {
      settings: reading(settings),
      wallets: reading(walletList),
      categories: reading(categoryList),
      transactions: reading(transactions),
      summary: reading((input) => summarize({ from: input.from, to: input.to })),
      overview: reading(overview),
      budgets: reading((input) => budgetList(input.date)),
      recurring: reading(recurringList),
      exportCsv: reading(exportCsv),
      exportData: reading(() => ({
        settings: settings(), wallets: walletList(), categories: categoryList(), budgets: budgetList(),
        recurring: recurringList(), transactions: query().map(view),
      })),
    },
    write: {
      saveTransaction, removeTransaction, saveWallet, removeWallet, saveCategory, removeCategory,
      saveBudget, removeBudget, saveRecurring, removeRecurring, saveSettings,
    },
    close: () => db.close(),
  };
}
