/**
 * dryRun previews for calendar actions that email other people (#274):
 * create-event and manage-event cancel/decline/delete.
 *
 * A preview may read (the event, the signed-in address) but never writes,
 * and says exactly who would be emailed. "External" means an address whose
 * domain differs from the signed-in user's. That address comes from GET /me;
 * if that read fails, the organiser's address stands in on an event you
 * organised. Otherwise the external count is reported as unknown, never
 * guessed.
 */
const config = require('../config');
const { callGraphAPI } = require('../utils/graph-api');
const { failureDetails, localRefusal } = require('../utils/graph-failure');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { dryRunResult } = require('../utils/safety');
const handleListEvents = require('./list');

const { toUtcIso, formatLocal } = handleListEvents;

/** Most attendees listed by address; the rest are summarised. */
const MAX_LISTED = 25;

const RESTORE_NOTE =
  "Graph doesn't document a guaranteed way to restore a deleted event, so don't count on getting it back.";

/** Lower-cased domain of an email address, or null. */
function emailDomain(address) {
  if (typeof address !== 'string') return null;
  const at = address.lastIndexOf('@');
  return at > 0
    ? address
        .slice(at + 1)
        .trim()
        .toLowerCase() || null
    : null;
}

/** The signed-in user's address from GET /me, or null if it can't be read. */
async function getOwnAddress(accessToken) {
  try {
    const me = await callGraphAPI(accessToken, 'GET', 'me', null, {
      $select: 'mail,userPrincipalName',
    });
    return me?.mail || me?.userPrincipalName || null;
  } catch (_error) {
    return null;
  }
}

/** Own address, falling back to the organiser on an event you organised. */
async function ownAddressFor(accessToken, event) {
  const own = await getOwnAddress(accessToken);
  if (own) return own;
  return event.isOrganizer ? event.organizer?.emailAddress?.address : null;
}

/**
 * Split Graph attendees into people and rooms/resources, leaving out the
 * signed-in user, and mark each person external or not. `includesSelf`
 * says the signed-in user was on the list (#376).
 * @returns {{people: Array<{address: string, external: (boolean|null)}>, resources: string[], external: (number|null), includesSelf: boolean}}
 */
