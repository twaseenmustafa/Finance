// The web UI. All user text is placed with textContent (never innerHTML).
const $ = (selector) => document.querySelector(selector);

function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false || key === 'value') continue; // value is set after the children exist
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key === 'class') element.className = value;
    else if (key === 'style') for (const [name, v] of Object.entries(value)) element.style.setProperty(name, v);
    else element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat(3).filter((child) => child !== null && child !== undefined && child !== false));
  if (attrs && attrs.value !== undefined && attrs.value !== null) element.value = attrs.value;
  return element;
}

async function api(path, body = {}) {
  let response;
  try {
    response = await fetch(`/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error('The app is not running. Start it with "npm start".');
  }
  const reply = await response.json();
  if (!response.ok) throw new Error(reply.error.message);
  return reply.result;
}
const ledger = (method, body) => api(`ledger/${method}`, body);
const recap = (method, body) => api(`recap/${method}`, body);

// ---------------------------------------------------------------- formatting

let meta = { settings: { currency: 'BDT', rates: {} }, wallets: [], categories: [] };

const money = (amount, currency = meta.settings.currency) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).format(amount);
const compact = (amount) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(amount);
const utc = (date) => new Date(`${date}T00:00:00Z`);
const day = (date) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(utc(date));
const monthName = (month, style = 'long') =>
  new Intl.DateTimeFormat('en-GB', { month: style, ...(style === 'long' ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(utc(`${month}-01`));
const pad = (n) => String(n).padStart(2, '0');
const today = () => {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};
const monthEnd = (month) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const shiftMonth = (month, by) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
};

function toast(message) {
  const note = h('div', {}, message);
  $('#toast').replaceChildren(note);
  setTimeout(() => note.remove(), 3500);
}

// ---------------------------------------------------------------- forms

const field = (label, control, extra) => h('label', { class: `field${extra ? ` ${extra}` : ''}` }, label, control);
const select = (name, options, value, attrs = {}) => {
  const element = h('select', { name, ...attrs }, options.map(([v, label]) => h('option', { value: v }, label)));
  if (value !== undefined && value !== null) element.value = String(value);
  return element;
};
const textInput = (name, value, attrs = {}) => h('input', { name, type: 'text', autocomplete: 'off', value: value ?? '', ...attrs });

function segments(name, options, value) {
  return h('div', { class: 'segments', role: 'radiogroup' }, options.map(([v, label]) =>
    h('label', {}, h('input', { type: 'radio', name, value: v, checked: v === value }), h('span', {}, label))));
}

/** A submit handler that shows what went wrong next to the form and blocks double submits. */
function submitting(form, work) {
  const error = h('p', { class: 'error', role: 'alert' });
  form.append(error);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach((button) => { button.disabled = true; });
    error.textContent = '';
    try {
      await work(event.submitter);
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  });
}

const usable = (list, current) => list.filter((item) => !item.archived || item.id === current);

/** The fields shared by new, edited and recurring entries. */
function entryFields(entry = {}, { recurring = false } = {}) {
  const types = [['expense', 'Expense'], ['income', 'Income'], ...(recurring ? [] : [['transfer', 'Transfer']])];
  const remembered = Number(localStorage.getItem('wallet'));
  const wallets = usable(meta.wallets, entry.walletId);
  const walletId = entry.walletId ?? (wallets.some((w) => w.id === remembered) ? remembered : wallets[0]?.id);
  const walletOptions = (list) => list.map((w) => [w.id, `${w.icon} ${w.name} (${w.currency})`]);

  const type = segments('type', types, entry.type ?? 'expense');
  const amount = textInput('amount', entry.amount, { inputmode: 'decimal', class: 'amount', placeholder: '0.00', required: true });
  const category = select('categoryId', [], null);
  const wallet = select('walletId', walletOptions(wallets), walletId);
  const target = select('toWalletId', walletOptions(usable(meta.wallets, entry.toWalletId)), entry.toWalletId);
  const arrived = textInput('toAmount', entry.toAmount, { inputmode: 'decimal' });
  const categoryField = field('Category', category);
  const targetField = field('To wallet', target);
  const arrivedField = field('Amount received', arrived);
  const walletLabel = h('span', {}, 'Wallet');
  const amountLabel = h('span', {}, 'Amount');
  const chosenType = () => type.querySelector('input:checked').value;

  function sync(reset) {
    const kind = chosenType();
    const from = meta.wallets.find((w) => w.id === Number(wallet.value));
    const to = meta.wallets.find((w) => w.id === Number(target.value));
    amountLabel.textContent = `Amount${from ? ` (${from.currency})` : ''}`;
    walletLabel.textContent = kind === 'transfer' ? 'From wallet' : 'Wallet';
    categoryField.hidden = kind === 'transfer';
    targetField.hidden = kind !== 'transfer';
    arrivedField.hidden = kind !== 'transfer' || !from || !to || from.currency === to.currency;
    arrivedField.firstChild.textContent = `Amount received${to ? ` (${to.currency})` : ''}`;
    if (reset) {
      const options = usable(meta.categories, entry.categoryId).filter((c) => c.type === kind);
      category.replaceChildren(h('option', { value: '' }, 'Uncategorized'), ...options.map((c) => h('option', { value: c.id }, `${c.icon} ${c.name}`)));
      category.value = options.some((c) => c.id === entry.categoryId) ? String(entry.categoryId) : String(options[0]?.id ?? '');
      if (entry.id && entry.categoryId === null && entry.type === kind) category.value = '';
    }
  }
  type.addEventListener('change', () => sync(true));
  wallet.addEventListener('change', () => sync(false));
  target.addEventListener('change', () => sync(false));
  if (entry.toWalletId === undefined || entry.toWalletId === null) {
    const other = wallets.find((w) => w.id !== Number(wallet.value));
    if (other) target.value = String(other.id);
  }
  sync(true);

  const nodes = [
    type,
    h('div', { class: 'fields' },
      h('label', { class: 'field' }, amountLabel, amount),
      categoryField,
      h('label', { class: 'field' }, walletLabel, wallet),
      targetField, arrivedField,
      field('Project (optional)', textInput('project', entry.project, { list: 'projects', maxlength: 100 })),
      field('Note (optional)', textInput('note', entry.note, { maxlength: 500 })),
      field(recurring ? 'Next date' : 'Date', h('input', { type: 'date', name: recurring ? 'nextDate' : 'date', value: (recurring ? entry.nextDate : entry.date) ?? today(), required: true })),
      recurring && field('Repeats', select('frequency', [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['yearly', 'Yearly']], entry.frequency ?? 'monthly')),
      recurring && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: entry.active ?? true }), 'Active')),
  ];

  function read() {
    const kind = chosenType();
    const result = {
      type: kind, amount: amount.value, walletId: Number(wallet.value),
      project: nodes[1].querySelector('[name=project]').value, note: nodes[1].querySelector('[name=note]').value,
    };
    if (kind === 'transfer') {
      result.toWalletId = Number(target.value);
      if (!arrivedField.hidden) result.toAmount = arrived.value;
    } else result.categoryId = category.value === '' ? '' : Number(category.value);
    if (recurring) {
      result.nextDate = nodes[1].querySelector('[name=nextDate]').value;
      result.frequency = nodes[1].querySelector('[name=frequency]').value;
      result.active = nodes[1].querySelector('[name=active]').checked;
    } else result.date = nodes[1].querySelector('[name=date]').value;
    // A transfer's source is rarely where the next purchase comes from.
    if (kind !== 'transfer') localStorage.setItem('wallet', String(result.walletId));
    return result;
  }

  return { nodes, read, amount };
}

function openDialog(title, nodes, { save, remove, removeLabel = 'Delete', confirmText, saveLabel = 'Save' }) {
  const dialog = $('#dialog');
  const form = h('form', {}, h('h2', { id: 'dialog-title' }, title), nodes,
    h('div', { class: 'actions' },
      remove && h('button', { type: 'submit', class: 'danger', value: 'remove', formnovalidate: true }, removeLabel),
      h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      h('button', { type: 'submit', class: 'primary', value: 'save' }, saveLabel)));
  // Enter must save, not delete: make the save button the form's default.
  form.prepend(h('button', { type: 'submit', value: 'save', hidden: true, tabindex: -1 }));
  submitting(form, async (button) => {
    if (button?.value === 'remove') {
      if (!window.confirm(confirmText ?? 'Delete this? This cannot be undone.')) return;
      const outcome = await remove();
      toast(outcome?.archived ? 'Archived (it has history)' : 'Deleted');
    } else {
      await save();
      toast('Saved');
    }
    dialog.close();
    await render();
  });
  dialog.replaceChildren(form);
  dialog.showModal();
  form.querySelector('input:not([type=radio]):not([type=checkbox]), select')?.focus();
}

function entryDialog(entry) {
  const fields = entryFields(entry);
  openDialog(entry?.id ? 'Edit entry' : 'New entry', fields.nodes, {
    save: () => ledger('saveTransaction', { ...fields.read(), ...(entry?.id ? { id: entry.id } : {}) }),
    remove: entry?.id ? () => ledger('removeTransaction', { id: entry.id }) : undefined,
  });
}

function recurringDialog(rule) {
  const fields = entryFields(rule, { recurring: true });
  openDialog(rule?.id ? 'Edit recurring entry' : 'New recurring entry', fields.nodes, {
    save: () => ledger('saveRecurring', { ...fields.read(), ...(rule?.id ? { id: rule.id } : {}) }),
    remove: rule?.id ? () => ledger('removeRecurring', { id: rule.id }) : undefined,
    confirmText: 'Stop and delete this recurring entry? Entries it already made stay.',
  });
}

/** The named fields of the open dialog. */
const values = () => {
  const form = $('#dialog form');
  return Object.fromEntries([...form.querySelectorAll('[name]')].map((e) => [e.name, e.type === 'checkbox' ? e.checked : e.value]));
};

function budgetDialog(budget) {
  const categories = usable(meta.categories, budget?.categoryId).filter((c) => c.type === 'expense');
  const nodes = [h('div', { class: 'fields' },
    field('Category', select('categoryId', [['', '🎯 All spending'], ...categories.map((c) => [c.id, `${c.icon} ${c.name}`])], budget?.categoryId ?? '')),
    field(`Limit (${budget?.currency ?? meta.settings.currency})`, textInput('amount', budget?.amount, { inputmode: 'decimal', required: true })),
    field('Every', select('period', [['weekly', 'Week'], ['monthly', 'Month'], ['yearly', 'Year']], budget?.period ?? 'monthly')))];
  openDialog(budget ? 'Edit budget' : 'New budget', nodes, {
    save: () => ledger('saveBudget', { ...values(), ...(budget ? { id: budget.id } : {}) }),
    remove: budget ? () => ledger('removeBudget', { id: budget.id }) : undefined,
  });
}

const currencyList = () => Intl.supportedValuesOf('currency').map((code) => [code, code]);

function walletDialog(wallet) {
  const nodes = [h('div', { class: 'fields' },
    field('Name', textInput('name', wallet?.name, { required: true, maxlength: 60 })),
    field('Icon (emoji)', textInput('icon', wallet?.icon ?? '🏦', { maxlength: 8 })),
    field('Currency', select('currency', currencyList(), wallet?.currency ?? meta.settings.currency)),
    field('Opening balance', textInput('opening', wallet?.opening ?? 0, { inputmode: 'decimal' })),
    wallet && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'archived', checked: wallet.archived }), 'Archived'))];
  openDialog(wallet ? 'Edit wallet' : 'New wallet', nodes, {
    save: () => ledger('saveWallet', { ...values(), ...(wallet ? { id: wallet.id } : {}) }),
    remove: wallet ? () => ledger('removeWallet', { id: wallet.id }) : undefined,
    confirmText: 'Delete this wallet? If it has entries it is archived instead and its balance still counts.',
  });
}

function categoryDialog(category, type) {
  const nodes = [h('div', { class: 'fields' },
    field('Name', textInput('name', category?.name, { required: true, maxlength: 60 })),
    field('Icon (emoji)', textInput('icon', category?.icon ?? '🏷️', { maxlength: 8 })),
    field('Color', h('input', { type: 'color', name: 'color', value: category?.color ?? '#6366f1' })),
    category && h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'archived', checked: category.archived }), 'Archived'))];
  openDialog(category ? 'Edit category' : `New ${type} category`, nodes, {
    save: () => ledger('saveCategory', { ...values(), type: category?.type ?? type, ...(category ? { id: category.id } : {}) }),
    remove: category ? () => ledger('removeCategory', { id: category.id }) : undefined,
    confirmText: 'Delete this category and its budgets? A category with entries is archived instead.',
  });
}

// ---------------------------------------------------------------- shared pieces

const card = (title, ...children) => h('section', { class: 'card' }, title && h('div', { class: 'card-head' }, title), children);
const heading = (text, ...extra) => [h('h2', {}, text), ...extra];
const empty = (text) => h('p', { class: 'muted' }, text);
const missingNotice = (currencies) => currencies?.length > 0 && h('section', { class: 'card notice' },
  `Totals leave out ${currencies.join(', ')} until you add an exchange rate. `, h('a', { href: '#settings' }, 'Add it in Settings'), '.');

const badge = (icon, color) => h('span', { class: 'badge dot', style: color ? { 'border-color': color } : {} }, icon);

function item(icon, color, title, subtitle, amount, onclick, extra = '') {
  return h('li', {}, h('button', { type: 'button', class: `item ${extra}`, onclick },
    badge(icon, color),
    h('span', { class: 'title' }, title, h('div', { class: 'small muted title' }, subtitle)),
    h('span', { class: 'amount-cell' }, amount)));
}

function transactionItem(t) {
  const transfer = t.type === 'transfer';
  const sign = t.type === 'income' ? '+' : t.type === 'expense' ? '−' : '';
  const title = [transfer ? `${t.wallet} → ${t.toWallet}` : t.category ?? 'Uncategorized', t.project && h('span', { class: 'tag' }, t.project)];
  const subtitle = [day(t.date), transfer ? null : t.wallet, t.note || null, t.recurringId ? '↻ recurring' : null].filter(Boolean).join(' · ');
  return item(transfer ? '🔁' : t.icon ?? '•', t.color, title, subtitle,
    h('span', { class: t.type === 'income' ? 'positive' : '' }, `${sign}${money(t.amount, t.currency)}`), () => entryDialog(t));
}

const transactionList = (items, none = 'Nothing here yet.') =>
  (items.length ? h('ul', { class: 'list' }, items.map(transactionItem)) : empty(none));

function budgetMeter(budget) {
  const state = budget.percent >= 100 ? 'bad' : budget.percent >= 80 ? 'warn' : '';
  const words = budget.left < 0 ? `🚨 ${money(-budget.left, budget.currency)} over`
    : `${state ? '⚠️ ' : ''}${money(budget.left, budget.currency)} left`;
  return h('div', { class: 'meter' }, h('button', { type: 'button', class: 'plain', onclick: () => budgetDialog(budget) },
    h('div', { class: 'row', style: { 'justify-content': 'space-between' } },
      h('span', {}, `${budget.icon} ${budget.category} `, h('span', { class: 'muted small' }, budget.period)),
      h('span', { class: 'small' }, words)),
    h('div', { class: 'track' }, h('div', { class: `fill ${state}`, style: { width: `${Math.min(budget.percent, 100)}%` } })),
    h('div', { class: 'small muted' }, `${money(budget.spent, budget.currency)} of ${money(budget.amount, budget.currency)} (${budget.percent}%)`)));
}

const recurringItem = (rule) => item(rule.icon ?? '↻', null,
  rule.note || rule.category || 'Recurring entry',
  `${rule.frequency} · ${rule.active ? `next ${day(rule.nextDate)}` : 'paused'} · ${rule.wallet}`,
  h('span', { class: rule.type === 'income' ? 'positive' : '' }, `${rule.type === 'income' ? '+' : '−'}${money(rule.amount, rule.currency)}`),
  () => recurringDialog(rule), rule.active ? '' : 'inactive');

function categoryBars(categories, type, month) {
  const list = categories.filter((c) => c.type === type);
  if (list.length === 0) return empty(`No ${type} in this month.`);
  const total = list.reduce((sum, c) => sum + c.amount, 0);
  return list.map((c) => h('a', { class: 'bar-row', href: `#activity?type=${type}&from=${month}-01&to=${monthEnd(month)}${c.categoryId ? `&categoryId=${c.categoryId}` : ''}` },
    h('span', { class: 'title' }, `${c.icon} ${c.name}`),
    h('div', { class: 'track' }, h('div', { class: `fill ${type}`, style: { width: `${(c.amount / list[0].amount) * 100}%` } })),
    h('span', { class: 'amount-cell small' }, `${money(c.amount)} `, h('span', { class: 'muted' }, `${Math.round((c.amount / total) * 100)}%`))));
}

