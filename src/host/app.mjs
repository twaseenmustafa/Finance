// The web host: the UI, its JSON API, the MCP endpoint and the recap timer, all on 127.0.0.1.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { OWNER, SCHEDULER, root, startKernel } from './kernel.mjs';
import { buildMcpServer } from './mcp.mjs';

const PAGES = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

const HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

const MAX_BODY = 1_000_000;

const send = (response, status, type, body, extra = {}) => {
  response.writeHead(status, { ...HEADERS, 'content-type': `${type}; charset=utf-8`, ...extra });
  response.end(body);
};
const json = (response, status, value) => send(response, status, 'application/json', JSON.stringify(value));
const refuse = (response, status, message, code = 'HTTP_REFUSED') => json(response, status, { error: { code, message } });

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('request is too large'), { status: 413 });
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('the body is not valid JSON'), { status: 400 });
  }
  if (value === null || typeof value !== 'object') throw Object.assign(new Error('the body must be a JSON object'), { status: 400 });
  return value;
}

export async function startApp({ port = 4747, dataDir, currency, telegramApi, tickMs = 60_000, log = console.error } = {}) {
  let kernel;
  let hosts = [];

  async function mcp(request, response) {
    // Stateless: a fresh server and transport per request, so there are no sessions to manage.
    if (request.method !== 'POST') return refuse(response, 405, 'use POST');
    const body = await readJson(request);
    const server = buildMcpServer(kernel.call);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }

  async function download(response, path, params) {
    const day = new Date().toISOString().slice(0, 10);
    const attach = (name) => ({ 'content-disposition': `attachment; filename="${name}"` });
    if (path === '/export.csv') {
      const csv = await kernel.call(OWNER, 'finance.ledger', 'exportCsv', Object.fromEntries(params));
      // The byte order mark lets Excel read Bangla and emoji correctly.
      return send(response, 200, 'text/csv', `﻿${csv}`, attach(`finance-${day}.csv`));
    }
    const data = await kernel.call(OWNER, 'finance.ledger', 'exportData', {});
    return send(response, 200, 'application/json', JSON.stringify(data, null, 2), attach(`finance-${day}.json`));
  }

  async function handle(request, response) {
    // A website that points its own domain at 127.0.0.1 would arrive with a foreign Host; other origins are refused too.
    if (kernel === undefined) return refuse(response, 503, 'the app is still starting');
    const { host, origin } = request.headers;
    if (!hosts.includes(host)) return refuse(response, 403, 'unknown host');
    if (origin !== undefined && !hosts.some((name) => origin === `http://${name}`)) return refuse(response, 403, 'unknown origin');
    const url = new URL(request.url, `http://${host}`);

    if (url.pathname === '/mcp') return mcp(request, response);

    const api = /^\/api\/(ledger|recap)\/([A-Za-z]+)$/.exec(url.pathname);
    if (api) {
      if (request.method !== 'POST') return refuse(response, 405, 'use POST');
      if (!request.headers['content-type']?.startsWith('application/json')) return refuse(response, 415, 'send application/json');
      const input = await readJson(request);
      const result = await kernel.call(OWNER, `finance.${api[1]}`, api[2], input);
      return json(response, 200, { result });
    }

    if (request.method !== 'GET') return refuse(response, 405, 'use GET');
    if (url.pathname === '/export.csv' || url.pathname === '/export.json') return download(response, url.pathname, url.searchParams);
    if (!Object.hasOwn(PAGES, url.pathname)) return refuse(response, 404, 'not found');
    const [file, type] = PAGES[url.pathname];
    return send(response, 200, type, await readFile(join(root, 'public', file)));
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      const expected = error.status ?? (/^(FINANCE|RECAP)_/.test(error.code ?? '') ? (error.code === 'FINANCE_NOT_FOUND' ? 404 : error.code === 'FINANCE_FORBIDDEN' ? 403 : 400) : null);
      if (expected === null) log(error);
      if (response.headersSent) return response.end();
      return refuse(response, expected ?? 500, expected === null ? 'something went wrong, see the server log' : error.message, error.code);
    });
  });

  // The port is claimed before the kernel boots, so a second copy stops here without touching any files.
  await new Promise((done, failed) => {
    server.once('error', failed);
    server.listen(port, '127.0.0.1', done);
  });
  const bound = server.address().port;
  hosts = [`127.0.0.1:${bound}`, `localhost:${bound}`];
  try {
    kernel = await startKernel({ dataDir, currency, telegramApi });
  } catch (error) {
    server.close();
    throw error;
  }

  let lastFailure = '';
  const tick = async () => {
    try {
      const { sent } = await kernel.call(SCHEDULER, 'finance.recap', 'tick', {});
      for (const item of sent) log(`sent the ${item.kind} recap for ${item.date}`);
      lastFailure = '';
    } catch (error) {
      if (error.message !== lastFailure) log(`recap not sent: ${error.message}`);
      lastFailure = error.message;
    }
  };
  const timer = setInterval(tick, tickMs);
  tick();

  return {
    url: `http://127.0.0.1:${bound}`,
    async close() {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await kernel.shutdown();
    },
  };
}
