/**
 * Update event functionality.
 *
 * Wraps the Microsoft Graph PATCH /me/events/{id} endpoint. Sends only
 * the fields the caller provides — anything left out is preserved
 * server-side. Useful for re-scheduling, adding/removing attendees,
 * editing the body, or tweaking metadata without rebuilding the event
 * from scratch (which loses RSVP state).
 *
 * Supports the following Graph event properties:
 *   - subject
 *   - start          (date or date-time string or {dateTime, timeZone} object)
 *   - end            (same shape as start)
 *   - attendees      (full replacement list; email strings or {email, type})
 *   - body           (text or html, see bodyFormat; sent as HTML)
 *   - location       (displayName)
 *   - isOnlineMeeting
 *   - sensitivity    (normal | personal | private | confidential)
 *   - showAs         (free | tentative | busy | oof | workingElsewhere | unknown)
 *   - importance     (low | normal | high)
 *   - categories     (full replacement array of category names)
 *   - reminderMinutesBeforeStart
 *
 * `dryRun: true` returns a preview of the PATCH payload without changing
 * anything — useful for confirming behaviour before mutating real data.
 * The event is read first for its type, because a series ID needs
 * `scope: "series"` (#405), its current attendees when an attendee has no
 * explicit type, so existing optional/resource attendees keep theirs (#249),
 * and whether it is online for a new body (#527) or isOnlineMeeting (#578).
 * With a session limit on create-event, check for both new attendees and
 * unsent invitations, even on a change to the subject alone.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { graphEventTime, eventTimeLines } = require('./event-time');
const { inlineText } = require('../utils/response-formatter');
const {
  normaliseAttendees,
  ATTENDEE_NEXT_STEP,
  buildAttendees,
  checkAttendeeAllowlist,
  newAddresses,
} = require('./attendees');
const {
  bodyFormatOf,
  bodyFormatLabel,
  eventBody,
} = require('../utils/body-format');
const { toolError } = require('../utils/tool-error');
const {
  acceptedUnconfirmed,
  graphFailureError,
  isStaleWrite,
  nothingWritten,
} = require('../utils/graph-failure');
const {
  checkRateLimit,
  dryRunResult,
  peekRateLimit,
  resolveSessionLimit,
  writeWithSlot,
} = require('../utils/safety');
const { describeUpdateRecipients } = require('./preview');
const { EVENT_ID_STEPS, appliesTo, readGuardedEvent } = require('./series');
const {
  ONLINE_MEETING_FIELDS,
  onlineMeetingRefusal,
  droppedLinkLines,
} = require('./online-meeting');

const SENSITIVITY_VALUES = new Set([
  'normal',
  'personal',
  'private',
  'confidential',
]);
const SHOW_AS_VALUES = new Set([
  'free',
  'tentative',
  'busy',
  'oof',
  'workingElsewhere',
  'unknown',
]);
const IMPORTANCE_VALUES = new Set(['low', 'normal', 'high']);

/** For an update with no clear answer: Graph can save it, then fail (#527). */
function uncertainUpdateStep(patch) {
  const warning = 'The event may have been changed, and its attendees emailed.';
  if (patch.isOnlineMeeting === false) {
    return `${warning} Do not repeat this call. Microsoft can ignore isOnlineMeeting: false. Check the event in Outlook and remove the online meeting there if needed.`;
  }
  return `${warning} Look at the event with \`list-events\` first, and repeat the update only if the change is missing. That shows only the start of the body: if it can't settle it, ask the user to open the event in Outlook.`;
}

// A flag-only PATCH may omit the recipients. Use the event read and
// keep the warning unless we can rule out an email (#578).
function mayEmailAttendees(event, response) {
  const isOrganizer = response.isOrganizer ?? event.isOrganizer;
  if (isOrganizer === false) return false;
  const attendees = response.attendees ?? event.attendees;
  if (!Array.isArray(attendees)) return true;
  if (!attendees.length) return false;
  const organiser = (response.organizer ?? event.organizer)?.emailAddress
    ?.address;
  if (isOrganizer !== true || !organiser) return true;
  const own = organiser.toLowerCase();
  return attendees.some((a) => a?.emailAddress?.address?.toLowerCase() !== own);
}

