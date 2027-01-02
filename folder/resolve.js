/**
 * Shared, path-aware, ambiguity-aware mail-folder resolver. (#216)
 *
 * Replaced the top-level-only resolvers (`getFolderIdByName` in
 * email/folder-utils.js and `resolveFolderName` in folder/stats.js) that could
 * not address nested folders (manage-rules folder actions use it since #248).
 * Accepts, in priority order:
 *   1. an explicit folder ID (never guessed from a name),
 *   2. a well-known alias (inbox, archive, sent, ...),
 *   3. a folder PATH like "Triage/Delete" or "Inbox/Clients/Acme"
 *      (case-insensitive, traversed segment-by-segment via childFolders),
 *   4. a bare display name (unique top-level match wins for back-compat;
 *      otherwise the whole tree is searched, with ambiguity reported).
 *
 * Returns `{ id, displayName, parentId, path }`. Throws a caller-friendly Error
 * on not-found or ambiguity (listing candidate paths + IDs).
 *
 * `/` is the path separator, so a folder whose display name literally contains
 * `/` cannot be addressed by path — use its folderId (documented on the tool).
 *
 * Every function takes an optional `mailbox` (a shared/delegated mailbox email
 * address). It only changes the Graph path prefix — `me` vs `users/{mailbox}` —
 * so the same resolution logic reaches custom subfolders and localized folder
 * names in a shared mailbox exactly as it does in the signed-in account.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { buildMailboxPrefix } = require('../utils/mailbox');
const {
  ownError,
  isOwnError,
  isLongThrottle,
  isUnknownMailbox,
  failureDetails,
  shortLabel,
  folderIdNextStep,
} = require('../utils/graph-failure');

// Alias → Graph well-known folder name (usable directly as a path segment).
const WELL_KNOWN = {
  inbox: 'inbox',
  drafts: 'drafts',
  sent: 'sentitems',
  sentitems: 'sentitems',
  'sent items': 'sentitems',
  deleted: 'deleteditems',
  deleteditems: 'deleteditems',
  'deleted items': 'deleteditems',
  junk: 'junkemail',
  junkemail: 'junkemail',
  'junk email': 'junkemail',
  spam: 'junkemail',
  archive: 'archive',
  outbox: 'outbox',
};

/** Outlook's English names for the system folders the shortcuts lead to. */
const SYSTEM_NAMES = {
  inbox: 'Inbox',
  drafts: 'Drafts',
  sentitems: 'Sent Items',
  deleteditems: 'Deleted Items',
  junkemail: 'Junk Email',
  archive: 'Archive',
  outbox: 'Outbox',
};

/** What older English mailboxes call Junk Email. */
const OLDER_JUNK_NAME = 'Junk E-mail';

// NB: mailFolder has no selectable `wellKnownName` property (Graph 400s on it,
// verified against consumer accounts) — well-known folders are addressed by
// name in the URL, not via a returned field.
const FOLDER_SELECT = 'id,displayName,parentFolderId,childFolderCount';
// Safety caps against pathological/looping nesting when walking the tree for a
// bare-name search. Beyond these we refuse to guess and ask for a path/ID.
const MAX_TREE_DEPTH = 20;
const MAX_TREE_REQUESTS = 200;

/**
 * The resolver's next steps (#416), by kind, naming the caller's parameters
 * when it passes them (`spec.params`: `{ path, id? }`, e.g. `parentFolder` and
 * `parentFolderId`); a tool with one parameter for both passes `path` only.
 * Without them the step says "its ID" and names no parameter: there is no
 * parameter called `folderId` on most tools (live F5).
 * - `list`: the folder wasn't found: where to look it up;
 * - `pathOrId`: a name or path the resolver can't use as given;
 * - `ambiguous`: pick one of the candidates the message lists;
 * - `idOnly`: as `ambiguous`, but the candidates' paths don't tell them apart;
 * - `blankPart`: the path has a slash or space too many, or the folder does;
 * - `walk`: the folder walk itself failed: an ID needs no walk.
 * @param {'list'|'pathOrId'|'ambiguous'|'idOnly'|'blankPart'|'walk'} kind
 * @param {{path: string, id?: string}|null} [params]
 * @returns {string}
 */
