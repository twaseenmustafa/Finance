// `npm start`: runs the finance app on this computer. `--background` is how the sign-in shortcut runs it.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';

import { startApp } from './host/app.mjs';
import { root } from './host/kernel.mjs';

const port = Number(process.env.PORT ?? 4747);
const dataDir = process.env.FINANCE_DATA || join(root, 'data');

if (process.argv.includes('--background')) {
  // There is no window to read, so messages go to a file.
  mkdirSync(dataDir, { recursive: true });
  const write = (...parts) => appendFileSync(join(dataDir, 'app.log'), `${new Date().toISOString()} ${format(...parts)}\n`);
  console.log = write;
  console.error = write;
  process.on('uncaughtException', (error) => {
    write(error);
    process.exit(1);
  });
}

let app;
try {
  app = await startApp({
    port,
    dataDir,
    currency: process.env.FINANCE_CURRENCY || undefined,
    telegramApi: process.env.TELEGRAM_API || undefined,
  });
} catch (error) {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${port} is already in use. The app is probably already running (open http://127.0.0.1:${port}). To stop the background copy: npm run autostart -- off`
    : error);
  process.exit(1);
}

console.log(`Finance app:   ${app.url}`);
console.log(`Claude (MCP):  ${app.url}/mcp`);

// SIGHUP and SIGBREAK are what Windows sends when the terminal window closes or on Ctrl+Break.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.once(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
