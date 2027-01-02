/**
 * Safe output writes, shared by attachment download, message export and
 * conversation export.
 *
 * Every output path is first confined (confineOutputPath) to the system temp
 * directory, ~/Downloads, ~/Documents or OUTLOOK_EXPORT_DIR, with no dotfile
 * or dot-directory below them. Caller paths must be absolute or start with
 * `~`; relative paths are refused rather than resolved against the server's
 * working directory. One of those directories itself is always a folder, never
 * the name of a file, whether or not it exists yet (isAllowedFolder). The
 * writers check their folder against the same list again.
 *
 * With no path from the caller, files go into a private folder this process
 * makes in the temp directory (openOutputDir, #589).
 *
 * Every file the server names itself is written with exclusive create (`wx`),
 * so an existing file is never overwritten and a planted symlink — even a
 * dangling one — is never followed. A clash gets a `-1`, `-2`, … suffix
 * instead, and the result is always confined to `outputDir`.
 *
 * A file path the caller names (export savePath) is also created exclusively;
 * it replaces an existing file only with `overwrite: true`, and never a
 * symlink, a hard-linked file or anything in a dotted path (writeExplicitFile).
 * A symlink as the last component of a caller path is not followed unless it
 * leads to a directory, so a link to a file is refused, not written through.
 *
 * Each function here that creates, renames or removes something first checks
 * that the folder is the one that was confined (assertInPlace), and a new file
 * is checked once more before anything is written to it (assertOpenedInPlace).
 *
 * No file or directory is created for a tool call that was cancelled (#506).
 * Writes are synchronous, so a cancel never interrupts one: files already
 * finished are kept. An mbox stays open between messages (#560). Each append
 * checks the path again, and a failed write, cancellation or server exit
 * discards the unfinished archive.
 *
 * Files are created with mode 0600 and directories the server creates with
 * 0700, set explicitly so the umask can't widen or narrow them; existing
 * directories keep their mode, and a replaced file keeps the mode it had.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownError } = require('./graph-failure');
const { currentCall, throwIfCancelled } = require('./cancellation');
const { fitFileName } = require('./file-name');
const { oneLine } = require('./response-formatter');

/** Our own write refusals are shown to the caller as they are (#408). */
const CLEAR_DIR_NEXT_STEP =
  'Choose another output folder, or clear out old exports in this one.';

/**
 * A refused output path. The message says what was refused and why; nextStep
 * says what to do instead. Handlers turn it into a tool error. It is our own
 * text (`isOwnError`), so a batch line shows it too.
 */
class OutputPathError extends Error {
  constructor(message, nextStep) {
    super(message);
    this.name = 'OutputPathError';
    this.ownMessage = true;
    this.nextStep = nextStep;
  }
}

/**
 * Resolve a path to where it really is: `..` is resolved, and the longest
 * existing prefix goes through realpath (so symlinked directories are
 * followed); the not-yet-existing remainder is appended as is.
 * @param {string} target
 * @returns {string} Absolute path
 */
