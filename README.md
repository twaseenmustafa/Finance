# Finance

A small personal finance app that runs on your own computer. You use it in the browser; Claude uses it over MCP; Telegram gets your recaps. Built on [BrudOS](https://github.com/rahatarch/brud).

![The Overview page: balance per wallet, income and spending for the month, quick add, spending by category, a six-month cash flow chart, budgets and recent entries](docs/screenshot.png)

*The Overview page, shown with made-up sample data.*

## Start it

Needs Node.js 22.13 or newer. On a fresh copy, run `npm install` once first.

```powershell
npm start
```

Open <http://127.0.0.1:4747>. The app, Claude's access and the recaps work only while it is running, so either keep that terminal open or turn on auto-start.

### Start automatically (Windows)

```powershell
npm run autostart
```

This adds a shortcut named **BrudOS Finance** to your Startup folder and starts the app now, with no window. From then on it starts each time you sign in; you do not need `npm start`. Messages go to `data/app.log`.

To turn it off and stop the running copy:

```powershell
npm run autostart -- off
```

- After changing the code, run `off` and then `autostart` again to restart.
- If you move this folder, run `npm run autostart` again from the new place.
- It uses the default port and data folder, not `PORT` or `FINANCE_DATA` set in a terminal.
- Recaps are not sent while the computer is off, asleep or signed out.

## Using it

| Page | What you do there |
|---|---|
| **Overview** | Balance, this month's income, expense and net, quick add, charts, budgets, recent entries |
| **Activity** | Search and filter every entry, edit or delete, export the filtered list as CSV |
| **Projects** | Money received, spent and left over per project or client |
| **Plan** | Weekly, monthly or yearly budgets, and recurring income and bills |
| **Settings** | Wallets, categories, currencies and rates, Telegram, Claude, full export |

- Press **N** anywhere to add an entry. **Enter** saves it.
- To track a project's payments, type its name in **Project** when you add the entry.
- Moving money between wallets is a **Transfer**; it is not counted as income or spending.
- Main currency is BDT. For a wallet in another currency, set its rate in Settings, or totals leave it out and say so.

## Claude

[`.mcp.json`](.mcp.json) in this folder tells Claude Code about the app. With the app running, open a new Claude Code session in this folder and approve the **finance** server when asked.

To use it from every folder instead, if you have the `claude` command installed:

```powershell
claude mcp add --transport http --scope user finance http://127.0.0.1:4747/mcp
```

If you change the port, change it in `.mcp.json` too. Then ask, for example: "I got 25,000 from the Acme website project today", or "How much did I spend on food this month?"

Claude can read, add, change and delete entries, wallets, categories, budgets, recurring entries and exchange rates, and can send a recap. It cannot see or change the Telegram connection.

## Brud text commands

The app owns the BrudOS kind `money`:

```text
[BRUD]
[CALL money add]
type: expense
amount: 450
wallet: Cash
category: Food
[END]
[/BRUD]
```

| Operation | Fields | Needs |
|---|---|---|
| `add` | `type`, `amount` (required), `wallet`, `category`, `date`, `note`, `project`, `toWallet`, `toAmount` | `finance:write` |
| `update` | `id` (required) and any `add` field | `finance:write` |
| `delete` | `id` (required) | `finance:delete` |
| `list` | `from`, `to`, `type`, `wallet`, `category`, `project`, `search`, `limit`, `offset` | `finance:read` |
| `summary` | `from`, `to` | `finance:read` |
| `balances` | none | `finance:read` |

- `wallet` may be left out only while you have one wallet.
- Each command applies on its own. If a result says `partial`, the successful ones are saved: resend only the failed ones.
- Budgets, categories, wallets, recurring entries, settings and recaps have no text commands.

From a terminal, put the commands in a file:

```powershell
npm run call -- --file examples/money.brud
```

This can read and write but not delete. Add `--cap finance:delete` to allow deleting. Claude sends the same commands with its `send_brud` tool, where `delete` is always refused; its separate `delete_transaction` tool can still delete.

## Telegram recaps

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token.
2. In **Settings → Telegram recaps**, paste the token and save.
3. Open the bot link that appears, press **Start**, then press **I pressed Start** in the app.

The daily recap goes out at 21:00 and the monthly one at 09:00 on the 1st, covering the month before. Change either time in Settings. They are sent while the app is running. After a gap, only the latest missed daily and monthly recap are sent.

## Your data

Everything is in `data/` (ignored by git): `ledger.db` holds your money records and `telegram.json` holds the bot token in plain text. To back up, stop the app and copy that folder.

The app listens only on this computer (`127.0.0.1`) and has no password: any program or user on this computer can reach it. Do not expose the port to a network.

## How it is built

| Path | What it is |
|---|---|
| `brud.config.json` | The BrudOS composition: seven kernel services and the two participants below |
| `src/participants/ledger/` | `finance.ledger`: storage, money rules and the `money` kind. Capabilities `finance:read`, `finance:write`, `finance:delete` |
| `src/participants/recap/` | `finance.recap`: recap text and Telegram. Capabilities `recap:read`, `recap:send`, `recap:settings` |
| `src/host/` | The host: boots the kernel, serves the web UI and API, the MCP endpoint and the recap timer |
| `public/` | The web UI, plain HTML, CSS and JavaScript with no build step |
| `test/` | Tests on a real kernel |

See [docs/architecture.md](docs/architecture.md) for who may call what.

## Commands

| Command | Does |
|---|---|
| `npm start` | Runs the app. `PORT` and `FINANCE_DATA` change the port and data folder |
| `npm run autostart` | Runs it hidden at every Windows sign-in; `-- off` undoes that |
| `npm test` | Runs the tests |
| `npm run check` | Boots the composition in a scratch state and reports problems |
| `npm run doctor` | Checks this machine and the composition |

## Not included

Bank sync, shared wallets, receipt photos, importing from a file, recurring transfers and Telegram commands for adding entries. There is no daemon setup; the app embeds the kernel.
