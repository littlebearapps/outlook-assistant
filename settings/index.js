/**
 * Settings module for Outlook Assistant server
 *
 * Manages mailbox settings, automatic replies (out-of-office),
 * and working hours configuration.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError, nextStepText } = require('../utils/tool-error');
const { refuseStrayFields } = require('../utils/action-fields');
const { SETTINGS_ACTION_FIELDS } = require('./action-fields');
const { stripODataKeys } = require('../utils/odata-helpers');
const {
  graphFailureError,
  acceptedUnconfirmed,
} = require('../utils/graph-failure');
const {
  characterCount,
  clipText,
  clipWithMark,
} = require('../utils/clip-text');
const { currentCall, throwIfCancelled } = require('../utils/cancellation');
const { compareHours, hourMinute } = require('./working-hours');
const {
  codeBlock,
  codeSpan,
  formatNumber,
  inlineText,
} = require('../utils/response-formatter');

/** A 400 on a settings write: Graph refused the values as sent (#408). */
const SETTINGS_REFUSED_NEXT_STEP =
  'Microsoft Graph refused the settings as sent: check the values (dates, times, time zone; personal accounts support fewer options), preview with dryRun: true where offered, then retry.';
/** How to see what is stored when a change couldn't be confirmed (#535). */
const CHECK_REPLIES =
  'Run `mailbox-settings` with action=get and section=automaticRepliesSetting before repeating the change, and tell the user what it shows. If that fails too, they can look in Outlook on the web (Settings > Mail > Automatic replies).';
const CHECK_HOURS =
  'Run `mailbox-settings` with action=get and section=workingHours before repeating the change. If that fails too, the user can look in Outlook on the web (Settings > Calendar > Work hours and location).';
/** For a value Graph left out: a default would read as a fact (#535). */
const NOT_GIVEN = 'not given by Microsoft Graph';
/** A write with no clear answer (a server error, a timeout, a lost reply). */
const MAYBE_CHANGED = 'The change may have been made. ';
const { dryRunResult, dryRunUnsupported } = require('../utils/safety');
const { formatScheduleTime, readSchedule } = require('./schedule');

// Days of the week for working hours
const DAYS_OF_WEEK = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/**
 * Format time for display (HH:MM)
 */
function formatTime(timeString) {
  if (!timeString) return NOT_GIVEN;
  // Graph API returns time in ISO format like "08:00:00.0000000"
  return (
    hourMinute(timeString) || inlineText(clipText(timeString, { units: 5 }))
  );
}

/**
 * Format working hours for display
 */
function formatWorkingHours(settings) {
  const workingHours = settings || {};
  const lines = [];
  lines.push(
    `**Time Zone**: ${inlineText(workingHours.timeZone?.name) || NOT_GIVEN}`
  );
  lines.push(`**Start Time**: ${formatTime(workingHours.startTime)}`);
  lines.push(`**End Time**: ${formatTime(workingHours.endTime)}`);

  if (Array.isArray(workingHours.daysOfWeek)) {
    const days = workingHours.daysOfWeek.map(
      (d) => d.charAt(0).toUpperCase() + d.slice(1)
    );
    lines.push(`**Work Days**: ${inlineText(days.join(', ')) || 'none'}`);
  }

  return lines.join('\n');
}

/** The lines that hold a value: what was sent never came from Graph. */
const withoutMissing = (text) =>
  text
    .split('\n')
    .filter((line) => !line.endsWith(NOT_GIVEN))
    .join('\n');

/** Where a stored reply message stops, in UTF-16 units. */
const STORED_REPLY_CHARS = 500;

/** A stored reply message as it is, in a fence, with a note when it is cut. */
function storedReply(message) {
  const shown = clipText(message, { units: STORED_REPLY_CHARS });
  if (shown.length === message.length) return codeBlock(shown);
  const [first, all] = [shown, message].map((text) =>
    formatNumber(characterCount(text))
  );
  return `${codeBlock(shown)}\n_Reply cut at ${first} of ${all} characters. Outlook has the rest, and a new message replaces all of it._`;
}

/** The same on one line, for the result of a change. */
const storedReplyLine = (message) =>
  codeSpan(clipWithMark(message, STORED_REPLY_CHARS, '…'));

/**
 * Format automatic replies for display
 * @param {object} reply - The automaticRepliesSetting
 * @param {{onOneLine?: boolean}} [options] - onOneLine: each reply on the
 *   line of its label, not with its own line breaks
 */