function tooltip(element, text) {
  const tip = $('#tooltip');
  const show = (x, y) => {
    tip.textContent = text;
    tip.hidden = false;
    tip.style.left = `${Math.min(x + 12, window.innerWidth - tip.offsetWidth - 8)}px`;
    tip.style.top = `${Math.max(y - tip.offsetHeight - 10, 8)}px`;
  };
  element.addEventListener('mousemove', (event) => show(event.clientX, event.clientY));
  element.addEventListener('focus', () => {
    const box = element.getBoundingClientRect();
    show(box.left, box.top + 40);
  });
  for (const name of ['mouseleave', 'blur']) element.addEventListener(name, () => { tip.hidden = true; });
  return element;
}

function trendChart(trend) {
  const peak = Math.max(...trend.flatMap((m) => [m.income, m.expense]));
  if (peak === 0) return empty('Add a few entries to see your cash flow.');
  const step = 10 ** Math.floor(Math.log10(peak));
  const top = Math.ceil(peak / step) * step;
  const describe = (m) => `${monthName(m.month)}\nIncome ${money(m.income)}\nExpense ${money(m.expense)}`;
  return [
    h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'key' }), 'Income'), h('span', {}, h('i', { class: 'key expense' }), 'Expense')),
    h('div', { class: 'chart' },
      h('div', { class: 'axis' }, h('span', {}, compact(top)), h('span', {}, compact(top / 2)), h('span', {}, '0')),
      h('div', { class: 'plot' }, trend.map((m) => tooltip(h('div', { class: 'column', tabindex: 0, role: 'img', 'aria-label': describe(m) },
        h('span', { style: { height: `${(m.income / top) * 100}%` } }),
        h('span', { class: 'expense', style: { height: `${(m.expense / top) * 100}%` } })), describe(m)))),
      h('div', { class: 'labels' }, trend.map((m) => h('span', {}, monthName(m.month, 'short'))))),
    h('details', {}, h('summary', {}, 'Show as table'),
      table(['Month', 'Income', 'Expense'], trend.map((m) => [monthName(m.month), money(m.income), money(m.expense)]))),
  ];
}

