/**
 * `to` and `from` never find less than v3.14.2 did (#413 O1).
 *
 * v3.14.2's classification, server-side filters and local matchers are
 * ported below as a reference oracle. For every value class built from every
 * person (whole addresses, `@` plus an address, partial addresses, domains,
 * names, stray `@`s, padding, mixed case), the current code must match a
 * superset of what v3.14.2 matched:
 * - locally (`filterFromClientSide`, `filterToClientSide`), and
 * - server-side (`buildFromFilter`, `buildToFilter`), evaluated here with
 *   Graph's semantics: `contains` and `eq` ignore case.
 */
const {
  buildFromFilter,
  buildToFilter,
  filterFromClientSide,
  filterToClientSide,
} = require('../../email/search');

// ── v3.14.2 (main at a622632, email/search.js), ported verbatim ──
const esc = (s) => (s ? s.replace(/'/g, "''") : s);
function v3142Classify(val) {
  if (val.startsWith('@')) return 'domain';
  if (!val.includes('@') && val.includes('.')) return 'domain';
  if (val.includes('@')) return 'email';
  return 'name';
}
function v3142FromFilter(val) {
  const type = v3142Classify(val);
  if (type === 'domain') {
    const domain = val.startsWith('@') ? val : `@${val}`;
    return `contains(from/emailAddress/address, '${esc(domain.substring(1))}')`;
  } else if (type === 'email') {
    return `from/emailAddress/address eq '${esc(val)}'`;
  }
  const escaped = esc(val);
  return `(contains(from/emailAddress/name, '${escaped}') or contains(from/emailAddress/address, '${escaped}'))`;
}
function v3142ToFilter(val) {
  const type = v3142Classify(val);
  if (type === 'domain') {
    const domain = val.startsWith('@') ? val : `@${val}`;
    return `toRecipients/any(r: contains(r/emailAddress/address, '${esc(
      domain.substring(1)
    )}'))`;
  } else if (type === 'email') {
    return `toRecipients/any(r: r/emailAddress/address eq '${esc(val)}')`;
  }
  const escaped = esc(val);
  return `toRecipients/any(r: contains(r/emailAddress/name, '${escaped}') or contains(r/emailAddress/address, '${escaped}'))`;
}
function v3142ToLocal(messages, toValue) {
  const toLower = toValue.toLowerCase();
  return messages.filter((m) =>
    (m.toRecipients || []).some((r) => {
      const addr = (r.emailAddress?.address || '').toLowerCase();
      const name = (r.emailAddress?.name || '').toLowerCase();
      return addr.includes(toLower) || name.includes(toLower);
    })
  );
}
function v3142FromLocal(messages, fromValue) {
  const type = v3142Classify(fromValue);
  if (type === 'domain') {
    const domain = (
      fromValue.startsWith('@') ? fromValue.slice(1) : fromValue
    ).toLowerCase();
    return messages.filter((m) =>
      (m.from?.emailAddress?.address || '').toLowerCase().includes(domain)
    );
  }
  if (type === 'email') {
    const needle = fromValue.toLowerCase();
    return messages.filter(
      (m) => (m.from?.emailAddress?.address || '').toLowerCase() === needle
    );
  }
  const needle = fromValue.toLowerCase();
  return messages.filter(
    (m) =>
      (m.from?.emailAddress?.name || '').toLowerCase().includes(needle) ||
      (m.from?.emailAddress?.address || '').toLowerCase().includes(needle)
  );
}

// ── Graph's evaluation of the filter shapes both versions send ──
const unesc = (s) => s.replace(/''/g, "'");
const has = (field, needle) =>
  (field || '').toLowerCase().includes(unesc(needle).toLowerCase());
const same = (field, needle) =>
  (field || '').toLowerCase() === unesc(needle).toLowerCase();
const Q = "((?:[^']|'')*)"; // one escaped OData string body
const FROM_SHAPES = [
  [
    new RegExp(`^contains\\(from/emailAddress/address, '${Q}'\\)$`),
    (e, [v]) => has(e.address, v),
  ],
  [
    new RegExp(`^from/emailAddress/address eq '${Q}'$`),
    (e, [v]) => same(e.address, v),
  ],
  [
    new RegExp(
      `^\\(contains\\(from/emailAddress/name, '${Q}'\\) or contains\\(from/emailAddress/address, '${Q}'\\)\\)$`
    ),
    (e, [n, a]) => has(e.name, n) || has(e.address, a),
  ],
];
const TO_SHAPES = [
  [
    new RegExp(
      `^toRecipients/any\\(r: contains\\(r/emailAddress/address, '${Q}'\\)\\)$`
    ),
    (e, [v]) => has(e.address, v),
  ],
  [
    new RegExp(`^toRecipients/any\\(r: r/emailAddress/address eq '${Q}'\\)$`),
    (e, [v]) => same(e.address, v),
  ],
  [
    new RegExp(
      `^toRecipients/any\\(r: contains\\(r/emailAddress/name, '${Q}'\\) or contains\\(r/emailAddress/address, '${Q}'\\)\\)$`
    ),
    (e, [n, a]) => has(e.name, n) || has(e.address, a),
  ],
];
function graphEval(filter, shapes, messages, people) {
  for (const [re, test] of shapes) {
    const m = filter.match(re);
    if (m) {
      const args = m.slice(1);
      return messages.filter((msg) =>
        people(msg).some((e) => test(e.emailAddress || {}, args))
      );
    }
  }
  throw new Error(`Unknown filter shape: ${filter}`);
}
const graphFrom = (filter, messages) =>
  graphEval(filter, FROM_SHAPES, messages, (m) => [m.from]);
const graphTo = (filter, messages) =>
  graphEval(filter, TO_SHAPES, messages, (m) => m.toRecipients || []);

// ── Mailbox: one person per message, as the sender and the only recipient ──
const PEOPLE = [
  ['Bob Jones', 'bob@x.com'],
  ['Bobby B', 'bbob@x.com'],
  ['BOB', 'Bob@X.com'],
  ['Alice', 'alice@mail.example.com'],
  ['Team example.com', 'x@y.org'],
  ['J. Smith', 'jsmith@corp.com'],
  ['M.J. Watson', 'mj@w.org'],
  ['Acme Co.', 'hello@acme-mail.net'],
  ['Hotel Sol via Booking.com', 'noreply@guest.example.net'],
  ['José García', 'jose@uni.es'],
  ['Müller', 'x@mail.münchen.de'],
  ['Underscore', 'y@my_host.example.com'],
  ["D'Angelo", "z@d'angelo.com"],
  ['@handle', 'h@handle.io'],
  ['first.last', 'first.last@corp.com'],
  ['bob@x.com', 'other@z.com'], // an address as the display name
  ['', 'noname@x.com'],
];
const rows = PEOPLE.map(([name, address], i) => ({
  id: `p${i}`,
  from: { emailAddress: { name, address } },
  toRecipients: [{ emailAddress: { name, address } }],
}));
const ids = (list) => list.map((m) => m.id);

// ── Value classes, built from each person ──
const parent = (domain) => domain.split('.').slice(1).join('.') || domain;
const SHAPES = {
  address: (n, a) => a,
  'address upper': (n, a) => a.toUpperCase(),
  'address mixed case': (n, a) =>
    [...a].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join(''),
  '@ + address': (n, a) => `@${a}`,
  '@ + address upper': (n, a) => `@${a.toUpperCase()}`,
  '@@ + address': (n, a) => `@@${a}`,
  'address + @': (n, a) => `${a}@`,
  'local@': (n, a) => `${a.split('@')[0]}@`,
  'local@ + partial domain': (n, a) => a.slice(0, a.indexOf('@') + 3),
  'local part': (n, a) => a.split('@')[0],
  '@local': (n, a) => `@${a.split('@')[0]}`,
  '@domain': (n, a) => `@${a.split('@')[1]}`,
  '@@domain': (n, a) => `@@${a.split('@')[1]}`,
  'bare domain': (n, a) => a.split('@')[1],
  '@parent domain': (n, a) => `@${parent(a.split('@')[1])}`,
  'bare parent domain': (n, a) => parent(a.split('@')[1]),
  'domain upper': (n, a) => a.split('@')[1].toUpperCase(),
  'leading space + address': (n, a) => ` ${a}`,
  'trailing space + address': (n, a) => `${a} `,
  'padded address': (n, a) => `  ${a}  `,
  'leading space + @domain': (n, a) => ` @${a.split('@')[1]}`,
  '@domain + trailing space': (n, a) => `@${a.split('@')[1]} `,
  '@ + space + address': (n, a) => `@ ${a}`,
  name: (n) => n,
  'name lower': (n) => n.toLowerCase(),
  'name upper': (n) => n.toUpperCase(),
  'first word of name': (n) => n.split(' ')[0],
  'last word of name': (n) => n.split(' ').pop(),
  '@ + name': (n) => `@${n}`,
  'padded name': (n) => ` ${n} `,
  'name <address>': (n, a) => `${n} <${a}>`,
};
const FIXED = ['@', '@@', '@@x', '@ ', ' @', 'x', '.', '.com', 'x.com.', '@.'];

const cases = [];
for (const [cls, make] of Object.entries(SHAPES)) {
  for (const [name, address] of PEOPLE) {
    const value = make(name, address);
    if (value && value.trim()) cases.push([cls, value]);
  }
}
for (const value of FIXED) cases.push(['fixed', value]);
const unique = [
  ...new Map(cases.map(([c, v]) => [`${c}\u0000${v}`, [c, v]])).values(),
];

describe('to/from never narrower than v3.14.2 (reference oracle, #413 O1)', () => {
  test('the oracle covers a wide set of values', () => {
    expect(unique.length).toBeGreaterThan(400);
  });

  test.each(unique)('%s: %j', (_cls, value) => {
    const expectSuperset = (now, then) => {
      const got = ids(now);
      const missing = ids(then).filter((id) => !got.includes(id));
      expect(missing).toEqual([]);
    };
    expectSuperset(
      filterFromClientSide(rows, value),
      v3142FromLocal(rows, value)
    );
    expectSuperset(filterToClientSide(rows, value), v3142ToLocal(rows, value));
    expectSuperset(
      graphFrom(buildFromFilter(value), rows),
      graphFrom(v3142FromFilter(value), rows)
    );
    expectSuperset(
      graphTo(buildToFilter(value), rows),
      graphTo(v3142ToFilter(value), rows)
    );
  });

  // The O1 repro: v3.14.2 found the sender, the candidate found nothing.
  test('"@<address>" finds the sender, server-side and locally', () => {
    expect(ids(filterFromClientSide(rows, '@bob@x.com'))).toEqual(
      expect.arrayContaining(['p0'])
    );
    expect(ids(graphFrom(buildFromFilter('@bob@x.com'), rows))).toEqual(
      expect.arrayContaining(['p0'])
    );
    expect(ids(graphTo(buildToFilter('@bob@x.com'), rows))).toEqual(
      expect.arrayContaining(['p0'])
    );
  });

  // The oracle's evaluator must understand every shape it is given.
  test('the evaluator refuses an unknown filter shape', () => {
    expect(() => graphFrom('startswith(subject, x)', rows)).toThrow(
      /Unknown filter shape/
    );
  });
});
