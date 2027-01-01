/** Compare the working hours sent to Graph with what it kept (#606). */
const { inlineText } = require('../utils/response-formatter');

// Graph accepts seconds but stores whole minutes.
function hourMinute(time) {
  const match = /^((?:[01]?\d|2[0-3]):[0-5]\d)(?::|$)/.exec(time);
  return match?.[1].padStart(5, '0');
}

function sameDays(asked, stored) {
  const days = new Set(stored.map((day) => day.toLowerCase()));
  return (
    days.size === new Set(asked).size && asked.every((day) => days.has(day))
  );
}

function ianaName(timeZone) {
  try {
    return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions()
      .timeZone;
  } catch {
    return null;
  }
}

function sameZone(asked, stored) {
  if (asked.toLowerCase() === stored.toLowerCase()) return true;
  const requestedZone = ianaName(asked);
  const storedZone = ianaName(stored);
  if (requestedZone && storedZone) return requestedZone === storedZone;
  // Graph keeps UTC under its own name, including in Windows (#606).
  if (requestedZone === 'UTC' || storedZone === 'UTC') return false;
  // Two Windows names for different zones
  if (!requestedZone && !storedZone) return false;

  // Intl has no Windows names. The measured pair matches (#581), but
  // a Windows name can cover several cities, so don't infer a mismatch.
  const windows = requestedZone ? stored : asked;
  if (
    windows.toLowerCase() === 'aus eastern standard time' &&
    (requestedZone || storedZone) === 'Australia/Melbourne'
  ) {
    return true;
  }
  return null;
}

/** Missing values still leave the whole change unconfirmed (#535). */
function compareHours(sent, updated) {
  const applied = [];
  const notApplied = [];
  const notes = [];
  for (const field of Object.keys(sent)) {
    let asked = sent[field];
    let stored = updated?.[field];
    let same;
    if (field === 'timeZone') {
      asked = asked.name;
      stored = stored?.name;
      if (!stored?.trim()) return null;
      same = sameZone(asked, stored);
    } else if (field === 'daysOfWeek') {
      if (!Array.isArray(stored)) return null;
      same = sameDays(asked, stored);
      asked = asked.join(', ') || 'none';
      stored = stored.join(', ') || 'none';
    } else {
      asked = hourMinute(asked);
      stored = hourMinute(stored);
      if (!stored) return null;
      same = asked === stored;
    }
    if (same) {
      applied.push(field);
    } else {
      if (same === false) notApplied.push(field);
      notes.push(
        `${field}: asked for ${inlineText(asked)}, stored as ${inlineText(stored)}${same === null ? ' (Microsoft may use another name for the same zone)' : ''}`
      );
    }
  }
  return { applied, notApplied, notes };
}

module.exports = { compareHours, hourMinute };