const table = (head, rows) => h('div', { class: 'table-wrap' }, h('table', {},
  h('thead', {}, h('tr', {}, head.map((text) => h('th', {}, text)))),
  h('tbody', {}, rows.map((row) => h('tr', {}, row.map((cell) => h('td', {}, cell)))))));

// ---------------------------------------------------------------- views

let month = today().slice(0, 7);

async function overviewView() {
  const data = await ledger('overview', { month });
  const change = (now, before) => {
    if (before === 0) return `Nothing in ${monthName(shiftMonth(month, -1), 'short')}`;
    const percent = Math.round(((now - before) / before) * 100);
    return `${percent > 0 ? '▲' : percent < 0 ? '▼' : ''} ${Math.abs(percent)}% vs ${monthName(shiftMonth(month, -1), 'short')}`;
  };
  const stat = (label, value, note, cls = '') => h('div', { class: 'card stat' },
    h('div', {}, h('div', { class: 'muted small' }, label), h('div', { class: 'small muted' }, note)), h('div', { class: `value ${cls}` }, value));
  const go = (by) => {
    month = by === 0 ? today().slice(0, 7) : shiftMonth(month, by);
    render();
  };

  const quick = entryFields();
  const quickForm = h('form', {}, quick.nodes, h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Add entry')));
  submitting(quickForm, async () => {
    const saved = await ledger('saveTransaction', quick.read());
    toast(`Added ${money(saved.amount, saved.currency)}`);
    if (saved.date.slice(0, 7) !== month) month = saved.date.slice(0, 7);
    await render();
    $('#view input.amount')?.focus();
  });

  const shown = data.wallets.filter((w) => !w.archived || w.balance !== 0);
  return [
    missingNotice(data.missingRates),
    h('section', { class: 'card' },
      h('div', { class: 'hero' },
        h('div', {}, h('div', { class: 'muted small' }, 'Total balance'), h('div', { class: 'figure' }, money(data.total))),
        h('div', { class: 'month' },
          h('button', { type: 'button', 'aria-label': 'Previous month', onclick: () => go(-1) }, '‹'),
          h('strong', {}, monthName(month)),
          h('button', { type: 'button', 'aria-label': 'Next month', onclick: () => go(1) }, '›'),
          month !== today().slice(0, 7) && h('button', { type: 'button', onclick: () => go(0) }, 'Today'))),
      h('div', { class: 'chips' }, shown.map((w) => h('a', { class: 'chip', href: `#activity?walletId=${w.id}` },
        `${w.icon} ${w.name}${w.archived ? ' (archived)' : ''}`, h('strong', {}, money(w.balance, w.currency)))))),
    h('div', { class: 'stats' },
      stat('Income', money(data.income), change(data.income, data.previous.income), 'positive'),
      stat('Expense', money(data.expense), change(data.expense, data.previous.expense)),
      stat('Net', `${data.net > 0 ? '+' : ''}${money(data.net)}`, 'Income minus expense', data.net < 0 ? 'negative' : '')),
    card(heading('Quick add'), quickForm),
    h('div', { class: 'grid' },
      card(heading('Spending by category'), categoryBars(data.categories, 'expense', month)),
      card(heading('Cash flow, last 6 months'), trendChart(data.trend)),
      card(heading('Income by category'), categoryBars(data.categories, 'income', month)),
      card(heading('Budgets', h('a', { class: 'small', href: '#plan' }, 'Manage')),
        data.budgets.length ? data.budgets.map(budgetMeter) : empty('No budgets yet. Add one on the Plan page.'))),
    h('div', { class: 'grid' },
      card(heading('Recent entries', h('a', { class: 'small', href: '#activity' }, 'See all')), transactionList(data.recent, 'No entries in this month.')),
      data.upcoming.length > 0 && card(heading('Upcoming'), h('ul', { class: 'list' }, data.upcoming.map(recurringItem)))),
  ];
}

const filterKeys = ['search', 'type', 'walletId', 'categoryId', 'project', 'from', 'to'];

async function activityView(params) {
  const filter = Object.fromEntries(filterKeys.map((key) => [key, params.get(key) ?? '']));
  let limit = 100;
  const results = h('div', {});

  const current = () => Object.fromEntries([...form.querySelectorAll('[name]')].map((e) => [e.name, e.value]).filter(([, v]) => v !== ''));
  async function load() {
    const data = await ledger('transactions', { ...current(), limit });
    const link = new URLSearchParams(current()).toString();
    const more = data.count > data.items.length
      && h('button', { type: 'button', onclick: () => { limit += 100; load().catch((e) => toast(e.message)); } }, 'Show more');
    results.replaceChildren(...[
      h('div', { class: 'row', style: { 'justify-content': 'space-between' } },
        h('span', { class: 'small' }, `${data.count} ${data.count === 1 ? 'entry' : 'entries'} · in ${money(data.income)} · out ${money(data.expense)} · net ${money(data.net)}`),
        h('a', { class: 'button', href: `/export.csv${link ? `?${link}` : ''}`, download: '' }, 'Export CSV')),
      transactionList(data.items, 'No entries match.'),
      more].flat().filter(Boolean));
  }

  let timer;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      limit = 100;
      const query = new URLSearchParams(current()).toString();
      history.replaceState(null, '', `#activity${query ? `?${query}` : ''}`);
      load().catch((e) => toast(e.message));
    }, 200);
  };
  const form = h('form', { class: 'fields', oninput: changed, onsubmit: (event) => event.preventDefault() },
    field('Search', textInput('search', filter.search, { type: 'search', id: 'search', placeholder: 'note, project, category' }), 'wide'),
    field('Type', select('type', [['', 'All'], ['income', 'Income'], ['expense', 'Expense'], ['transfer', 'Transfer']], filter.type)),
    field('Wallet', select('walletId', [['', 'All'], ...meta.wallets.map((w) => [w.id, w.name])], filter.walletId)),
    field('Category', select('categoryId', [['', 'All'], ...meta.categories.map((c) => [c.id, `${c.icon} ${c.name}`])], filter.categoryId)),
    field('Project', textInput('project', filter.project, { list: 'projects' })),
    field('From', h('input', { type: 'date', name: 'from', value: filter.from })),
    field('To', h('input', { type: 'date', name: 'to', value: filter.to })),
    h('button', { type: 'button', onclick: () => { location.hash = '#activity'; render(); } }, 'Clear filters'));
  await load();
  return [card(heading('Activity'), form), h('section', { class: 'card' }, results)];
}