function resolveReal(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      const parent = path.dirname(current);
      if (error.code !== 'ENOENT' || parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve an output target without following a symlink in its last
 * component: the parent goes through resolveReal and the name is appended.
 * A last-component symlink to a directory is followed (it is used as that
 * directory, and confined where it leads); any other symlink — to a file,
 * or dangling — is kept as the link itself, which the writers refuse.
 * @param {string} absolute - Absolute path
 * @returns {string}
 */
function resolveTarget(absolute) {
  const normalised = path.resolve(absolute);
  const parent = path.dirname(normalised);
  if (parent === normalised) return resolveReal(normalised); // filesystem root
  const candidate = path.join(resolveReal(parent), path.basename(normalised));
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (error) {
    if (error.code === 'ENOENT') return candidate;
    throw error;
  }
  if (!stat.isSymbolicLink()) return candidate;
  try {
    const real = fs.realpathSync.native(candidate);
    if (fs.statSync(real).isDirectory()) return real;
  } catch {
    // Dangling or unreadable: keep the link itself.
  }
  return candidate;
}

/**
 * Expand a leading `~` to the home directory.
 * @param {string} p
 * @returns {string}
 */
function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/** The directories exports and downloads may write into, as configured. */
function configuredBases() {
  const home = os.homedir();
  const bases = [
    { label: 'the system temp directory', dir: os.tmpdir() },
    { label: '~/Downloads', dir: path.join(home, 'Downloads') },
    { label: '~/Documents', dir: path.join(home, 'Documents') },
  ];
  const exportDir = (process.env.OUTLOOK_EXPORT_DIR || '').trim();
  if (exportDir) {
    bases.push({
      label: 'OUTLOOK_EXPORT_DIR',
      dir: path.resolve(expandHome(exportDir)),
    });
  }
  return bases;
}

/**
 * The directories exports and downloads may write into, each resolved to
 * where it really is. Read on every call, so env changes apply at once.
 * @returns {Array<{label: string, dir: string}>}
 */
function allowedOutputBases() {
  return configuredBases().flatMap((base) => {
    try {
      return [{ ...base, dir: resolveReal(base.dir) }];
    } catch {
      return []; // Unresolvable (e.g. unreadable): not usable as a base
    }
  });
}

/**
 * Path segments of `child` below `parent`, or null if it is not inside.
 * @param {string} parent - Resolved directory
 * @param {string} child - Resolved path
 * @returns {string[]|null}
 */
function segmentsBelow(parent, child) {
  const rel = path.relative(parent, child);
  if (rel === '') return [];
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep);
}

/**
 * Where `dir` is or would be, also when nothing can be there now because a
 * file has the place of a folder above it.
 */
function resolveAsFar(dir) {
  try {
    return resolveReal(dir);
  } catch {
    const parent = path.dirname(dir);
    return parent === dir
      ? dir
      : path.join(resolveAsFar(parent), path.basename(dir));
  }
}

/**
 * Whether a resolved path is one of the allowed directories, or a directory
 * one of them is in. Such a path can only be a folder, so no file is ever
 * created there, not even while that directory can't be used.
 * @param {string} resolved
 * @returns {boolean}
 */
function isAllowedFolder(resolved) {
  // Macs usually ignore letter case; path.relative does so only on Windows.
  const same = (p) =>
    process.platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p;
  return configuredBases().some(
    ({ dir }) => segmentsBelow(same(resolved), same(resolveAsFar(dir))) !== null
  );
}

/**
 * What to do when a file, or a link that leads to no folder, has taken the
 * place of an allowed directory. It is the user's to move.
 * @param {string} target - Absolute path in or at that directory
 * @returns {string|null} null when something else is wrong
 */
function takenFolderStep(target) {
  let entry = target;
  while (!pathEntryExists(entry) && path.dirname(entry) !== entry) {
    entry = path.dirname(entry);
  }
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return null;
  entry = path.join(resolveReal(path.dirname(entry)), path.basename(entry));
  if (!isAllowedFolder(entry)) return null;
  const what = stat.isSymbolicLink()
    ? 'a link that does not lead to a folder'
    : 'a file';
  return `Choose another folder, or ask the user to move or rename ${entry} (it is ${what}) and then retry: the folder is created when it is missing.`;
}

/**
 * Resolve an output file or directory and check it may be written: it must
 * be inside an allowed base, with no dotfile or dot-directory below that
 * base. Callers must write to the returned `path`, not the one passed in;
 * `requested` is the caller's path (absolute, `~` expanded) for messages;
 * `base` is the allowed directory it is in.
 * @param {string} target - Path from the caller: absolute, or starting
 *   with `~`/`~/` for the home directory. Anything else is refused.
 * @returns {{path: string, requested: string, base: string}}
 * @throws {OutputPathError}
 */
function confineOutputTarget(target) {
  const absolute = typeof target === 'string' ? expandHome(target) : target;
  if (typeof absolute !== 'string' || !path.isAbsolute(absolute)) {
    throw new OutputPathError(
      `Refusing to write to ${JSON.stringify(target)}: output paths must be absolute (or start with ~/ for the home directory). A relative path would land in the server's working directory.`,
      'Pass an absolute path. Unless this is a batch export, which needs a folder, you can also omit the path to use a private folder in the system temp directory.'
    );
  }
  const requested = path.resolve(absolute);
  let resolved;
  try {
    resolved = resolveTarget(absolute);
  } catch (error) {
    throw new OutputPathError(
      `Cannot use output path ${JSON.stringify(target)}: ${error.message}`,
      takenFolderStep(requested) ||
        'Pass a plain absolute path. Unless this is a batch export, which needs a folder, you can also omit the path to use a private folder in the system temp directory.'
    );
  }
  const bases = allowedOutputBases();
  let dotted = false;
  for (const base of bases) {
    const below = segmentsBelow(base.dir, resolved);
    if (!below) continue;
    if (!below.some((segment) => segment.startsWith('.'))) {
      return { path: resolved, requested, base: base.dir };
    }
    dotted = true;
  }

  const baseList = bases.map((b) => `${b.label} (${b.dir})`).join(', ');
  if (dotted) {
    throw new OutputPathError(
      `Refusing to write to ${resolved}: exports and attachment downloads never write to a dotfile or into a dot-directory (a name starting with ".").`,
      `Choose a path without a dot-prefixed name inside one of: ${baseList}.`
    );
  }
  const exportDirNote = process.env.OUTLOOK_EXPORT_DIR
    ? ''
    : ' OUTLOOK_EXPORT_DIR is not set.';
  throw new OutputPathError(
    `Refusing to write to ${resolved}: exports and attachment downloads can only write inside ${baseList}.${exportDirNote}`,
    'Choose a path inside one of those directories, or ask the user to set OUTLOOK_EXPORT_DIR to an absolute directory in the MCP server env and restart the server.'
  );
}

/**
 * confineOutputTarget, returning only the resolved path.
 * @param {string} target
 * @returns {string}
 * @throws {OutputPathError}
 */
function confineOutputPath(target) {
  return confineOutputTarget(target).path;
}

/**
 * The refusal for an output folder whose path is taken by something else.
 * @param {string} dir
 * @returns {OutputPathError}
 */
function notAFolderError(dir) {
  return new OutputPathError(
    `Cannot use ${dir} as the output folder: it is not a folder, or part of its path is not. Nothing was written there.`,
    takenFolderStep(dir) ||
      'Choose another folder; one that does not exist yet is created.'
  );
}

/**
 * confineOutputPath for a path that must be a folder: refuses an existing
 * file, or a symlink that doesn't lead to a folder (#451). The folder itself
 * is created later, by ensureOutputDir, once there is something to write.
 * @param {string} target
 * @returns {string}
 * @throws {OutputPathError}
 */
function confineOutputDir(target) {
  const { path: dir, requested } = confineOutputTarget(target);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw notAFolderError(requested);
  return dir;
}

/**
 * confineOutputTarget for a path that may name a file or a folder (export
 * savePath). It is a folder when it ends in a separator (#301) or in `/.` or
 * `/..`, when a folder exists there, or when isAllowedFolder says so.
 * @param {string} savePath
 * @returns {{dir: string}|{file: string, requested: string, base: string}}
 * @throws {OutputPathError}
 */
function confineSavePath(savePath) {
  // Resolving the path drops such an ending, so look for it here.
  if (/[\\/]\.{0,2}$/.test(savePath)) {
    return { dir: confineOutputDir(savePath) };
  }
  const { path: file, requested, base } = confineOutputTarget(savePath);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (isAllowedFolder(file) || stat?.isDirectory()) {
    return { dir: confineOutputDir(savePath) };
  }
  return { file, requested, base };
}

/**
 * Refuse to name a file in a folder that isn't, or is no longer, inside an
 * allowed directory. Every file and folder the server names goes through
 * here just before it is created, whichever path the caller gave.
 * @param {string} folder - Resolved folder, already created
 * @throws {OutputPathError}
 */
function assertConfined(folder) {
  assertInPlace(folder);
  confineOutputDir(folder);
}

/**
 * Whether any segment of a resolved path starts with a dot. With `base`
 * (the allowed directory the path was confined to), only the segments below
 * it count, so a dotted OUTLOOK_EXPORT_DIR doesn't make every file in it
 * look dotted; without one, or if the path isn't below it, every segment
 * counts.
 * @param {string} resolved
 * @param {string} [base]
 * @returns {boolean}
 */
function hasDotSegment(resolved, base) {
  const segments =
    (base && segmentsBelow(base, resolved)) || resolved.split(path.sep);
  return segments.some((segment) => segment.startsWith('.'));
}

/**
 * Whether `folder`, a path that was resolved earlier, still is where it says:
 * neither it nor a folder above it has become a link since.
 * @param {string} folder - Absolute path without links, e.g. from
 *   confineOutputDir
 * @returns {boolean}
 * @throws {Error} When it isn't there, e.g. ENOENT
 */
function isInPlace(folder) {
  try {
    if (fs.realpathSync.native(folder) === folder) return true;
  } catch {
    // Windows can't name the real path on a volume without a drive letter.
    // lstat below still throws if the folder is gone.
  }
  // Or the system only spells it differently: letter case on macOS and
  // Windows, or a Windows short name. Either way no part of it may be a link.
  let current = folder;
  while (path.dirname(current) !== current) {
    if (fs.lstatSync(current).isSymbolicLink()) return false;
    current = path.dirname(current);
  }
  return true;
}

/**
 * Refuse to go on when a confined folder leads somewhere else by now.
 * @param {string} folder
 * @throws {OutputPathError}
 */
function assertInPlace(folder) {
  if (!isInPlace(folder)) throw folderChangedError(folder);
}

/**
 * @param {string} folder
 * @returns {OutputPathError}
 */
function folderChangedError(folder) {
  return new OutputPathError(
    `Refusing to write to ${folder}: the folder changed after the export or download started (it, or a folder above it, was moved or became a link).`,
    'Check where that folder leads now, then retry, or choose another output folder.'
  );
}

/**
 * File IDs that mean "none": some filesystems don't have them. Node reads IDs
 * as signed 64-bit numbers, so all ones is -1n.
 */
const NO_FILE_ID = new Set([0n, -1n, 0xffffffffffffffffn]);

/**
 * Whether the entry at `filePath` matches the file we opened.
 * @param {fs.BigIntStats} opened
 * @param {string} filePath
 * @returns {boolean|null} null when the filesystem can't tell
 */
function isSameFile(opened, filePath) {
  const entry = fs.lstatSync(filePath, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!entry) return false;
  if (NO_FILE_ID.has(opened.ino) || NO_FILE_ID.has(entry.ino)) return null;
  if (opened.ino !== entry.ino) return false;
  // Windows can report the volume differently for a path and an open file.
  return process.platform === 'win32' || opened.dev === entry.dev;
}

/**
 * Check that the open file is the one at `filePath` and its folder is still
 * in place. Writes go through the descriptor even if the path changes.
 * @param {number} fd
 * @param {string} filePath
 * @throws {OutputPathError}
 */
function assertOpenedInPlace(fd, filePath) {
  const folder = path.dirname(filePath);
  assertInPlace(folder);
  const opened = fs.fstatSync(fd, { bigint: true });
  if (isSameFile(opened, filePath) === false) throw folderChangedError(folder);
  return opened;
}

/** Stands for the private folder, where the caller gave no path (#589). */
const PRIVATE_TEMP_DIR = Symbol('private temp folder');

/** The private folder this process made last: its path and what it was. */
let privateDir = null;

/**
 * What must not have changed since the private folder was made.
 * @param {string} folder
 * @returns {string|null} null when it isn't there
 */
function identityOf(folder) {
  const stat = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.uid, stat.mode].join(':');
}