function folderNextStep(kind, params = null) {
  const pathIn = params?.id ? ` in \`${params.path}\`` : '';
  let idIn = '';
  if (params?.id) idIn = ` in \`${params.id}\``;
  else if (params?.path) idIn = ` in \`${params.path}\``;
  const where = `its full path${pathIn} (e.g. "Parent/Child") or its ID${idIn}`;
  if (kind === 'list') {
    return `Use \`folders\` action=list to see folders (with IDs and full paths), then retry with ${where}.`;
  }
  if (kind === 'ambiguous') {
    return `Disambiguate with one of the folder paths above${pathIn} or its ID${idIn}.`;
  }
  if (kind === 'idOnly') {
    return `Ask which folder is meant if it isn't clear, then retry with its ID${idIn}, not its path.`;
  }
  if (kind === 'blankPart') {
    return `Retry with the path${pathIn} without the extra slash or space (e.g. "Parent/Child"), or, if the folder's name really has it, with its ID${idIn}.`;
  }
  if (kind === 'walk') {
    return `Retry once. If it happens again, retry with the folder's ID${idIn} (take it from Outlook or an earlier listing), which needs no folder walk.`;
  }
  return `Retry with ${where}; \`folders\` action=list shows both.`;
}

// A listing can also be a check before a change. Only a name lookup
// can be bypassed with an ID (#586).
function stoppedChange(message, change, idParam) {
  let nextStep = 'Wait a minute and repeat the call.';
  if (idParam) {
    nextStep += ` If it happens again, retry with the folder's ID in \`${idParam}\` (take it from Outlook or an earlier listing).`;
  }
  return ownError(`${message} Nothing was ${change}.`, { nextStep });
}

/** An own error carrying the resolver's step of `kind`, re-worded per caller. */
function resolverError(kind, message) {
  // Only resolveFolder can suggest an ID to skip the listing (#586).
  const nextStep =
    kind === 'walk'
      ? 'Retry the folder listing in a minute.'
      : folderNextStep(kind);
  const error = ownError(message, { nextStep });
  error.stepKind = kind;
  return error;
}

function notFoundError(spec, note = '') {
  return resolverError('list', `Folder "${spec}" not found.${note}`);
}

function candidateLines(candidates) {
  const shown = candidates.slice(0, 20);
  const lines = shown
    .map((c) => `  - ${c.path}  (folderId: ${c.id})`)
    .join('\n');
  const more =
    candidates.length > shown.length
      ? `\n  … and ${candidates.length - shown.length} more`
      : '';
  return `${lines}${more}`;
}

function ambiguousError(spec, candidates, kind = 'ambiguous') {
  return resolverError(
    kind,
    `Folder "${spec}" is ambiguous — ${candidates.length} folders match:\n${candidateLines(candidates)}`
  );
}

/** The parts of a folder path as the resolver reads it: trimmed, blank ends dropped. */
function pathParts(text) {
  const parts = String(text ?? '')
    .split('/')
    .map((part) => part.trim());
  while (parts.length && parts[0] === '') parts.shift();
  while (parts.length && parts.at(-1) === '') parts.pop();
  return parts;
}

/** Whether two folder names are the same, by Exchange's rules: any case. */
const sameName = (a, b) =>
  String(a ?? '')
    .trim()
    .toLowerCase() ===
  String(b ?? '')
    .trim()
    .toLowerCase();
const isShortcut = (name) => Object.hasOwn(WELL_KNOWN, name.toLowerCase());

/**
 * Whether a folder's name, given as a path, reads as something else: it holds
 * a slash, or a space at either end. Exchange keeps both, so `A/B` can stand
 * beside `A` with a `B` in it, and `A ` beside `A` (live, #539).
 */
function misread(folder) {
  const name = String(folder.displayName ?? '');
  const parts = pathParts(name);
  return parts.length !== 1 || parts[0] !== name;
}

/** Whether a path starts with this folder name, which may hold slashes. */
function leadsWith(parts, displayName) {
  const own = pathParts(displayName);
  return (
    own.length > 0 &&
    own.length <= parts.length &&
    own.every((part, i) => sameName(part, parts[i]))
  );
}

