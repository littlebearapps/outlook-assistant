/**
 * Who a draft goes out as (#476). `from` is the address recipients see and
 * `sender` the account that sends it; Exchange sends a draft as whatever they
 * say, so `draft` action=send checks them against the signed-in account.
 *
 * The check tells the user who a draft is from; it is not access control.
 * Exchange itself enforces who may send as whom.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { inlineText } = require('../utils/response-formatter');

/** Graph fields saying who a message is from. */
const SENDER_FIELDS = ['from', 'sender'];

/**
 * A personal account's `id` in GET /me: up to 16 hex digits, or the same
 * padded to a GUID with zeros. An Entra account's is an ordinary GUID.
 */
const PERSONAL_ACCOUNT_ID =
  /^(?:[0-9a-f]{1,16}|0{8}-0{4}-0{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The person in a `from` or `sender` field, or null when it is missing or
 * has no address: Graph then sends as the mailbox's owner.
 * @param {object|null|undefined} field
 * @returns {{address: string, name: string}|null}
 */
function personIn(field) {
  const address = field?.emailAddress?.address?.trim();
  if (!address) return null;
  return { address, name: field.emailAddress.name?.trim() || '' };
}

/**
 * Whether two people are the same: by address, ignoring case. When either
 * address is an internal X.500 one, which can't be compared with an email
 * address, by display name.
 */
function samePerson(a, b) {
  if (a.address.toLowerCase() === b.address.toLowerCase()) return true;
  if (a.address.includes('@') && b.address.includes('@')) return false;
  return a.name !== '' && a.name.toLowerCase() === b.name.toLowerCase();
}

/**
 * The person as shown to the user. An internal X.500 address is shown with
 * its name: only the name may have been compared, so a mismatch is visible.
 */
function personLabel({ address, name }) {
  return inlineText(
    address.includes('@') || !name ? address : `${name} (${address})`
  );
}

/** The account looked up last, for the token it was looked up with. */
let lastAccount = { token: null, account: null };

/**
 * The signed-in account's own addresses. `proxyAddresses` lists every alias
 * of a work account ("SMTP:…", "smtp:…", "x500:…"); a personal account's
 * aliases aren't available from Graph. Kept for as long as the access token,
 * so a session's later sends need no further request.
 * @param {string} accessToken
 * @returns {Promise<{personal: boolean, name: string, addresses: Set<string>}>}
 * @throws If GET /me fails
 */
async function ownAccount(accessToken) {
  if (lastAccount.account && lastAccount.token === accessToken) {
    return lastAccount.account;
  }
  const me = await callGraphAPI(accessToken, 'GET', 'me', null, {
    $select: 'id,displayName,mail,userPrincipalName,proxyAddresses',
  });
  const account = {
    personal: PERSONAL_ACCOUNT_ID.test(me?.id || ''),
    name: me?.displayName?.trim() || '',
    addresses: new Set(
      [
        me?.mail,
        me?.userPrincipalName,
        ...(me?.proxyAddresses || []).map((a) => a.replace(/^[a-z0-9]+:/i, '')),
      ]
        .filter(Boolean)
        .map((address) => address.trim().toLowerCase())
    ),
  };
  if (account.personal || account.addresses.size > 0) {
    lastAccount = { token: accessToken, account };
  }
  return account;
}

/**
 * Whether a person on a draft is the signed-in account.
 *
 * A personal account can only send from its own aliases, and Graph doesn't
 * list them, so there anyone is. For an X.500 address, which Graph sometimes
 * gives for the user's own messages, the display name decides; the raw address
 * is then shown to the user (`personLabel`).
 * @param {{address: string, name: string}} person
 * @param {{personal: boolean, name: string, addresses: Set<string>}} account
 */
function isOwn(person, account) {
  if (account.personal) return true;
  if (account.addresses.has(person.address.toLowerCase())) return true;
  return (
    !person.address.includes('@') &&
    samePerson(person, { address: '@', name: account.name })
  );
}

module.exports = {
  SENDER_FIELDS,
  personIn,
  personLabel,
  samePerson,
  ownAccount,
  isOwn,
};
