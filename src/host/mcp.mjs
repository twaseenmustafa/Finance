// The MCP tools Claude uses. Each one is a host call with Claude's capabilities (see CLAUDE in kernel.mjs).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';

import { CLAUDE } from './kernel.mjs';

const id = z.number().int().positive().describe('Id from a list or save result');
const date = z.string().describe('YYYY-MM-DD, local date');
const amount = z.union([z.number(), z.string()]).describe("Decimal amount in the wallet's currency, e.g. 1250.50");
const name = (what) => z.string().optional().describe(`${what} name (case-insensitive)`);

const filter = {
  from: date.optional(), to: date.optional(), type: z.enum(['income', 'expense', 'transfer']).optional(),
  wallet: name('Wallet'), category: name('Category'), project: z.string().optional(),
  search: z.string().optional().describe('Text in note, project, category or wallet'),
};

const transaction = {
  type: z.enum(['income', 'expense', 'transfer']),
  amount,
  wallet: name('Wallet'),
  category: name('Category'),
  date: date.optional().describe('YYYY-MM-DD, defaults to today'),
  note: z.string().optional(),
  project: z.string().optional().describe('Project or client this money belongs to'),
  toWallet: name('Destination wallet of a transfer'),
  toAmount: amount.optional().describe('Amount that arrived, only for a transfer between different currencies'),
};

const recurring = {
  type: z.enum(['income', 'expense']), amount, wallet: name('Wallet'), category: name('Category'),
  frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']), nextDate: date.optional().describe('First or next due date'),
  note: z.string().optional(), project: z.string().optional(), active: z.boolean().optional(),
};

const optional = (shape) => Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.optional()]));
const recapInput = { kind: z.enum(['daily', 'monthly']), date: z.string().optional().describe('YYYY-MM-DD (daily) or YYYY-MM (monthly)') };

// [tool, exposure, method, access, description, input shape]
const TOOLS = [
  ['get_overview', 'ledger', 'overview', 'read', 'Balances, month totals, categories, projects, budgets and upcoming entries for one month.', { month: z.string().optional().describe('YYYY-MM, defaults to this month') }],
  ['get_report', 'ledger', 'summary', 'read', 'Income, expense, per-category and per-project totals for a date range. Omit both dates for all time.', { from: date.optional(), to: date.optional() }],
  ['list_transactions', 'ledger', 'transactions', 'read', 'Search transactions, newest first, with totals over all matches.', { ...filter, limit: z.number().int().optional(), offset: z.number().int().optional() }],
  ['add_transaction', 'ledger', 'saveTransaction', 'write', 'Record income, an expense, or a transfer between wallets.', transaction],
  ['update_transaction', 'ledger', 'saveTransaction', 'write', 'Change some fields of a transaction.', { id, ...optional(transaction) }],
  ['delete_transaction', 'ledger', 'removeTransaction', 'delete', 'Permanently delete a transaction.', { id }],
  ['list_wallets', 'ledger', 'wallets', 'read', 'Wallets with their balances.', {}],
  ['save_wallet', 'ledger', 'saveWallet', 'write', 'Create a wallet, or change one when id is given.', { id: id.optional(), name: z.string().optional(), currency: z.string().optional(), opening: amount.optional().describe('Opening balance'), icon: z.string().optional(), archived: z.boolean().optional() }],
  ['delete_wallet', 'ledger', 'removeWallet', 'delete', 'Delete an unused wallet. A wallet with history is archived instead.', { id }],
  ['list_categories', 'ledger', 'categories', 'read', 'Income and expense categories.', {}],
  ['save_category', 'ledger', 'saveCategory', 'write', 'Create a category, or change one when id is given.', { id: id.optional(), name: z.string().optional(), type: z.enum(['income', 'expense']).optional(), icon: z.string().optional(), color: z.string().optional(), archived: z.boolean().optional() }],
  ['delete_category', 'ledger', 'removeCategory', 'delete', 'Delete an unused category (used ones are archived). Its budgets are removed.', { id }],
  ['list_budgets', 'ledger', 'budgets', 'read', 'Budgets with spent and left for the period containing a date.', { date: date.optional() }],
  ['save_budget', 'ledger', 'saveBudget', 'write', 'Create or change a spending limit. Omit category for all spending.', { id: id.optional(), category: name('Expense category'), amount: amount.optional(), period: z.enum(['weekly', 'monthly', 'yearly']).optional(), currency: z.string().optional() }],
  ['delete_budget', 'ledger', 'removeBudget', 'delete', 'Delete a budget.', { id }],
  ['list_recurring', 'ledger', 'recurring', 'read', 'Recurring income and expenses.', {}],
  ['add_recurring', 'ledger', 'saveRecurring', 'write', 'Add an entry that repeats. Dates already past are recorded immediately.', recurring],
  ['update_recurring', 'ledger', 'saveRecurring', 'write', 'Change or pause a recurring entry.', { id, ...optional(recurring) }],
  ['delete_recurring', 'ledger', 'removeRecurring', 'delete', 'Delete a recurring entry. Past transactions stay.', { id }],
  ['get_settings', 'ledger', 'settings', 'read', 'Main currency and exchange rates.', {}],
  ['save_settings', 'ledger', 'saveSettings', 'write', 'Change the main currency or exchange rates. rates replaces the whole table.', { currency: z.string().optional(), rates: z.record(z.string(), z.number()).optional().describe('Main-currency units for 1 unit of each other currency, e.g. {"USD": 120}') }],
  ['telegram_status', 'recap', 'status', 'read', 'Whether Telegram is connected, the recap schedule and the last error.', {}],
  ['preview_recap', 'recap', 'preview', 'read', 'The text of a daily or monthly recap, without sending it.', recapInput],
  ['send_recap', 'recap', 'send', 'write', "Send a daily or monthly recap to the owner's connected Telegram chat now.", recapInput],
];

