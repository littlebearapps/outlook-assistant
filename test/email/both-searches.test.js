/**
 * The date to go on from after a search made two ways (`searchCopied`): the
 * later of the two ends, and none when no date reaches what one of them left.
 */
const { noteBothSearches, olderThanRead } = require('../../email/search');
const { spanOf } = require('../../utils/older-mail');

const span = (from, to) =>
  spanOf([{ receivedDateTime: from }, { receivedDateTime: to }]);
const MAY = span('2026-05-20T00:00:00Z', '2026-05-01T00:00:00Z');
const JUNE = span('2026-06-20T00:00:00Z', '2026-06-01T00:00:00Z');

/** An empty result of a search that read 250 messages; `unread`: its end. */
const stopped = (unread) => ({
  value: [],
  _searchInfo: {
    strategies: ['x'],
    originalTerms: {},
    noResults: true,
    narrowedCandidates: 250,
    ...(unread && { unreadSpan: unread }),
  },
});
/** One that found nothing and left nothing. */
const done = () => ({
  value: [],
  _searchInfo: { strategies: ['x'], originalTerms: {}, noResults: true },
});
/** One a failed request cut short, which has no end to go on from. */
const failed = () => {
  const response = done();
  Object.assign(response._searchInfo, { incomplete: true, failure: '500' });
  return response;
};
const before = (first, second) =>
  olderThanRead(noteBothSearches(first, [first, second]), false, true)?.before;

test.each([
  ['the later end, given first', stopped(JUNE), stopped(MAY), '2026-06-01'],
  ['the later end, given second', stopped(MAY), stopped(JUNE), '2026-06-01'],
  ['only the first left mail', stopped(MAY), done(), '2026-05-01'],
  ['only the second left mail', done(), stopped(MAY), '2026-05-01'],
])('%s', (_, first, second, date) => {
  expect(before(first, second)).toBe(`${date}T00:00:00Z`);
});

test.each([
  ['the first', stopped(null), stopped(MAY)],
  ['the second', stopped(MAY), stopped(null)],
  ['either', stopped(null), stopped(null)],
  ['the failed first', failed(), stopped(MAY)],
  ['the failed second', stopped(MAY), failed()],
])('no date when none reaches what %s left', (_, first, second) => {
  expect(before(first, second)).toBeUndefined();
});
