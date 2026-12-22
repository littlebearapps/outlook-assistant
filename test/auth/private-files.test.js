/**
 * Sign-in files are owner-only, whatever mode they had before (#429). Node
 * applies `mode` only when it creates a file, so a token file from before
 * 0600 was introduced stayed 0644 through every later write.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAVED_ENV = { ...process.env };
const posixTest = process.platform === 'win32' ? test.skip : test;
const LOOSE = 0o644;

let home;
let tokenPath;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-private-files-'));
  tokenPath = path.join(home, '.outlook-assistant-tokens.json');
  process.env.HOME = home;
  process.env.OUTLOOK_CLIENT_ID = 'test-client-id';
  delete process.env.USE_TEST_MODE;
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...SAVED_ENV };
  fs.chmodSync(home, 0o700);
  fs.rmSync(home, { recursive: true, force: true });
});

const mode = (file) => fs.statSync(file).mode & 0o777;

function writeLoose(file, content = '{"access_token":"old"}') {
  fs.writeFileSync(file, content);
  fs.chmodSync(file, LOOSE);
}

function newStorage() {
  const TokenStorage = require('../../auth/token-storage');
  return new TokenStorage({ clientId: 'id', tokenStorePath: tokenPath });
}

describe('every writer tightens an existing loose file', () => {
  posixTest('TokenStorage', async () => {
    writeLoose(tokenPath);
    const storage = newStorage();
    storage.tokens = { access_token: 'new' };
    await storage._saveTokensToFile();
    expect(mode(tokenPath)).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))).toEqual({
      access_token: 'new',
    });
  });

  posixTest('token-manager', () => {
    writeLoose(tokenPath);
    const manager = require('../../auth/token-manager');
    expect(manager.saveTokenCache({ access_token: 'new' })).toBe(true);
    expect(mode(tokenPath)).toBe(0o600);
  });

  posixTest('the pending device code', async () => {
    const pending = path.join(home, '.outlook-assistant-pending-auth.json');
    writeLoose(pending, '{}');
    jest.doMock('../../auth/device-code', () => ({
      ...jest.requireActual('../../auth/device-code'),
      initiateDeviceCodeFlow: jest.fn().mockResolvedValue({
        userCode: 'CODE',
        deviceCode: 'device-code',
        verificationUri: 'https://microsoft.com/devicelogin',
        expiresIn: 900,
        interval: 5,
      }),
    }));
    await require('../../auth/tools').handleDeviceCodeAuth();
    jest.dontMock('../../auth/device-code');
    expect(JSON.parse(fs.readFileSync(pending, 'utf8')).deviceCode).toBe(
      'device-code'
    );
    expect(mode(pending)).toBe(0o600);
  });

  posixTest('the saved client ID', () => {
    const config = path.join(home, '.outlook-assistant-config.json');
    writeLoose(config, '{}');
    require('../../auth/client-config').saveClientId(
      '11111111-2222-3333-4444-555555555555'
    );
    expect(mode(config)).toBe(0o600);
  });
});

posixTest('the legacy token file is tightened as it is renamed', () => {
  const legacy = path.join(home, '.outlook-mcp-tokens.json');
  writeLoose(legacy);
  newStorage();
  expect(fs.existsSync(legacy)).toBe(false);
  expect(mode(tokenPath)).toBe(0o600);
});

describe('writePrivateFile', () => {
  const write = (...args) =>
    require('../../utils/private-file').writePrivateFile(...args);
  const read = (file) => fs.readFileSync(file, 'utf8');

  posixTest('sets 0600 whatever the umask', () => {
    const umask = process.umask(0o277);
    try {
      write(tokenPath, 'x');
    } finally {
      process.umask(umask);
    }
    expect(mode(tokenPath)).toBe(0o600);
  });

  posixTest('never holds the new content in a file others can read', () => {
    writeLoose(tokenPath, 'old');
    const modes = [];
    const realWrite = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((target, ...rest) => {
      const stat =
        typeof target === 'number' ? fs.fstatSync(target) : fs.statSync(target);
      modes.push(stat.mode & 0o777);
      return realWrite(target, ...rest);
    });
    write(tokenPath, 'new');
    expect(modes).toEqual([0o600]);
    expect(read(tokenPath)).toBe('new');
  });

  test('leaves no temporary file behind, and keeps the old file on failure', () => {
    write(tokenPath, 'old');
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('disk trouble'), { code: 'EIO' });
    });
    expect(() => write(tokenPath, 'new')).toThrow('disk trouble');
    expect(read(tokenPath)).toBe('old');
    expect(fs.readdirSync(home)).toEqual([path.basename(tokenPath)]);
  });

  posixTest('writes in place when the file cannot be replaced', () => {
    // A bind-mounted file (Docker) answers EBUSY to a rename over it.
    writeLoose(tokenPath, 'a longer old value');
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    write(tokenPath, 'new');
    expect(read(tokenPath)).toBe('new');
    expect(mode(tokenPath)).toBe(0o600);
    expect(fs.readdirSync(home)).toEqual([path.basename(tokenPath)]);
  });

  posixTest('keeps a symlinked file a symlink and tightens its target', () => {
    const target = path.join(home, 'elsewhere.json');
    writeLoose(target, 'old');
    fs.symlinkSync(target, tokenPath);
    write(tokenPath, 'new');
    expect(fs.lstatSync(tokenPath).isSymbolicLink()).toBe(true);
    expect(read(target)).toBe('new');
    expect(mode(target)).toBe(0o600);
  });
});