function formatAutomaticReplies(reply, { onOneLine = false } = {}) {
  const settings = reply || {};
  const shown = (message) =>
    onOneLine ? ` ${storedReplyLine(message)}` : `\n${storedReply(message)}`;
  const lines = [];
  lines.push(
    settings.status
      ? `**Status**: ${{ disabled: '🔴 Disabled', alwaysEnabled: '🟢 Always Enabled' }[settings.status] || '📅 Scheduled'}`
      : `**Status**: ${NOT_GIVEN}, so replies may be on. Look in Outlook on the web (Settings > Mail > Automatic replies).`
  );

  if (settings.status !== 'disabled') {
    // Graph keeps a start and end even for alwaysEnabled; they only apply
    // to a scheduled status (#305).
    if (settings.status === 'scheduled' && settings.scheduledStartDateTime) {
      lines.push(
        `**Scheduled Start**: ${formatScheduleTime(settings.scheduledStartDateTime)}`
      );
    }
    if (settings.status === 'scheduled' && settings.scheduledEndDateTime) {
      lines.push(
        `**Scheduled End**: ${formatScheduleTime(settings.scheduledEndDateTime)}`
      );
    }

    if (settings.internalReplyMessage) {
      lines.push(
        `\n**Internal Reply**:${shown(settings.internalReplyMessage)}`
      );
    }

    if (settings.externalReplyMessage) {
      lines.push(
        `\n**External Reply**:${shown(settings.externalReplyMessage)}`
      );
    }

    lines.push(
      `\n**External Audience**: ${settings.externalAudience || NOT_GIVEN}`
    );
  }

  return lines.join('\n');
}

/**
 * Shown whenever automatic replies are switched on. On a personal
 * Outlook.com account, replies set through Graph were stored but never sent,
 * scheduled or always on (#305, live-tested 2026-10-05 and 2026-11-02). The
 * server can't tell a personal account from a work one, so it always shows.
 */
const PERSONAL_DELIVERY_NOTE =
  'Note for personal Outlook.com accounts: Graph saves these automatic replies, but Outlook.com may not send them (in live tests neither a scheduled window nor "always on" set this way produced a reply). To be sure they go out, check them in Outlook on the web (Settings > Mail > Automatic replies) or the Outlook app.';

/** Who gets the external reply, for each externalAudience value. */
const EXTERNAL_AUDIENCE_LABELS = {
  none: 'nobody',
  contactsOnly: 'only senders in your contacts',
  all: 'all external senders',
};

/** Longest stretch of a reply message quoted in a preview. */
const REPLY_PREVIEW_CHARS = 100;

/** The start of a reply message, as code: it is often HTML. */
function quoteReply(message) {
  return codeSpan(clipWithMark(message, REPLY_PREVIEW_CHARS, '…'));
}

/** "get a 25-character reply: `…`" (or no message) for a preview. */
function describeReply(message, unchanged) {
  const tag = unchanged ? ' (unchanged)' : '';
  if (!message) return `— no reply message is set${tag}`;
  return `get a ${message.length}-character reply${tag}: ${quoteReply(message)}`;
}

/** "scheduled, from A to B (UTC)" */
function describeSchedule(start, end) {
  if (!start?.dateTime || !end?.dateTime) return 'scheduled';
  return `scheduled, from ${formatScheduleTime(start)} to ${formatScheduleTime(end)}`;
}

/**
 * What an accepted but unconfirmed set-auto-replies may have started, and
 * what was sent (#535). Only fields the call set are named: the rest may
 * hold anything.
 * @param {object} sent - The automaticRepliesSetting in the PATCH
 * @param {string|null} zoneNote - Which zone a time without one was read in
 */
