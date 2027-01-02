// A Graph 401 belongs to one token. Each process waits ten minutes between
// successful early renewals of the same sign-in, even across token changes.
// Only the one-minute retry wait also applies near expiry (#547).
const MINUTE = 60 * 1000;
// A late reply for an old token mustn't hide the current token's refusal.
const refused = new Set();
const MAX_REFUSED = 10;
let unaccepted;
let early;
let retry;

// Older files without either field share one wait (#547).
const signIn = (session) => session.sign_in_id ?? session.sign_in_started_at;

function noteGraphStatus(token, ...statuses) {
  // Batch parts have no guaranteed order. Only a later reply clears a 401.
  if (statuses.includes(401)) {
    refused.delete(token);
    refused.add(token);
    if (refused.size > MAX_REFUSED) {
      refused.delete(refused.values().next().value);
    }
  } else if (statuses.some((status) => status >= 200 && status < 300)) {
    refused.delete(token);
    if (token === unaccepted) unaccepted = undefined;
    if (retry && token === retry.token) retry.problem = undefined;
  }
}

function wasRefused(token) {
  return Boolean(token) && refused.has(token);
}

function shouldWait(session, due) {
  const waiting = (wait) =>
    wait && wait.signIn === signIn(session) && Date.now() < wait.until;
  if (waiting(retry)) return true;
  if (due) return false;
  // Don't keep renewing a replacement Graph has never accepted.
  return (
    waiting(early) ||
    (session.access_token === unaccepted && wasRefused(unaccepted))
  );
}

function renewalProblem(token) {
  if (retry && retry.token === token && Date.now() < retry.until) {
    return retry.problem;
  }
}

function noteRenewal(session, replacement) {
  early = { signIn: signIn(session), until: Date.now() + 10 * MINUTE };
  unaccepted = replacement;
  if (replacement !== session.access_token) {
    refused.delete(session.access_token);
  }
}

function noteFailure(session, problem) {
  const token = session.access_token;
  if (!problem) {
    if (wasRefused(token)) unaccepted = token;
    return;
  }
  retry = {
    signIn: signIn(session),
    token,
    problem: wasRefused(token) ? problem : undefined,
    until: Date.now() + MINUTE,
  };
}

module.exports = {
  noteGraphStatus,
  wasRefused,
  shouldWait,
  renewalProblem,
  noteRenewal,
  noteFailure,
};
