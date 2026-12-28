/**
 * Pages back through a mailbox doing only what each result says (#530): the
 * `receivedBefore` it gives or, when it gives none, a higher `count`.
 *
 * Run as a script, `node follow-older.js '<messages as JSON>'` pages through
 * that mailbox at each verbosity and prints what was seen. The server's time
 * zone is fixed when Node starts, so a test sets TZ and starts this.
 */

/** The date a result says to use, if it gives one. */
function dateIn(text, param = 'receivedBefore') {
  const at = text.indexOf(`\`${param}: "`);
  return at < 0 ? undefined : text.slice(at).split('"')[1];
}

/**
 * @param {Function} run - (tool, args) => {text, meta}
 * @param {object} args - The first `search-emails` call
 * @returns {Promise<{seen: string[], dates: string[], stuck: boolean}>}
 *   dates: those followed; stuck: the date it was given led nowhere
 */
async function followOlder(run, args) {
  const seen = new Set();
  const dates = [];
  let next = args;
  for (let calls = 1; calls <= 40; calls++) {
    const { text } = await run('search-emails', next);
    // A listing at `minimal` has the ID first, the others have an ID field.
    for (const m of text.matchAll(
      /ID:? (?:\| )?`([^`]+)`|^\d+\. (\S+) \| /gm
    )) {
      seen.add(m[1] || m[2]);
    }
    // "first raise `count` …, then set …": the date is for later.
    const wait = /first raise `count`/.test(text);
    const date = wait ? undefined : dateIn(text);
    if (date && date !== next.receivedBefore) {
      dates.push(date);
      next = { ...next, receivedBefore: date };
    } else if (!date && /raise `count`/.test(text) && next.count < 50) {
      next = { ...next, count: next.count + 1 };
    } else {
      return { seen: [...seen], dates, stuck: Boolean(date) };
    }
  }
  return { seen: [...seen], dates, stuck: true };
}

module.exports = { followOlder, dateIn };

if (require.main === module) {
  const graph = require('../../utils/graph-api');
  const { makeGraph } = require('./fake-graph');
  graph.callGraphAPIPaginated = makeGraph(JSON.parse(process.argv[2]), {
    select: true,
  });
  const { createRequestHandler } = require('../../request-handler');
  const { TOOLS } = require('../../tools');
  const { tokenStorage } = require('../../auth');
  tokenStorage.getValidAccessToken = () => Promise.resolve('token');
  const dispatch = createRequestHandler(TOOLS);
  const run = async (name, args) => {
    const r = await dispatch({
      method: 'tools/call',
      params: { name, arguments: args },
      id: 1,
    });
    return { text: r.content[0].text, meta: r._meta };
  };
  (async () => {
    const runs = {};
    for (const outputVerbosity of ['minimal', 'standard', 'full']) {
      runs[outputVerbosity] = await followOlder(run, {
        count: 2,
        outputVerbosity,
      });
    }
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.stdout.write(JSON.stringify({ zone, runs }));
  })();
}