function describeSentReplies(sent, zoneNote) {
  const { status, externalAudience: audience } = sent;
  const start = formatScheduleTime(sent.scheduledStartDateTime);
  const end = formatScheduleTime(sent.scheduledEndDateTime);
  const effect = {
    alwaysEnabled:
      'Automatic replies may be on now and going to other people, with no end date.',
    scheduled: `Automatic replies may go to other people from ${start} to ${end}.`,
    disabled: 'Automatic replies may still be on and going to other people.',
  }[status];
  const lines = [
    `**${effect || 'If automatic replies are on, other people may already be getting them with this change.'}**`,
    '',
    '**Sent**:',
  ];
  if (status) lines.push(`- Status: ${status}`);
  if (audience) {
    lines.push(
      `- External audience: ${EXTERNAL_AUDIENCE_LABELS[audience]} (${audience})`
    );
  }
  for (const [label, message] of [
    ['Internal', sent.internalReplyMessage],
    ['External', sent.externalReplyMessage],
  ]) {
    if (message !== undefined) {
      lines.push(
        `- ${label} reply: ${message ? codeSpan(clipWithMark(message, REPLY_PREVIEW_CHARS, '…')) : 'empty'}`
      );
    }
  }
  if (zoneNote) lines.push('', `**Time zone**: ${zoneNote}`);
  if (status && status !== 'disabled') lines.push('', PERSONAL_DELIVERY_NOTE);
  return lines.join('\n');
}

/** The argument behind each automaticRepliesSetting field named otherwise. */
const REPLY_ARGS = {
  scheduledStartDateTime: 'startDateTime',
  scheduledEndDateTime: 'endDateTime',
};

/**
 * The arguments whose values the read-back left out, so nothing shows whether
 * they were saved (#535). The times sent to switch replies off don't count.
 * @param {object} sent - The automaticRepliesSetting in the PATCH
 * @param {object} updated - What Graph returned afterwards
 * @returns {string[]}
 */
function leftOut(sent, updated) {
  return Object.keys(sent)
    .filter((field) => !(sent.status === 'disabled' && REPLY_ARGS[field]))
    .filter(
      (field) =>
        updated[field] === undefined ||
        (updated[field] === null && sent[field] !== '')
    )
    .map((field) => REPLY_ARGS[field] || field);
}

/**
 * dryRun preview for set-auto-replies (#274): who would get an automatic
 * reply, when, and how long each message is. Fields the call doesn't set
 * keep their current values, so those are read first and marked unchanged.
 * With replies off nobody gets one, but the messages and audience in the call
 * are still saved, so those are listed.
 * @param {object} changes - The automaticRepliesSetting the call would PATCH
 * @param {object} current - The current automaticRepliesSetting
 * @param {string|null} [zoneNote] - Which zone a time without one was read in
 */
function previewAutomaticReplies(changes, current, zoneNote) {
  const effective = stripODataKeys({ ...current, ...changes });
  const unchanged = (field) => !(field in changes);
  const lines = [];

  const status = effective.status;
  const statusTag = unchanged('status') ? ' (unchanged)' : '';

  const internalLine = `Internal senders (your organisation): ${describeReply(effective.internalReplyMessage, unchanged('internalReplyMessage'))}`;
  const audience = effective.externalAudience;
  const audienceTag = `externalAudience=${audience || 'unknown'}${unchanged('externalAudience') ? '; unchanged' : ''}`;
  const newExternal = !unchanged('externalReplyMessage');
  const externalLines = [
    audience === 'none'
      ? `External senders: nobody (${audienceTag}).`
      : `External senders: ${EXTERNAL_AUDIENCE_LABELS[audience] || 'unknown audience'} (${audienceTag}) ${describeReply(effective.externalReplyMessage, unchanged('externalReplyMessage'))}`,
  ];
  if (newExternal && audience === 'none') {
    const message = effective.externalReplyMessage;
    externalLines.push(
      `External reply message, saved but not sent while externalAudience=none: ${message ? `${message.length} characters: ${quoteReply(message)}` : 'empty'}`
    );
  }

  if (status === 'disabled') {
    lines.push(
      `Status: off (disabled)${statusTag}. Nobody gets an automatic reply.`
    );
    const saved = [];
    if (!unchanged('internalReplyMessage')) saved.push(internalLine);
    if (newExternal || !unchanged('externalAudience')) {
      saved.push(...externalLines);
    }
    if (saved.length > 0) {
      lines.push('Also saved, for when replies are next on:', ...saved);
    }
    return dryRunResult(lines, { settings: effective });
  }
  if (status === 'alwaysEnabled') {
    lines.push(`Status: on now, with no end date (alwaysEnabled)${statusTag}.`);
  } else {
    lines.push(
      `Status: ${describeSchedule(effective.scheduledStartDateTime, effective.scheduledEndDateTime)}${statusTag}.`
    );
    if (zoneNote) lines.push(zoneNote);
  }

  lines.push(internalLine, ...externalLines);

  lines.push('', PERSONAL_DELIVERY_NOTE);

  return dryRunResult(lines, { settings: effective });
}

