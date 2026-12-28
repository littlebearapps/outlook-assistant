/**
 * A fake Microsoft Graph for `callGraphAPIPaginated`, with the rules measured
 * on a personal mailbox, so ladder tests fail when a request breaks one:
 * - `$search` goes alone (400 SearchWithFilter / SearchWithOrderBy otherwise),
 *   returns newest first and stops after `searchCap` rows (275 live). Live, that is by received
 *   date (December 2026); a message given a `sentDateTime` is ordered by it, in case a tenant does;
 * - `received<=`/`received>=` clauses ending a quoted `$search` choose the rows
 *   before that cap; a stray bracket beside them gives no rows and no error, a
 *   stray `"` swallows them (#339). With `noReceived` they are a 400, so a
 *   `query` gets its rows by paging alone, as one with quotes or brackets does;
 * - `$search` on `…/messages` leaves out Junk Email and Deleted Items
 *   (messages made with `folder: 'junkemail'` or `'deleteditems'`); on either
 *   folder's own path it finds them. `$filter` on `…/messages` covers both;
 * - `$orderby` needs `receivedDateTime` to lead the `$filter` (400 InefficientFilter);
 * - the recipient lambda is refused (400 ErrorInvalidUrlQueryFilter) unless `lambdaOk`;
 * - `$orderby=receivedDateTime asc|desc` sorts (refused for asc with `noAsc`);
 * - an unsorted filtered request comes back oldest first, or newest first with
 *   `unsortedNewest` (what the name-or-address `from` filter did live, #377);
 * - date windows are evaluated, and results page by `@odata.nextLink`;
 * - a page that is exactly full carries a nextLink even when nothing is left,
 *   and that next page is empty (every message, folder and contact listing
 *   did this live, #486).
 *
 * `opts.fail(n, params, endpoint)` may return an Error to throw for request `n`.
 * `opts.failPage(n, params, endpoint)` may return `{page: k, error}` to fail
 * page `k` (k ≥ 1) of a multi-page read: the error is thrown carrying the
 * pages already read (`partial`), as `callGraphAPIPaginated` does (#413 R1).
 * `partial.nextLink` is the page that failed, which can be asked for again.
 * `size` sets those pages' length (Graph may return a short page with a
 * nextLink, which the client follows within the same call).
 * With `opts.select`, rows come back with only the fields named in `$select`
 * (next pages keep the first request's), as Graph returns them.
 */
