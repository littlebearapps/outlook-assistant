/**
 * dryRun previews for calendar actions that email other people (#274):
 * create-event and manage-event update/cancel/decline/delete.
 *
 * A manage-event preview is given the event its handler read. It may read
 * the signed-in address but never writes, and says who would or might be
 * emailed. "External" means an address whose domain differs from the
 * signed-in user's. That address comes from GET /me; if that read fails, the
 * organiser's address stands in on an event you organised. Otherwise the
 * external count is reported as unknown, never guessed.
 */
const config = require('../config');
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { bodyFormatLabel } = require('../utils/body-format');
const {
  codeBlock,
  inlineText,
  inlineTimeZone,
  itemText,
} = require('../utils/response-formatter');
const { dryRunResult } = require('../utils/safety');
const handleListEvents = require('./list');
const { appliesTo } = require('./series');
const { preferAttendeeType } = require('./attendees');

const { toUtcIso, formatLocal, allDayDates } = handleListEvents;

/** Only internal people can be left out of a long list (#579). */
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
 * One recipient per address, excluding the signed-in user (#376, #579).
 * A person takes precedence over a duplicate room. A change to resource
 * keeps the person's external status in this preview.
 */
function summariseAttendees(attendees, ownAddress, before) {
  const own = ownAddress ? ownAddress.toLowerCase() : null;
  const ownDomain = emailDomain(own);
  const byAddress = new Map();
  let includesSelf = false;
  for (const attendee of attendees || []) {
    const address = attendee?.emailAddress?.address;
    if (!address) continue;
    const key = address.toLowerCase();
    if (key === own) {
      includesSelf = true;
      continue;
    }
    const type =
      attendee.type === 'resource' || attendee.type === 'optional'
        ? attendee.type
        : 'required';
    if (!preferAttendeeType(type, byAddress.get(key)?.type)) continue;
    let external = ownDomain ? emailDomain(address) !== ownDomain : null;
    if (type === 'resource') {
      external = before?.byAddress.get(key)?.external ?? false;
    }
    byAddress.set(key, { address, type, external });
  }
  const recipients = [...byAddress.values()];
  const people = recipients.filter((p) => p.type !== 'resource');
  const resources = recipients.filter((p) => p.type === 'resource');
  const external = ownDomain
    ? recipients.filter((p) => p.external).length
    : null;
  return { byAddress, people, resources, external, includesSelf };
}

/** "Only you are an attendee" when the list held just the signed-in user. */
const ONLY_YOU = 'Only you are an attendee';

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function externalLabel(external) {
  return external === null ? 'external count unknown' : `${external} external`;
}

/** Keep the headline and metadata in step, including cancellations (#323). */
function recipientList(summary, removed = []) {
  const { people, resources, byAddress } = summary;
  const notified = byAddress.size + removed.length;
  const external =
    summary.external === null
      ? null
      : summary.external + removed.filter((p) => p.external).length;
  const meta = { notified, external };
  const parts = [];
  if (people.length) parts.push(plural(people.length, 'attendee'));
  if (resources.length) {
    parts.push(
      `${resources.length} ${resources.length === 1 ? 'room or resource' : 'rooms or resources'}`
    );
  }
  if (removed.length) {
    parts.push(`${removed.length} removed (sent a cancellation)`);
  }
  const phrase =
    resources.length || removed.length
      ? `${plural(notified, 'recipient')} (${externalLabel(external)}): ${parts.join(', ')}`
      : `${plural(notified, 'attendee')} (${externalLabel(external)})`;

  const { lines, omitted } = recipientLines(summary);
  if (omitted) meta.recipients = [...byAddress.values(), ...removed];
  return { phrase, lines, meta };
}

// Keep the usual order unless the cap applies. If we can't tell who's
// external, it's unsafe to leave anyone out (#579).
function recipientLines({ people, resources, external }) {
  let listed = people;
  if (people.length > MAX_LISTED && external !== null) {
    const outside = people.filter((p) => p.external);
    const inside = people.filter((p) => !p.external);
    listed = outside.concat(
      inside.slice(0, Math.max(0, MAX_LISTED - outside.length))
    );
  }
  const omitted = people.length - listed.length;
  const lines = [];
  if (people.length) {
    lines.push('', 'Attendees:');
    for (const person of listed) {
      lines.push(
        `- ${itemText(person.address)}${person.external ? ' (external)' : ''}`
      );
    }
    if (omitted) lines.push(`- …and ${omitted} more, none external`);
  }
  if (resources.length) {
    lines.push(
      '',
      `Rooms and resources also notified: ${addresses(resources)}`
    );
  }
  return { lines, omitted };
}

/** Addresses on one line, saying which are external (#579). */
function addresses(recipients) {
  return inlineText(
    recipients
      .map((p) => `${p.address}${p.external ? ' (external)' : ''}`)
      .join(', ')
  );
}

function messageLine(comment) {
  return typeof comment === 'string' && comment.trim() !== ''
    ? `Message:\n${codeBlock(comment)}`
    : 'No message (no `comment` given).';
}

/**
 * "on 3 Apr 2026, 9:00 am GMT+11:00" for an event read in UTC, or the dates
 * `list-events` gives an all-day one: "on 2026-12-26 to 2026-12-28 (all day)"
 * (#537). All-day times are midnight UTC, so as local time they name a false
 * hour and, west of UTC, the day before.
 */
function eventWhen(event) {
  const dates = event.isAllDay ? allDayDates(event) : null;
  if (dates) return `on ${dates} (all day)`;

  let start = null;
  let local = null;
  try {
    start = toUtcIso(event.start);
    local = formatLocal(start, config.DEFAULT_TIMEZONE);
  } catch (_error) {
    // Fall through to the raw value.
  }
  if (event.isAllDay) {
    const starts = start?.endsWith('T00:00:00.000Z')
      ? start.slice(0, 10)
      : local;
    return `all day (dates unknown${starts ? `, starts ${starts}` : ''})`;
  }
  if (local) return `on ${local}`;
  const raw = event.start || {};
  return raw.dateTime
    ? `on ${inlineText(raw.dateTime)} (${inlineText(raw.timeZone || 'UTC')})`
    : 'at an unknown time';
}

/** The organiser's name and address, or null if Graph gave neither. */
function organiserLabel(event) {
  const organiser = event.organizer?.emailAddress || {};
  if (organiser.name && organiser.address) {
    return inlineText(`${organiser.name} <${organiser.address}>`);
  }
  return inlineText(organiser.address || organiser.name) || null;
}

/** "the organiser, Name <address>", or just "the organiser" if unknown. */
function theOrganiser(event) {
  const label = organiserLabel(event);
  return label ? `the organiser, ${label}` : 'the organiser';
}

/**
 * "'Subject' on …", with a fallback for an event that has no subject. For a
 * recurring event it says whether that is one occurrence or all of them
 * (#405).
 */
function eventTitle(event) {
  const subject = event.subject
    ? `'${inlineText(event.subject)}'`
    : '(no subject)';
  const when = eventWhen(event);
  switch (appliesTo(event)) {
    case 'series':
      return `the whole series ${subject} (every occurrence, first ${when})`;
    case 'occurrence':
      return `one occurrence of ${subject} ${when}`;
    default:
      return `${subject} ${when}`;
  }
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

/** A short offset must follow the clock. A date can also end in -01 (#571). */
function hasOwnZone(dateTime) {
  const text = String(dateTime).trim();
  return (
    /(?:Z|GMT)$/i.test(text) ||
    // The year in 01-03-2027 isn't an offset.
    (/[+-]\d{2}:?\d{2}$/.test(text) &&
      !/\d-(?:\d{1,2}|[a-z]+)-\d{4}$/i.test(text)) ||
    /(?:\d:\d{2}(?:[.,]\d+)?|[ap]m)\s*(?:GMT\s*)?[+-]\d{1,2}(?::?\d{2})?$/i.test(
      text
    )
  );
}

/**
 * One end of a create-event time. A zoned time is an instant, shown
 * as local time with its offset in the named zone (#376): "2026-12-15T01:00Z
 * (Australia/Melbourne)" read as a contradiction. If the zone can't be
 * formatted, the instant is shown as given, without a zone label. A time
 * without a zone is wall-clock time in the named zone, shown as given.
 * @returns {{text: string, zone: (string|null)}} zone: the label to add
 */
function createTime({ dateTime, timeZone }) {
  if (!hasOwnZone(dateTime)) return { text: dateTime, zone: timeZone };
  // These explicitly zoned inputs include written dates as well as ISO (#571).
  const local = formatLocal(Date.parse(String(dateTime).trim()), timeZone);
  return local
    ? { text: local, zone: timeZone }
    : { text: dateTime, zone: null };
}

/** "on A to B (zone)", or each end with its own zone when they differ. */
function createWhen(start, end) {
  const from = createTime(start);
  const to = createTime(end);
  const label = (zone) => (zone ? ` (${inlineTimeZone(zone)})` : '');
  return from.zone === to.zone
    ? `on ${from.text} to ${to.text}${label(from.zone)}`
    : `on ${from.text}${label(from.zone)} to ${to.text}${label(to.zone)}`;
}

/**
 * Preview create-event: who would be invited.
 * @param {object} event - The POST body create-event would send
 * @param {{format: string, guessed: boolean}|null} bodyFormat - The format of
 *   the caller's body, if any
 */
async function previewCreateEvent(event, bodyFormat) {
  const { subject, start, end } = event;
  const attendees = event.attendees || [];
  const own =
    attendees.length > 0
      ? await getOwnAddress(await ensureAuthenticated())
      : null;
  const summary = summariseAttendees(attendees, own);

  const when = createWhen(start, end);
  const head = `Creates '${inlineText(subject)}' ${when} in your calendar`;
  const list = recipientList(summary);
  let lines;
  if (summary.people.length > 0) {
    lines = [`${head} and emails invitations to ${list.phrase}.`];
  } else if (summary.resources.length > 0) {
    lines = [
      `${head} and emails invitations to ${list.phrase}. No people are invited.`,
    ];
  } else {
    lines = [
      summary.includesSelf
        ? `${head}. ${ONLY_YOU}, so no invitations are sent.`
        : `${head}. No attendees, so no invitations are sent.`,
    ];
  }

  if (bodyFormat) lines.push(`Body format: ${bodyFormatLabel(bodyFormat)}`);

  return dryRunResult([...lines, ...list.lines], {
    action: 'create',
    subject,
    ...list.meta,
    event,
  });
}

/** Preview manage-event cancel: who gets the cancellation. */
async function previewCancelEvent(accessToken, { eventId, comment }, event) {
  const meta = { action: 'cancel', eventId, appliesTo: appliesTo(event) };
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
  const list = recipientList(summary);
  // A room or resource is emailed the cancellation too, so an event with
  // only rooms still notifies someone.
  const lines =
    list.meta.notified > 0
      ? [
          `Cancels ${title} and emails a cancellation to ${list.phrase}.`,
          messageLine(comment),
        ]
      : [
          summary.includesSelf
            ? `Cancels ${title}. ${ONLY_YOU}, so nobody else is emailed.`
            : `Cancels ${title}. It has no attendees, so nobody is emailed.`,
        ];

  return dryRunResult(
    [...lines, ...alreadyCancelledLines(event), ...list.lines],
    { ...meta, ...list.meta }
  );
}

/** Preview manage-event decline: whether the organiser is emailed. */
async function previewDeclineEvent(
  accessToken,
  { eventId, comment, sendResponse },
  event
) {
  const meta = { action: 'decline', eventId, appliesTo: appliesTo(event) };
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
async function previewDeleteEvent(accessToken, { eventId }, event) {
  const meta = { action: 'delete', eventId, appliesTo: appliesTo(event) };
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
  if (event.isCancelled || summary.byAddress.size === 0) {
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

  const list = recipientList(summary);
  return dryRunResult(
    [
      `${head} and emails a cancellation to ${list.phrase}.`,
      'To word that cancellation yourself, use action=cancel with a `comment` instead.',
      RESTORE_NOTE,
      ...list.lines,
    ],
    { ...meta, ...list.meta }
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

/** Compare people and rooms together so a type change is one change (#579). */
function attendeeChanges(before, after, attendeesOnly) {
  const added = [];
  const removed = [];
  const changed = [];
  const typeLines = [];
  for (const [key, recipient] of after.byAddress) {
    const previous = before.byAddress.get(key);
    if (!previous) added.push(recipient);
    else if (previous.type !== recipient.type) {
      changed.push(recipient);
      const note = attendeesOnly ? ' (may be emailed)' : '';
      typeLines.push(
        `Type changed${note}: ${addresses([recipient])} (${previous.type} → ${recipient.type})`
      );
    }
  }
  for (const [key, recipient] of before.byAddress) {
    if (!after.byAddress.has(key)) removed.push(recipient);
  }

  const changeLines = [];
  const addLine = (label, recipients) => {
    if (recipients.length) {
      changeLines.push(`${label}: ${addresses(recipients)}`);
    }
  };
  const person = (p) => p.type !== 'resource';
  const room = (p) => p.type === 'resource';
  addLine('Added (sent an invitation)', added.filter(person));
  addLine('Removed (sent a cancellation)', removed.filter(person));
  addLine('Rooms or resources added (sent an invitation)', added.filter(room));
  addLine(
    'Rooms or resources removed (sent a cancellation)',
    removed.filter(room)
  );
  return {
    added,
    removed,
    changed,
    changeLines: [...changeLines, ...typeLines],
  };
}

/**
 * Who a manage-event update would email (#303): the attendees of an event
 * you organise, plus who is added or removed when `attendees` is replaced.
 * @param {string} accessToken
 * @param {{patch: object, event: object, unsent: boolean}} options - The PATCH
 *   body, event as read and whether earlier invitations may still go out
 * @returns {Promise<{lines: string[], notified: number, external: (number|null), recipients?: Array}>}
 */
async function describeUpdateRecipients(accessToken, { patch, event, unsent }) {
  const title = eventTitle(event);
  const fields = Object.keys(patch);

  if (!event.isOrganizer && !unsent) {
    return {
      lines: [
        `Updates ${title}. You aren't the organiser, so this changes only your copy and nobody is emailed.`,
      ],
      notified: 0,
      external: 0,
    };
  }

  const own = await ownAddressFor(accessToken, event);
  const before = summariseAttendees(
    Array.isArray(event.attendees) ? event.attendees : [],
    own
  );
  const after = patch.attendees
    ? summariseAttendees(patch.attendees, own, before)
    : before;

  const lines = [];
  if (!unsent && fields.every((field) => PERSONAL_FIELDS.has(field))) {
    lines.push(
      `Updates ${title}. Only your own settings change (${fields.join(', ')}), so attendees aren't sent an update.`
    );
    return { lines, notified: 0, external: 0 };
  }

  if (!before.byAddress.size && !after.byAddress.size) {
    if (unsent) {
      return {
        lines: [
          `Updates ${title}. The possible recipients couldn't be confirmed.`,
        ],
        notified: 0,
        external: null,
      };
    }
    lines.push(
      after.includesSelf
        ? `Updates ${title}. ${ONLY_YOU}, so nobody else is emailed.`
        : `Updates ${title}. It has no attendees, so nobody is emailed.`
    );
    return { lines, notified: 0, external: 0 };
  }

  const attendeesOnly = fields.length === 1 && fields[0] === 'attendees';
  const { added, removed, changed, changeLines } = attendeeChanges(
    before,
    after,
    attendeesOnly
  );

  // Graph doesn't say whether a type change alone sends mail. Include
  // those addresses in the maximum and name them separately (#579).
  if (attendeesOnly && !unsent) {
    const definite = added.length + removed.length;
    const notified = definite + changed.length;
    if (!notified) {
      lines.push(
        `Updates ${title}. No attendee is added or removed, so nobody is emailed.`
      );
      return { lines, notified: 0, external: 0 };
    }
    const external =
      after.external === null
        ? null
        : [...added, ...removed, ...changed].filter((p) => p.external).length;
    const total = `${plural(notified, 'recipient')} (${externalLabel(external)})`;
    let head = `Updates the attendees of ${title} and `;
    if (!changed.length) {
      head += `emails ${total}. Only the people and rooms added or removed are emailed; the others aren't (unless a removed address is a distribution list, when Graph emails every attendee).`;
    } else if (!definite) {
      head += `may email ${total}.`;
    } else {
      head += `emails ${plural(definite, 'recipient')} and may email ${changed.length} more, up to ${total}.`;
      if (removed.length) {
        head +=
          ' If a removed address is a distribution list, Graph emails every attendee.';
      }
    }
    return { lines: [head, ...changeLines], notified, external };
  }

  const list = recipientList(after, removed);
  if (unsent) {
    return {
      lines: [
        `Updates ${title} and may email ${list.phrase}.`,
        ...changeLines,
        ...list.lines,
      ],
      ...list.meta,
    };
  }
  const nobodyLeft = !after.byAddress.size;
  const simple = list.meta.notified === after.people.length;
  let head = `Updates ${title} and emails ${simple ? 'an update to ' : ''}${list.phrase}.`;
  if (nobodyLeft) head += ' Every attendee is removed.';
  else if (after.people.length === 0) {
    head +=
      ' It has no people attendees; its rooms or resources are sent the update.';
  }
  return { lines: [head, ...changeLines, ...list.lines], ...list.meta };
}

module.exports = {
  emailDomain,
  summariseAttendees,
  describeUpdateRecipients,
  previewCreateEvent,
  previewCancelEvent,
  previewDeclineEvent,
  previewDeleteEvent,
};