/**
 * Every folder at or below `children` that `folders` action=list prints as
 * the path `parts`. There can be several, because of names `misread`.
 */
async function listedAs(accessToken, children, parts, mailbox, base = '') {
  const found = [];
  for (const folder of children) {
    if (!leadsWith(parts, folder.displayName)) continue;
    const path = `${base}${folder.displayName}`;
    const rest = parts.slice(pathParts(folder.displayName).length);
    if (rest.length === 0) {
      found.push(toRecord(folder, path));
      continue;
    }
    const below = await listChildFolders(
      accessToken,
      folder.id,
      undefined,
      mailbox
    );
    found.push(
      ...(await listedAs(accessToken, below, rest, mailbox, `${path}/`))
    );
  }
  return found;
}

/**
 * Refuse a change when another folder is listed under the same path (#539).
 * Costs no request unless a `misread` name starts that path.
 */
async function refuseTwins(accessToken, children, parts, mailbox, base = '') {
  const suspect = (f) => misread(f) && leadsWith(parts, f.displayName);
  if (!children.some(suspect)) return;
  const all = await listedAs(accessToken, children, parts, mailbox, base);
  if (all.length > 1) {
    throw ambiguousError(`${base}${parts.join('/')}`, all, 'idOnly');
  }
}

/**
 * Refuse a change to a folder named by a shortcut (`sent`, `spam/2023`) when
 * the mailbox also has a top-level folder of that name (#539). The system
 * folder's own name needs no check, as no other folder beside it can have it,
 * unless spaces or an end slash were taken off the text (`trimmed`): `Inbox `
 * or `/Inbox` can be another.
 */
async function refuseShortcutClash(
  accessToken,
  parts,
  target,
  { mailbox, trimmed }
) {
  if (!trimmed && sameName(target.displayName, parts[0])) return;
  const rest = parts.slice(1);
  const inSystemFolder = async () => {
    if (rest.length === 0) return [target];
    const below = await listChildFolders(
      accessToken,
      target.id,
      undefined,
      mailbox
    );
    return listedAs(accessToken, below, rest, mailbox, `${target.path}/`);
  };
  let top;
  try {
    top = await listChildFolders(accessToken, null, undefined, mailbox);
  } catch (error) {
    // The system folder was just read, so this is only about the listing: a
    // shared mailbox may open some folders and not the list of them.
    if (![403, 404].includes(failureDetails(error).status)) throw error;
    throw uncheckedError(parts, target, await inSystemFolder(), error);
  }
  const others = top.filter(
    (f) => f.id !== target.id && leadsWith(parts, f.displayName)
  );
  if (others.length === 0) return;

  const matches = await inSystemFolder();
  matches.push(...(await listedAs(accessToken, others, parts, mailbox)));
  const path = parts.join('/');
  if (matches.length === 0) throw notFoundError(path);
  throw resolverError(
    'idOnly',
    `Folder "${path}" is ambiguous — "${parts[0]}" is a shortcut for Outlook's own "${target.displayName}" folder, and this mailbox has another top-level folder with that name. What it could mean:\n${candidateLines(matches)}`
  );
}

/**
 * A shortcut that can't be checked for a second folder, because the top-level
 * folders can't be read (#539). An ID needs no check, so it gives the ones in
 * Outlook's own folder.
 */
function uncheckedError(parts, target, matches, error) {
  const system = `Outlook's own "${target.displayName}" folder`;
  const found =
    matches.length > 0
      ? `In ${system} it means:\n${candidateLines(matches)}`
      : `${system} has no "${parts.slice(1).join('/')}".`;
  return resolverError(
    'idOnly',
    `Couldn't check whether "${parts[0]}" is also the name of another top-level folder, because the mailbox's folder list couldn't be read (${shortLabel(error)}). ${found}`
  );
}

/**
 * List child folders of `parentId` (or top-level when null), following
 * @odata.nextLink so folders with many children resolve completely.
 * @returns {Promise<Array<{id, displayName, parentFolderId, childFolderCount}>>}
 */