/**
 * Get mailbox settings handler
 */
async function handleGetMailboxSettings(args) {
  const section = args.section; // Optional: 'all', 'language', 'timezone', 'workingHours', 'automaticReplies'

  try {
    const accessToken = await ensureAuthenticated();

    let endpoint = 'me/mailboxSettings';
    if (section && section !== 'all') {
      endpoint = `me/mailboxSettings/${section}`;
    }

    const settings = await callGraphAPI(accessToken, 'GET', endpoint);

    const output = [];
    output.push('# Mailbox Settings\n');

    if (section && section !== 'all') {
      // Single section — format based on section type
      const sectionTitle = section.charAt(0).toUpperCase() + section.slice(1);
      output.push(`## ${sectionTitle}\n`);

      if (section === 'workingHours') {
        output.push(formatWorkingHours(settings));
      } else if (section === 'automaticRepliesSetting') {
        output.push(formatAutomaticReplies(settings));
      } else if (section === 'language') {
        output.push(`**Locale**: ${settings.locale || 'Not set'}`);
        output.push(`**Display Name**: ${settings.displayName || 'Not set'}`);
      } else if (section === 'timeZone') {
        // Graph API returns { value: "timezone string" } for scalar properties
        const tz = typeof settings === 'string' ? settings : settings.value;
        output.push(`**Zone**: ${tz || 'Not set'}`);
      } else {
        // Fallback for unknown sections
        output.push('```json');
        output.push(JSON.stringify(settings, null, 2));
        output.push('```');
      }
    } else {
      // All settings
      if (settings.language) {
        output.push('## Language');
        output.push(`**Locale**: ${settings.language.locale || 'Not set'}`);
        output.push(
          `**Display Name**: ${settings.language.displayName || 'Not set'}`
        );
        output.push('');
      }

      if (settings.timeZone) {
        output.push('## Time Zone');
        output.push(`**Zone**: ${settings.timeZone}`);
        output.push('');
      }

      if (settings.dateFormat) {
        output.push('## Date/Time Format');
        output.push(`**Date Format**: ${settings.dateFormat}`);
        output.push(`**Time Format**: ${settings.timeFormat || 'Not set'}`);
        output.push('');
      }

      if (settings.workingHours) {
        output.push('## Working Hours');
        output.push(formatWorkingHours(settings.workingHours));
        output.push('');
      }

      if (settings.automaticRepliesSetting) {
        output.push('## Automatic Replies (Out of Office)');
        output.push(formatAutomaticReplies(settings.automaticRepliesSetting));
        output.push('');
      }

      if (settings.delegateMeetingMessageDeliveryOptions) {
        output.push('## Delegate Settings');
        output.push(
          `**Meeting Message Delivery**: ${settings.delegateMeetingMessageDeliveryOptions}`
        );
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        settings: stripODataKeys(settings),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting mailbox settings', {
      refused: 'settings read',
    });
  }
}

/**
 * The automaticRepliesSetting a set-auto-replies call asks for, built from
 * its arguments alone, so a bad call is refused before sign-in.
 * @param {object} args - Tool arguments
 * @returns {{error: object}|{settings: object, zoneNote: string|null, uncheckedZone: string|null}}
 *   a tool error, or the PATCH with a note on the zone a time without one was
 *   read in, and that zone's name if only Graph can check it
 */
