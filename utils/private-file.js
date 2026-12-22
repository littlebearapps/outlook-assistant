/**
 * Writes for the sign-in files (tokens, pending device code): owner-only
 * (0600) whatever mode the file had before, and never readable by others on
 * the way (#429).
 */
const crypto = require('crypto');
const fs = require('fs');

/** Owner read/write only. */
const PRIVATE_MODE = 0o600;

/** Replacing the file isn't possible here, but writing into it may be. */
const CANNOT_REPLACE = new Set(['EACCES', 'EBUSY', 'EPERM', 'EROFS', 'EXDEV']);

/** Set 0600. Best effort: some filesystems have no POSIX modes. */
function restrict(chmod) {
  try {
    chmod();
  } catch {
    // The mode given when the file was created stays.
  }
}

/** Set an existing file to 0600, where the filesystem allows it. */
function restrictToOwner(filePath) {
  restrict(() => fs.chmodSync(filePath, PRIVATE_MODE));
}

/** Write to a file opened with `flags`, with its mode set before any content. */
function writeWithMode(filePath, flags, data) {
  const fd = fs.openSync(filePath, flags, PRIVATE_MODE);
  try {
    restrict(() => fs.fchmodSync(fd, PRIVATE_MODE));
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/** The file a symlink leads to, so the link itself is kept. */
function resolveTarget(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * Replace a file's content, with mode 0600. Written to a temporary file
 * beside it and renamed over it, so a reader sees the old content or the new,
 * never part of it. Where the file can't be replaced (a bind-mounted file, a
 * read-only directory) it is tightened and rewritten in place.
 * @param {string} filePath
 * @param {string} data
 * @throws {Error} The filesystem error when nothing could be written
 */
function writePrivateFile(filePath, data) {
  const target = resolveTarget(filePath);
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    writeWithMode(temp, 'wx', data);
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    if (!CANNOT_REPLACE.has(error.code)) throw error;
    writeWithMode(target, 'w', data);
  }
}

module.exports = { writePrivateFile, restrictToOwner };
