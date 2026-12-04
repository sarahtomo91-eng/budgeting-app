const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../js/core.js');
const I = require('../js/import.js');

test('normalise cleans what Claude returns', () => {
  const s = C.defaultState();
  const rows = I.normalise([
    { date: '2026-12-01T10:00', description: ' Netflix ', amount: -12.99, categoryId: 'subscriptions', include: true, bankId: 'tx_1 /x' },
    { date: 'yesterday', description: 'bad date', amount: 5 },
    { date: '2026-12-02', description: 'zero', amount: 0 },
    { date: '2026-12-02', description: 'Unknown cat', amount: 3, categoryId: 'made_up' },
    { date: '2026-12-03', description: 'Amex', amount: 400, categoryId: 'amex_unsorted' },
  ], s);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { date: '2026-12-01', description: 'Netflix', amount: 12.99, categoryId: 'subscriptions', include: true, reason: '', bankId: 'tx_1x' });
  assert.equal(rows[1].categoryId, 'other');
  assert.equal(rows[2].categoryId, 'amex_unsorted');
  assert.throws(() => I.normalise({}, s));
});

test('markDuplicates spots entries already in the app', () => {
  const s = C.defaultState();
  s.transactions = [
    { id: 'monzo_tx_1', type: 'expense', amount: 12.99, walletId: 'gbp_card', date: '2026-12-01' },
    { id: 'm2', type: 'expense', amount: 37.7, walletId: 'gbp_card', date: '2026-12-02' },
  ];
  const wallet = C.walletById(s, 'gbp_card');
  const rows = I.markDuplicates([
    { date: '2026-12-05', amount: 1, bankId: 'tx_1' },
    { date: '2026-12-02', amount: 37.7, bankId: '' },
    { date: '2026-12-02', amount: 37.71, bankId: 'tx_3' },
  ], s, wallet, 'monzo');
  assert.deepEqual(rows.map((r) => r.duplicate), [true, true, false]);
  assert.equal(rows[2].id, 'monzo_tx_3');
  assert.equal(rows[1].id, null);
});

test('the prompt names the account, the rules and the categories', () => {
  const s = C.defaultState();
  const p = I.buildPrompt(s, C.walletById(s, 'gbp_card'), { text: 'ROWS', kind: 'csv' });
  assert.match(p, /currency GBP/);
  assert.match(p, /own transfer/);
  assert.match(p, /groceries: Groceries/);
  assert.match(p, /ROWS$/);
});