/**
 * Where to write: the caller's folder, checked now, or the private folder.
 * @param {string|undefined} requested
 * @returns {string|symbol} For openOutputDir and writeInDir
 * @throws {OutputPathError}
 */
function outputDirFor(requested) {
  const dir = confineOutputDir(requested || os.tmpdir());
  return requested ? dir : PRIVATE_TEMP_DIR;
}

/**
 * Create the output folder if need be, just before the first file is written.
 *
 * With no path given that is one folder for this process inside the temp
 * directory, which everyone on the computer may be able to list: file names
 * carry subjects and attachment names (#589). It is made with an exclusive
 * mkdir, mode 0700, and used again only while it is unchanged, so a folder or
 * link somebody else put there is never written to.
 * @param {string|symbol} dir - From outputDirFor or confineOutputDir
 * @returns {{folder: string, created: string[]}} `created` is for
 *   removeCreatedDirs when nothing was written
 */
function openOutputDir(dir) {
  if (dir !== PRIVATE_TEMP_DIR) {
    return { folder: dir, created: ensureOutputDir(dir) };
  }
  const base = confineOutputDir(os.tmpdir());
  if (
    // No identity: it was gone again as soon as it was made.
    privateDir?.identity &&
    path.dirname(privateDir.path) === base &&
    identityOf(privateDir.path) === privateDir.identity
  ) {
    return { folder: privateDir.path, created: [] };
  }
  const created = ensureOutputDir(base);
  try {
    const name = `outlook-assistant-${crypto.randomBytes(6).toString('hex')}`;
    const folder = makeClaimedDir(base, name);
    privateDir = { path: folder, identity: identityOf(folder) };
    return { folder, created: [...created, folder] };
  } catch (error) {
    removeCreatedDirs(created);
    throw error;
  }
}