async function listChildFolders(
  accessToken,
  parentId,
  select = FOLDER_SELECT,
  mailbox = null,
  { includeHiddenFolders = false, change, onThrottle } = {}
) {
  const prefix = buildMailboxPrefix(mailbox);
  const all = [];
  let path = parentId
    ? `${prefix}/mailFolders/${idSegment(parentId)}/childFolders`
    : `${prefix}/mailFolders`;
  let params = { $top: 100, $select: select };
  if (includeHiddenFolders) params.includeHiddenFolders = 'true';
  // Follow pagination; nextLink already encodes params. Guard against a
  // repeated/malformed nextLink so a bad server response can't loop forever.
  const walkError = (message) =>
    change ? stoppedChange(message, change) : resolverError('walk', message);
  const seen = new Set();
  while (path) {
    if (seen.has(path)) {
      throw walkError(
        'Graph returned a repeated folder pagination link — aborting to avoid a loop.'
      );
    }
    seen.add(path);
    let resp;
    try {
      resp = await callGraphAPI(accessToken, 'GET', path, null, params);
    } catch (error) {
      // Only a listing can use part of a branch, never name resolution (#586).
      if (!onThrottle || !all.length || !isLongThrottle(error)) throw error;
      onThrottle(error);
      break;
    }
    // An unread branch could hold another folder with the same name (#586).
    if (!Array.isArray(resp?.value)) {
      throw walkError("Microsoft Graph didn't return a folder list.");
    }
    all.push(...resp.value);
    path = resp['@odata.nextLink'] || null;
    params = {};
  }
  return all;
}

function toRecord(folder, path) {
  return {
    id: folder.id,
    displayName: folder.displayName,
    parentId: folder.parentFolderId || null,
    path: path || folder.displayName,
  };
}

async function resolveWellKnown(accessToken, alias, mailbox) {
  const resp = await callGraphAPI(
    accessToken,
    'GET',
    `${buildMailboxPrefix(mailbox)}/mailFolders/${WELL_KNOWN[alias]}`,
    null,
    { $select: FOLDER_SELECT }
  );
  return toRecord(resp, resp.displayName);
}

async function resolveById(accessToken, id, mailbox, extraSelect) {
  const resp = await callGraphAPI(
    accessToken,
    'GET',
    `${buildMailboxPrefix(mailbox)}/mailFolders/${idSegment(id)}`,
    null,
    { $select: extraSelect ? `${FOLDER_SELECT},${extraSelect}` : FOLDER_SELECT }
  );
  // The ID asked for stands in if a response leaves `id` out; `idFromGraph`
  // says whether it did, for callers that must know what they address (#442).
  const folder = { ...resp, id: resp?.id || id };
  const record = {
    ...toRecord(folder, folder.displayName),
    idFromGraph: Boolean(resp?.id),
  };
  return extraSelect ? { ...record, fields: folder } : record;
}

/**
 * Build a flat list of every folder with its full path, breadth-first.
 * Accepts an already-fetched top-level list to avoid re-fetching.
 */
async function buildTree(accessToken, topLevel, mailbox = null) {
  const top =
    topLevel || (await listChildFolders(accessToken, null, undefined, mailbox));
  const out = [];
  const visited = new Set();
  const queue = top.map((f) => ({ folder: f, path: f.displayName, depth: 1 }));
  let requests = 0;
  // Index-based iteration (no O(n^2) shift); visited-set defends against
  // cyclic/duplicate API data.
  for (let i = 0; i < queue.length; i++) {
    const { folder, path, depth } = queue[i];
    if (visited.has(folder.id)) {
      continue;
    }
    visited.add(folder.id);
    out.push(toRecord(folder, path));
    // Only a numeric zero rules out children (#586).
    if (folder.childFolderCount !== 0) {
      // Refuse to return a "unique" bare-name result from a truncated scan —
      // a match could exist in the unexplored remainder. Ask for a path/ID.
      if (depth >= MAX_TREE_DEPTH) {
        throw resolverError(
          'pathOrId',
          `Folder tree exceeds the ${MAX_TREE_DEPTH}-level resolution limit for a bare folder name.`
        );
      }
      if (++requests > MAX_TREE_REQUESTS) {
        throw resolverError(
          'pathOrId',
          'Folder tree is too large to search by bare name.'
        );
      }
      const children = await listChildFolders(
        accessToken,
        folder.id,
        undefined,
        mailbox
      );
      for (const child of children) {
        queue.push({
          folder: child,
          path: `${path}/${child.displayName}`,
          depth: depth + 1,
        });
      }
    }
  }
  return out;
}

