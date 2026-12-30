/**
 * How the Markdown renderers read a table row and a code span, for tests of
 * text a sender controls. Checked against marked 18, remark-gfm 4 and
 * markdown-it 15 (#500), which disagree about `\\|`: marked and remark-gfm
 * read an escaped backslash and then a cell break, markdown-it an escaped `|`.
 */

/** Split one row, `|` ending a cell unless `escaped(backslashes before it)`. */
function split(row, escaped) {
  const cells = [''];
  let slashes = 0;
  for (const ch of row) {
    if (ch === '|' && !escaped(slashes)) {
      cells.push('');
    } else if (ch === '|') {
      cells[cells.length - 1] = `${cells[cells.length - 1].slice(0, -1)}|`;
    } else {
      cells[cells.length - 1] += ch;
    }
    slashes = ch === '\\' ? slashes + 1 : 0;
  }
  return cells.slice(1, -1).map((cell) => cell.trim());
}

/** The row's cells as each renderer splits them, `\|` already read as `|`. */
function rowCells(row) {
  return {
    'marked and remark-gfm': split(row, (slashes) => slashes % 2 === 1),
    'markdown-it': split(row, (slashes) => slashes > 0),
  };
}

/** What a cell without code spans shows: a backslash escapes punctuation. */
function shownText(cell) {
  return cell.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/**
 * Read the code span `text` starts with: up to the next run of exactly as
 * many backticks, nothing inside it being an escape.
 * @returns {{shown: string, rest: string}|null} null when it never closes
 */
function readCodeSpan(text) {
  const fence = /^`+/.exec(text)?.[0];
  if (!fence) return null;
  const close = [...text.slice(fence.length).matchAll(/`+/g)].find(
    (run) => run[0].length === fence.length
  );
  if (!close) return null;
  const inside = text.slice(fence.length, fence.length + close.index);
  const padded = /^ .*[^ ].* $/.test(inside);
  return {
    shown: padded ? inside.slice(1, -1) : inside,
    rest: text.slice(2 * fence.length + close.index),
  };
}

/**
 * What `read-email` shows of a body, out of its fence, with any note under it.
 * Our own words in place of a body ("No content") have no fence.
 */
function bodyOf(result) {
  const shown = result.split('\n\n---\n\n')[1];
  const [, fence] = /^(`{3,})\n/.exec(shown) || [];
  if (!fence) return shown;
  const inside = shown.slice(fence.length + 1);
  const close = inside.indexOf(`\n${fence}`);
  return inside.slice(0, close) + inside.slice(close + fence.length + 1);
}

module.exports = { rowCells, shownText, readCodeSpan, bodyOf };
