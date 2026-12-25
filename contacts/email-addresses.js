/**
 * The email addresses a `manage-contact` update sends (#508). Graph replaces
 * the whole `emailAddresses` list with whatever a PATCH carries, so changing
 * one address means sending the others back too.
 */

/** An address as compared: Exchange ignores its case. */
const comparable = (address) =>
  String(address ?? '')
    .trim()
    .toLowerCase();

/** How the result names an entry: its address, or a name that has none. */
const label = (entry) =>
  comparable(entry.address)
    ? entry.address
    : `"${entry.name || ''}" (a name with no address)`;

/**
 * An entry's name, for its new address. A name made from the old address
 * ("Jane (jane@old.example)") would be wrong there, so it is left out.
 */
function carriedName({ name, address }) {
  const usable = name && !comparable(name).includes(comparable(address));
  return usable ? { name } : {};
}

/**
 * Make `email` the contact's first address and keep every other entry, as it
 * was and in order. It takes the place of the first entry with an address,
 * unless the contact already has it further down: then it only moves up, and
 * no address is lost. Entries with a name but no address are kept too.
 * @param {object[]} current - The contact's `emailAddresses`, as Graph has them
 * @param {string} email - The new first address, trimmed
 * @returns {{emailAddresses: object[], note: string}} The list to send, and
 *   what happens to the addresses, for the result
 */
function replaceFirstAddress(current, email) {
  const isNew = (entry) => comparable(entry.address) === comparable(email);
  const first = current.find((entry) => comparable(entry.address));
  const existing = current.find(isNew);
  const kept = current.filter(
    (entry) => !isNew(entry) && (existing || entry !== first)
  );

  let entry = { address: email };
  let what = `${email} was added; the contact had no address`;
  if (existing) {
    entry = { ...existing, address: email };
    what =
      existing === first
        ? `${email} was already the first address`
        : `${email} was already on the contact and is now the first address`;
  } else if (first) {
    entry = { ...carriedName(first), address: email };
    what = `${email} replaced ${first.address}${kept.length > 0 ? ' as the first address' : ', the only address'}`;
  }
  const others = kept.length > 0 ? ` Kept: ${kept.map(label).join(', ')}.` : '';
  return { emailAddresses: [entry, ...kept], note: `${what}.${others}` };
}

/**
 * Replace the whole list, each address once (the first spelling given).
 * @param {string[]} addresses - The new list, first address first
 * @returns {{emailAddresses: object[], note: string}} As `replaceFirstAddress`
 */
function replaceAllAddresses(addresses) {
  const unique = new Map();
  for (const address of addresses) {
    const key = comparable(address);
    if (!unique.has(key)) unique.set(key, address);
  }
  const list = [...unique.values()];
  return {
    emailAddresses: list.map((address) => ({ address })),
    note:
      list.length > 0
        ? `the whole list was replaced with ${list.join(', ')}. Any other address the contact had was removed.`
        : 'every address was removed.',
  };
}

module.exports = { replaceFirstAddress, replaceAllAddresses };
