// finance.ledger: owns the money data and decides who may read or change it.
import { byCapability, defineParticipant } from '@brud/sdk/participant';

import { MONEY_KIND, dispatch } from './commands.mjs';
import { openLedger } from './store.mjs';

/** One capability's part of the handle: exactly the ledger methods of that group. */
const surface = (group) => (ctx) =>
  Object.fromEntries(Object.entries(ctx.instance.ledger[group]).map(([name, method]) => [name, (input) => method(input)]));

const define = defineParticipant({
  id: 'finance.ledger',
  create: (ctx) => {
    const ledger = openLedger(ctx.bootOptions['ledger.db'], ctx.bootOptions['ledger.currency']);
    return { ledger, dispose: () => ledger.close() };
  },
  exposes: {
    'finance.ledger': {
      scope: 'any',
      handle: byCapability({ 'finance:read': surface('read'), 'finance:write': surface('write') }),
    },
    // Only the Router (official) may call this: it vouches for who sent the command.
    'finance.ledger.dispatch': {
      scope: 'any',
      policy: { policyVersion: 2, official: true },
      handle: (_caller, ctx) => ({ dispatch: (operation) => dispatch(ctx.instance.ledger, operation) }),
    },
  },
  kinds: [MONEY_KIND],
});

export function createService(context) {
  context.declareContextFields('ledger', [
    { name: 'ledger.db', type: 'string', required: true, description: 'SQLite file for the ledger, or :memory:' },
    { name: 'ledger.currency', type: 'string', required: false, description: 'Main currency of a new ledger (default BDT)' },
  ]);
  return define(context);
}