/** The session limit that invitations count towards. */
const INVITE_LIMIT = 'create-event';

// Outlook can save attendees without inviting them. Under a limit, an
// incomplete read mustn't be taken as proof that invitations went out.
function unsentWarning(event, patch, limited) {
  if (patch.attendees?.length === 0) return null;
  if (event.isDraft !== true && !limited) return null;
  if (Array.isArray(event.attendees)) {
    if (event.isDraft === false) return null;
    const own = event.organizer?.emailAddress?.address?.toLowerCase();
    const others = event.attendees.some(
      (a) => !own || a?.emailAddress?.address?.toLowerCase() !== own
    );
    if (!others) return null;
  }
  const why =
    event.isDraft === true
      ? 'The meeting has changes that were never sent'
      : 'Microsoft Graph did not confirm the attendee list and invitation status';
  return `${why}, so the update may send invitations for the first time.`;
}

function inviteRefusal(refusal, added, warning) {
  const [first, ...rest] = refusal.content;
  const reason = added.length
    ? `it would add ${inlineText(added.join(', '))}, and adding attendees counts towards the ${INVITE_LIMIT} session limit. `
    : '';
  const detail = [warning, first.text].filter(Boolean).join(' ');
  const text = `Event not updated: ${reason}${detail}`;
  return { ...refusal, content: [{ ...first, text }, ...rest] };
}

/** For a preview: whether the session limit would refuse the real update. */
function inviteLimitLines(added, warning) {
  if (!warning && !added.length) return [];
  const lines = warning ? [warning] : [];
  const { limit, envKey, raw } = resolveSessionLimit(INVITE_LIMIT);
  if (limit === null) return lines;
  if (!peekRateLimit(INVITE_LIMIT)) {
    if (warning) {
      lines.push(
        `The real update would use one slot of the ${INVITE_LIMIT} session limit.`
      );
    }
    return lines;
  }
  const reason = warning ? 'this update' : 'adding attendees';
  return [
    ...lines,
    `The real update would be refused: ${reason} counts towards the ${INVITE_LIMIT} session limit (${envKey}=${raw}), which ${limit === 0 ? 'allows none' : 'is used up'}.`,
  ];
}

/**
 * With a session limit, an attendee list that adds nobody needs the version of
 * the event it was compared with.
 */
function noVersionRefusal() {
  return toolError(
    "Event not updated: Microsoft Graph gave no version of the event, so the attendee list can't be checked against later changes. Nothing was changed.",
    {
      nextStep:
        'Retry once. If it happens again, ask the user to change the attendees in Outlook; the other fields can still be changed here without `attendees`.',
    }
  );
}

/**
 * Whether an update refused for an old version may go to the event as it is
 * `now`: still the same one event, occurrence or series as `before`, and with
 * a new body, still no online meeting and still the same text.
 */
function mayResend(before, now, hasBody) {
  if (!now['@odata.etag'] || appliesTo(now) !== appliesTo(before)) return false;
  if (!hasBody) return true;
  return (
    Boolean(now.body) &&
    !onlineMeetingRefusal(now) &&
    now.body.content === before.body?.content &&
    now.body.contentType === before.body?.contentType
  );
}

/**
 * Update event handler
 * @param {object} args - Tool arguments
 * @param {{signal?: AbortSignal}} [call] - signal: aborted once the client
 *   has cancelled the call
 * @returns {object} - MCP response
 */