const MAX_ATTEMPTS = 1000;

/** Mode for every file exports and downloads create: owner read/write. */
const FILE_MODE = 0o600;
/** Mode for every directory they create: owner only. */
const DIR_MODE = 0o700;

/**
 * Set a mode regardless of the umask. Best effort: the mode given at create
 * time (narrowed by the umask, never widened) stays if the filesystem
 * refuses chmod.
 * @param {() => void} chmod
 */
function forceMode(chmod) {
  try {
    chmod();
  } catch {
    // e.g. EPERM on a filesystem without POSIX modes
  }
}

/** Create exclusively and check the folder again before writing. */
function openNewFile(filePath, mode = FILE_MODE) {
  throwIfCancelled(currentCall());
  assertInPlace(path.dirname(filePath));
  const fd = fs.openSync(filePath, 'wx', mode);
  try {
    assertOpenedInPlace(fd, filePath);
    forceMode(() => fs.fchmodSync(fd, mode));
    return fd;
  } catch (error) {
    discardOpenFile(fd, filePath);
    throw error;
  }
}

/** Write a new file in one go, removing it if the write fails. */
function writeNewFile(filePath, data, encoding, mode) {
  const fd = openNewFile(filePath, mode);
  try {
    fs.writeFileSync(fd, data, { encoding });
  } catch (error) {
    discardOpenFile(fd, filePath);
    throw error;
  }
  fs.closeSync(fd);
}

