/**
 * Secrets from a sign-in request must not appear in an error, however the
 * reply encoded them (#428).
 */
const { maskSecrets, parseReply } = require('../../auth/sign-in-response');

describe('maskSecrets', () => {
  test.each([
    ['as sent', 'code A.b~c/d+e refused'],
    ['fully URL-encoded', 'code A%2Eb%7Ec%2Fd%2Be refused'],
    ['partly encoded, mixed case', 'code A.b%7ec%2fd%2Be refused'],
  ])('hides a secret %s', (_name, text) => {
    expect(maskSecrets(text, ['A.b~c/d+e'])).toBe('code <redacted> refused');
  });

  test('treats pattern characters as plain text', () => {
    const secret = '^$.*+?()[]{}|\\-$&';
    expect(maskSecrets(`<${secret}> .x`, [secret])).toBe('<<redacted>> .x');
    expect(maskSecrets('abc', ['a.c'])).toBe('abc');
  });

  test('follows both readings of a percent sign', () => {
    expect(maskSecrets('a%25b a%b', ['a%b'])).toBe('<redacted> <redacted>');
    expect(maskSecrets('a%25b.', ['a%25b'])).toBe('<redacted>.');
    expect(maskSecrets('a%25.', ['a%'])).toBe('<redacted>.');
  });

  test('one match never leaves part of the next one showing', () => {
    expect(maskSecrets('<25a%25a%>', ['25a%'])).toBe('<<redacted>>');
    expect(maskSecrets('<a%25bc>', ['a%', '25bc'])).toBe('<<redacted>>');
    expect(maskSecrets('<abcd>', ['abc', 'bcd'])).toBe('<<redacted>>');
  });

  test('hides every copy, after letters that change length in lower case', () => {
    expect(maskSecrets('İİ é%C3%A9 x éé', ['éé'])).toBe(
      'İİ <redacted> x <redacted>'
    );
  });

  test('hides the longer of two secrets first and skips missing ones', () => {
    expect(maskSecrets('abc ab', ['ab', undefined, '', ['abc']])).toBe(
      '<redacted> <redacted>'
    );
  });
});

describe('parseReply', () => {
  const reply = (description, status = 400) =>
    parseReply(
      JSON.stringify({
        error: 'invalid_grant',
        error_description: description,
      }),
      status,
      'refresh_token=s3cret'
    ).error_description;

  test('masks an ordinary error text and leaves out a very long one', () => {
    expect(reply('token s3cret expired')).toBe('token <redacted> expired');
    expect(reply(`${'a'.repeat(5000)}s3cret`)).toBe('<long text left out>');
  });

  test('leaves a successful reply alone, however long', () => {
    const long = 'a'.repeat(6000);
    expect(reply(long, 200)).toBe(long);
  });
});