let projectRange = 'all';

async function projectsView() {
  const year = today().slice(0, 4);
  const ranges = { all: {}, year: { from: `${year}-01-01`, to: `${year}-12-31` }, month: { from: `${today().slice(0, 7)}-01`, to: today() } };
  const data = await ledger('summary', ranges[projectRange]);
  const picker = select('range', [['all', 'All time'], ['year', 'This year'], ['month', 'This month']], projectRange,
    { 'aria-label': 'Period', onchange: (event) => { projectRange = event.target.value; render(); }, style: { width: 'auto' } });
  const rows = data.projects.map((p) => {
    const query = new URLSearchParams({ project: p.project, ...ranges[projectRange] });
    return [
      h('a', { href: `#activity?${query}` }, p.project), money(p.income), money(p.expense),
      h('strong', { class: p.net < 0 ? 'negative' : 'positive' }, money(p.net)), String(p.count), day(p.lastDate),
    ];
  });
  return [
    missingNotice(data.missingRates),
    card(heading('Projects', picker),
      rows.length ? table(['Project', 'Received', 'Spent', 'Net', 'Entries', 'Last entry'], rows)
        : empty('Type a project or client name when you add an entry, and its money is totalled here.')),
  ];
}

async function planView() {
  const [budgets, recurring] = await Promise.all([ledger('budgets'), ledger('recurring')]);
  return [
    card(heading('Budgets', h('button', { type: 'button', onclick: () => budgetDialog() }, '+ Budget')),
      budgets.length ? budgets.map(budgetMeter) : empty('Set a weekly, monthly or yearly limit for a category or for all spending.')),
    card(heading('Recurring', h('button', { type: 'button', onclick: () => recurringDialog() }, '+ Recurring')),
      recurring.length ? h('ul', { class: 'list' }, recurring.map(recurringItem)) : empty('Add rent, subscriptions or a retainer once and it is recorded on its due date.')),
  ];
}