const BRUD_HELP = `Run Brud text commands of the "money" kind. Several [CALL] blocks may go in one document; each one applies on its own.
Operations: add, update, list, summary, balances. delete is refused here: use delete_transaction.
On a "partial" result the successful commands are already saved, so resend only the failed ones.
Fields are "name: value" lines, for example:
[BRUD]
[CALL money add]
type: expense
amount: 450
wallet: Cash
category: Food
[END]
[/BRUD]`;

const INSTRUCTIONS = `Personal finance ledger. Amounts are decimals in the wallet's currency and dates are local YYYY-MM-DD.
Check list_wallets and list_categories before adding entries so names match. Tag client or project money with "project".
Report totals are in the main currency; if missingRates is not empty, those currencies are left out of totals.
Ask the user before deleting anything.`;

export function buildMcpServer(call) {
  const server = new McpServer({ name: 'brudos-finance', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  for (const [tool, exposure, method, access, description, inputSchema] of TOOLS) {
    server.registerTool(tool, {
      description,
      inputSchema,
      annotations: { readOnlyHint: access === 'read', destructiveHint: access === 'delete', openWorldHint: tool === 'send_recap' },
    }, async (input) => {
      try {
        const result = await call(CLAUDE, `finance.${exposure}`, method, input);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: `${error.code ?? 'ERROR'}: ${error.message}` }] };
      }
    });
  }
  server.registerTool('send_brud', {
    description: BRUD_HELP,
    inputSchema: { text: z.string().max(100_000).describe('A Brud document, from [BRUD] to [/BRUD]') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ text }) => {
    // The kernel's Router parses the text and checks every operation against Claude's capabilities.
    const result = await call(CLAUDE, 'syntax.route', 'route', text);
    return { isError: result.status !== 'success', content: [{ type: 'text', text: JSON.stringify(result) }] };
  });
  return server;
}
