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

/**
 * Meeting services: which of their addresses are join links, and which query
 * parameters say what meeting it is or let people in.
 */
const SERVICES = [
  {
    name: 'Teams',
    params: ['context', 'p'],
    joins: ({ hostname, pathname }) =>
      (['teams.microsoft.com', 'teams.live.com'].includes(hostname) ||
        isUnder(hostname, 'teams.microsoft.us')) &&
      /^\/(?:l\/meetup-join|meet)\/./.test(pathname),
  },
  {
    name: 'Zoom',
    params: ['pwd', 'tk'],
    joins: ({ hostname, pathname }) =>
      (isUnder(hostname, 'zoom.us') || isUnder(hostname, 'zoomgov.com')) &&
      /^\/(?:j|my|s|w)\/./.test(pathname),
  },
  {
    name: 'Google Meet',
    params: [],
    joins: ({ hostname, pathname }) =>
      hostname === 'meet.google.com' && pathname.length > 1,
  },
  {
    name: 'Webex',
    params: ['mtid'],
    joins: ({ hostname, pathname }) =>
      isUnder(hostname, 'webex.com') &&
      (/^\/(?:meet|join)\/./.test(pathname) || pathname.endsWith('/j.php')),
  },
];

/** Punctuation that ends a sentence, not an address. */
const TRAILING = new Set('.,;:!?)]*'.split(''));

/** An address in running text ends before the punctuation that follows it. */
function trimAddress(text) {
  // In HTML, text such as &lt;https://…&gt; ends at the entity.
  const [address] = text.split(/&(?:gt|lt|quot|nbsp);/i);
  let end = address.length;
  while (TRAILING.has(address[end - 1])) end--;
  return address.slice(0, end);
}

/** An address found in a body as a URL, or null if it isn't one. */
function readAddress(address) {
  try {
    const url = new URL(address.replace(/&(?:amp|#0*38|#x0*26);/gi, '&'));
    // Microsoft wraps links in received mail; the real one is in `url`.
    return isUnder(url.hostname, 'safelinks.protection.outlook.com')
      ? new URL(url.searchParams.get('url'))
      : url;
  } catch (_error) {
    return null;
  }
}

/**
 * What a join link leads to, as strings to compare: the whole link first,
 * then the same link with fewer of its service's parameters.
 * @param {URL} url
 * @param {string[]} params - In lower case; no service has more than two
 */
function linkKeys(url, params) {
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch (_error) {
    // Compared as it stands.
  }
  const has = [...url.searchParams]
    .map(([name, value]) => [name.toLowerCase(), value])
    .filter(([name, value]) => value && params.includes(name));
  const values = new Map(has);
  let subsets = [[]];
  for (const name of params.filter((param) => values.has(param))) {
    const more = subsets.map((set) => [...set, [name, values.get(name)]]);
    subsets = [...more, ...subsets];
  }
  return subsets.map((set) => JSON.stringify([url.hostname, path, set]));
}

/**
 * Where addresses stand in a body: a quoted attribute value, taken whole, or
 * running text. Linear: it runs on HTML other people wrote.
 */
const ADDRESSES =
  /=\s*(?:"(https:\/\/[^"<>]*)"|'(https:\/\/[^'<>]*)')|https:\/\/[^\s"'<>]+/gi;

/**
 * The join links in a body, HTML or text.
 * @param {string} [body]
 * @returns {Array<{name: string, href: string, keys: string[]}>}
 */
function joinLinks(body) {
  const links = [];
  for (const [text, double, single] of String(body ?? '').matchAll(ADDRESSES)) {
    const url = readAddress(double ?? single ?? trimAddress(text));
    const service = url && SERVICES.find(({ joins }) => joins(url));
    if (!service) continue;
    const { name, params } = service;
    links.push({ name, href: url.href, keys: linkKeys(url, params) });
  }
  return links;
}

/**
 * The join links of `before` that `after` leaves out, each once. A link that
 * lacks a passcode or names another meeting doesn't stand in for the old one.
 */
function droppedLinks(before, after) {
  const old = joinLinks(before);
  // Links there is a fuller copy of, and links that needn't be named (again).
  const lesser = new Set(old.flatMap(({ keys }) => keys.slice(1)));
  const known = new Set(joinLinks(after).flatMap(({ keys }) => keys));
  return old.filter(({ keys: [key] }) => {
    if (known.has(key) || lesser.has(key)) return false;
    known.add(key);
    return true;
  });
}

/**
 * Lines that name the join links a new body leaves out, or none.
 * @param {string|undefined} before - The event's body as read
 * @param {string} after - The new body as it will be saved
 * @param {{done?: boolean}} [options] - done: the update has been made
 * @returns {string[]}
 */
function droppedLinkLines(before, after, { done = false } = {}) {
  const dropped = droppedLinks(before, after);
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
