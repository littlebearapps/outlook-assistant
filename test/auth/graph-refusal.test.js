/** Which tokens Graph refused, when replies come back out of order (#547). */
let refusal;
beforeEach(() => {
  jest.resetModules();
  refusal = require('../../auth/graph-refusal');
});

test.each([
  ['refusal', 401],
  ['success', 200],
])('a late %s for an old token keeps the current refusal', (_, late) => {
  refusal.noteGraphStatus('new', 401);
  refusal.noteGraphStatus('old', late);
  expect(refusal.wasRefused('new')).toBe(true);
});

test('only a success for the same token clears it', () => {
  refusal.noteGraphStatus('old', 401);
  refusal.noteGraphStatus('new', 401);
  refusal.noteGraphStatus('new', 200);
  expect(refusal.wasRefused('new')).toBe(false);
  expect(refusal.wasRefused('old')).toBe(true);
});

test('a renewal drops the replaced token, and old ones are forgotten', () => {
  refusal.noteGraphStatus('t0', 401);
  refusal.noteRenewal({ access_token: 't0' }, 't1');
  expect(refusal.wasRefused('t0')).toBe(false);
  for (let i = 1; i <= 20; i++) refusal.noteGraphStatus(`t${i}`, 401);
  expect(refusal.wasRefused('t1')).toBe(false);
  expect(refusal.wasRefused('t20')).toBe(true);
});
