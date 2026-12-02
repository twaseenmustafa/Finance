// The ledger on a real kernel: who may do what, and that the money adds up.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { ExposedApiRegistryToken } from '@brud/kernel';
import { bootTestKernel } from '@brud/sdk/testing';

import { addDays, addMonths, localDate, periodRange, toMinor } from '../../src/shared/money.mjs';

const entry = join(import.meta.dirname, '../../src/participants/ledger/index.mjs');

async function boot(t) {
  const kernel = await bootTestKernel(t, [{ path: entry }], { 'ledger.db': ':memory:' });
  const as = (capabilities, use) => kernel.runHostCall({ capabilities }, () => {
    const registry = kernel.requestAccess({ callerId: 'test.host', tier: 'core', options: {} }, ExposedApiRegistryToken);
    return use(registry.resolve('finance.ledger'));
  });
  const run = (method, input) => as(['finance:read', 'finance:write'], (ledger) => ledger[method](input));
  const host = (capabilities, use) => kernel.runHostCall({ capabilities }, () =>
    use(kernel.requestAccess({ callerId: 'test.host', tier: 'core', options: {} }, ExposedApiRegistryToken)));
  /** Sends Brud text commands, each given as [operation, ...field lines]. */
  const send = (capabilities, ...commands) => {
    const blocks = commands.flatMap(([name, ...lines]) => [`[CALL money ${name}]`, ...lines, '[END]']);
    return host(capabilities, (registry) => registry.resolve('syntax.route').route(['[BRUD]', ...blocks, '[/BRUD]'].join('\n')));
  };
  return { as, run, host, send };
}

test('money parsing is exact and refuses what it cannot store', () => {
  assert.equal(toMinor('1,250.50', 'BDT'), 125050);
  assert.equal(toMinor(0.29, 'USD'), 29);
  assert.equal(toMinor('500', 'JPY'), 500);
  for (const bad of ['', 'abc', '1.234', '1e5', Number.NaN]) assert.throws(() => toMinor(bad, 'BDT'), { code: 'FINANCE_INVALID' });
});

test('dates keep month ends and weeks start on Monday', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2026-02-28', 1, 31), '2026-03-31');
  assert.deepEqual(periodRange('weekly', '2026-12-06'), { from: '2026-11-30', to: '2026-12-06' });
});

test('a caller gets only the methods its capabilities earn', async (t) => {
  const { as } = await boot(t);
  assert.equal(as([], (ledger) => ledger), null);
  assert.equal(as(['finance:read'], (ledger) => 'saveTransaction' in ledger), false);
  assert.equal(as(['finance:read'], (ledger) => typeof ledger.overview), 'function');
});

test('entries move balances, totals, projects and budgets', async (t) => {
  const { run } = await boot(t);
  const today = localDate();
  run('saveBudget', { category: 'Food', amount: 1000 });
  run('saveTransaction', { type: 'income', amount: '50000', category: 'project', project: 'Acme' });
  const lunch = run('saveTransaction', { type: 'expense', amount: '450.25', category: 'Food', project: 'acme', note: 'lunch' });

  let overview = run('overview', {});
  assert.equal(overview.total, 49549.75);
  assert.equal(overview.income, 50000);
  assert.equal(overview.expense, 450.25);
  assert.deepEqual(overview.projects.map((p) => [p.income, p.expense, p.net]), [[50000, 450.25, 49549.75]]);
  assert.equal(overview.budgets[0].spent, 450.25);
  assert.equal(overview.budgets[0].percent, 45);

  const edited = run('saveTransaction', { id: lunch.id, amount: 600 });
  assert.equal(edited.category, 'Food');
  assert.equal(edited.note, 'lunch');
  assert.equal(run('overview', {}).total, 49400);

  run('removeTransaction', { id: lunch.id });
  overview = run('overview', {});
  assert.equal(overview.total, 50000);
  assert.equal(run('transactions', { from: today, search: '%' }).count, 0);
});