function summariseAttendees(attendees, ownAddress) {
  const own = ownAddress ? ownAddress.toLowerCase() : null;
  const ownDomain = emailDomain(own);
  const people = [];
  const resources = [];
  // An address listed twice (in any letter case) is one recipient.
  const seen = new Set();
  let includesSelf = false;
  for (const attendee of attendees || []) {
    const address = attendee?.emailAddress?.address;
    if (address && address.toLowerCase() === own) includesSelf = true;
    if (!address || address.toLowerCase() === own) continue;
    if (seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    if (attendee.type === 'resource') {
      resources.push(address);
    } else {
      people.push({
        address,
        external: ownDomain ? emailDomain(address) !== ownDomain : null,
      });
    }
  }
  const external = ownDomain ? people.filter((p) => p.external).length : null;
  return { people, resources, external, includesSelf };
}

/** "Only you are an attendee" when the list held just the signed-in user. */
const ONLY_YOU = 'Only you are an attendee';

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** "6 attendees (2 external)" */
function countPhrase({ people, external }) {
  const ext =
    external === null ? 'external count unknown' : `${external} external`;
  return `${plural(people.length, 'attendee')} (${ext})`;
}

/**
 * One set of numbers for a preview's headline and its `_meta`, so the two
 * can't disagree: everyone on the event (people and rooms or resources, which
 * are emailed too) plus anyone being removed, who gets a cancellation. The
 * external count covers people only. (#323)
 * @param {{people: Array, resources: string[], external: (number|null)}} summary
 * @param {{people?: Array, resources?: string[], external?: (number|null)}} [removed]
 * @returns {{notified: number, external: (number|null), phrase: string}}
 */
function emailedTotals(summary, removed = {}) {
  const gonePeople = (removed.people || []).length;
  const goneRooms = (removed.resources || []).length;
  const removedExternal = removed.external === undefined ? 0 : removed.external;
  const notified =
    summary.people.length + summary.resources.length + gonePeople + goneRooms;
  const external =
    summary.external === null || removedExternal === null
      ? null
      : summary.external + removedExternal;
  if (summary.resources.length + gonePeople + goneRooms === 0) {
    return { notified, external, phrase: countPhrase(summary) };
  }
  const ext =
    external === null ? 'external count unknown' : `${external} external`;
  const rooms = (count) =>
    `${count} ${count === 1 ? 'room or resource' : 'rooms or resources'}`;
  const parts = [];
  if (summary.people.length > 0) {
    parts.push(plural(summary.people.length, 'attendee'));
  }
  if (summary.resources.length > 0) parts.push(rooms(summary.resources.length));
  if (gonePeople + goneRooms > 0) {
    parts.push(`${gonePeople + goneRooms} removed (sent a cancellation)`);
  }
  return {
    notified,
    external,
    phrase: `${plural(notified, 'recipient')} (${ext}): ${parts.join(', ')}`,
  };
}

/** Who would be emailed, by address (capped). */
function recipientLines({ people, resources }) {
  const lines = [];
  if (people.length > 0) {
    lines.push('', 'Attendees:');
    for (const person of people.slice(0, MAX_LISTED)) {
      lines.push(`- ${person.address}${person.external ? ' (external)' : ''}`);
    }
    if (people.length > MAX_LISTED) {
      lines.push(`- …and ${people.length - MAX_LISTED} more`);
    }
  }
  if (resources.length > 0) {
    lines.push(
      '',
      `Rooms and resources also notified: ${resources.join(', ')}`
    );
  }
  return lines;
}

function messageLine(comment) {
  return typeof comment === 'string' && comment.trim() !== ''
    ? `Message: "${comment}"`
    : 'No message (no `comment` given).';
}

/** "on 3 Apr 2026, 9:00 am GMT+11:00" for an event read in UTC. */
function eventWhen(event) {
  try {
    const local = formatLocal(toUtcIso(event.start), config.DEFAULT_TIMEZONE);
    if (local) return `on ${local}`;
  } catch (_error) {
    // Fall through to the raw value.
  }
  const start = event.start || {};
  return start.dateTime
    ? `on ${start.dateTime} (${start.timeZone || 'UTC'})`
    : 'at an unknown time';
}

/** The organiser's name and address, or null if Graph gave neither. */
function organiserLabel(event) {
  const organiser = event.organizer?.emailAddress || {};
  if (organiser.name && organiser.address) {
    return `${organiser.name} <${organiser.address}>`;
  }
  return organiser.address || organiser.name || null;
}

/** "the organiser, Name <address>", or just "the organiser" if unknown. */
function theOrganiser(event) {
  const label = organiserLabel(event);
  return label ? `the organiser, ${label}` : 'the organiser';
}

/** "'Subject' on …", with a fallback for an event that has no subject. */
function eventTitle(event) {
  const subject = event.subject ? `'${event.subject}'` : '(no subject)';
  return `${subject} ${eventWhen(event)}`;
}

/**
 * A line for a cancel or decline preview of an event that is already
 * cancelled, or none. What Graph does with the call then isn't documented, so
 * the rest of the preview stays as it is.
 */
function alreadyCancelledLines(event) {
  return event.isCancelled
    ? [
        'It is already cancelled. To take it off your calendar, use action=delete.',
      ]
    : [];
}

/** Read the fields a preview needs, with times in UTC. */
function fetchEvent(accessToken, eventId) {
  return callGraphAPI(
    accessToken,
    'GET',
    `me/events/${idSegment(eventId)}`,
    null,
    {
      $select: 'subject,start,end,isOrganizer,isCancelled,organizer,attendees',
    },
    { Prefer: 'outlook.timezone="UTC"' }
  );
}

/** True when a dateTime names its own instant (`Z` or a ±hh:mm offset). */
function hasOwnZone(dateTime) {
  return /([zZ]|[+-]\d{2}:?\d{2})$/.test(String(dateTime).trim());
}

/**
 * One end of a create-event time. A `Z` or offset time is an instant, shown
 * as local time with its offset in the named zone (#376): "2026-12-15T01:00Z
 * (Australia/Melbourne)" read as a contradiction. If the zone can't be
 * formatted, the instant is shown as given, without a zone label. A time
 * without a zone is wall-clock time in the named zone, shown as given.
 * @returns {{text: string, zone: (string|null)}} zone: the label to add
 */
function createTime({ dateTime, timeZone }) {
  if (!hasOwnZone(dateTime)) return { text: dateTime, zone: timeZone };
  const local = formatLocal(String(dateTime).trim(), timeZone);
  return local
    ? { text: local, zone: timeZone }
    : { text: dateTime, zone: null };
}

/** "on A to B (zone)", or each end with its own zone when they differ. */
function createWhen(start, end) {
  const from = createTime(start);
  const to = createTime(end);
  const label = (zone) => (zone ? ` (${zone})` : '');
  return from.zone === to.zone
    ? `on ${from.text} to ${to.text}${label(from.zone)}`
    : `on ${from.text}${label(from.zone)} to ${to.text}${label(to.zone)}`;
}

/**
 * Preview create-event: who would be invited.
 * @param {object} event - The POST body create-event would send
 */
async function previewCreateEvent(event) {
  const { subject, start, end } = event;
  const attendees = event.attendees || [];
  const own =
    attendees.length > 0
      ? await getOwnAddress(await ensureAuthenticated())
      : null;
  const summary = summariseAttendees(attendees, own);

  const when = createWhen(start, end);
  const head = `Creates '${subject}' ${when} in your calendar`;
  const totals = emailedTotals(summary);
  let lines;
  if (summary.people.length > 0) {
    lines = [`${head} and emails invitations to ${totals.phrase}.`];
  } else if (summary.resources.length > 0) {
    lines = [
      `${head} and emails invitations to ${totals.phrase}. No people are invited.`,
    ];
  } else {
    lines = [
      summary.includesSelf
        ? `${head}. ${ONLY_YOU}, so no invitations are sent.`
        : `${head}. No attendees, so no invitations are sent.`,
    ];
  }

  return dryRunResult([...lines, ...recipientLines(summary)], {
    action: 'create',
    subject,
    notified: totals.notified,
    external: totals.external,
    event,
  });
}

/** Preview manage-event cancel: who gets the cancellation. */
async function previewCancelEvent(accessToken, { eventId, comment }) {
  const event = await fetchEvent(accessToken, eventId);
  const meta = { action: 'cancel', eventId };
  const title = eventTitle(event);

  if (!event.isOrganizer) {
    return dryRunResult(
      [
        `You aren't the organiser of ${title}, so Graph will refuse to cancel it and nobody is emailed.`,
        'Use action=decline to tell the organiser, or action=delete to remove it from your calendar.',
      ],
      { ...meta, notified: 0 }
    );
  }

  const summary = summariseAttendees(
    event.attendees,
    await ownAddressFor(accessToken, event)
  );
  const totals = emailedTotals(summary);
  // A room or resource is emailed the cancellation too, so an event with
  // only rooms still notifies someone.
  const lines =
    totals.notified > 0
      ? [
          `Cancels ${title} and emails a cancellation to ${totals.phrase}.`,
          messageLine(comment),
        ]
      : [
          summary.includesSelf
            ? `Cancels ${title}. ${ONLY_YOU}, so nobody else is emailed.`
            : `Cancels ${title}. It has no attendees, so nobody is emailed.`,
        ];

  return dryRunResult(
    [...lines, ...alreadyCancelledLines(event), ...recipientLines(summary)],
    {
      ...meta,
      notified: totals.notified,
      external: summary.external,
    }
  );
}

/** Preview manage-event decline: whether the organiser is emailed. */
async function previewDeclineEvent(
  accessToken,
  { eventId, comment, sendResponse }
) {
  const event = await fetchEvent(accessToken, eventId);
  const meta = { action: 'decline', eventId };
  const title = eventTitle(event);
  const organiser = theOrganiser(event);

  if (event.isOrganizer) {
    return dryRunResult(
      [
        `You organised this event (${title}), so Graph will refuse to decline it and nobody is emailed.`,
        'Use action=cancel to cancel it for everyone, or action=delete to remove it.',
      ],
      { ...meta, notified: 0 }
    );
  }

  if (sendResponse === false) {
    return dryRunResult(
      [
        `Declines ${title} without notifying ${organiser} (sendResponse=false).`,
        ...alreadyCancelledLines(event),
      ],
      { ...meta, notified: 0 }
    );
  }

  const ownDomain = emailDomain(await ownAddressFor(accessToken, event));
  const organiserDomain = emailDomain(event.organizer?.emailAddress?.address);
  let status = ' (external status unknown)';
  if (ownDomain && organiserDomain) {
    status = organiserDomain === ownDomain ? ' (internal)' : ' (external)';
  }

  return dryRunResult(
    [
      `Declines ${title} and emails your response to ${organiser}${status}.`,
      messageLine(comment),
      ...alreadyCancelledLines(event),
    ],
    { ...meta, notified: 1 }
  );
}

/** Preview manage-event delete: who (if anyone) gets a cancellation. */
async function previewDeleteEvent(accessToken, { eventId }) {
  const event = await fetchEvent(accessToken, eventId);
  const meta = { action: 'delete', eventId };
  const head = `Deletes ${eventTitle(event)} from your calendar`;

  if (!event.isOrganizer) {
    const organiser = organiserLabel(event)
      ? `${theOrganiser(event)},`
      : theOrganiser(event);
    return dryRunResult(
      [
        `${head}. Nobody is emailed: ${organiser} isn't told you won't attend (use action=decline for that).`,
        RESTORE_NOTE,
      ],
      { ...meta, notified: 0 }
    );
  }

  const summary = summariseAttendees(
    event.attendees,
    await ownAddressFor(accessToken, event)
  );
  if (event.isCancelled || emailedTotals(summary).notified === 0) {
    let why = 'Nobody is emailed: it has no attendees';
    if (event.isCancelled) why = "Nobody is emailed: it's already cancelled";
    else if (summary.includesSelf) {
      why = 'Nobody else is emailed: only you are an attendee';
    }
    return dryRunResult([`${head}. ${why}.`, RESTORE_NOTE], {
      ...meta,
      notified: 0,
    });
  }

  return dryRunResult(
    [
      `${head} and emails a cancellation to ${emailedTotals(summary).phrase}.`,
      'To word that cancellation yourself, use action=cancel with a `comment` instead.',
      RESTORE_NOTE,
      ...recipientLines(summary),
    ],
    {
      ...meta,
      notified: emailedTotals(summary).notified,
      external: summary.external,
    }
  );
}

/**
 * Fields that are the signed-in user's own view of the event. Changing
 * only these doesn't send attendees a meeting update.
 */
const PERSONAL_FIELDS = new Set([
  'categories',
  'reminderMinutesBeforeStart',
  'showAs',
]);

/** 4xx answers that say nothing about the event: a timeout and throttling. */
const PASSING_STATUSES = new Set([408, 429]);

/** Whether a failed read settles it: this event can't be read. */
function readRefused(error) {
  if (localRefusal(error)) return true;
  const { status } = failureDetails(error);
  return status >= 400 && status < 500 && !PASSING_STATUSES.has(status);
}

/**
 * Who a manage-event update would email (#303): the attendees of an event
 * you organise, plus who is added or removed when `attendees` is replaced.
 * @param {string} accessToken
 * @param {{eventId: string, patch: object, event?: object}} options
 *   The PATCH body, plus an optional event read for attendee type resolution.
 * @returns {Promise<{lines: string[], notified: number, external: (number|null)}>}
 */
async function describeUpdateRecipients(
  accessToken,
  { eventId, patch, event: prefetchedEvent }
) {
  let event = prefetchedEvent;
  if (event === undefined) {
    try {
      event = await fetchEvent(accessToken, eventId);
    } catch (error) {
      // A refused ID, or an event that is gone or not ours to read: the real
      // update would be refused too, so say so (#479).
      if (readRefused(error)) throw error;
      // Fall through to the cautious wording below.
    }
  }
  if (!event || typeof event !== 'object') {
    return {
      lines: [
        "Couldn't read the event to check who would be emailed. If you organise it and it has attendees, saving this emails them an update.",
      ],
      notified: null,
      external: null,
    };
  }
  const title = eventTitle(event);
  const fields = Object.keys(patch);

  if (!event.isOrganizer) {
    return {
      lines: [
        `Updates ${title}. You aren't the organiser, so this changes only your copy and nobody is emailed.`,
      ],
      notified: 0,
      external: 0,
    };
  }

  const own = await ownAddressFor(accessToken, event);
  const before = summariseAttendees(event.attendees, own);
  const after = patch.attendees
    ? summariseAttendees(patch.attendees, own)
    : before;

  const lines = [];
  if (fields.every((field) => PERSONAL_FIELDS.has(field))) {
    lines.push(
      `Updates ${title}. Only your own settings change (${fields.join(', ')}), so attendees aren't sent an update.`
    );
    return { lines, notified: 0, external: 0 };
  }

  const empty = (summary) =>
    summary.people.length === 0 && summary.resources.length === 0;
  if (empty(before) && empty(after)) {
    lines.push(
      after.includesSelf
        ? `Updates ${title}. ${ONLY_YOU}, so nobody else is emailed.`
        : `Updates ${title}. It has no attendees, so nobody is emailed.`
    );
    return { lines, notified: 0, external: 0 };
  }

  const key = (address) => address.toLowerCase();
  const beforeSet = new Set(before.people.map((p) => key(p.address)));
  const afterSet = new Set(after.people.map((p) => key(p.address)));
  const added = after.people.filter((p) => !beforeSet.has(key(p.address)));
  const removed = before.people.filter((p) => !afterSet.has(key(p.address)));
  // Rooms and resources are emailed too: an added room gets an invitation,
  // a dropped one a cancellation (#323).
  const roomsBefore = new Set(before.resources.map(key));
  const roomsAfter = new Set(after.resources.map(key));
  const addedRooms = after.resources.filter((r) => !roomsBefore.has(key(r)));
  const removedRooms = before.resources.filter((r) => !roomsAfter.has(key(r)));
  const changeLines = [];
  if (added.length > 0) {
    changeLines.push(
      `Added (sent an invitation): ${added.map((p) => p.address).join(', ')}`
    );
  }
  if (removed.length > 0) {
    changeLines.push(
      `Removed (sent a cancellation): ${removed.map((p) => p.address).join(', ')}`
    );
  }
  if (addedRooms.length > 0) {
    changeLines.push(
      `Rooms or resources added (sent an invitation): ${addedRooms.join(', ')}`
    );
  }
  if (removedRooms.length > 0) {
    changeLines.push(
      `Rooms or resources removed (sent a cancellation): ${removedRooms.join(', ')}`
    );
  }
  const removedExternal =
    before.external === null ? null : removed.filter((p) => p.external).length;

  // Graph emails only the attendees whose status changed when the PATCH
  // carries nothing but `attendees` (except removing a distribution-list
  // member, which updates everyone): event-update docs.
  if (fields.length === 1 && fields[0] === 'attendees') {
    const changed = [...added, ...removed];
    const changedRooms = addedRooms.length + removedRooms.length;
    if (changed.length === 0 && changedRooms === 0) {
      lines.push(
        `Updates ${title}. No attendee is added or removed, so nobody is emailed.`
      );
      return { lines, notified: 0, external: 0 };
    }
    const external =
      after.external === null && before.external === null
        ? null
        : changed.filter((p) => p.external).length;
    const notified = changed.length + changedRooms;
    const ext =
      external === null ? 'external count unknown' : `${external} external`;
    lines.push(
      `Updates the attendees of ${title} and emails ${plural(notified, 'recipient')} (${ext}). Only the people and rooms added or removed are emailed; the others aren't (unless a removed address is a distribution list, when Graph emails every attendee).`,
      ...changeLines
    );
    return { lines, notified, external };
  }

  // Everyone still on the event gets the update; anyone removed gets a
  // cancellation, so they count as emailed too (#323).
  const totals = emailedTotals(after, {
    people: removed,
    resources: removedRooms,
    external: removedExternal,
  });
  const nobodyLeft = after.people.length + after.resources.length === 0;
  const simple = totals.notified === after.people.length;
  let head = `Updates ${title} and emails ${simple ? 'an update to ' : ''}${totals.phrase}.`;
  if (nobodyLeft) head += ' Every attendee is removed.';
  else if (after.people.length === 0) {
    head +=
      ' It has no people attendees; its rooms or resources are sent the update.';
  }
  lines.push(head, ...changeLines, ...recipientLines(after));
  return { lines, notified: totals.notified, external: totals.external };
}

module.exports = {
  emailDomain,
  summariseAttendees,
  describeUpdateRecipients,
  fetchEvent,
  previewCreateEvent,
  previewCancelEvent,
  previewDeclineEvent,
  previewDeleteEvent,
};
