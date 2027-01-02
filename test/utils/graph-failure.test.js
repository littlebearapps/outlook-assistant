/**
 * `failureLabel` and `localRefusal` (#408): what a tool may say about a failed
 * Graph call. Status and code, or the Graph client's own fixed refusal text;
 * never a response body.
 */
const {
  failureLabel,
  localRefusal,
  nothingWritten,
} = require('../../utils/graph-failure');
const { assertSafeResourcePath } = jest.requireActual('../../utils/graph-api');

function thrownBy(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('nothingWritten (#431)', () => {
  const failed = (status, extra) =>
    Object.assign(new Error(`API call failed with status ${status}: {}`), {
      status,
      ...extra,
    });

  it.each([
    ['a 400', failed(400)],
    ['a 429', failed(429)],
    ['a 401', Object.assign(new Error('UNAUTHORIZED'), { status: 401 })],
    [
      'a request refused before it was sent',
      thrownBy(() => assertSafeResourcePath('me/messages/../send')),
    ],
  ])('is true for %s', (_label, error) => {
    expect(nothingWritten(error)).toBe(true);
  });

  it.each([
    ['a 408', failed(408)],
    ['a 500', failed(500)],
    ['a 404 on a retry after a 5xx', failed(404, { afterServerError: true })],
    ['a network failure', new Error('Network error during API call: reset')],
    ['a 5xx whose body quotes a 4xx', new Error('x status 404: y')],
    ['nothing at all', undefined],
  ])('is false for %s', (_label, error) => {
    expect(nothingWritten(error)).toBe(false);
  });
});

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

  // Fifth live pass P8: a 401 line read "- <id>...: 401".
  it.each([
    [401, '401 Unauthorized'],
    [403, '403 Forbidden'],
    [404, '404 NotFound'],
    [429, '429 TooManyRequests'],
    [500, '500 InternalServerError'],
    [502, '502 BadGateway'],
    [503, '503 ServiceUnavailable'],
    [504, '504 GatewayTimeout'],
    [400, '400 BadRequest'],
    [408, '408 RequestTimeout'],
    [409, '409 Conflict'],
    [410, '410 Gone'],
    [412, '412 PreconditionFailed'],
    [413, '413 PayloadTooLarge'],
    [418, '418 ImaTeapot'],
    [599, '599'],
  ])('names a status-only %i (P8)', (status, label) => {
    expect(failureLabel(Object.assign(new Error('PRIVATE'), { status }))).toBe(
      label
    );
  });

  it('names the bare UNAUTHORIZED of the Graph client (P8)', () => {
    const { failureReason } = require('../../utils/graph-failure');
    const error = Object.assign(new Error('UNAUTHORIZED'), { status: 401 });
    expect(failureLabel(error)).toBe('401 Unauthorized');
    expect(failureReason(error)).toBe('401 Unauthorized');
  });

  it('keeps the Graph code when there is one (P8 control)', () => {
    expect(
      failureLabel(
        Object.assign(new Error('x'), {
          status: 404,
          graphCode: 'ErrorItemNotFound',
        })
      )
    ).toBe('404 ErrorItemNotFound');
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

describe('graphFailureError (#408)', () => {
  const { graphFailureError } = require('../../utils/graph-failure');
  const graphFailure = (status, code) =>
    Object.assign(
      new Error(
        `API call failed with status ${status}: {"error":{"code":"${code}","message":"secret body text"}}`
      ),
      { status, graphCode: code }
    );
  const textOf = (result) => result.content[0].text;

  it('reports status and code with a retry step, never the body', () => {
    const result = graphFailureError(
      graphFailure(500, 'InternalServerError'),
      'Failed to update rule'
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(
      /^Failed to update rule \(500 InternalServerError\)\.\n\nNext step: .*retry/
    );
    expect(textOf(result)).not.toContain('secret body text');
  });

  it('gives a 400 the bad-request step and a 404 the not-found step', () => {
    expect(
      textOf(graphFailureError(graphFailure(400, 'ErrorInvalidRequest'), 'X'))
    ).toContain('refused the request as sent');
    expect(
      textOf(graphFailureError(graphFailure(404, 'ErrorItemNotFound'), 'X'))
    ).toContain('moved or deleted');
  });

  it('prefers a curated step by code, then by status, then the default', () => {
    const options = {
      byCode: { ErrorInvalidRequest: 'CODE STEP' },
      byStatus: { 400: 'STATUS STEP' },
      nextStep: 'DEFAULT STEP',
    };
    expect(
      textOf(
        graphFailureError(
          graphFailure(400, 'ErrorInvalidRequest'),
          'X',
          options
        )
      )
    ).toContain('Next step: CODE STEP');
    expect(
      textOf(graphFailureError(graphFailure(400, 'Other'), 'X', options))
    ).toContain('Next step: STATUS STEP');
    expect(
      textOf(graphFailureError(graphFailure(503, 'Other'), 'X', options))
    ).toContain('Next step: DEFAULT STEP');
  });

  it('returns the sign-in error for 401 and when signed out', () => {
    for (const error of [
      graphFailure(401, 'InvalidAuthenticationToken'),
      new Error('UNAUTHORIZED'),
      new Error('Authentication required'),
    ]) {
      expect(textOf(graphFailureError(error, 'X'))).toMatch(
        /^Authentication required\./
      );
    }
  });

  it('names what a 403 refused, and the shared mailbox', () => {
    const text = textOf(
      graphFailureError(graphFailure(403, 'ErrorAccessDenied'), 'X', {
        refused: 'rule update',
      })
    );
    expect(text).toContain('refused this rule update (403 ErrorAccessDenied)');
    expect(text).not.toContain('secret body text');
    expect(
      textOf(
        graphFailureError(graphFailure(403, 'ErrorAccessDenied'), 'X', {
          sharedMailbox: 'team@example.com',
        })
      )
    ).toContain('shared mailbox "team@example.com"');
  });

  it("shows the Graph client's own refusal as it is", () => {
    const error = thrownBy(() => assertSafeResourcePath('me/messages/..'));
    expect(textOf(graphFailureError(error, 'Failed to read email'))).toContain(
      `Failed to read email: ${error.message}`
    );
  });

  it('shows a network or filesystem errno code, not the message', () => {
    const network = Object.assign(
      new Error('Network error during API call: secret body text'),
      { code: 'ECONNRESET' }
    );
    expect(textOf(graphFailureError(network, 'X'))).toMatch(
      /^X \(ECONNRESET\)\.\n\nNext step: .*retry/
    );
    const fsError = Object.assign(
      new Error("EACCES: permission denied, open '/home/secret body text'"),
      { code: 'EACCES', path: '/home/secret body text' }
    );
    const text = textOf(graphFailureError(fsError, 'X'));
    expect(text).toMatch(/^X \(EACCES\)\.\n\nNext step: .*writable/);
    expect(text).not.toContain('secret body text');
  });

  it('says nothing more than the lead for an unclassified error', () => {
    for (const error of [new Error('secret body text'), 'secret body text']) {
      const text = textOf(graphFailureError(error, 'X'));
      expect(text).toMatch(/^X\.\n\nNext step: /);
      expect(text).not.toContain('secret body text');
    }
  });
});

describe('ownError (#408)', () => {
  const { graphFailureError, ownError } = require('../../utils/graph-failure');

  it('is shown after the lead, with its own next step', () => {
    const result = graphFailureError(
      ownError('Folder "Foo" not found.', { nextStep: 'List folders.' }),
      'Error listing emails'
    );
    expect(result.content[0].text).toBe(
      'Error listing emails: Folder "Foo" not found.\n\nNext step: List folders.'
    );
  });

  it('a plain error with the same text is not shown', () => {
    const result = graphFailureError(
      new Error('Folder "Foo" not found.'),
      'Error listing emails'
    );
    expect(result.content[0].text).not.toContain('Foo');
  });
});

describe('isGraphFailure (#408)', () => {
  const { isGraphFailure, ownError } = require('../../utils/graph-failure');

  it.each([
    [Object.assign(new Error('x'), { status: 500 }), true],
    [new Error('API call failed with status 400: {"error":{}}'), true],
    [new Error('MIME export failed with status 503: <html>'), true],
    [new Error('Network error during API call: reset'), true],
    [new Error('Error parsing API response: Unexpected token'), true],
    [new Error('Shared mailbox access is off.'), false],
    [ownError('Folder "x" not found.', { status: 404 }), false],
  ])('%p → %p', (error, expected) => {
    expect(isGraphFailure(error)).toBe(expected);
  });
});

describe('graphFailureError uncertainNextStep (#408)', () => {
  const { graphFailureError } = require('../../utils/graph-failure');
  const step = (error) =>
    graphFailureError(error, 'X', { uncertainNextStep: 'CHECK FIRST' })
      .content[0].text;
  const withStatus = (status) =>
    Object.assign(new Error(`API call failed with status ${status}: {}`), {
      status,
    });

  it.each([500, 503, 408])('is used for %i', (status) => {
    expect(step(withStatus(status))).toContain('Next step: CHECK FIRST');
  });

  it('is used for a network error or an unreadable answer', () => {
    expect(
      step(Object.assign(new Error('Network error'), { code: 'ECONNRESET' }))
    ).toContain('CHECK FIRST');
    expect(step(new Error('Error parsing API response: x'))).toContain(
      'CHECK FIRST'
    );
  });

  it.each([400, 404, 413, 429])('is not used for %i', (status) => {
    expect(step(withStatus(status))).not.toContain('CHECK FIRST');
  });
});

describe('failureReason and failureNextStep (#416 review)', () => {
  const {
    failureReason,
    failureNextStep,
    ownError,
  } = require('../../utils/graph-failure');

  test('an ownError gives its own message, first line only, kept short', () => {
    expect(
      failureReason(
        ownError('Too many files named a.json in /tmp/x', {
          nextStep: 'Clear it.',
        })
      )
    ).toBe('Too many files named a.json in /tmp/x');
    expect(failureReason(ownError('First line.\nSecond line.'))).toBe(
      'First line.'
    );
    const long = failureReason(ownError('x'.repeat(500)));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith('…')).toBe(true);
  });

  test('an ownError with a status still shows its message', () => {
    expect(
      failureReason(
        ownError('Error resolving folder "A" (404).', { status: 404 })
      )
    ).toBe('Error resolving folder "A" (404).');
  });

  test('a Graph failure gives status and code, never its message', () => {
    const error = Object.assign(
      new Error('API call failed with status 503: secret'),
      { status: 503, graphCode: 'ServiceUnavailable' }
    );
    expect(failureReason(error)).toBe('503 ServiceUnavailable');
    expect(failureReason(new Error('anything'))).toBe('failed');
  });

  test("failureNextStep is the ownError's own step, else null", () => {
    expect(failureNextStep(ownError('No.', { nextStep: 'Do this.' }))).toBe(
      'Do this.'
    );
    expect(failureNextStep(ownError('No.'))).toBeNull();
    expect(
      failureNextStep(Object.assign(new Error('x'), { nextStep: 'Leak?' }))
    ).toBeNull();
  });
});

describe('the wait a long 429 asks for (#419, N3)', () => {
  const { graphFailureError } = require('../../utils/graph-failure');
  const throttled = (retryAfter) =>
    Object.assign(new Error('API call failed with status 429: {}'), {
      status: 429,
      graphCode: 'TooManyRequests',
      retryAfter,
    });
  const stepFor = (seconds) =>
    graphFailureError(throttled(seconds), 'Failed').content[0].text;

  test.each([
    [61, 'asked to wait 61 seconds: wait at least'],
    [89, 'asked to wait 89 seconds: wait at least'],
    [90, 'asked to wait 90 seconds: wait at least'],
    [119, 'asked to wait 119 seconds: wait at least'],
    [120, 'asked to wait 120 seconds (about 2 minutes): wait at least'],
    [150, 'asked to wait 150 seconds (about 3 minutes): wait at least'],
    [600, 'asked to wait 600 seconds (about 10 minutes): wait at least'],
    [3570, 'asked to wait 3570 seconds (about an hour): wait at least'],
    [3600, 'asked to wait 3600 seconds (about an hour): wait at least'],
    [5400, 'asked to wait 5400 seconds (about 2 hours): wait at least'],
    [7200, 'asked to wait 7200 seconds (about 2 hours): wait at least'],
  ])('%i seconds', (seconds, text) => {
    expect(stepFor(seconds)).toContain(text);
  });

  test('a decimal wait is said in whole seconds, rounded up (P10)', () => {
    const { throttleWait } = require('../../utils/graph-failure');
    expect(throttleWait(120.5)).toBe('121 seconds (about 2 minutes)');
    expect(throttleWait(60.2)).toBe('61 seconds');
    expect(stepFor(120.5)).toContain(
      'asked to wait 121 seconds (about 2 minutes)'
    );
  });

  test("beats a caller's generic retry step", () => {
    const { RETRY_NEXT_STEP } = require('../../utils/graph-failure');
    const text = graphFailureError(throttled(120), 'Failed', {
      nextStep: RETRY_NEXT_STEP,
    }).content[0].text;
    expect(text).toContain('asked to wait 120 seconds');
    expect(text).not.toContain('wait a minute');
  });
});

describe('batchNextSteps with a long 429 and other failures (review)', () => {
  const { batchNextSteps } = require('../../utils/graph-failure');
  const fail = (status, code, extra = {}) =>
    Object.assign(new Error(`API call failed with status ${status}: {}`), {
      status,
      graphCode: code,
      ...extra,
    });

  test('the wait replaces the generic "wait a minute" step', () => {
    const steps = batchNextSteps([
      fail(429, 'TooManyRequests', { retryAfter: 120 }),
      fail(500, 'InternalServerError'),
      fail(503, 'ServiceUnavailable'),
    ]);
    expect(steps).toEqual([
      'Microsoft Graph is throttling this account and asked to wait 120 seconds (about 2 minutes): wait at least that long, then retry. Retrying sooner is refused the same way.',
    ]);
  });

  test('other steps stay beside the wait, each its own entry', () => {
    const steps = batchNextSteps([
      fail(429, 'TooManyRequests', { retryAfter: 120 }),
      fail(404, 'ErrorItemNotFound'),
    ]);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toContain('asked to wait 120 seconds');
    expect(steps[1]).toContain('It may have been moved or deleted');
    expect(steps.join(' ')).not.toContain('wait a minute');
  });

  test('without a long 429 the retry step stays (control)', () => {
    expect(batchNextSteps([fail(500, 'InternalServerError')])[0]).toContain(
      'wait a minute'
    );
  });

  test('no step: null', () => {
    expect(batchNextSteps([])).toBeNull();
  });
});

describe('different steps go on their own lines (P9)', () => {
  const { batchFailureError } = require('../../utils/graph-failure');
  const { nextStepText } = require('../../utils/tool-error');
  const fail = (status, code) =>
    Object.assign(new Error(`API call failed with status ${status}: {}`), {
      status,
      graphCode: code,
    });

  test('one step: unchanged', () => {
    expect(nextStepText('Do it.')).toBe('Next step: Do it.');
    expect(nextStepText(['Do it.', 'Do it.', null])).toBe('Next step: Do it.');
    expect(nextStepText([])).toBe('');
    expect(nextStepText(null)).toBe('');
  });

  test('two steps: a "Next steps:" list', () => {
    expect(nextStepText(['One.', ['Two.'], 'One.'])).toBe(
      'Next steps:\n- One.\n- Two.'
    );
  });

  test('a 403 and a 500 in one batch', () => {
    const text = batchFailureError('No message was flagged', [
      { label: 'a', error: fail(403, 'ErrorAccessDenied') },
      { label: 'b', error: fail(500, 'InternalServerError') },
    ]).content[0].text;
    expect(text).toMatch(
      /\n\nNext steps:\n- Run `auth` with action=about[^\n]*\n- This is often temporary[^\n]*$/
    );
    expect(text).not.toContain('Next step:');
  });

  test('a batch with one kind of failure keeps one "Next step:" line', () => {
    const text = batchFailureError('No message was flagged', [
      { label: 'a', error: fail(500, 'InternalServerError') },
      { label: 'b', error: fail(503, 'ServiceUnavailable') },
    ]).content[0].text;
    expect(text).toMatch(/\n\nNext step: This is often temporary/);
    expect(text).not.toContain('Next steps:');
  });
});

describe('sharedSendError', () => {
  const { sharedSendError } = require('../../utils/graph-failure');
  const graphError = (status, code) =>
    Object.assign(
      new Error(
        `API call failed with status ${status}: {"error":{"code":"${code}","message":"PRIVATE"}}`
      ),
      { status, graphCode: code }
    );

  it.each([
    [403, 'ErrorAccessDenied'],
    [400, 'ErrorSendAsDenied'],
  ])(
    'a %i %s as a shared mailbox names the Exchange permissions',
    (status, code) => {
      const result = sharedSendError(
        graphError(status, code),
        'team@contoso.com',
        'sending email'
      );
      const text = result.content[0].text;
      expect(result.isError).toBe(true);
      expect(text).toContain(
        'refused this call (sending email) as shared mailbox "team@contoso.com"'
      );
      expect(text).toContain(`${status} ${code}`);
      expect(text).toMatch(/Full Access.*Send As.*Send on Behalf/s);
      expect(text).toContain('A 403 is final');
      expect(text).not.toContain('PRIVATE');
    }
  );

  // A block on the message or the account is not a missing permission.
  it.each([
    ['ErrorMessageSubmissionBlocked', 'Microsoft blocked this account'],
    ['ErrorQuotaExceeded', 'over its storage quota'],
  ])('a 403 %s keeps its own next step', (code, hint) => {
    const { text } = sharedSendError(
      graphError(403, code),
      'team@contoso.com',
      'sending email'
    ).content[0];
    expect(text).toContain('as shared mailbox "team@contoso.com"');
    expect(text).toContain(`403 ${code}`);
    expect(text).toContain(hint);
    expect(text).not.toMatch(/Full Access|force=true|PRIVATE/);
  });

  it('is null for the signed-in mailbox and for other failures', () => {
    expect(
      sharedSendError(graphError(403, 'ErrorAccessDenied'), null, 'x')
    ).toBeNull();
    expect(
      sharedSendError(
        graphError(500, 'InternalServerError'),
        'team@contoso.com',
        'x'
      )
    ).toBeNull();
  });
});

describe('a disk error and a network error with the same code (#491)', () => {
  const { graphFailureError } = require('../../utils/graph-failure');
  const uncertainNextStep = 'Check Sent Items before retrying.';
  const textFor = (error) =>
    graphFailureError(error, 'Failed', { uncertainNextStep }).content[0].text;

  it('a disk error is about the disk', () => {
    const error = Object.assign(new Error('EIO: i/o error, write'), {
      code: 'EIO',
      syscall: 'write',
    });
    expect(textFor(error)).toContain('The disk reported an error');
  });

  it('a request that failed on the network may still have gone through', () => {
    const error = Object.assign(
      new Error('Network error during API call: write EIO'),
      { code: 'EIO' }
    );
    expect(textFor(error)).toContain(uncertainNextStep);
  });
});

describe('the last response after a server error (#570)', () => {
  const { graphFailureError } = require('../../utils/graph-failure');
  const error = { status: 404, graphCode: 'Gone', afterServerError: true };
  const hints = {
    byCode: { Gone: 'code' },
    byStatus: { 404: 'status' },
    nextStep: 'generic',
  };
  const step = (options) =>
    graphFailureError(error, 'Failed', options).content[0].text;

  test('an attempted write takes precedence over the last refusal', () => {
    expect(step({ ...hints, uncertainNextStep: 'check' })).toContain(
      'Next step: check'
    );
  });

  test('a repeatable write still checks a refusal after a server error', () => {
    expect(
      step({ ...hints, safeToRepeat: true, uncertainNextStep: 'check' })
    ).toContain('Next step: check');
  });

  test('a read still uses the code, status, caller step or default', () => {
    expect(step(hints)).toContain('Next step: code');
    expect(step({ ...hints, byCode: {} })).toContain('Next step: status');
    expect(step({ nextStep: 'generic' })).toContain('Next step: generic');
    expect(step({})).toContain('look up a current ID');
  });
});