function currencyCard() {
  const { currency, rates } = meta.settings;
  const others = [...new Set(meta.wallets.map((w) => w.currency))].filter((code) => code !== currency);
  const all = [...new Set([...others, ...Object.keys(rates)])];
  const main = select('currency', currencyList(), currency);
  const form = h('form', {},
    h('div', { class: 'fields' }, field('Main currency', main),
      all.map((code) => field(`1 ${code} in ${currency}`, textInput(`rate-${code}`, rates[code], { inputmode: 'decimal', 'data-code': code })))),
    h('p', { class: 'small muted' }, all.length ? 'Totals use these rates for past months too.' : 'Add a wallet in another currency to set its exchange rate.'),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Save')));
  submitting(form, async () => {
    if (main.value !== currency) {
      if (!window.confirm(`Change the main currency to ${main.value}? Exchange rates are cleared and you enter them again.`)) return;
      await ledger('saveSettings', { currency: main.value });
    } else {
      const next = Object.fromEntries([...form.querySelectorAll('[data-code]')].filter((i) => i.value.trim() !== '').map((i) => [i.dataset.code, i.value]));
      await ledger('saveSettings', { rates: next });
    }
    toast('Saved');
    await render();
  });
  return card(heading('Currency'), form);
}

function telegramCard(status) {
  const run = (work, done) => async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await work();
      if (done) toast(done);
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  };
  const nodes = [h('p', {}, status.connected ? `✅ Connected to ${status.chatName} through @${status.botName}.` : 'Not connected.')];

  if (!status.connected) {
    const token = textInput('token', '', { type: 'password', placeholder: '123456:ABC…', required: true });
    const form = h('form', {}, field(status.hasToken ? 'Replace the bot token' : 'Bot token', token),
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Save token')));
    submitting(form, async () => {
      await recap('setToken', { token: token.value });
      await render();
    });
    nodes.push(h('ol', {},
      h('li', {}, 'In Telegram, open ', h('a', { href: 'https://t.me/BotFather', target: '_blank', rel: 'noopener' }, '@BotFather'), ', send /newbot and copy the token.'),
      h('li', {}, 'Paste the token below and save.'),
      h('li', {}, 'Open your bot with the link that appears, press Start, then press “I pressed Start”.')), form);
    if (status.link) {
      nodes.push(h('div', { class: 'row' },
        h('a', { class: 'button', href: status.link, target: '_blank', rel: 'noopener' }, `Open @${status.botName}`),
        h('button', { type: 'button', class: 'primary', onclick: run(async () => { await recap('verify'); await render(); }, 'Connected') }, 'I pressed Start')));
    }
  }

  const schedule = (kind, label, hint) => [
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: `${kind}-on`, checked: status[kind].enabled }), label),
    field(hint, h('input', { type: 'time', name: `${kind}-time`, value: status[kind].time, required: true })),
  ];
  const times = h('form', {},
    h('div', { class: 'fields' }, schedule('daily', 'Daily recap', 'Send at'), schedule('monthly', 'Monthly recap', 'On the 1st at')),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Save schedule')));
  submitting(times, async () => {
    const read = (kind) => ({ enabled: times.querySelector(`[name=${kind}-on]`).checked, time: times.querySelector(`[name=${kind}-time]`).value });
    await recap('schedule', { daily: read('daily'), monthly: read('monthly') });
    toast('Schedule saved');
  });

  const preview = h('pre', { hidden: true });
  const show = (kind) => run(async () => {
    preview.textContent = (await recap('preview', { kind })).text;
    preview.hidden = false;
  });
  nodes.push(h('h3', {}, 'Schedule'), times,
    h('p', { class: 'small muted' }, 'Recaps are sent while the app is running. A missed one is sent the next time it starts.'),
    h('div', { class: 'row' },
      h('button', { type: 'button', onclick: show('daily') }, 'Preview daily'),
      h('button', { type: 'button', onclick: show('monthly') }, 'Preview last month'),
      status.connected && h('button', { type: 'button', onclick: run(() => recap('send', { kind: 'daily' }), 'Sent') }, 'Send today’s now'),
      status.hasToken && h('button', {
        type: 'button', class: 'danger', onclick: run(async () => {
          if (!window.confirm('Disconnect Telegram and forget the bot token?')) return;
          await recap('disconnect');
          await render();
        }),
      }, 'Disconnect')),
    preview,
    status.lastError && h('p', { class: 'error' }, `Last problem: ${status.lastError}`));
  return card(heading('Telegram recaps'), nodes);
}