function matchName(folders, name) {
  const lower = name.toLowerCase();
  return folders.filter((f) => f.displayName.toLowerCase() === lower);
}

/**
 * Resolve a bare display name: a unique top-level match wins (fast path,
 * back-compat); otherwise search the whole tree, reporting ambiguity.
 */
async function resolveByName(accessToken, name, mailbox, forChange) {
  const top = await listChildFolders(accessToken, null, undefined, mailbox);
  if (forChange) await refuseTwins(accessToken, top, [name], mailbox);
  const topMatches = matchName(top, name);
  if (topMatches.length === 1) {
    return toRecord(topMatches[0], topMatches[0].displayName);
  }
  if (topMatches.length > 1) {
    throw ambiguousError(
      name,
      topMatches.map((m) => ({ id: m.id, path: m.displayName }))
    );
  }
  // Not top-level — search nested folders.
  const tree = await buildTree(accessToken, top, mailbox);
  const matches = matchName(tree, name);
  if (forChange) {
    const all = tree.filter((f) => leadsWith([name], f.displayName));
    if (all.length > 1 && all.some(misread)) {
      throw ambiguousError(name, all, 'idOnly');
    }
  }
  if (matches.length === 0) {
    throw notFoundError(name);
  }
  if (matches.length > 1) {
    throw ambiguousError(name, matches);
  }
  return matches[0];
}

/**
 * Resolve a path (segments already split/trimmed) by traversing childFolders.
 */
async function resolvePath(accessToken, segments, options) {
  const { mailbox, forChange } = options;
  let current;
  let shortcutNote = '';
  const first = segments[0];
  if (isShortcut(first)) {
    current = await resolveWellKnown(accessToken, first.toLowerCase(), mailbox);
    if (forChange) {
      await refuseShortcutClash(accessToken, segments, current, options);
    } else if (!sameName(current.displayName, first)) {
      shortcutNote = ` "${first}" always means Outlook's own "${current.displayName}" folder here; a folder of your own with that name needs its ID.`;
    }
  } else {
    const top = await listChildFolders(accessToken, null, undefined, mailbox);
    if (forChange) await refuseTwins(accessToken, top, segments, mailbox);
    const matches = matchName(top, first);
    if (matches.length === 0) {
      throw notFoundError(first);
    }
    if (matches.length > 1) {
      throw ambiguousError(
        first,
        matches.map((m) => ({ id: m.id, path: m.displayName }))
      );
    }
    current = toRecord(matches[0], matches[0].displayName);
  }

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const children = await listChildFolders(
      accessToken,
      current.id,
      undefined,
      mailbox
    );
    if (forChange) {
      const rest = segments.slice(i);
      const base = `${current.path}/`;
      await refuseTwins(accessToken, children, rest, mailbox, base);
    }
    const matches = matchName(children, seg);
    if (matches.length === 0) {
      throw notFoundError(`${current.path}/${seg}`, shortcutNote);
    }
    if (matches.length > 1) {
      throw ambiguousError(
        `${current.path}/${seg}`,
        matches.map((m) => ({
          id: m.id,
          path: `${current.path}/${m.displayName}`,
        }))
      );
    }
    current = {
      id: matches[0].id,
      displayName: matches[0].displayName,
      parentId: current.id,
      path: `${current.path}/${matches[0].displayName}`,
    };
  }
  return current;
}

/**
 * Does a `folder` value look like a raw Graph folder ID rather than a display
 * name or path? Graph IDs are long base64url-style tokens (`AAMkAG…`,
 * `AQMkAD…`) with no spaces or `/`; display names that long without a space
 * are vanishingly rare. Used where `folder` historically accepted raw IDs.
 * @param {string} value
 * @returns {boolean}
 */