/**
 * Create `dir` and any missing parents with mode 0700, outermost first.
 * Directories that already exist keep their mode. If one can't be made, those
 * this call made are removed again. Call it just before writing, not earlier,
 * so a call that fails leaves no empty folder behind (#451): use writeInDir,
 * or pass the returned list to removeCreatedDirs when nothing was written.
 * @param {string} dir
 * @returns {string[]} The directories this call created, outermost first
 * @throws {OutputPathError} When a file is in the way
 */
function ensureOutputDir(dir) {
  throwIfCancelled(currentCall());
  const target = path.resolve(dir);
  const missing = [];
  let current = target;
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    missing.unshift(current);
    current = path.dirname(current);
  }
  if (!fs.statSync(current).isDirectory()) throw notAFolderError(target);
  assertInPlace(current);

  const created = [];
  try {
    for (const folder of missing) {
      if (makeDir(folder)) created.push(folder);
    }
  } catch (error) {
    removeCreatedDirs(created);
    if (error.code !== 'EEXIST' && error.code !== 'ENOTDIR') throw error;
    throw notAFolderError(target);
  }
  return created;
}

/**
 * Create one directory with mode 0700, in a folder that is in place, and
 * check it is where it should be.
 * @param {string} folder
 * @returns {boolean} False when another process made it in the meantime, so
 *   it isn't ours to remove
 * @throws {OutputPathError}
 */
function makeDir(folder) {
  assertInPlace(path.dirname(folder));
  try {
    fs.mkdirSync(folder, { mode: DIR_MODE });
  } catch (error) {
    const stat = fs.statSync(folder, { throwIfNoEntry: false });
    if (error.code !== 'EEXIST' || !stat?.isDirectory()) throw error;
    assertInPlace(folder);
    return false;
  }
  assertInPlace(folder);
  forceDirMode(folder);
  return true;
}

/**
 * Give a directory this call made mode 0700, if the umask narrowed it. Only
 * then: chmod takes a path, so it is better not called at all.
 * @param {string} folder
 */
function forceDirMode(folder) {
  forceMode(() => {
    if ((fs.lstatSync(folder).mode & 0o777) !== DIR_MODE) {
      fs.chmodSync(folder, DIR_MODE);
    }
  });
}

/**
 * Remove the directories one call created, innermost first. One that has
 * anything in it stays, and so do those above it.
 * @param {string[]} created - ensureOutputDir's result
 */
