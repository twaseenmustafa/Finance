// The host side of BrudOS: boot the composition and make host calls with an explicit set of capabilities.
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ExposedApiRegistryToken, bootKernel, provisionIdentityRegistryStorage } from '@brud/kernel';

export const root = resolve(import.meta.dirname, '../..');

/**
 * The owner at the web UI may do everything. Claude may not touch the Telegram connection, and
 * lacks `finance:delete`, which Brud `money delete` commands require (its MCP delete tools are separate).
 */
export const OWNER = Object.freeze(['finance:read', 'finance:write', 'finance:delete', 'recap:read', 'recap:send', 'recap:settings']);
export const CLAUDE = Object.freeze(['finance:read', 'finance:write', 'recap:read', 'recap:send']);
export const SCHEDULER = Object.freeze(['recap:send']);

/**
 * While it runs, the kernel marks its config and identity files read-only, and only a clean shutdown undoes that.
 * After a kill or power cut the mark stays and Windows refuses the next boot, so a new run clears it first.
 * Call this only when no other copy of the app is using the same files (the web host holds the port by then).
 */
function clearStaleLocks(...files) {
  for (const file of files) if (existsSync(file)) chmodSync(file, 0o644);
}

export async function startKernel({ dataDir = join(root, 'data'), currency, telegramApi } = {}) {
  const state = join(dataDir, 'kernel');
  mkdirSync(state, { recursive: true });
  const identity = join(state, 'identity.json');
  const config = join(root, 'brud.config.json');
  clearStaleLocks(config, identity);
  if (!existsSync(identity)) provisionIdentityRegistryStorage(identity);

  const kernel = await bootKernel(config, {
    options: {
      'identity.registry.path': identity,
      'router.root': state,
      'ledger.db': join(dataDir, 'ledger.db'),
      'recap.file': join(dataDir, 'telegram.json'),
      ...(currency ? { 'ledger.currency': currency } : {}),
      ...(telegramApi ? { 'recap.telegramApi': telegramApi } : {}),
    },
  });
  if (kernel.abandoned.length > 0) {
    const reasons = kernel.abandoned.map((item) => `${item.path}: ${item.reason}`).join('; ');
    await kernel.shutdown();
    throw new Error(`participants were left out of the boot: ${reasons}`);
  }

  /** One host call: resolve the exposure as this caller and run one of the methods its capabilities earned. */
  const call = (capabilities, exposure, method, input) =>
    kernel.runHostCall({ capabilities: [...capabilities] }, async () => {
      const registry = kernel.requestAccess({ callerId: 'finance.host', tier: 'core', options: {} }, ExposedApiRegistryToken);
      const handle = registry.resolve(exposure);
      if (handle === null || !Object.hasOwn(handle, method)) {
        throw Object.assign(new Error(`${exposure}.${method} is not available to this caller`), { code: 'FINANCE_FORBIDDEN' });
      }
      return await handle[method](input);
    });

  return { call, shutdown: () => kernel.shutdown() };
}