test('other currencies convert with a rate and transfers are not spending', async (t) => {
  const { run } = await boot(t);
  const bank = run('saveWallet', { name: 'Payoneer', currency: 'USD', opening: '100' });
  let overview = run('overview', {});
  assert.deepEqual(overview.missingRates, ['USD']);
  assert.equal(overview.total, 0);

  run('saveSettings', { rates: { USD: 120 } });
  assert.throws(() => run('saveTransaction', { type: 'transfer', amount: 10, wallet: 'Payoneer', toWallet: 'Cash' }), { code: 'FINANCE_INVALID' });
  const transfer = run('saveTransaction', { type: 'transfer', amount: 10, wallet: 'Payoneer', toWallet: 'Cash', toAmount: 1180 });
  overview = run('overview', {});
  assert.equal(overview.total, 90 * 120 + 1180);
  assert.equal(overview.expense, 0);
  assert.equal(run('saveTransaction', { id: transfer.id, note: 'moved' }).toAmount, 1180);

  assert.deepEqual(run('removeWallet', { id: bank.id }), { archived: true });
  assert.equal(run('overview', {}).total, 90 * 120 + 1180, 'an archived wallet keeps counting');
});

test('bad input is refused with a typed error', async (t) => {
  const { run } = await boot(t);
  const base = { type: 'expense', amount: 10 };
  for (const bad of [{ amount: -1 }, { amount: 0 }, { date: '2026-02-30' }, { type: 'gift' }, { category: 'Nope' }, { category: 'Salary' }, { walletId: 99 }]) {
    assert.throws(() => run('saveTransaction', { ...base, ...bad }), { code: 'FINANCE_INVALID' }, JSON.stringify(bad));
  }
  assert.throws(() => run('removeTransaction', { id: 5 }), { code: 'FINANCE_NOT_FOUND' });
  assert.throws(() => run('saveWallet', { name: 'cash' }), { code: 'FINANCE_INVALID' });
});

test('recurring entries are written once when due', async (t) => {
  const { run } = await boot(t);
  const start = addDays(localDate(), -15);
  const rule = run('saveRecurring', { type: 'expense', amount: 100, category: 'Bills', frequency: 'weekly', nextDate: start });
  assert.equal(rule.nextDate, addDays(start, 21));
  assert.equal(run('transactions', {}).count, 3);
  assert.equal(run('transactions', {}).count, 3, 'reading again adds nothing');
  assert.equal(run('saveRecurring', { id: rule.id, active: false }).active, false);
});

test('brud commands record and read money, each one on its own', async (t) => {
  const { run, send } = await boot(t);
  run('saveWallet', { name: 'Bank' });
  const result = await send(['finance:read', 'finance:write'],
    ['add', 'type: transfer', 'amount: 5', 'wallet: Cash', 'toWallet: Bank'],
    ['add', 'type: expense', 'amount: bad', 'wallet: Cash'],
    ['add', 'type: expense', 'amount: 450', 'wallet: Cash', 'category: Food', 'note: lunch: rice'],
    ['balances']);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.operations.map((op) => op.status), ['success', 'failed', 'success', 'success']);
  assert.match(result.operations[1].result.error, /FINANCE_INVALID: amount/);
  assert.equal(result.operations[2].result.data.note, 'lunch: rice');
  assert.deepEqual(result.operations[3].result.data.map((w) => w.balance), [-455, 5]);
});

test('brud commands refuse typos and an update without an id', async (t) => {
  const { run, send } = await boot(t);
  const result = await send(['finance:write'],
    ['add', 'type: expense', 'amount: 1', 'catgory: Food'],
    ['update', 'type: expense', 'amount: 1']);
  assert.match(result.operations[0].result.error, /unknown field catgory/);
  assert.match(result.operations[1].result.error, /needs: id/);
  assert.equal(run('transactions', {}).count, 0);
});

test('the kernel checks permission for every brud operation', async (t) => {
  const { run, send, host } = await boot(t);
  const entry = run('saveTransaction', { type: 'expense', amount: 10 });
  const remove = ['delete', `id: ${entry.id}`];

  assert.equal((await send([], ['balances'])).operations[0].status, 'permission_denied');
  assert.equal((await send(['finance:read'], ['add', 'type: expense', 'amount: 1'])).operations[0].status, 'permission_denied');
  assert.equal((await send(['finance:read', 'finance:write'], remove)).operations[0].status, 'permission_denied');
  assert.equal(run('transactions', {}).count, 1);
  assert.equal((await send(['finance:delete'], remove)).status, 'success');
  assert.equal(run('transactions', {}).count, 0);

  // Nobody can skip the Router and call the dispatcher with powers they were not given.
  assert.equal(host(['finance:read', 'finance:write', 'finance:delete'], (registry) => registry.resolve('finance.ledger.dispatch')), null);
});

test('csv export neutralises spreadsheet formulas', async (t) => {
  const { run } = await boot(t);
  run('saveTransaction', { type: 'expense', amount: 1, note: '=HYPERLINK("x")' });
  assert.match(run('exportCsv', {}), /"'=HYPERLINK\(""x""\)"/);
});
