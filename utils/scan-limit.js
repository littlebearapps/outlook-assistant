/**
 * How many recent messages the local search scan reads: a whole number from
 * 1 to MAX_SCAN_LIMIT in OUTLOOK_SEARCH_SCAN_LIMIT, or the default.
 */
const DEFAULT_SCAN_LIMIT = 500;
const MAX_SCAN_LIMIT = 5000;

/**
 * @param {string|undefined} [raw]
 * @returns {{limit: number, warning: string|null}} `warning` when the setting
 *   isn't what is used, for the startup log
 */
function readScanLimit(raw = process.env.OUTLOOK_SEARCH_SCAN_LIMIT) {
  const text = (raw || '').trim();
  const parsed = Number.parseInt(text, 10);
  const limit =
    Number.isSafeInteger(parsed) && parsed > 0
      ? Math.min(parsed, MAX_SCAN_LIMIT)
      : DEFAULT_SCAN_LIMIT;
  const asSet = text === '' || (/^\d+$/.test(text) && Number(text) === limit);
  return {
    limit,
    warning: asSet
      ? null
      : `OUTLOOK_SEARCH_SCAN_LIMIT is not a whole number from 1 to ${MAX_SCAN_LIMIT}, so the local search scan reads up to ${limit} messages.`,
  };
}

module.exports = { readScanLimit };
