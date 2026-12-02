// finance.recap: writes daily and monthly recaps from the ledger and delivers them to Telegram.
// It reads the ledger as itself, with only `finance:read`.
import { byCapability, defineParticipant } from '@brud/sdk/participant';

import { createRecap } from './recap.mjs';

function ledgerFor(ctx) {
  const ledger = ctx.resolve('finance.ledger');
  if (ledger === null) throw Object.assign(new Error('the ledger is not available'), { code: 'RECAP_NO_LEDGER' });
  return ledger;
}

const define = defineParticipant({
  id: 'finance.recap',
  requests: ['finance:read'],
  create: (ctx) => createRecap(ctx.bootOptions['recap.file'], ctx.bootOptions['recap.telegramApi']),
  exposes: {
    'finance.recap': {
      scope: 'any',
      handle: byCapability({
        'recap:read': (ctx) => ({
          status: () => ctx.instance.status(),
          preview: (input) => ({ text: ctx.instance.compose(ledgerFor(ctx), input) }),
        }),
        'recap:send': (ctx) => ({
          send: (input) => ctx.instance.send(ledgerFor(ctx), input),
          tick: (input) => ctx.instance.tick(ledgerFor(ctx), input),
        }),
        // Declared last on purpose: byCapability merges in this order, so the owner's status replaces the plain one.
        'recap:settings': (ctx) => ({
          status: () => ctx.instance.status({ pairing: true }),
          setToken: (input) => ctx.instance.setToken(input),
          verify: () => ctx.instance.verify(),
          schedule: (input) => ctx.instance.schedule(input),
          disconnect: () => ctx.instance.disconnect(),
        }),
      }),
    },
  },
});

export function createService(context) {
  context.declareContextFields('recap', [
    { name: 'recap.file', type: 'string', required: true, description: 'File holding Telegram settings, or :memory:' },
    { name: 'recap.telegramApi', type: 'string', required: false, description: 'Telegram Bot API base URL' },
  ]);
  return define(context);
}
