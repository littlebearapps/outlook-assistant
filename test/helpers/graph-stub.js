/**
 * A real local HTTP server standing in for Graph, for tests where timing
 * matters: slots, trickling responses, dropped connections, cancelled calls.
 * `https.request` is pointed at it, so utils/graph-api.js runs unchanged.
 */
const http = require('http');
const https = require('https');

/** The Graph endpoint the client is pointed at; only its path is used. */
const ENDPOINT = 'https://graph.microsoft.com/v1.0/';

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Wait until `check` is true, or fail after `limitMs`. */
async function until(check, limitMs = 15_000) {
  const end = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${check}`);
    await sleep(5);
  }
}

function json(res, body = {}, status = 200, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/**
 * Start the server. `answer(req, res)` handles every request once its body is
 * in; `req.path` has no `/v1.0/` prefix or query, and is decoded, and
 * `req.query` is the query as URLSearchParams.
 * `connectOptions` are extra `http.request` options for one request.
 */
async function startGraphStub(answer) {
  const stub = {
    answer,
    connectOptions: () => ({}),
    /** Every request received: {method, path, body, closedEarly}. */
    requests: [],
    seen: (method, part = '') =>
      stub.requests.filter((r) => r.method === method && r.path.includes(part)),
  };
  const server = http.createServer(async (req, res) => {
    const seen = {
      method: req.method,
      path: decodeURIComponent(req.url.split('?')[0]).replace('/v1.0/', ''),
      query: new URL(req.url, ENDPOINT).searchParams,
      headers: req.headers,
      closedEarly: false,
    };
    stub.requests.push(seen);
    res.on('close', () => {
      seen.closedEarly = !res.writableFinished;
    });
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      return; // The client hung up
    }
    seen.body = Buffer.concat(chunks).toString('utf8');
    stub.answer(seen, res);
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const spy = jest
    .spyOn(https, 'request')
    .mockImplementation((url, options, onResponse) => {
      const { pathname, search } = new URL(url);
      return http.request(
        {
          ...options,
          host: '127.0.0.1',
          port,
          path: pathname + search,
          agent: false,
          ...stub.connectOptions(url, options),
        },
        onResponse
      );
    });
  stub.stop = async () => {
    spy.mockRestore();
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  };
  return stub;
}

/**
 * An `answer` for `startGraphStub` that takes `$batch` requests apart.
 * `answerOne({method, path, body, headers}, times)` answers each sub-request,
 * and any request sent alone, with `{status, body, headers}`; undefined leaves
 * a sub-request out of the answer. Header names it gets are in lower case. `times` counts that request's sendings from
 * 1. Sub-responses come back in reverse, since Graph promises no order.
 * `batches` collects the sub-requests of each `$batch`.
 */
function answerEach(answerOne) {
  const batches = [];
  const sendings = new Map();
  const one = (request) => {
    const key = `${request.method} ${request.path}`;
    sendings.set(key, (sendings.get(key) || 0) + 1);
    return answerOne(request, sendings.get(key));
  };
  const answer = (req, res) => {
    if (req.path !== '$batch') {
      const { status, body, headers } = one({
        ...req,
        body: req.body ? JSON.parse(req.body) : undefined,
      });
      json(res, body, status, headers);
      return;
    }
    const requests = JSON.parse(req.body).requests.map((r) => ({
      ...r,
      headers: Object.fromEntries(
        Object.entries(r.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
      path: decodeURIComponent(r.url.split('?')[0]).replace(/^\//, ''),
    }));
    batches.push(requests);
    const responses = requests
      .map((r) => ({ id: r.id, ...one(r) }))
      .filter((r) => r.status)
      .reverse();
    json(res, { responses });
  };
  return Object.assign(answer, { batches });
}

module.exports = {
  ENDPOINT,
  startGraphStub,
  answerEach,
  json,
  sleep,
  until,
};
