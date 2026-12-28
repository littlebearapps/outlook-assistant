/**
 * Give a suite a temp directory of its own, removed afterwards, so calls that
 * export to the default place leave nothing in the real one. Call it at top
 * level. Setting TMPDIR in a test does nothing: `os.tmpdir()` reads the real
 * environment, not Jest's copy of it.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function useScratchTmpdir() {
  let dir;
  let spy;
  beforeAll(() => {
    dir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'oa-scratch-tmp-'))
    );
  });
  beforeEach(() => {
    spy = jest.spyOn(os, 'tmpdir').mockReturnValue(dir);
  });
  afterEach(() => {
    spy.mockRestore();
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

module.exports = { useScratchTmpdir };
