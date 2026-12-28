/**
 * What a new event body would do to an online meeting (#527).
 *
 * Graph replaces the whole body, and an online meeting's body also holds the
 * block people join with. Microsoft's docs say that removing it turns the
 * meeting off, so a new body is refused there. An event Graph doesn't call an
 * online meeting may still have a join link that was pasted in: the change is
 * made, and the link it drops is shown so that it can be put back.
 */
const { toolError } = require('../utils/tool-error');
const { codeSpan } = require('../utils/response-formatter');

/** The fields to read before a new body is written. */
const ONLINE_MEETING_FIELDS = [
  'isOnlineMeeting',
  'onlineMeeting',
  'onlineMeetingUrl',
  'body',
];

/** Most join links shown, and the longest one shown in full. */
const MAX_SHOWN = 3;
const MAX_LINK_CHARS = 2048;

const NEXT_STEPS = [
  'To change the text, edit the event in Outlook and keep the join details in it.',
  'To change its other fields (such as subject, start, end, attendees or location), repeat the call without `body` and `bodyFormat`.',
  'To send people an agenda without changing the meeting, ask the user whether to email it to them.',
];

/**
 * Why a new body must not be written to this event, or null when it may.
 * A field Graph left out isn't "false", so only a plain no lets it through.
 * @param {object} event - The event, read with ONLINE_MEETING_FIELDS
 */
function onlineMeetingRefusal(event) {
  const { isOnlineMeeting, onlineMeeting, onlineMeetingUrl } = event;
  if (isOnlineMeeting === true || onlineMeeting || onlineMeetingUrl) {
    return toolError(
      'This is an online meeting, and a new `body` would replace the details people join with, which can turn the meeting off. Nothing was changed.',
      { nextStep: NEXT_STEPS }
    );
  }
  if (isOnlineMeeting !== false) {
    return toolError(
      "Microsoft Graph didn't say whether this is an online meeting, whose join details a new `body` would replace. Nothing was changed.",
      { nextStep: NEXT_STEPS }
    );
  }
  return null;
}

/** Whether `host` is `domain` or a name under it. */
const isUnder = (host, domain) =>
  host === domain || host.endsWith(`.${domain}`);

/** Meeting services, and which of their addresses are join links. */
const SERVICES = [
  {
    name: 'Teams',
    joins: ({ hostname, pathname }) =>
      (['teams.microsoft.com', 'teams.live.com'].includes(hostname) ||
        isUnder(hostname, 'teams.microsoft.us')) &&
      /^\/(?:l\/meetup-join|meet)\/./.test(pathname),
  },
  {
    name: 'Zoom',
    joins: ({ hostname, pathname }) =>
      (isUnder(hostname, 'zoom.us') || isUnder(hostname, 'zoomgov.com')) &&
      /^\/(?:j|my|s|w)\/./.test(pathname),
  },
  {
    name: 'Google Meet',
    joins: ({ hostname, pathname }) =>
      hostname === 'meet.google.com' && pathname.length > 1,
  },
  {
    name: 'Webex',
    joins: ({ hostname, pathname }) =>
      isUnder(hostname, 'webex.com') &&
      (/^\/(?:meet|join)\/./.test(pathname) || pathname.endsWith('/j.php')),
  },
];

/** Punctuation that ends a sentence, not an address. */
const TRAILING = new Set('.,;:!?)]*_'.split(''));

/** One address found in a body as a URL, or null if it isn't one. */
function readAddress(raw) {
  // In HTML, text such as &lt;https://…&gt; ends at the entity.
  let [address] = raw.split(/&(?:gt|lt|quot|nbsp);/i);
  let end = address.length;
  while (TRAILING.has(address[end - 1])) end--;
  address = address.slice(0, end).replace(/&amp;/gi, '&');
  try {
    const url = new URL(address);
    // Microsoft wraps links in received mail; the real one is in `url`.
    return isUnder(url.hostname, 'safelinks.protection.outlook.com')
      ? new URL(url.searchParams.get('url'))
      : url;
  } catch (_error) {
    return null;
  }
}

/**
 * The join links in a body, HTML or text, each once. The pattern is linear:
 * it runs on HTML other people wrote.
 * @param {string} [body]
 * @returns {Map<string, {name: string, href: string}>} by address, no query
 */
function joinLinks(body) {
  const links = new Map();
  for (const [raw] of String(body ?? '').matchAll(/https:\/\/[^\s"'<>]+/gi)) {
    const url = readAddress(raw);
    const service = url && SERVICES.find(({ joins }) => joins(url));
    if (!service) continue;
    const key = `${url.hostname}${url.pathname}`.toLowerCase();
    if (!links.has(key)) links.set(key, { name: service.name, href: url.href });
  }
  return links;
}

/**
 * Lines that name the join links a new body leaves out, or none.
 * @param {string|undefined} before - The event's body as read
 * @param {string} after - The caller's new body
 * @param {{done?: boolean}} [options] - done: the update has been made
 * @returns {string[]}
 */
function droppedLinkLines(before, after, { done = false } = {}) {
  const kept = joinLinks(after);
  const dropped = [...joinLinks(before)]
    .filter(([key]) => !kept.has(key))
    .map(([, link]) => link);
  if (dropped.length === 0) return [];
  const shown = dropped
    .slice(0, MAX_SHOWN)
    .map(({ name, href }) =>
      href.length > MAX_LINK_CHARS
        ? `${name} (too long to show)`
        : `${name} ${codeSpan(href)}`
    );
  if (dropped.length > MAX_SHOWN) {
    shown.push(`${dropped.length - MAX_SHOWN} more`);
  }
  const links = dropped.length === 1 ? 'a join link' : 'join links';
  const it = dropped.length === 1 ? 'it' : 'them';
  return [
    done
      ? `**Warning**: the old body had ${links} that the new one leaves out: ${shown.join(', ')}. To put ${it} back, ask the user, then update the event again with the full text and ${it} in \`body\`.`
      : `Warning: the current body has ${links} that the new one leaves out: ${shown.join(', ')}. To keep ${it}, add ${it} to \`body\`.`,
  ];
}

module.exports = {
  ONLINE_MEETING_FIELDS,
  onlineMeetingRefusal,
  droppedLinkLines,
};
