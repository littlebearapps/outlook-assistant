// Some endpoints refuse personal accounts with a 401. Renew once, allowing
// a later retry if the sign-in service gave no usable answer (#547).
const RETRY_MS = 60 * 1000;
let refused;
let renewal;

function noteGraphStatus(token, ...statuses) {
  // Batch parts have no guaranteed order. Only a later reply clears a 401.
  if (statuses.includes(401)) {
    refused = token;
  } else if (statuses.some((status) => status >= 200 && status < 300)) {
    if (token === refused) refused = undefined;
    if (token === renewal?.token) renewal = undefined;
  }
}

function wasRefused(token) {
  return Boolean(token) && token === refused;
}

function renewalFor(token) {
  if (!renewal || token !== renewal.token) return;
  if (renewal.problem && Date.now() >= renewal.retryAt) return;
  return renewal;
}

function noteRenewal(token, replacement, problem) {
  if (!wasRefused(token)) return;
  renewal = { token: replacement, problem, retryAt: Date.now() + RETRY_MS };
  if (replacement !== token) refused = undefined;
}

module.exports = { noteGraphStatus, wasRefused, renewalFor, noteRenewal };