function buildAutomaticReplies(args) {
  const {
    enabled,
    internalReplyMessage,
    externalReplyMessage,
    externalAudience,
  } = args;
  const settings = {};

  const schedule = readSchedule(args);
  if (schedule?.error) return schedule;

  // Determine status
  if (enabled === false) {
    settings.status = 'disabled';
    // F-6: Graph keeps schedule timestamps when transitioning out of
    // 'scheduled' mode unless they're explicitly cleared, which leaves
    // status stuck at 'scheduled'. Reset both to the unix epoch so the
    // disable actually applies. Graph rejects null here.
    settings.scheduledStartDateTime = {
      dateTime: '1970-01-01T00:00:00.000',
      timeZone: 'UTC',
    };
    settings.scheduledEndDateTime = {
      dateTime: '1970-01-01T00:00:00.000',
      timeZone: 'UTC',
    };
  } else if (schedule) {
    settings.status = 'scheduled';
    settings.scheduledStartDateTime = schedule.start;
    settings.scheduledEndDateTime = schedule.end;
  } else if (enabled === true) {
    settings.status = 'alwaysEnabled';
  }

  // Reply messages
  if (internalReplyMessage !== undefined) {
    settings.internalReplyMessage = internalReplyMessage;
  }

  if (externalReplyMessage !== undefined) {
    settings.externalReplyMessage = externalReplyMessage;
  }

  // External audience
  if (externalAudience) {
    if (!['none', 'contactsOnly', 'all'].includes(externalAudience)) {
      return {
        error: toolError(
          "externalAudience must be 'none', 'contactsOnly', or 'all'."
        ),
      };
    }
    settings.externalAudience = externalAudience;
  }

  // F-4: refuse to claim "updated" when nothing meaningful changed.
  // Catches the misleading-success case where the caller passed only
  // externalAudience without enabled/scheduled — previously the wrapper
  // announced "Automatic replies updated!" with no actual state change.
  if (Object.keys(settings).length === 0) {
    return {
      error: toolError('No automatic-reply settings were provided.', {
        nextStep:
          'To change state, pass `enabled: true|false` or `startDateTime` + `endDateTime`. To update messages or audience, pass `internalReplyMessage`, `externalReplyMessage`, or `externalAudience`.',
      }),
    };
  }

  return {
    settings,
    zoneNote: schedule?.zoneNote || null,
    uncheckedZone: schedule?.uncheckedZone || null,
  };
}

/**
 * Set automatic replies (out of office) handler
 */
async function handleSetAutomaticReplies(args) {
  const { internalReplyMessage, externalReplyMessage, dryRun = false } = args;

  const {
    error: refusal,
    settings,
    zoneNote,
    uncheckedZone,
  } = buildAutomaticReplies(args);
  if (refusal) return refusal;
  const requestedStatus = settings.status || null;
  // Whether the PATCH was tried, and whether Graph accepted it: a failure
  // means something else each time (#535).
  let attempted = false;
  let accepted = false;

  try {
    const accessToken = await ensureAuthenticated();

    // dryRun: read the current setting to fill in what this call leaves
    // alone, and say who would get a reply; change nothing.
    if (dryRun) {
      const current = await callGraphAPI(
        accessToken,
        'GET',
        'me/mailboxSettings/automaticRepliesSetting'
      );
      const previewNote = uncheckedZone
        ? `${zoneNote} This server doesn't know that zone name, so it wasn't checked: Microsoft Graph refuses a mistyped one when the change is made.`
        : zoneNote;
      return previewAutomaticReplies(settings, current || {}, previewNote);
    }

    // Apply settings
    attempted = true;
    await callGraphAPI(accessToken, 'PATCH', 'me/mailboxSettings', {
      automaticRepliesSetting: settings,
    });
    accepted = true;

    // Get updated settings
    const updated = await callGraphAPI(
      accessToken,
      'GET',
      'me/mailboxSettings/automaticRepliesSetting'
    );
    if (!updated?.status) throw new Error('the read-back has no status');

    const output = [];
    if (requestedStatus) {
      output.push('Automatic replies updated!\n');
    } else {
      // F-4: no status-changing param was provided. Spell out exactly
      // which fields the PATCH carried so the caller doesn't think
      // the status flipped silently.
      const otherFields = Object.keys(settings).join(', ');
      output.push(
        `Updated automatic-reply settings (${otherFields}). No status change applied — pass \`enabled\` or \`startDateTime\`+\`endDateTime\` to change state.\n`
      );
    }
    output.push(formatAutomaticReplies(updated, { onOneLine: true }));
    if (zoneNote) output.push(`\n**Time zone**: ${zoneNote}`);

    // F-7: Graph silently coerces alwaysEnabled → disabled on personal
    // Outlook.com accounts (no error returned). Detect divergence
    // between requested and post-PATCH state and surface it to the
    // caller so they can correct the call.
    if (requestedStatus && updated.status !== requestedStatus) {
      let hint = '';
      if (
        requestedStatus === 'alwaysEnabled' &&
        updated.status === 'disabled'
      ) {
        hint =
          ' Some personal Outlook.com accounts turn `enabled: true` alone off: provide `startDateTime` + `endDateTime` instead.';
      }
      output.push(
        `\n**⚠ Warning**: Requested status \`${requestedStatus}\` but Graph applied \`${updated.status}\`.${hint}`
      );
    }

    if (updated.status !== 'disabled') {
      output.push(`\n**${PERSONAL_DELIVERY_NOTE.replace(': ', '**: ')}`);
    }

    // Warn if enabling without messages, when Graph said what is saved
    const messagesGiven =
      updated.internalReplyMessage !== undefined &&
      updated.externalReplyMessage !== undefined;
    if (
      updated.status !== 'disabled' &&
      !internalReplyMessage &&
      !externalReplyMessage
    ) {
      if (updated.internalReplyMessage || updated.externalReplyMessage) {
        const preview = clipWithMark(
          updated.internalReplyMessage || updated.externalReplyMessage,
          100
        );
        output.push(
          `\n**Note**: Using previously configured message: ${codeSpan(preview)}`
        );
      } else if (messagesGiven) {
        output.push(
          '\n**Warning**: Auto-replies enabled with no message configured. Recipients will receive a blank reply.'
        );
      }
    }

    const unconfirmed = leftOut(settings, updated);
    if (unconfirmed.length > 0) {
      const names = unconfirmed.map((name) => `\`${name}\``).join(' and ');
      output.push(
        `\n**⚠ Warning**: Microsoft Graph accepted the change but left out ${names} when it was read back, so what is stored for that is unknown.\n\n${nextStepText(CHECK_REPLIES)}`
      );
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        settings: stripODataKeys(updated),
        ...(unconfirmed.length > 0 && { confirmed: false, unconfirmed }),
      },
    };
  } catch (error) {
    if (accepted) {
      return acceptedUnconfirmed(error, 'The automatic replies change', {
        details: describeSentReplies(settings, zoneNote),
        nextStep: CHECK_REPLIES,
        meta: { requested: settings },
      });
    }
    const zoneStep = uncheckedZone
      ? `Check OUTLOOK_DEFAULT_TIMEZONE first: it is "${uncheckedZone}", and only Microsoft Graph can tell whether that is a time zone. An IANA name such as Australia/Melbourne, or an offset on both times, avoids the question. `
      : '';
    return graphFailureError(error, 'Error setting automatic replies', {
      refused: 'settings update',
      byStatus: { 400: `${zoneStep}${SETTINGS_REFUSED_NEXT_STEP}` },
      uncertainNextStep: attempted
        ? `${MAYBE_CHANGED}${CHECK_REPLIES}`
        : undefined,
    });
  }
}

