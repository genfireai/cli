import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { CONSENT_CREDITS, bundleBody, registerEmployeesCommand, registerMemoryCommand, taskConsentReason } from './employees.js';

test('genfire employees and genfire memory carry their subcommands', () => {
  const program = new Command();
  registerEmployeesCommand(program);
  registerMemoryCommand(program);
  const sub = (name: string) => program.commands.find((c) => c.name() === name)!.commands.map((c) => c.name());
  for (const n of ['list', 'templates', 'get', 'create', 'update', 'task', 'wait', 'report']) assert.ok(sub('employees').includes(n), n);
  for (const n of ['get', 'save', 'forget', 'prefs']) assert.ok(sub('memory').includes(n), n);
});

test('D2: recurring, autopilot and over-150 tasks need --yes; a one-off within 150 does not', () => {
  assert.equal(taskConsentReason({ cadence: 'once' }), null);
  assert.equal(taskConsentReason({ cadence: 'once', maxCredits: CONSENT_CREDITS }), null);
  assert.match(taskConsentReason({ cadence: 'daily' })!, /recurring/);
  assert.match(taskConsentReason({ autoApprove: true })!, /auto-approve/);
  assert.match(taskConsentReason({ maxCredits: CONSENT_CREDITS + 1 })!, /over 150/);
});

test('bundle flags map to the API body; bad policy levels are usage errors', () => {
  assert.deepEqual(
    bundleBody({ name: 'Ads', budget: '500', spend: 'ask', publish: 'never', brand: 'none', weeklyReport: 'email,slack' }),
    {
      name: 'Ads', monthly_budget: 500, brand_id: null, tool_policy: { spend: 'ask', publish: 'never' },
      weekly_report: { enabled: true, channels: { in_app: false, email: true, slack: true } },
    },
  );
  assert.deepEqual(bundleBody({ weeklyReport: 'off' }), { weekly_report: { enabled: false } });
  assert.deepEqual(bundleBody({ weeklyReport: 'on' }), { weekly_report: { enabled: true } });
  assert.throws(() => bundleBody({ spend: 'sometimes' }), /--spend must be one of/);
  assert.throws(() => bundleBody({ budget: '-5' }), /--budget/);
});
