// The whole app as a user and as Claude: HTTP API, MCP, and Telegram recaps against a stand-in Telegram.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { startApp } from '../src/host/app.mjs';
import { SCHEDULER, root, startKernel } from '../src/host/kernel.mjs';
import { dueDay, dueMonth } from '../src/participants/recap/recap.mjs';

const TOKEN = `123456789:${'a'.repeat(35)}`;

async function fakeTelegram(t) {
  const fake = { sent: [], updates: [], failing: false };
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const method = request.url.split('/').pop();
    let reply = { ok: true, result: {} };
    if (fake.failing) reply = { ok: false, description: 'Bad Request: chat not found' };
    else if (method === 'getMe') reply.result = { username: 'my_money_bot' };
    else if (method === 'getUpdates') reply.result = fake.updates;
    else if (method === 'sendMessage') fake.sent.push(JSON.parse(body));
    response.end(JSON.stringify(reply));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  fake.url = `http://127.0.0.1:${server.address().port}`;
  return fake;
}

const tempDir = () => mkdtemp(join(tmpdir(), 'finance-test-'));

/** Hooks run in order, and the kernel guards its state files until it has shut down. */
const cleanUp = (t, stop, dir) => t.after(async () => {
  await stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('due dates: a daily recap after its time, the monthly one on the 1st', () => {
  assert.equal(dueDay(new Date(2026, 11, 5, 20, 59), '21:00'), '2026-12-04');
  assert.equal(dueDay(new Date(2026, 11, 5, 21, 0), '21:00'), '2026-12-05');
  assert.equal(dueMonth(new Date(2026, 11, 1, 8, 59), '09:00'), '2026-10');
  assert.equal(dueMonth(new Date(2026, 11, 1, 9, 0), '09:00'), '2026-11');
  assert.equal(dueMonth(new Date(2027, 0, 15, 0, 0), '09:00'), '2026-12');
});

test('telegram: connect, send each due recap once, retry after a failure', async (t) => {
  const telegram = await fakeTelegram(t);
  const dataDir = await tempDir();
  const kernel = await startKernel({ dataDir, telegramApi: telegram.url });
  cleanUp(t, kernel.shutdown, dataDir);
  const owner = ['finance:read', 'finance:write', 'recap:read', 'recap:send', 'recap:settings'];
  const recap = (method, input) => kernel.call(owner, 'finance.recap', method, input);
  const tick = (now) => kernel.call(SCHEDULER, 'finance.recap', 'tick', { now: now.toISOString() });

  await kernel.call(owner, 'finance.ledger', 'saveTransaction', { type: 'expense', amount: 99, category: 'Food', note: 'tea' });
  await assert.rejects(recap('send', { kind: 'daily' }), { code: 'RECAP_NOT_CONNECTED' });

  const pending = await recap('setToken', { token: TOKEN });
  const code = new URL(pending.link).searchParams.get('start');
  const asClaude = ['finance:read', 'finance:write', 'recap:read', 'recap:send'];
  assert.equal((await recap('status')).link, pending.link);
  assert.equal((await kernel.call(asClaude, 'finance.recap', 'status')).link, null, 'Claude never sees the pairing link');
  telegram.updates = [{ message: { text: '/start wrong', chat: { id: 1, type: 'private' } } }];
  await assert.rejects(recap('verify'), { code: 'RECAP_NOT_CONNECTED' });
  telegram.updates.push({ message: { text: `/start ${code}`, chat: { id: 42, type: 'private', first_name: 'Owner' } } });
  const status = await recap('verify');
  assert.equal(status.chatName, 'Owner');
  assert.ok(!JSON.stringify(status).includes(TOKEN), 'the token is never returned');
  assert.equal(telegram.sent.length, 1);

  assert.deepEqual((await tick(new Date())).sent, [], 'connecting sends no old recap');

  const later = new Date();
  later.setFullYear(later.getFullYear() + 1, 2, 10);
  later.setHours(22, 0, 0, 0);
  telegram.failing = true;
  await assert.rejects(tick(later), { code: 'RECAP_TELEGRAM' });
  telegram.failing = false;
  assert.deepEqual((await tick(later)).sent, [], 'waits before retrying');
  const retry = new Date(later.getTime() + 6 * 60_000);
  assert.deepEqual((await tick(retry)).sent.map((item) => item.kind), ['daily', 'monthly']);
  assert.deepEqual((await tick(retry)).sent, [], 'never twice');
  assert.equal(telegram.sent.length, 3);
  assert.match(telegram.sent[1].text, /Daily recap/);
  assert.match(telegram.sent[2].text, /Monthly recap/);
  assert.equal(telegram.sent[2].chat_id, 42);

  await recap('send', { kind: 'daily' });
  assert.match(telegram.sent[3].text, /৳99\.00 Food · tea/);
  assert.equal(JSON.parse(await readFile(join(dataDir, 'telegram.json'), 'utf8')).chatId, 42);

  await assert.rejects(kernel.call(asClaude, 'finance.recap', 'setToken', { token: TOKEN }), { code: 'FINANCE_FORBIDDEN' });
});

test('starts again after a run that was killed and left its files read-only', async (t) => {
  const dataDir = await tempDir();
  const first = await startKernel({ dataDir });
  await first.shutdown();
  // What a kill leaves behind.
  await chmod(join(dataDir, 'kernel', 'identity.json'), 0o444);
  const second = await startKernel({ dataDir });
  cleanUp(t, second.shutdown, dataDir);
});

test('in the background, messages go to a log file', async (t) => {
  const dataDir = await tempDir();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src/server.mjs'), '--background'],
    { env: { ...process.env, PORT: '0', FINANCE_DATA: dataDir }, stdio: 'ignore' });
  cleanUp(t, async () => {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    // The kill leaves the shared config read-only, as at sign-out.
    await chmod(join(root, 'brud.config.json'), 0o644);
  }, dataDir);

  let log = '';
  for (let tries = 0; tries < 100 && !log.includes('/mcp'); tries += 1) {
    await new Promise((done) => setTimeout(done, 100));
    log = await readFile(join(dataDir, 'app.log'), 'utf8').catch(() => '');
  }
  assert.match(log, /Finance app:\s+http:\/\/127\.0\.0\.1:\d+/);
});

test('http and mcp share one ledger, and foreign callers are refused', async (t) => {
  const dataDir = await tempDir();
  const app = await startApp({ port: 0, dataDir, log: () => {} });
  const client = new Client({ name: 'test', version: '1.0.0' });
  cleanUp(t, async () => {
    await client.close();
    await app.close();
  }, dataDir);
  const post = (path, body, headers = {}) => fetch(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });

  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`)));
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'add_transaction'));
  assert.ok(!tools.some((tool) => /token|disconnect/.test(tool.name)));

  const added = await client.callTool({ name: 'add_transaction', arguments: { type: 'income', amount: 700, category: 'Project', project: 'Acme' } });
  assert.ok(!added.isError, added.content[0].text);
  const bad = await client.callTool({ name: 'add_transaction', arguments: { type: 'expense', amount: -5 } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /FINANCE_INVALID/);
  const changed = await client.callTool({ name: 'update_transaction', arguments: { id: JSON.parse(added.content[0].text).id, amount: 800 } });
  assert.equal(JSON.parse(changed.content[0].text).category, 'Project');

  const brud = async (operation, field) => {
    const text = ['[BRUD]', `[CALL money ${operation}]`, field, '[END]', '[/BRUD]'].join('\n');
    const reply = await client.callTool({ name: 'send_brud', arguments: { text } });
    return { isError: reply.isError, ...JSON.parse(reply.content[0].text) };
  };
  const listed = await brud('list', 'project: Acme');
  assert.equal(listed.isError, false);
  assert.equal(listed.operations[0].result.data.count, 1);
  const refused = await brud('delete', `id: ${listed.operations[0].result.data.items[0].id}`);
  assert.equal(refused.operations[0].status, 'permission_denied');
  // The web API must not become a second, unchecked way to route commands.
  assert.equal((await post('/api/ledger/dispatch', {})).status, 403);

  const overview = await (await post('/api/ledger/overview', {})).json();
  assert.equal(overview.result.total, 800);

  assert.equal((await post('/api/ledger/saveTransaction', { type: 'expense', amount: 'x' })).status, 400);
  assert.equal((await post('/api/ledger/nope', {})).status, 403);
  assert.equal((await post('/api/ledger/constructor', {})).status, 403);
  assert.equal((await post('/api/ledger/overview', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${app.url}/api/ledger/overview`, { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await fetch(`${app.url}/..%2f..%2fpackage.json`)).status, 404);
  const rebound = await new Promise((done) => httpRequest(`${app.url}/export.json`, { headers: { host: 'evil.example' } }, done).end());
  assert.equal(rebound.statusCode, 403);

  assert.match(await (await fetch(`${app.url}/export.csv`)).text(), /Acme/);
});
