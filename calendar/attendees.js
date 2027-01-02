/**
 * Shared attendee builder for create-event and manage-event update (#249).
 *
 * Callers pass each attendee as a plain email string or as
 * `{ email, type }` where type is `required`, `optional` or `resource`.
 * Graph's PATCH on `attendees` replaces the whole list, so an entry
 * without a type takes the type that address already has on the event
 * (matched case-insensitively) and only falls back to `required` for a
 * new address. An explicit type always wins.
 */

const { inlineText } = require('../utils/response-formatter');
const {
  ALLOWLIST_NEXT_STEP,
  findBlockedRecipients,
} = require('../utils/safety');
const { toolError } = require('../utils/tool-error');

const ATTENDEE_NEXT_STEP =
  'Give each attendee a non-empty email address, as a string or the email field of an object.';
const ATTENDEE_TYPES = ['required', 'optional', 'resource'];
const ATTENDEE_FIELDS = new Set(['email', 'type']);

function invalid(index, reason) {
  return new Error(`Invalid attendee at position ${index + 1}: ${reason}`);
}

/**
 * Validate one attendee entry.
 * @param {string|object} entry - Email string or {email, type}
 * @param {number} index - Position in the list (for error messages)
 * @returns {{email: string, type: (string|undefined)}}
 * @throws {Error} 'Invalid attendee at position N: …'
 */
function normaliseAttendeeInput(entry, index) {
  if (typeof entry === 'string') {
    const email = entry.trim();
    if (!email) {
      throw invalid(index, `attendees[${index}] needs an email address.`);
    }
    return { email, type: undefined };
  }

  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw invalid(
      index,
      `expected an email address or an {email, type} object, got ${JSON.stringify(entry)}.`
    );
  }

  const unknown = Object.keys(entry).find((k) => !ATTENDEE_FIELDS.has(k));
  if (unknown) {
    throw invalid(
      index,
      `unknown attendee field '${unknown}'. Use {email, type}.`
    );
  }
  if (typeof entry.email !== 'string' || !entry.email.trim()) {
    throw invalid(index, `attendees[${index}].email is missing or empty.`);
  }

  const type = entry.type ?? undefined;
  if (type !== undefined && !ATTENDEE_TYPES.includes(type)) {
    throw invalid(
      index,
      `type '${type}' must be one of: ${ATTENDEE_TYPES.join(', ')}.`
    );
  }
  return { email: entry.email.trim(), type };
}

/**
 * Validate a whole attendee list.
 * @param {Array} list
 * @returns {Array<{email: string, type: (string|undefined)}>}
 */
function normaliseAttendees(list) {
  if (!Array.isArray(list)) {
    throw new Error(
      'Invalid attendees: expected a list of email addresses or {email, type} objects.'
    );
  }
  return list.map((entry, index) => normaliseAttendeeInput(entry, index));
}

// For a repeated address keep the first person, ahead of any room (#579).
function preferAttendeeType(type, previous) {
  return !previous || (previous === 'resource' && type !== 'resource');
}

/**
 * Build the Graph `attendees` array.
 * @param {Array} list - Email strings and/or {email, type} objects
 * @param {Array} current - The event's current Graph attendees (update only)
 * @returns {Array<{emailAddress: {address: string}, type: string}>}
 */
function buildAttendees(list, current = []) {
  const currentTypes = new Map();
  for (const attendee of Array.isArray(current) ? current : []) {
    const address = attendee?.emailAddress?.address;
    if (typeof address !== 'string') continue;
    const key = address.toLowerCase();
    const type = ATTENDEE_TYPES.includes(attendee.type)
      ? attendee.type
      : 'required';
    if (preferAttendeeType(type, currentTypes.get(key))) {
      currentTypes.set(key, type);
    }
  }

  return normaliseAttendees(list).map(({ email, type }) => ({
    emailAddress: { address: email },
    type: type || currentTypes.get(email.toLowerCase()) || 'required',
  }));
}

/**
 * The addresses on an update's attendee list that the event doesn't have:
 * Graph sends each an invitation. Letter case makes no difference, and the
 * organiser is on the event already. Someone Graph gave no address for can't
 * be matched, so their address counts as new.
 * @param {Array<{emailAddress: {address: string}}>} attendees - The new list
 * @param {object} event - The event, read with `attendees` and `organizer`
 * @returns {string[]} each address once
 */
function newAddresses(attendees, event) {
  const current = Array.isArray(event.attendees) ? event.attendees : [];
  const known = new Set(
    [event.organizer, ...current]
      .map((person) => person?.emailAddress?.address?.toLowerCase())
      .filter(Boolean)
  );
  const added = [];
  for (const { emailAddress } of attendees) {
    const key = emailAddress.address.toLowerCase();
    if (known.has(key)) continue;
    known.add(key);
    added.push(emailAddress.address);
  }
  return added;
}

/**
 * Refuse an attendee list that OUTLOOK_ALLOWED_RECIPIENTS doesn't fully
 * allow: Graph emails every attendee (rooms and resources included) an
 * invitation or update carrying the event body. The whole call is refused,
 * never sent with the blocked attendees dropped, and a dry run reports the
 * refusal too. Needs no Graph call.
 * @param {Array<{emailAddress: {address: string}}>} attendees - Graph attendees
 * @param {{operation?: 'create'|'update', dryRun?: boolean}} [options]
 * @returns {object|null} - toolError naming the blocked addresses, or null
 */
function checkAttendeeAllowlist(
  attendees,
  { operation = 'create', dryRun = false } = {}
) {
  if (!attendees || attendees.length === 0) return null;
  const result = findBlockedRecipients(attendees);
  if (!result) return null;

  const subject = operation === 'update' ? 'Event update' : 'Event';
  const lead = dryRun
    ? `DRY RUN — ${subject.toLowerCase()} would be refused`
    : `${subject} refused`;
  const outcome = operation === 'update' ? 'changed' : 'created';
  return toolError(
    `${lead}: OUTLOOK_ALLOWED_RECIPIENTS does not allow attendee ${inlineText(result.blocked.join(', '))} (allowed recipients/domains: ${inlineText(result.allowed.join(', '))}). Graph emails every attendee, so nothing was ${outcome}; the call is refused whole rather than sent without them.`,
    { nextStep: ALLOWLIST_NEXT_STEP }
  );
}

module.exports = {
  ATTENDEE_NEXT_STEP,
  ATTENDEE_TYPES,
  checkAttendeeAllowlist,
  normaliseAttendeeInput,
  normaliseAttendees,
  buildAttendees,
  preferAttendeeType,
  newAddresses,
};