async function handleUpdateEvent(args, { signal } = {}) {
  const {
    eventId,
    subject,
    start,
    end,
    attendees,
    body,
    bodyFormat,
    location,
    isOnlineMeeting,
    sensitivity,
    showAs,
    importance,
    categories,
    reminderMinutesBeforeStart,
    dryRun = false,
  } = args;

  if (!eventId) {
    return toolError('Event ID is required to update an event.');
  }

  // Some clients send null for every optional field they leave out
  const hasBody = body !== undefined && body !== null;
  if (bodyFormat && !hasBody) {
    return toolError(
      'bodyFormat applies only to body, and this update has no body. Nothing was changed.',
      {
        nextStep:
          'Pass the full new body with bodyFormat to change the format of the event body, or leave bodyFormat out.',
      }
    );
  }

  // Build the patch body from only the fields the caller actually provided.
  // Graph treats absent properties as "no change", so we never overwrite
  // something the user didn't intend to touch.
  const patch = {};
  // Attendee entries without an explicit type, which need the event's
  // current attendees to resolve (#249).
  let untypedAttendees = null;

  if (subject !== undefined) patch.subject = subject;

  if (start !== undefined) patch.start = graphEventTime(start);
  if (end !== undefined) patch.end = graphEventTime(end);

  if (attendees !== undefined) {
    // Replaces the full attendee list — Graph PATCH on this property is
    // not additive. Caller must pass the desired complete list.
    let entries;
    try {
      entries = normaliseAttendees(attendees || []);
    } catch (error) {
      return toolError(error.message, { nextStep: ATTENDEE_NEXT_STEP });
    }
    patch.attendees = buildAttendees(entries);
    // Graph emails every attendee on the new list, so check them all.
    const allowlistError = checkAttendeeAllowlist(patch.attendees, {
      operation: 'update',
      dryRun,
    });
    if (allowlistError) return allowlistError;
    if (entries.some((entry) => !entry.type)) untypedAttendees = entries;
  }

  const format = hasBody ? bodyFormatOf(body, bodyFormat) : null;
  if (format) patch.body = eventBody(body, format);

  if (location !== undefined) {
    patch.location = { displayName: location };
  }

  if (isOnlineMeeting !== undefined) {
    patch.isOnlineMeeting = Boolean(isOnlineMeeting);
  }

  if (sensitivity !== undefined) {
    if (!SENSITIVITY_VALUES.has(sensitivity)) {
      return toolError(
        `Invalid sensitivity: '${sensitivity}'. Must be one of: ${[...SENSITIVITY_VALUES].join(', ')}.`
      );
    }
    patch.sensitivity = sensitivity;
  }

  if (showAs !== undefined) {
    if (!SHOW_AS_VALUES.has(showAs)) {
      return toolError(
        `Invalid showAs: '${showAs}'. Must be one of: ${[...SHOW_AS_VALUES].join(', ')}.`
      );
    }
    patch.showAs = showAs;
  }

  if (importance !== undefined) {
    if (!IMPORTANCE_VALUES.has(importance)) {
      return toolError(
        `Invalid importance: '${importance}'. Must be one of: ${[...IMPORTANCE_VALUES].join(', ')}.`
      );
    }
    patch.importance = importance;
  }

  if (categories !== undefined) {
    // Full replacement, like attendees. Pass [] to clear all categories.
    patch.categories = Array.isArray(categories) ? categories : [];
  }

  if (reminderMinutesBeforeStart !== undefined) {
    const reminder = Number(reminderMinutesBeforeStart);
    if (!Number.isFinite(reminder) || reminder < 0) {
      return toolError(
        `Invalid reminderMinutesBeforeStart: '${reminderMinutesBeforeStart}'.`,
        {
          nextStep:
            'Pass a non-negative number of minutes or leave the reminder out.',
        }
      );
    }
    patch.reminderMinutesBeforeStart = reminder;
  }

  const fields = Object.keys(patch);
  if (fields.length === 0) {
    return toolError('No fields to update.', {
      nextStep:
        'Pass at least one field to change, such as subject, start, end or location.',
    });
  }

  const checkOnline = patch.isOnlineMeeting !== undefined;
  const otherFields = fields.filter((field) => field !== 'isOnlineMeeting');
  // Even a flag-only update can email attendees (#578).
  const flagOnly = checkOnline && fields.length === 1;
  const limited = resolveSessionLimit(INVITE_LIMIT).limit !== null;
  const checkList = limited && patch.attendees?.length > 0;
  const added = (event) =>
    checkList ? newAddresses(patch.attendees, event) : [];

  let attempted = false;
  let droppedLinks = [];
  try {
    const accessToken = await ensureAuthenticated();
    const read = () =>
      readGuardedEvent(accessToken, args, {
        what: 'Error updating event',
        refused: 'event update',
        signal,
        fields: [
          ...(untypedAttendees || limited || flagOnly ? ['attendees'] : []),
          ...(limited || flagOnly ? ['organizer'] : []),
          ...(limited || dryRun ? ['isDraft'] : []),
          ...(flagOnly ? ['isOrganizer'] : []),
          ...(format ? ONLINE_MEETING_FIELDS : []),
          ...(checkOnline ? ['isOnlineMeeting'] : []),
        ],
      });
    const { event, refusal } = await read();
    if (refusal) return refusal;
    const online = format ? onlineMeetingRefusal(event) : null;
    if (online) return online;
    if (checkList && !event['@odata.etag'] && !added(event).length) {
      return noVersionRefusal();
    }
    if (format) {
      droppedLinks = droppedLinkLines(event.body?.content, patch.body.content, {
        done: !dryRun,
      });
    }

    // Keep the type of attendees already on the event: an entry without an
    // explicit type takes its current type, so a room or optional attendee
    // isn't turned into a required one. Runs before the dryRun return so the
    // preview shows the resolved types.
    if (untypedAttendees) {
      patch.attendees = buildAttendees(untypedAttendees, event.attendees);
    }

    // dryRun: show the caller what would be sent without changing anything.
    if (dryRun) {
      // Microsoft ignores false once online, but still receives it (#578).
      const staysOnline =
        event.isOnlineMeeting === true && patch.isOnlineMeeting === false;
      const fieldsChanged = staysOnline ? otherFields : fields;
      const warning = unsentWarning(event, patch, limited);
      // Say who would be emailed, as the cancel/decline/delete previews do
      // (#303); the PATCH body follows.
      const { lines, ...recipients } = await describeUpdateRecipients(
        accessToken,
        {
          patch,
          event,
          unsent: Boolean(warning),
        }
      );
      if (staysOnline) {
        lines.push(
          'Microsoft will keep this meeting online despite isOnlineMeeting: false. Remove the online meeting in Outlook.'
        );
      }
      return dryRunResult(
        [
          ...lines,
          ...inviteLimitLines(added(event), warning),
          ...(format ? [`Body format: ${bodyFormatLabel(format)}`] : []),
          ...droppedLinks,
          '',
          `Would PATCH \`me/events/${eventId}\` with:`,
          '',
          '```json',
          JSON.stringify(patch, null, 2),
          '```',
          '',
          `Fields that would change: ${fieldsChanged.join(', ') || 'none'}`,
        ],
        {
          eventId,
          appliesTo: appliesTo(event),
          patch,
          fieldsChanged,
          ...recipients,
        }
      );
    }

    const endpoint = `me/events/${idSegment(eventId)}`;

    // A new body only goes to the version just read: someone may have made it
    // an online meeting since. A limit also depends on the attendees and
    // whether changes were sent. Graph doesn't document If-Match for
    // events, but honours it (live test, Dec 2026).
    const versioned = Boolean(format) || limited;
    /** One try, for the event as `current`: refused by the limit, or sent. */
    const send = async (current) => {
      const adding = added(current);
      const warning = limited && unsentWarning(current, patch, limited);
      const counts = Boolean(warning) || adding.length > 0;
      if (counts) {
        const advice = warning
          ? 'Send or discard the meeting in Outlook first.'
          : undefined;
        const limitError = checkRateLimit(INVITE_LIMIT, undefined, advice);
        if (limitError) {
          return { refused: inviteRefusal(limitError, adding, warning) };
        }
      }
      const version = versioned && current['@odata.etag'];
      const write = () =>
        callGraphAPI(
          accessToken,
          'PATCH',
          endpoint,
          patch,
          {},
          version ? { 'If-Match': version } : {},
          // A server error can come after attendees were emailed (#578).
          { retry: 'throttle' }
        );
      attempted = true;
      const response = await (counts
        ? writeWithSlot(INVITE_LIMIT, write)
        : write());
      return { response };
    };
    let sent;
    try {
      sent = await send(event);
    } catch (error) {
      const checked = versioned && event['@odata.etag'];
      if (!checked || !isStaleWrite(error)) throw error;
      // Nothing was written, nobody emailed, and any slot was given back.
      // Exchange gives a new event a new version within a second of its
      // creation (live test, Dec 2026), so look once more and recheck
      // possible invitations against the latest event.
      const { event: now } = await read();
      if (!now || !mayResend(event, now, Boolean(format))) throw error;
      if (untypedAttendees) {
        patch.attendees = buildAttendees(untypedAttendees, now.attendees);
      }
      sent = await send(now);
    }
    if (sent.refused) return sent.refused;
    const { response } = sent;
    // Only the final PATCH answer tells us whether the flag stuck (#578).
    const differs =
      checkOnline && response.isOnlineMeeting !== patch.isOnlineMeeting;
    const fieldsChanged = differs ? otherFields : fields;
    const output = [];
    const target = appliesTo(event);
    const meta = {
      eventId: response.id,
      appliesTo: target,
      subject: response.subject,
      start: response.start,
      end: response.end,
      fieldsChanged,
    };
    if (target === 'series') {
      output.push('Applies to the whole recurring series: every occurrence.');
    } else if (target === 'occurrence') {
      output.push('Applies to this one occurrence of a recurring event.');
    }
    if (response.id) {
      output.push(`**ID**: \`${response.id}\``);
    }
    output.push(...eventTimeLines(response));
    if (format) {
      output.push(`**Body format**: ${bodyFormatLabel(format)}`);
    }
    if (response.webLink) {
      output.push(`**Link**: ${response.webLink}`);
    }
    if (fieldsChanged.length) {
      output.push(`\nFields changed: ${fieldsChanged.join(', ')}`);
    }
    if (droppedLinks.length > 0) output.push('', ...droppedLinks);

    if (differs && typeof response.isOnlineMeeting !== 'boolean') {
      return acceptedUnconfirmed(null, 'Event update', {
        warning: 'Microsoft Graph did not confirm isOnlineMeeting.',
        details: output.join('\n'),
        nextStep:
          'Check the meeting in Outlook before making any more changes.',
        meta: { ...meta, eventId: response.id || eventId },
      });
    }

    if (differs) {
      meta.notApplied = ['isOnlineMeeting'];
      const warning = response.isOnlineMeeting
        ? 'isOnlineMeeting is true. Microsoft keeps an online meeting online.'
        : 'isOnlineMeeting is false. This account may have no online meeting provider.';
      const advice = response.isOnlineMeeting
        ? 'Remove the online meeting in Outlook.'
        : 'Add the online meeting in Outlook.';
      if (flagOnly) {
        output.unshift(`Event update was not applied. ${warning}`);
        if (mayEmailAttendees(event, response)) {
          output.push('Attendees may have been sent an update.');
        }
        return {
          ...toolError(output.join('\n'), {
            nextStep: `Do not repeat this call. ${advice}`,
          }),
          _meta: meta,
        };
      }
      output.push(`\n**Warning**: ${warning} ${advice}`);
    }

    output.unshift(
      `Event '${inlineText(response.subject) || eventId}' updated successfully.`
    );
    return {
      content: [{ type: 'text', text: output.join('\n') }],
      _meta: meta,
    };
  } catch (error) {
    if (isStaleWrite(error)) {
      return toolError(
        'Event not updated: it was changed after it was read, so nothing was changed here.',
        {
          nextStep:
            'Look at the event again with `list-events`, then repeat the update if it is still wanted.',
        }
      );
    }
    const result = graphFailureError(error, 'Error updating event', {
      refused: 'event update',
      byStatus: EVENT_ID_STEPS,
      uncertainNextStep: attempted ? uncertainUpdateStep(patch) : undefined,
    });
    // If the new body was saved, nothing else still shows the old link.
    if (attempted && !nothingWritten(error) && droppedLinks.length > 0) {
      result.content[0].text += `\n\n${droppedLinks.join('\n')}`;
    }
    return result;
  }
}

module.exports = handleUpdateEvent;