function makeGraph(mailbox, opts = {}) {
  const calls = [];
  const bad = (code) =>
    new Error(`API call failed with status 400: {"error":{"code":"${code}"}}`);
  // `storedDateTime`, if a message has one, is what Graph filters and sorts by:
  // the time shown leaves its fraction of a second out.
  const t = (m) => Date.parse(m.storedDateTime || m.receivedDateTime);
  const sent = (m) => Date.parse(m.sentDateTime || m.receivedDateTime);
  function evalClause(c, m) {
    c = c.trim();
    let x;
    if ((x = c.match(/^receivedDateTime (ge|le) (\S+)$/))) {
      return x[1] === 'ge'
        ? t(m) >= Date.parse(x[2])
        : t(m) <= Date.parse(x[2]);
    }
    if ((x = c.match(/^contains\(subject, '(.*)'\)$/))) {
      return (m.subject || '').toLowerCase().includes(x[1].toLowerCase());
    }
    if ((x = c.match(/^from\/emailAddress\/address eq '(.*)'$/))) {
      return m.from.emailAddress.address.toLowerCase() === x[1].toLowerCase();
    }
    if ((x = c.match(/^contains\(from\/emailAddress\/address, '(.*)'\)$/))) {
      return m.from.emailAddress.address
        .toLowerCase()
        .includes(x[1].toLowerCase());
    }
    if (
      (x = c.match(
        /^\(contains\(from\/emailAddress\/name, '(.*)'\) or contains\(from\/emailAddress\/address, '(.*)'\)\)$/
      ))
    ) {
      return (
        m.from.emailAddress.name.toLowerCase().includes(x[1].toLowerCase()) ||
        m.from.emailAddress.address.toLowerCase().includes(x[1].toLowerCase())
      );
    }
    if (c === 'hasAttachments eq true') return m.hasAttachments === true;
    if (c === 'isRead eq false') return m.isRead === false;
    if ((x = c.match(/^toRecipients\/any\(r: (.*)\)$/))) {
      const v = (x[1].match(/'([^']*)'/) || [])[1].toLowerCase();
      const whole = x[1].startsWith('r/emailAddress/address eq ');
      const byName = x[1].includes('r/emailAddress/name');
      return (m.toRecipients || []).some(({ emailAddress }) => {
        const address = emailAddress.address.toLowerCase();
        if (whole) return address === v;
        return (
          address.includes(v) ||
          (byName && emailAddress.name.toLowerCase().includes(v))
        );
      });
    }
    throw new Error(`fake-graph: unparsed clause ${c}`);
  }
  // A quoted `$search`: its words, and the test its `received` clauses make.
  const readKql = (raw) => {
    const m = /^(.*?)((?: AND received[<>]=\S+)+)$/.exec(raw);
    if (!m) return { words: raw, inWindow: () => true };
    const count = (c) => m[1].split(c).length - 1;
    if (count('"') % 2) {
      return { words: m[1].replace(/\\?"/g, ''), inWindow: () => true };
    }
    if (count('(') !== count(')')) return { words: '', inWindow: () => false };
    const tests = [...m[2].matchAll(/received([<>])=(\S+)/g)].map((x) => {
      // A date alone covers that UTC day; an instant is compared with the
      // stored time, whose sub-seconds `receivedDateTime` doesn't show.
      const day = /^\d{4}-\d\d-\d\d$/.test(x[2]);
      const at = Date.parse(x[2]);
      const stored = (r) => (r.storedDateTime ? t(r) : t(r) + 500);
      return x[1] === '>'
        ? (r) => stored(r) >= at
        : (r) => stored(r) <= (day ? at + 86400000 : at);
    });
    return {
      words: m[1].replace(/^\((.*)\)$/, '$1'),
      inWindow: (r) => tests.every((f) => f(r)),
    };
  };
  const pages = new Map();
  let linkN = 0;
  const project = (rows, select) => {
    if (!opts.select || !select) return rows;
    const keep = String(select).split(',');
    return rows.map((m) =>
      Object.fromEntries(keep.filter((k) => k in m).map((k) => [k, m[k]]))
    );
  };
  function page(rows, top, max, select) {
    // mimic callGraphAPIPaginated: gather pages of `top` until >= max
    const take = Math.max(top, Math.ceil(max / top) * top);
    const got = rows.slice(0, take);
    const rest = rows.slice(take);
    // Graph links on from any full last page, whether or not rows are left.
    const linked = got.length === take;
    const out = {
      value: project(max > 0 ? got.slice(0, max) : got, select),
      hasMore: got.length > max || linked,
      ...(max > 0 && got.length > max && { moreSeen: true }),
    };
    if (linked && got.length <= max) {
      const link = `https://graph.microsoft.com/v1.0/next/${++linkN}`;
      pages.set(link, { rows: rest, top, select });
      out['@odata.nextLink'] = link;
    }
    if (!out.hasMore) out['@odata.count'] = out.value.length;
    // For respondPaged only: what a link to any row of this read would give
    Object.defineProperty(out, 'linkFrom', {
      value: (n) => {
        const link = `https://graph.microsoft.com/v1.0/next/${++linkN}`;
        pages.set(link, { rows: rows.slice(n), top, select });
        return link;
      },
    });
    return out;
  }
  const respond = (endpoint, params, max) => {
    const n = calls.length;
    calls.push({
      endpoint: endpoint.startsWith('http') ? 'NEXT' : endpoint,
      ...params,
    });
    if (opts.fail) {
      const e = opts.fail(n, params, endpoint);
      if (e) throw e;
    }
    if (endpoint.startsWith('http')) {
      const p = pages.get(endpoint);
      return page(p.rows, p.top, max, p.select);
    }
    const top = Number(params.$top) || 10;
    const named = /\/mailFolders\/(junkemail|deleteditems)\//i.exec(endpoint);
    const inScope = (m) => {
      if (named) return m.folder === named[1].toLowerCase();
      const everywhere = !/mailFolders/i.test(endpoint) && !params.$search;
      return everywhere || !m.folder;
    };
    if (params.$search) {
      if (params.$filter) throw bad('SearchWithFilter');
      if (params.$orderby) throw bad('SearchWithOrderBy');
      if (opts.noReceived && /received[<>]=/.test(params.$search)) {
        throw bad('BadRequest');
      }
      const raw = params.$search.replace(/^"|"$/g, '');
      if (opts.search) {
        return page(opts.search(raw, mailbox), top, max, params.$select);
      }
      if (!/^".*"$/.test(params.$search) && /[:<>=]/.test(raw)) {
        throw new Error(
          'API call failed with status 400: {"error":{"code":"BadRequest","message":"Syntax error: character \':\' is not valid"}}'
        );
      }
      const kql = readKql(raw);
      const words = kql.words.toLowerCase().split(/\s+/);
      const rows = mailbox
        .filter(
          (m) =>
            inScope(m) &&
            kql.inWindow(m) &&
            words.every((w) =>
              `${m.subject} ${m.body || m.bodyPreview || ''}`
                .toLowerCase()
                .includes(w)
            )
        )
        .sort((a, b) => sent(b) - sent(a))
        .slice(0, opts.searchCap || 275);
      return page(rows, top, max, params.$select);
    }
    let rows = mailbox.filter(inScope);
    if (params.$filter) {
      const clauses = params.$filter.split(' and ');
      if (!opts.lambdaOk && /toRecipients\/any/.test(params.$filter)) {
        throw bad('ErrorInvalidUrlQueryFilter');
      }
      if (
        params.$orderby &&
        (!/^receivedDateTime /.test(clauses[0]) ||
          opts.noSort ||
          (opts.noAsc && / asc$/.test(params.$orderby)))
      ) {
        throw bad('InefficientFilter');
      }
      rows = rows.filter((m) => clauses.every((c) => evalClause(c, m)));
    }
    const newestFirst = params.$orderby
      ? !/ asc$/.test(params.$orderby)
      : Boolean(opts.unsortedNewest); // unsorted = oldest first (live)
    rows = [...rows].sort((a, b) => (newestFirst ? t(b) - t(a) : t(a) - t(b)));
    return page(rows, top, max, params.$select);
  };
  // A later page of a multi-page read fails: the pages before it answered.
  const respondPaged = (endpoint, params, max) => {
    const n = calls.length;
    const out = respond(endpoint, params, max);
    const spec = opts.failPage && opts.failPage(n, params, endpoint);
    const top = endpoint.startsWith('http')
      ? pages.get(endpoint)?.top || 10
      : Number(params.$top) || 10;
    const size = spec?.size || top;
    if (spec && spec.page >= 1 && spec.page * size < out.value.length) {
      const read = out.value.slice(0, spec.page * size);
      throw Object.assign(new Error(spec.error.message), spec.error, {
        partial: {
          value: read,
          pages: spec.page,
          nextLink: out.linkFrom(read.length),
        },
      });
    }
    return out;
  };
  // Rejections, not synchronous throws, as the real client gives.
  const fn = (_tok, _m, endpoint, params = {}, max = 0) =>
    Promise.resolve().then(() => respondPaged(endpoint, params, max));
  fn.calls = calls;
  return fn;
}
let seq = 0;
function msg(o = {}) {
  seq++;
  return {
    id: o.id || `m${seq}`,
    subject: o.subject || 'Hello',
    bodyPreview: o.body || 'body text',
    body: o.body,
    from: {
      emailAddress: {
        name: o.fromName || 'Alice',
        address: o.from || 'alice@example.com',
      },
    },
    toRecipients: [
      {
        emailAddress: {
          name: o.toName || 'Me',
          address: o.to || 'me@live.com',
        },
      },
    ],
    receivedDateTime: o.date || '2026-01-01T00:00:00Z',
    isRead: o.isRead ?? true,
    hasAttachments: o.att ?? false,
    ...(o.folder && { folder: o.folder }),
    ...(o.conv && { conversationId: o.conv }),
  };
}
const day = (n) => new Date(Date.UTC(2015, 0, 1) + n * 86400000).toISOString(); // n days after 2015-01-01
module.exports = { makeGraph, msg, day };