async function settingsView() {
  const status = await recap('status');
  const categoryList = (type) => [
    h('div', { class: 'row', style: { 'justify-content': 'space-between' } },
      h('h3', {}, type === 'expense' ? 'Expense' : 'Income'),
      h('button', { type: 'button', onclick: () => categoryDialog(undefined, type) }, `+ ${type === 'expense' ? 'Expense' : 'Income'} category`)),
    h('div', { class: 'chips' }, meta.categories.filter((c) => c.type === type).map((c) =>
      h('button', { type: 'button', class: `chip ${c.archived ? 'inactive' : ''}`, onclick: () => categoryDialog(c) }, `${c.icon} ${c.name}${c.archived ? ' (archived)' : ''}`))),
  ];
  const address = `${location.origin}/mcp`;
  return [h('div', { class: 'grid' },
    card(heading('Wallets', h('button', { type: 'button', onclick: () => walletDialog() }, '+ Wallet')),
      h('ul', { class: 'list' }, meta.wallets.map((w) => item(w.icon, null, w.name, `${w.currency}${w.archived ? ' · archived' : ''}`,
        money(w.balance, w.currency), () => walletDialog(w), w.archived ? 'inactive' : '')))),
    card(heading('Categories'), categoryList('expense'), categoryList('income')),
    currencyCard(),
    telegramCard(status),
    card(heading('Claude'),
      h('p', {}, 'Claude Code sessions opened in the app’s folder find these finances through its .mcp.json file. Approve the “finance” server when asked, and keep the app running.'),
      h('p', { class: 'small muted' }, 'Other AI apps that support MCP over HTTP can use this address:'),
      h('pre', {}, address),
      h('p', { class: 'small muted' }, 'Claude can add, change and delete entries and send a recap. It cannot see or change the Telegram token.'),
      h('button', { type: 'button', onclick: () => navigator.clipboard.writeText(address).then(() => toast('Copied')) }, 'Copy address')),
    card(heading('Your data'),
      h('p', { class: 'small muted' }, 'Everything is stored on this computer in the app’s data folder.'),
      h('div', { class: 'row' },
        h('a', { class: 'button', href: '/export.csv', download: '' }, 'Export CSV'),
        h('a', { class: 'button', href: '/export.json', download: '' }, 'Export JSON'))))];
}

