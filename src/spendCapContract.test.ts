import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT_CODES, classifyError, exitCodeFor, suggestionFor } from './agentContract.js';

// B10 (WS-H 2026-12-17): a per-period spend limit on the key is money-shaped
// (exit 4), but the recovery is waiting for the reset or raising the limit in
// the web app — never "add credits", which would not lift it.

test('spend_cap_reached exits 4 (insufficient_credits family)', () => {
  assert.equal(classifyError({ code: 'spend_cap_reached', status: 402 }), 'insufficient_credits');
  assert.equal(exitCodeFor({ code: 'spend_cap_reached' }), EXIT_CODES.insufficient_credits);
});

test('the suggestion points at the reset and the web app, not at buying credits', () => {
  const s = suggestionFor({ code: 'spend_cap_reached', status: 402 });
  assert.match(s, /spend limit/);
  assert.match(s, /dashboard\/console\/keys/);
  assert.doesNotMatch(s, /genfire credits/);
});