function looksLikeFolderId(value) {
  return (
    typeof value === 'string' && /^[A-Za-z0-9_+=-]{60,}$/.test(value.trim())
  );
}

/**
 * Resolve a folder from a name/path and/or explicit ID.
 * @param {string} accessToken
 * @param {{name?: string, id?: string, mailbox?: string|null, extraSelect?: string, forChange?: boolean, change?: 'created'|'deleted', params?: {path: string, id?: string}}} spec
 *   `extraSelect`: more fields to read when resolving by ID (e.g. item
 *   counts), returned as `fields` so the caller needn't read the folder again.
 *   `forChange`: the caller will write, so a shortcut that is also the name of
 *   another top-level folder is refused; a read keeps the shortcut (#539).
 *   `params`: the caller's parameter names, which the next steps name
 * @returns {Promise<{id: string, displayName: string, parentId: string|null, path: string, idFromGraph?: boolean, fields?: object}>}
 *   `path` is the full slash-separated path when resolved by name/path/alias;
 *   when resolved by ID it is the folder's display name only (ancestors are not
 *   fetched). `idFromGraph` is set when resolving by ID: false means Graph's
 *   answer had no `id` and `id` is the caller's own string.
 */
async function resolveFolder(accessToken, spec = {}) {
  try {
    return await resolveFolderSpec(accessToken, spec);
  } catch (error) {
    const stale = staleIdError(error, spec);
    if (stale) throw stale;
    if (error?.stepKind === 'walk' && spec.change) {
      throw stoppedChange(error.message, spec.change, spec.params?.id);
    }
    // Name the caller's own parameters in the step (#416, live F5).
    if (error?.stepKind) {
      error.nextStep = folderNextStep(error.stepKind, spec.params);
    }
    throw error;
  }
}

/**
 * A folder ID Graph answered 404 or 400 for, as our own error (P4, #416):
 * the ID and the status and code, never the body, with a step naming the
 * caller's parameter. Null for anything else, an unknown mailbox included.
 */
function staleIdError(error, spec) {
  const id = (spec.id || '').trim();
  if (!id || isOwnError(error)) return null;
  if (isUnknownMailbox(error, spec.mailbox)) return null;
  const { status } = failureDetails(error);
  if (status !== 400 && status !== 404) return null;
  const label = shortLabel(error);
  const message =
    status === 400
      ? `"${id}" isn't a valid folder ID (${label}).`
      : `Folder "${id}" not found (${label}).`;
  return ownError(message, {
    nextStep: folderIdNextStep(spec.params?.id || spec.params?.path || null),
    cause: error,
    status,
    graphCode: error?.graphCode,
  });
}

/** resolveFolder without the step re-wording. */
async function resolveFolderSpec(accessToken, spec) {
  const mailbox = spec.mailbox || null;
  const id = (spec.id || '').trim();
  if (id) {
    return resolveById(accessToken, id, mailbox, spec.extraSelect);
  }
  const name = (spec.name || '').trim();
  if (!name) {
    throw resolverError('list', 'A folder name, path, or ID is required.');
  }
  const { forChange = false } = spec;
  const given = spec.name.split('/');
  // Whether the folder looked for differs from the text given: spaces were
  // trimmed, or a slash was dropped at an end. (#539)
  const trimmed =
    spec.trimmed ||
    given.some((part) => part !== part.trim()) ||
    (given.length > 1 && (given[0] === '' || given.at(-1) === ''));
  // A folder can be called "/" or " ", so on a change `Projects//` isn't taken
  // as `Projects`: only one slash at each end is dropped. (#539)
  const ends = [given.slice(0, 2), given.slice(-2).reverse()];
  if (
    forChange &&
    given.length > 1 &&
    ends.some(([end, next]) => end.trim() === '' && (end || !next.trim()))
  ) {
    throw resolverError(
      'blankPart',
      `Folder path "${spec.name}" has a part with no name.`
    );
  }
  if (name.includes('/')) {
    // Leading and trailing empties are dropped ("/Inbox/" is fine), but
    // INTERIOR empty segments ("A//B") are rejected so a typo can't silently
    // collapse to a real folder — important for the destructive delete path.
    const segments = pathParts(name);
    if (segments.length === 0) {
      throw resolverError('pathOrId', `Invalid folder path "${spec.name}".`);
    }
    if (segments.some((s) => s === '')) {
      throw resolverError(
        'pathOrId',
        `Invalid folder path "${spec.name}": empty path segment.`
      );
    }
    if (segments.length === 1) {
      return resolveFolderSpec(accessToken, {
        name: segments[0],
        mailbox,
        forChange,
        trimmed,
      });
    }
    return resolvePath(accessToken, segments, { mailbox, forChange, trimmed });
  }
  if (isShortcut(name)) {
    const target = await resolveWellKnown(
      accessToken,
      name.toLowerCase(),
      mailbox
    );
    if (forChange) {
      await refuseShortcutClash(accessToken, [name], target, {
        mailbox,
        trimmed,
      });
    }
    return target;
  }
  return resolveByName(accessToken, name, mailbox, forChange);
}

