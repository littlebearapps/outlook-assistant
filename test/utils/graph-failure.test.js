/**
 * `failureLabel` and `localRefusal` (#408): what a tool may say about a failed
 * Graph call. Status and code, or the Graph client's own fixed refusal text;
 * never a response body.
 */
const { failureLabel, localRefusal } = require('../../utils/graph-failure');
const { assertSafeResourcePath } = jest.requireActual('../../utils/graph-api');

function thrownBy(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('failureLabel', () => {
  it('gives status and code, never the body', () => {
    const error = Object.assign(
      new Error(
        'API call failed with status 503: {"error":{"code":"ServiceUnavailable","message":"PRIVATE"}}'
      ),
      { status: 503, graphCode: 'ServiceUnavailable' }
    );
    expect(failureLabel(error)).toBe('503 ServiceUnavailable');
  });

  it('falls back to the network code', () => {
    expect(
      failureLabel(Object.assign(new Error('PRIVATE'), { code: 'ETIMEDOUT' }))
    ).toBe('ETIMEDOUT');
  });
});

describe('localRefusal', () => {
  it("returns the client's dot-segment refusal text", () => {
    const error = thrownBy(() => assertSafeResourcePath('me/messages/..'));
    expect(localRefusal(error)).toBe(error.message);
    expect(localRefusal(error)).toMatch(/^Invalid resource path: /);
  });

  it("returns the client's non-Graph URL refusal text", () => {
    const error = new Error(
      'Refusing to call non-Graph URL: continuation links must be https://graph.microsoft.com/ (check the deltaToken or nextLink value)'
    );
    expect(localRefusal(error)).toBe(error.message);
  });

  it.each([
    [
      'a Graph failure',
      Object.assign(
        new Error(
          'API call failed with status 400: {"error":{"message":"Invalid resource path: PRIVATE"}}'
        ),
        { status: 400 }
      ),
    ],
    ['a network error', new Error('Network error during API call: PRIVATE')],
    [
      'a refusal-like message with a status',
      Object.assign(new Error('Invalid resource path: PRIVATE'), {
        status: 400,
      }),
    ],
    ['a thrown string', 'Invalid resource path: PRIVATE'],
    ['nothing', undefined],
  ])('returns null for %s', (_label, error) => {
    expect(localRefusal(error)).toBeNull();
  });
});
