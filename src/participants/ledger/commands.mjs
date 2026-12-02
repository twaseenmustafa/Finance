// The `money` kind: Brud text commands for the ledger.
// The kernel's Router checks each operation's permission before `dispatch` is ever called.

const FILTER = ['from', 'to', 'type', 'wallet', 'category', 'project', 'search', 'limit', 'offset'];
const ENTRY = ['type', 'amount', 'wallet', 'category', 'date', 'note', 'project', 'toWallet', 'toAmount'];

// name: [capability, description, allowed fields, required fields, ledger group, ledger method]
const OPERATIONS = {
  add: ['finance:write', 'Record income, an expense or a transfer', ENTRY, ['type', 'amount'], 'write', 'saveTransaction'],
  update: ['finance:write', 'Change some fields of an entry', ['id', ...ENTRY], ['id'], 'write', 'saveTransaction'],
  delete: ['finance:delete', 'Permanently delete an entry', ['id'], ['id'], 'write', 'removeTransaction'],
  list: ['finance:read', 'Search entries, newest first', FILTER, [], 'read', 'transactions'],
  summary: ['finance:read', 'Income, expense, categories and projects between two dates', ['from', 'to'], [], 'read', 'summary'],
  balances: ['finance:read', 'Every wallet with its balance', [], [], 'read', 'wallets'],
};

export const MONEY_KIND = {
  kind: 'money',
  exposure: 'finance.ledger.dispatch',
  description: 'Read and record personal finances. Dates are YYYY-MM-DD and amounts are in the wallet\'s currency.',
  operations: Object.fromEntries(Object.entries(OPERATIONS).map(([name, [capability, description, fields, required]]) => [name, {
    description,
    input: { type: 'object', properties: Object.fromEntries(fields.map((field) => [field, { type: 'string' }])), required },
    permission: { policyVersion: 2, capabilities: [capability] },
  }])),
};

const failed = (error) => ({ status: 'failed', error });

export function dispatch(ledger, { name, parameters }) {
  const [, , fields, required, group, method] = OPERATIONS[name];
  // A misspelled field must not be dropped silently: "ammount" or "catgory" would record the wrong thing.
  const unknown = Object.keys(parameters).filter((key) => !fields.includes(key));
  if (unknown.length) return failed(`FINANCE_INVALID: unknown field ${unknown.join(', ')}. money ${name} takes: ${fields.join(', ') || 'no fields'}`);
  const missing = required.filter((key) => !parameters[key]);
  if (missing.length) return failed(`FINANCE_INVALID: money ${name} needs: ${missing.join(', ')}`);
  try {
    return { status: 'success', data: ledger[group][method]({ ...parameters }) };
  } catch (error) {
    if (!error.code?.startsWith('FINANCE_')) throw error;
    return failed(`${error.code}: ${error.message}`);
  }
}