// ---------------------------------------------------------------- routing

const VIEWS = { overview: overviewView, activity: activityView, projects: projectsView, plan: planView, settings: settingsView };
let turn = 0;

async function render() {
  const mine = ++turn;
  const [name, query] = location.hash.slice(1).split('?');
  const page = Object.hasOwn(VIEWS, name) ? name : 'overview';
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === `#${page}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('#tooltip').hidden = true;
  try {
    const [settings, wallets, categories, summary] = await Promise.all(
      [ledger('settings'), ledger('wallets'), ledger('categories'), ledger('summary')]);
    meta = { settings, wallets, categories };
    $('#projects').replaceChildren(...summary.projects.map((p) => h('option', { value: p.project })));
    const nodes = await VIEWS[page](new URLSearchParams(query));
    if (mine !== turn) return;
    const scroll = window.scrollY;
    $('#view').replaceChildren(...nodes.flat().filter(Boolean));
    window.scrollTo(0, scroll);
  } catch (error) {
    if (mine === turn) $('#view').replaceChildren(card(heading('Something went wrong'), empty(error.message)));
  }
}

window.addEventListener('hashchange', () => {
  window.scrollTo(0, 0);
  render();
});
$('#add').addEventListener('click', () => entryDialog());
document.addEventListener('keydown', (event) => {
  const typing = event.target.closest('input, select, textarea, dialog');
  if (typing || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key.toLowerCase() === 'n') {
    event.preventDefault();
    entryDialog();
  }
});
// Claude may have changed things while this tab was in the background.
document.addEventListener('visibilitychange', () => {
  const editing = $('#dialog').open || document.activeElement?.closest('form');
  if (document.visibilityState === 'visible' && !editing) render();
});
render();
