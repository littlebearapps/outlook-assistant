const os = require('os');

// Resolve per call and keep sign-in files out of shared temp folders (#549).
function getHomeDir() {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) return home;
  try {
    const systemHome = os.homedir();
    if (systemHome) return systemHome;
  } catch {
    // A service account may have no entry in the system user database.
  }
  throw new Error(
    'Cannot determine home directory. Set HOME or USERPROFILE environment variable.'
  );
}

module.exports = { getHomeDir };