/**
 * Set working hours handler
 */
function handleSetWorkingHours(args) {
  const { startTime, endTime, daysOfWeek, timeZone } = args;

  // Validate inputs
  if (!startTime && !endTime && !daysOfWeek && !timeZone) {
    return toolError(
      'At least one of startTime, endTime, daysOfWeek, or timeZone is required.',
      {
        nextStep:
          'Pass the working hours you want to change, for example `startTime: "09:00"`.',
      }
    );
  }

  // One or two hour digits, with optional seconds.
  const timeRegex = /^([01]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/;
  if (startTime && !timeRegex.test(startTime)) {
    return toolError('startTime must be in HH:MM or HH:MM:SS format.', {
      nextStep: 'Pass a 24-hour startTime such as 9:00 or 09:00.',
    });
  }
  if (endTime && !timeRegex.test(endTime)) {
    return toolError('endTime must be in HH:MM or HH:MM:SS format.', {
      nextStep: 'Pass a 24-hour endTime such as 9:30 or 17:00.',
    });
  }

  // Validate days of week
  if (daysOfWeek) {
    const invalidDays = daysOfWeek.filter(
      (d) => !DAYS_OF_WEEK.includes(d.toLowerCase())
    );
    if (invalidDays.length > 0) {
      return toolError(`Invalid days: ${codeSpan(invalidDays.join(', '))}.`, {
        nextStep: `Use these names in daysOfWeek: ${DAYS_OF_WEEK.join(', ')}.`,
      });
    }
  }

  // Graph merges these fields. Sending the others could undo an edit (#581).
  const workingHours = {};
  if (startTime) workingHours.startTime = graphTime(startTime);
  if (endTime) workingHours.endTime = graphTime(endTime);
  if (daysOfWeek) {
    workingHours.daysOfWeek = daysOfWeek.map((d) => d.toLowerCase());
  }
  if (timeZone) workingHours.timeZone = { name: timeZone };

  const result = hoursQueue.then(() => updateWorkingHours(workingHours));
  hoursQueue = result.then(
    () => {},
    () => {}
  );
  return result;
}

function graphTime(time) {
  const [hour, minute, second = '00'] = time.split(':');
  return `${hour.padStart(2, '0')}:${minute}:${second}.0000000`;
}

// Overlapping PATCHes can conflict. Keep the read-back in the same turn
// so it cannot see the next call's change (#581, #606).
let hoursQueue = Promise.resolve();

async function updateWorkingHours(workingHours) {
  let attempted = false;
  let accepted = false;
  try {
    throwIfCancelled(currentCall());
    const accessToken = await ensureAuthenticated();
    attempted = true;
    await callGraphAPI(accessToken, 'PATCH', 'me/mailboxSettings', {
      workingHours,
    });
    accepted = true;

    const updated = await callGraphAPI(
      accessToken,
      'GET',
      'me/mailboxSettings/workingHours'
    );
    const comparison = compareHours(workingHours, updated);
    if (!comparison) {
      throw new Error('the read-back left out a requested value');
    }

    const { applied, notApplied, notes } = comparison;
    const none = notApplied.length === Object.keys(workingHours).length;
    const output = [];
    if (!notes.length) output.push('Working hours updated!');
    else if (none) output.push('Working hours change was not applied.');
    else {
      if (!applied.length && !notApplied.length) {
        output.push('Microsoft accepted the change. Check the time zone.');
      }
      if (applied.length && notApplied.length) {
        output.push('Working hours change was partially applied.');
      }
      if (applied.length) output.push(`Applied: ${applied.join(', ')}.`);
      if (notApplied.length) {
        output.push(`Not applied: ${notApplied.join(', ')}.`);
      }
    }
    output.push(...notes, '', formatWorkingHours(updated));
    const text = output.join('\n');
    return {
      ...(none
        ? toolError(text, {
            nextStep:
              'Do not repeat the same call. Check the working hours in Outlook on the web (Settings > Calendar > Work hours and location).',
          })
        : { content: [{ type: 'text', text }] }),
      _meta: {
        settings: stripODataKeys(updated),
        ...(notApplied.length && { notApplied }),
      },
    };
  } catch (error) {
    if (accepted) {
      return acceptedUnconfirmed(error, 'The working hours change', {
        details: `**Sent**:\n${withoutMissing(formatWorkingHours(workingHours))}`,
        nextStep: CHECK_HOURS,
        meta: { requested: stripODataKeys(workingHours) },
      });
    }
    return graphFailureError(error, 'Error setting working hours', {
      refused: 'settings update',
      byCode: {
        ErrorInvalidTimeSettings:
          'startTime must be before endTime. You can pass both in one call.',
      },
      byStatus: {
        400: SETTINGS_REFUSED_NEXT_STEP,
        412: 'Another update conflicted with this one. Nothing was changed by this call. Retry once.',
      },
      uncertainNextStep: attempted
        ? `${MAYBE_CHANGED}${CHECK_HOURS}`
        : undefined,
    });
  }
}

/**
 * Get automatic replies settings handler (standalone)
 */
async function handleGetAutomaticReplies() {
  try {
    const accessToken = await ensureAuthenticated();
    const settings = await callGraphAPI(
      accessToken,
      'GET',
      'me/mailboxSettings/automaticRepliesSetting'
    );

    const output = [];
    output.push('# Automatic Replies\n');
    output.push(formatAutomaticReplies(settings));

    return {
      content: [{ type: 'text', text: output.join('\n') }],
      _meta: { settings: stripODataKeys(settings) },
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting automatic replies', {
      refused: 'settings read',
    });
  }
}

