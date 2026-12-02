# Architecture

## Shape

```text
browser ──► /api/*  ─┐
Claude  ──► /mcp    ─┼─► host (src/host) ──► BrudOS kernel ──► finance.ledger ──► data/ledger.db
timer ──────────────┘                                    └──► finance.recap  ──► Telegram
                                                                   │
                                                                   └─ reads finance.ledger as itself
```

One Node process holds one kernel. The browser, Claude and the timer never touch the database; each request is one BrudOS host call carrying only the capabilities of that kind of caller.

## Who may call what

| Caller | Capabilities |
|---|---|
| Web UI (you) | `finance:read`, `finance:write`, `finance:delete`, `recap:read`, `recap:send`, `recap:settings` |
| Claude (MCP) | `finance:read`, `finance:write`, `recap:read`, `recap:send` |
| Recap timer | `recap:send` |
| `finance.recap` itself | `finance:read` |

The lists are in `src/host/kernel.mjs`. Each participant builds its handle with `byCapability`, so a method a caller has not earned does not exist on its handle.

## The `money` kind

`finance.ledger` owns it (`src/participants/ledger/commands.mjs`). Brud text goes to the kernel's `syntax.route`; the Router checks each operation's permission, then calls `finance.ledger.dispatch`, which only official callers (the Router) may resolve. `delete` needs `finance:delete`. Claude does not hold it, so `delete` through `send_brud` is refused. The ledger's ordinary handle does not look at `finance:delete`: Claude's `delete_*` MCP tools work through `finance:write`.

This separates what each *interface* offers. It does not defend against software running on your computer: anything local can call the UI's API, and anything that can read your files can read `data/`.

## Rules the code keeps

- Money is stored as whole minor units (paisa, cents). Input with too many decimals is refused, not rounded.
- Ledger methods are synchronous, because a BrudOS handle is only valid inside the call chain that resolved it.
- Recurring entries are written by the ledger when it is next read, inside one database transaction, so they appear once however long the app was off.
- A recap is marked as sent only after Telegram accepts it. Failures retry after five minutes.
- The HTTP host refuses unknown `Host` and `Origin` headers and non-JSON writes, which stops other websites from reaching it.

## Official participants

Both participants are declared `"official": true`: they need the file system and the network, which only official code gets. The owner approved this. Any new participant needs the owner's approval before it is declared official.

## Windows note

While running, the kernel marks `brud.config.json` and its identity file read-only and restores them on a clean shutdown. If the app is killed, the mark stays, and Windows would refuse the next boot. `src/host/kernel.mjs` clears it before booting, after the web host has claimed its port. To edit the config by hand after a kill, clear the read-only flag or start and stop the app once.
