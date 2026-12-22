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

/**
 * Page size for a scan that asks for one item more than its limit, the only
 * proof that something lies past it: Graph links on from any full page, even
 * the last (#436, #486). One larger than the page it would use otherwise, never
 * smaller, so no limit and no mailbox size takes an extra request.
 * @param {number} limit - Most items the scan uses
 * @param {number} pageSize - The page size it would use otherwise
 * @returns {number}
 */
function pageSizePastLimit(limit, pageSize) {
  return Math.min(limit, pageSize) + 1;
}

module.exports = { readScanLimit, pageSizePastLimit };