function removeCreatedDirs(created) {
  for (const folder of [...created].reverse()) removeIfEmpty(folder);
}

/**
 * Run `write` with `dir` in place, creating it if need be. If `write` throws,
 * the directories created for it are removed again (#451). Synchronous, so
 * messages of a batch written at the same time can't get in between.
 * @template T
 * @param {string|symbol} dir - From outputDirFor or confineOutputDir
 * @param {(folder: string) => T} write - Given the folder's path
 * @returns {T}
 */
function writeInDir(dir, write) {
  const { folder, created } = openOutputDir(dir);
  try {
    return write(folder);
  } catch (error) {
    removeCreatedDirs(created);
    throw error;
  }
}

/**
 * Like fs.existsSync, but a dangling symlink counts as existing (existsSync
 * follows the link and reports false).
 * @param {string} candidate
 * @returns {boolean}
 */
function pathEntryExists(candidate) {
  try {
    fs.lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build `<base>[-N][.ext]` inside `root`, refusing anything that would land
 * outside it. Names are built from sanitised parts, but confine defensively.
 * Every server-chosen name comes through here, so a long one is shortened
 * here, with its prefix and suffix counted (#449).
 * @param {string} root - Resolved target directory
 * @param {string} base - Name without extension
 * @param {string} ext - Extension with its leading dot, or ''
 * @param {number} suffix - 0 for the plain name, else the collision number
 * @returns {string}
 */
function candidatePath(root, base, ext, suffix) {
  const name = fitFileName(base, ext, suffix === 0 ? '' : `-${suffix}`);
  const candidate = path.join(root, name);
  if (path.dirname(candidate) !== root) {
    throw ownError('Refusing to write file outside outputDir.', {
      nextStep:
        'Retry with a plain file name and an output folder inside an allowed directory.',
    });
  }
  return candidate;
}

/**
 * Claim a not-yet-used path in `outputDir`: the plain name, else `-1`, `-2`, …
 * until the name is free both on disk and among the paths already claimed in
 * this batch, and isn't where an allowed folder goes (isAllowedFolder).
 *
 * Silent overwrite is the dangerous part of the batch-export collision defect:
 * the exporter reported `Successful N / Failed 0` while messages vanished.
 * Never overwrite — disambiguate instead, and let the caller reconcile via the
 * paths returned.
 *
 * The claim is synchronous, so it is atomic with respect to the event loop and
 * safe under the batch exporter's 4-way concurrency.
 *
 * @param {string} outputDir - Target directory
 * @param {string} base - Filename without extension
 * @param {string} extension - Extension without a leading dot ('' for none)
 * @param {Set<string>} claimed - Paths already claimed by this batch
 * @returns {string} - An unused absolute path, now claimed
 */
function claimUniquePath(outputDir, base, extension, claimed) {
  const root = path.resolve(outputDir);
  const ext = extension ? `.${extension}` : '';
  for (let suffix = 0; suffix < MAX_ATTEMPTS; suffix++) {
    const candidate = candidatePath(root, base, ext, suffix);
    if (
      !claimed.has(candidate) &&
      !pathEntryExists(candidate) &&
      !isAllowedFolder(candidate)
    ) {
      claimed.add(candidate);
      return candidate;
    }
  }
  throw ownError(oneLine(`Too many files named ${base}${ext} in ${root}`), {
    nextStep: CLEAR_DIR_NEXT_STEP,
  });
}

/**
 * Close a file this call created and could not finish, and remove it (e.g.
 * ENOSPC, EIO). It is emptied first: that works on the open file even when
 * its path leads elsewhere by now, and then only the entry stays. The entry
 * is removed only if it is this file.
 * @param {number} fd
 * @param {string} filePath
 * @param {object} [options]
 * @param {boolean} [options.requireFileId] - After waiting for a download,
 *   the folder alone can't tell us whether the name is still ours (#560).
 */
function discardOpenFile(fd, filePath, { requireFileId = false } = {}) {
  let opened;
  try {
    fs.ftruncateSync(fd, 0);
  } catch {
    // Best effort: the caller reports the original error.
  }
  try {
    opened = fs.fstatSync(fd, { bigint: true });
  } catch {
    // Can't tell: leave it.
  }
  try {
    fs.closeSync(fd);
  } catch {
    // A close error mustn't hide the original write failure (#560).
  }
  if (opened) removePartialFile(filePath, opened, requireFileId);
}

/**
 * Best-effort removal of a file this call created before its write failed
 * (e.g. ENOSPC/EIO), so no truncated file is left under the claimed name.
 * Only called for non-EEXIST errors: with EEXIST the entry isn't ours.
 * @param {string} candidate
 * @param {fs.BigIntStats} [opened] - Identity recorded before closing
 * @param {boolean} [requireFileId] - Leave an unidentifiable file in place
 */
function removePartialFile(candidate, opened, requireFileId = true) {
  try {
    if (opened) {
      const ours =
        isSameFile(opened, candidate) ??
        (!requireFileId && isInPlace(path.dirname(candidate)));
      if (!ours) return;
    }
    fs.unlinkSync(candidate);
  } catch {
    // Already gone (ENOENT) or not removable; the original error matters more.
  }
}

/**
 * Claim a unique name in `outputDir` and write `data` to it exclusively. The
 * `wx` flag fails on any existing entry — including a dangling symlink planted
 * after the claim — so a write never overwrites a file or follows a link; on
 * EEXIST the next suffix is claimed instead. Any other write error removes the
 * partly written file before it is rethrown.
 * @param {string} outputDir - Target directory (must already exist)
 * @param {string} base - Filename without extension (already sanitised)
 * @param {string} extension - Extension without a leading dot ('' for none)
 * @param {Set<string>|null} claimed - Paths already claimed by this batch
 * @param {string|Buffer} data - File contents
 * @param {string} [encoding] - Encoding for string data
 * @returns {string} - Absolute path actually written
 */
function writeClaimedFile(outputDir, base, extension, claimed, data, encoding) {
  return withClaimedPath(outputDir, base, extension, claimed, (candidate) => {
    writeNewFile(candidate, data, encoding);
    return candidate;
  });
}

/** Retry a clash even if another writer took the name after the claim. */
function withClaimedPath(outputDir, base, extension, claimed, create) {
  assertConfined(outputDir);
  const seen = claimed || new Set();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const candidate = claimUniquePath(outputDir, base, extension, seen);
    try {
      return create(candidate);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw ownError(oneLine(`Too many files named ${base} in ${outputDir}`), {
    nextStep: CLEAR_DIR_NEXT_STEP,
  });
}

/**
 * Keep a single descriptor between downloads (#560). The caller must close
 * the completed file or discard it on any failure, including cancellation.
 */
function openClaimedFile(outputDir, base, extension) {
  const { fd, filePath } = withClaimedPath(
    outputDir,
    base,
    extension,
    null,
    (candidate) => ({ fd: openNewFile(candidate), filePath: candidate })
  );
  let closed = false;
  const check = () => {
    throwIfCancelled(currentCall());
    return assertOpenedInPlace(fd, filePath);
  };
  return {
    path: filePath,
    append(bytes) {
      check();
      // On an open descriptor Node advances the offset and retries short writes.
      fs.writeFileSync(fd, bytes);
    },
    close() {
      if (closed) return;
      const opened = check();
      // Even a failed close can release the descriptor for reuse (#560).
      closed = true;
      try {
        fs.closeSync(fd);
      } catch (error) {
        removePartialFile(filePath, opened);
        throw error;
      }
    },
    discard() {
      if (closed) return;
      closed = true;
      discardOpenFile(fd, filePath, { requireFileId: true });
    },
  };
}

/**
 * Create a new, empty directory `<base>` (or `<base>-N`) inside `outputDir`.
 * A non-recursive mkdir fails on any existing entry, so an export never writes
 * into a directory it didn't just create — including a symlink pointing out of
 * `outputDir`.
 * @param {string} outputDir - Parent directory (must already exist)
 * @param {string} base - Directory name (already sanitised)
 * @returns {string} - Absolute path of the directory created
 */
function makeClaimedDir(outputDir, base) {
  throwIfCancelled(currentCall());
  const root = path.resolve(outputDir);
  assertConfined(root);
  for (let suffix = 0; suffix < MAX_ATTEMPTS; suffix++) {
    const candidate = candidatePath(root, base, '', suffix);
    assertInPlace(root);
    try {
      fs.mkdirSync(candidate, { mode: DIR_MODE });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      continue;
    }
    assertInPlace(candidate);
    forceDirMode(candidate);
    return candidate;
  }
  throw ownError(`Too many directories named ${base} in ${root}`, {
    nextStep: CLEAR_DIR_NEXT_STEP,
  });
}

/**
 * Remove a folder this export created if nothing ended up in it (every write
 * failed, e.g. on a full disk). rmdir refuses a folder that has anything in it.
 * One that is no longer in place is left alone.
 * @param {string} dir
 */
function removeIfEmpty(dir) {
  try {
    if (isInPlace(dir)) fs.rmdirSync(dir);
  } catch {
    // Not empty, or not removable: leave it.
  }
}

/**
 * The refusal for an explicit file path that already exists.
 * @param {string} filePath
 * @returns {OutputPathError}
 */
function fileExistsError(filePath) {
  return new OutputPathError(
    `File already exists: ${filePath}. Nothing was written.`,
    'Pass overwrite: true to replace it, choose a different savePath, or pass a directory as savePath so a new, unique file name is used.'
  );
}

/**
 * Write `data` to a file path the caller chose (already confined). A new file
 * is created exclusively. An existing one is replaced only with
 * `overwrite: true`, and only if it is a regular file with a single link and
 * no segment of its path (below `base`, when given) starts with a dot. The replacement is written to a
 * temporary file beside it and renamed over it, so a link swapped in after
 * the check is replaced, not followed.
 * @param {string} filePath - Resolved target path
 * @param {string|Buffer} data - File contents
 * @param {{overwrite?: boolean, encoding?: string, displayPath?: string, base?: string}} [options]
 *   displayPath: the path as the caller gave it, used in refusals;
 *   base: the allowed directory from confineOutputTarget (dot check below it)
 * @returns {{path: string, replaced: boolean}}
 * @throws {OutputPathError} When the file exists and may not be replaced
 */
function writeExplicitFile(
  filePath,
  data,
  { overwrite = false, encoding, displayPath = filePath, base } = {}
) {
  if (isAllowedFolder(filePath)) {
    throw new OutputPathError(
      `Refusing to write a file at ${displayPath}: exports are saved in that folder, or in one inside it. Nothing was written.`,
      'Add a file name to the path, or a / to its end so a new, unique file name is used.'
    );
  }
  const dir = path.dirname(filePath);
  try {
    writeInDir(dir, () => writeNewFile(filePath, data, encoding));
    return { path: filePath, replaced: false };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }

  if (!overwrite) throw fileExistsError(displayPath);
  if (hasDotSegment(filePath, base)) {
    throw new OutputPathError(
      `Refusing to replace ${displayPath}: files that are dotfiles or inside a dot-directory are never replaced, even with overwrite: true. Nothing was written.`,
      'Choose a different savePath, or pass a directory so a new, unique file name is used.'
    );
  }
  const stat = fs.lstatSync(filePath);
  let problem = null;
  if (stat.isSymbolicLink()) problem = 'it is a symbolic link';
  else if (!stat.isFile()) problem = 'it is not a regular file';
  else if (stat.nlink > 1) problem = 'it has other hard links';
  if (problem) {
    throw new OutputPathError(
      `Refusing to replace ${displayPath}: ${problem}. Nothing was written.`,
      'Choose a different savePath, or pass a directory so a new, unique file name is used.'
    );
  }

  const temp = path.join(
    dir,
    fitFileName(
      `.${path.basename(filePath)}`,
      `.${crypto.randomBytes(6).toString('hex')}.tmp`
    )
  );
  try {
    // The replacement keeps the mode the file had.
    writeNewFile(temp, data, encoding, stat.mode & 0o777);
    assertInPlace(dir);
    fs.renameSync(temp, filePath);
  } catch (error) {
    removePartialFile(temp);
    throw error;
  }
  return { path: filePath, replaced: true };
}

module.exports = {
  FILE_MODE,
  DIR_MODE,
  outputDirFor,
  openOutputDir,
  ensureOutputDir,
  removeCreatedDirs,
  writeInDir,
  writeClaimedFile,
  openClaimedFile,
  makeClaimedDir,
  removeIfEmpty,
  writeExplicitFile,
  confineOutputPath,
  confineOutputDir,
  confineOutputTarget,
  confineSavePath,
  allowedOutputBases,
  fileExistsError,
  pathEntryExists,
  OutputPathError,
};