/**
 * The folder text a read shows when it hasn't read the folder's own name:
 * `sent/2023` is `Sent Items (system folder)/2023`, since a read always takes
 * the shortcut (#539). Anything else is returned as given.
 */
function folderShown(given) {
  const [first = '', ...rest] = pathParts(given);
  if (!isShortcut(first)) return given;
  const name = SYSTEM_NAMES[WELL_KNOWN[first.toLowerCase()]];
  return [`${name} (system folder)`, ...rest].join('/');
}

/**
 * The top-level folders whose name is a shortcut for another folder, as
 * Map(folder ID → the system folder's name), for the folder list (#539).
 * Each system folder in doubt costs one read. None is in doubt in a mailbox
 * with the usual English names and no folder called `Sent`, `Spam` and so on.
 * After a long throttle (`stopped`: already before this check) the rest map to
 * null: not checked, so only their IDs are safe to use.
 */
async function shortcutClashes(
  accessToken,
  top,
  mailbox = null,
  { onThrottle, stopped = false } = {}
) {
  const has = (name) => top.some((f) => sameName(f.displayName, name));
  // Beside the older name, a folder called "Junk Email" isn't Outlook's own.
  const olderJunk = has(OLDER_JUNK_NAME);
  const english =
    ['inbox', 'drafts', 'sentitems', 'deleteditems'].every((key) =>
      has(SYSTEM_NAMES[key])
    ) &&
    (olderJunk || has(SYSTEM_NAMES.junkemail));
  const isSystemName = (key, name) =>
    english &&
    sameName(SYSTEM_NAMES[key], name) &&
    !(key === 'junkemail' && olderJunk);
  const inDoubt = new Map();
  for (const folder of top) {
    const name = String(folder.displayName ?? '').trim();
    const key = isShortcut(name) ? WELL_KNOWN[name.toLowerCase()] : null;
    if (key && !isSystemName(key, name)) {
      inDoubt.set(key, [...(inDoubt.get(key) || []), folder]);
    }
  }
  const clashes = new Map();
  let unchecked = stopped;
  for (const [key, suspects] of inDoubt) {
    if (unchecked) {
      for (const folder of suspects) clashes.set(folder.id, null);
      continue;
    }
    let real;
    try {
      real = await resolveWellKnown(accessToken, key, mailbox);
    } catch (error) {
      if (isLongThrottle(error)) {
        onThrottle?.(error);
        unchecked = true;
        for (const folder of suspects) clashes.set(folder.id, null);
      }
      // No such folder, or not readable: nothing to warn about for sure.
      continue;
    }
    for (const folder of suspects) {
      if (real.id && folder.id !== real.id) {
        clashes.set(folder.id, real.displayName);
      }
    }
  }
  return clashes;
}

module.exports = {
  WELL_KNOWN,
  SYSTEM_NAMES,
  folderShown,
  misread,
  pathParts,
  shortcutClashes,
  folderNextStep,
  looksLikeFolderId,
  resolveFolder,
  listChildFolders,
  buildTree,
};
