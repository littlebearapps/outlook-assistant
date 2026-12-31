/** Row metadata the dispatcher cannot expose directly (#565). */
const { mergeSearchResults } = require('../../email/search');
const { day, msg } = require('../helpers/fake-graph');

const row = (n) => msg({ id: `d${n}`, date: day(n) });

test('an uncut result alone keeps its total and paging information', () => {
  const held = {
    value: [row(3), row(2)],
    '@odata.count': 4,
    '@odata.nextLink': 'next',
    hasMore: true,
  };
  const expected = { ...held };
  expect(mergeSearchResults(held, null, 2)).toEqual(expected);
});

test('one page link still means there may be more after a merge', () => {
  const page = {
    value: [row(3), row(2)],
    '@odata.count': 4,
    '@odata.nextLink': 'next',
    _partialNarrowing: { examined: 5 },
  };
  const result = mergeSearchResults(page, { value: [row(2), row(4)] }, 3);
  expect(result.value).toEqual([row(4), row(3), row(2)]);
  expect(result).not.toHaveProperty('@odata.count');
  expect(result).not.toHaveProperty('@odata.nextLink');
  expect(result.hasMore).toBe(true);
  expect(result.moreSeen).toBeFalsy();
  expect(result._partialNarrowing).toEqual({ examined: 5 });
});

test('folder names follow their IDs through a cut and a change of order', () => {
  const folders = {
    value: [row(2), row(1)],
    _searchInfo: { foundIn: ['Junk Email', 'Deleted Items'] },
  };
  const result = mergeSearchResults({ value: [row(3), row(2)] }, folders, 2);
  expect(result.value).toEqual([row(3), row(2)]);
  expect(result._searchInfo.foundIn).toEqual([undefined, 'Junk Email']);
  expect(result.hasMore).toBe(true);
  expect(result.moreSeen).toBe(true);
  const cut = mergeSearchResults(folders, { value: [row(3)] }, 1);
  expect(cut._searchInfo.foundIn).toBeUndefined();
});