/**
 * Get working hours settings handler (standalone)
 */
async function handleGetWorkingHours() {
  try {
    const accessToken = await ensureAuthenticated();
    const settings = await callGraphAPI(
      accessToken,
      'GET',
      'me/mailboxSettings/workingHours'
    );

    const output = [];
    output.push('# Working Hours\n');
    output.push(formatWorkingHours(settings));

    return {
      content: [{ type: 'text', text: output.join('\n') }],
      _meta: { settings: stripODataKeys(settings) },
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting working hours', {
      refused: 'settings read',
    });
  }
}

// Consolidated tool definition
const settingsTools = [
  {
    name: 'mailbox-settings',
    description:
      'Read or update mailbox settings. action=`get` (default) returns all settings or one `section` (`language`, `timeZone`, `workingHours`, `automaticRepliesSetting`). action=`set-auto-replies` configures out-of-office with `enabled` or a schedule from `startDateTime` to `endDateTime` (ISO 8601, both or neither, times without Z or an offset use OUTLOOK_DEFAULT_TIMEZONE), `internalReplyMessage`, optional `externalReplyMessage` and `externalAudience` (none/contactsOnly/all). Pass `dryRun: true` to preview who would get replies. action=`set-working-hours` changes only supplied fields. Pass `startTime` before `endTime` (9:00 or 09:00, whole minutes stored), `daysOfWeek` (monday to sunday, [] clears all days) or `timeZone`. Check `_meta.notApplied` for differences. If none matched, the call reports an error. When a change cannot be read back, `_meta.confirmed` is false. Check with action=`get` before repeating. Fields for another action are refused.',
    ...toolMetadata('mailbox-settings', 'Mailbox Settings'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set-auto-replies', 'set-working-hours'],
          description: 'Action to perform (default: get)',
        },
        // get params
        section: {
          type: 'string',
          enum: [
            'all',
            'language',
            'timeZone',
            'workingHours',
            'automaticRepliesSetting',
          ],
          description:
            'Specific section to retrieve (action=get, default: all)',
        },
        // set-auto-replies params
        enabled: {
          type: 'boolean',
          description:
            'Enable (true) or disable (false) automatic replies (action=set-auto-replies). false is refused together with startDateTime/endDateTime.',
        },
        startDateTime: {
          type: 'string',
          description:
            'When scheduled replies start (action=set-auto-replies), ISO 8601 with a time: "2026-03-01T09:00:00Z" or "2026-03-01T09:00:00+10:00" is that exact instant; "2026-03-01T09:00:00" (no zone) is read in OUTLOOK_DEFAULT_TIMEZONE. Needs endDateTime too.',
        },
        endDateTime: {
          type: 'string',
          description:
            'When scheduled replies stop (action=set-auto-replies), in the same form as startDateTime. Needs startDateTime too, and must be later than it.',
        },
        internalReplyMessage: {
          type: 'string',
          description:
            'Reply message for internal senders (action=set-auto-replies)',
        },
        externalReplyMessage: {
          type: 'string',
          description:
            'Reply message for external senders (action=set-auto-replies)',
        },
        externalAudience: {
          type: 'string',
          enum: ['none', 'contactsOnly', 'all'],
          description: 'Who receives external reply (action=set-auto-replies)',
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview only (action=set-auto-replies): nothing is changed. Shows who would get automatic replies, the schedule and each message length. Other actions refuse dryRun and change nothing. Default false.',
        },
        // set-working-hours params
        startTime: {
          type: 'string',
          description:
            "24-hour start time, e.g. '9:00' or '09:00:00'. Outlook stores whole minutes (action=set-working-hours).",
        },
        endTime: {
          type: 'string',
          description:
            "24-hour end time after startTime, e.g. '17:00' or '17:00:00'. Outlook stores whole minutes (action=set-working-hours).",
        },
        daysOfWeek: {
          type: 'array',
          items: {
            type: 'string',
            enum: DAYS_OF_WEEK,
          },
          description:
            "Work days, e.g. ['monday','friday']. An empty list clears all work days (action=set-working-hours).",
        },
        timeZone: {
          type: 'string',
          description:
            "Time zone name, e.g. 'Australia/Melbourne' (action=set-working-hours). For automatic replies, put an offset on startDateTime and endDateTime.",
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const action = args.action || 'get';
      if (args.dryRun && action !== 'set-auto-replies') {
        return dryRunUnsupported(
          'mailbox-settings',
          action,
          'set-auto-replies'
        );
      }
      const stray = refuseStrayFields(args, action, SETTINGS_ACTION_FIELDS);
      if (stray) return stray;
      switch (action) {
        case 'set-auto-replies':
          return handleSetAutomaticReplies(args);
        case 'set-working-hours':
          return handleSetWorkingHours(args);
        case 'get':
          return handleGetMailboxSettings(args);
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: get, set-auto-replies, set-working-hours.`
          );
      }
    },
  },
];

module.exports = {
  settingsTools,
  handleGetMailboxSettings,
  handleGetAutomaticReplies,
  handleSetAutomaticReplies,
  handleGetWorkingHours,
  handleSetWorkingHours,
};
