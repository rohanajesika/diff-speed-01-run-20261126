// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// Written by hand for make.fun's "Diff two texts faster" bounty. It returns,
// for every case's input { old, new }, exactly the patch makefun-diff 1.0.0
// returns, as one string. The rule it implements (read from the house
// baseline's header, not copied from its code):
//
//   Lines: a text is cut after every "\n", the only separator (a "\r" is part
//   of its line); a last line with no "\n" is a line too. Two lines are equal
//   only when they are the same code units, newline or its absence included.
//   The edit script: the common prefix of lines is kept, then the common
//   suffix of the lines left; between them, Myers's greedy search from the
//   first lines, which keeps on each diagonal the path reaching furthest into
//   the old text and, when a deletion and an insertion reach the same point,
//   the deletion's, never moves past either text's end, prunes no edge
//   diagonal, and follows every run of lines equal in both as far as it goes;
//   the first path to reach both ends is the script.
//   The patch: a line "makefun-diff/1 old=N new=M hunks=H deleted=D
//   inserted=I", then each hunk's line "@ os ol ns nl" and one line per line
//   it covers ("=" kept, "-" deleted, "+" inserted); each run of changes lists
//   its deletions before its insertions and shows up to 3 kept lines before
//   and after it, and two runs at most 6 kept lines apart share a hunk. A line
//   that ends its text with no newline is written with one and followed by a
//   line "%". Identical texts are the first line alone.
//
// Speed comes from doing the same search on interned line ids in flat
// Int32Array rows instead of on linked path objects: no allocation per step,
// integer compares in the snakes, and the V history kept only as numbers so
// the script is recovered by walking it back.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * One text's lines, cut after every "\n". parts[i] is line i without its
 * newline; hasNewline[i] says whether that line ended in one. The empty text
 * has no lines; "\n" has one, an empty line.
 */
function tokenize(text) {
  const parts = text.split('\n');
  let count = parts.length;
  let bare = false;
  if (parts[count - 1] === '') {
    count--;
  } else {
    bare = true;
  }
  const hasNewline = new Uint8Array(count);
  for (let i = 0; i < count - 1; i++) hasNewline[i] = 1;
  if (count > 0 && !bare) hasNewline[count - 1] = 1;
  return { parts, count, hasNewline };
}

/**
 * Line ids for two tokenized texts, from one shared table, so equal lines
 * share one id. A bare last line (no "\n") gets a negative id, so it can
 * never equal a line that ends in "\n", even with the same text, while two
 * bare lines of the same text still share an id.
 */
function intern(oldT, newT) {
  const table = new Map();
  const ids = (t) => {
    const out = new Int32Array(t.count);
    for (let i = 0; i < t.count; i++) {
      const s = t.parts[i];
      let id = table.get(s);
      if (id === undefined) {
        id = table.size;
        table.set(s, id);
      }
      out[i] = id;
    }
    return out;
  };
  const a = ids(oldT);
  const b = ids(newT);
  if (oldT.count > 0 && !oldT.hasNewline[oldT.count - 1]) a[oldT.count - 1] = -a[oldT.count - 1] - 1;
  if (newT.count > 0 && !newT.hasNewline[newT.count - 1]) b[newT.count - 1] = -b[newT.count - 1] - 1;
  return { a, b };
}

/**
 * The edit script's runs of the middle slices a and b, as [kind, count]
 * pairs in order: the greedy search's first path to both ends, with the
 * deletion preferred when a deletion and an insertion reach the same point.
 * a and b hold no common prefix or suffix (the caller trimmed those).
 *
 * V[d] is one Int32Array row per edit count d: V[d][k + d] is the furthest
 * old-lines-consumed x the search reaches on diagonal k = x - y after d
 * edits and its snake, or -1 when that diagonal is unreachable at d. The
 * script is recovered by walking the rows back from the first (d, k) that
 * reaches both ends, re-deciding each step from the row below with the same
 * rule the forward pass used.
 */
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0) return M === 0 ? [] : [[INSERT, M]];
  if (M === 0) return [[DELETE, N]];

  const rows = [];
  // d = 0: the snake from the first lines, on diagonal 0.
  let row = new Int32Array(1);
  let x = 0;
  while (x < N && x < M && a[x] === b[x]) x++;
  row[0] = x;
  rows.push(row);
  if (x >= N && x >= M) return [[KEEP, x]];

  const maxD = N + M;
  let endD = -1;
  let endK = 0;
  for (let d = 1; d <= maxD; d++) {
    const prev = rows[d - 1];
    const prevLen = prev.length; // 2d - 1
    row = new Int32Array(2 * d + 1);
    let found = false;
    for (let k = -d, idx = 0; k <= d; k += 2, idx += 2) {
      // idx is k + d, the row's index of diagonal k; the previous row holds
      // diagonal k - 1 at idx - 2 and diagonal k + 1 at idx.
      const iDel = idx - 2;
      const iIns = idx;
      let canDel = false;
      let canIns = false;
      let xDel = -1;
      let xIns = -1;
      if (iDel >= 0 && iDel < prevLen) {
        const px = prev[iDel];
        if (px >= 0 && px < N) {
          canDel = true;
          xDel = px + 1;
        }
      }
      if (iIns >= 0 && iIns < prevLen) {
        const px = prev[iIns];
        if (px >= 0 && px - (k + 1) < M) {
          canIns = true;
          xIns = px;
        }
      }
      if (!canDel && !canIns) {
        row[idx] = -1;
        continue;
      }
      // Furthest into the old text wins; the deletion wins a tie.
      x = canDel && (!canIns || xDel >= xIns) ? xDel : xIns;
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      row[idx] = x;
      if (x >= N && y >= M) {
        endD = d;
        endK = k;
        found = true;
        break;
      }
    }
    rows.push(row);
    if (found) break;
  }
  if (endD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the rows back from the first (d, k) that reached both ends.
  const rev = [];
  x = N;
  let y = M;
  for (let d = endD; d >= 1; d--) {
    const k = x - y;
    const prev = rows[d - 1];
    const prevLen = prev.length;
    const iDel = k + d - 2;
    const iIns = k + d;
    let canDel = false;
    let canIns = false;
    let xDel = -1;
    let xIns = -1;
    if (iDel >= 0 && iDel < prevLen) {
      const px = prev[iDel];
      if (px >= 0 && px < N) {
        canDel = true;
        xDel = px + 1;
      }
    }
    if (iIns >= 0 && iIns < prevLen) {
      const px = prev[iIns];
      if (px >= 0 && px - (k + 1) < M) {
        canIns = true;
        xIns = px;
      }
    }
    const del = canDel && (!canIns || xDel >= xIns);
    // The step's position after the edit, before the snake that followed it.
    const xStep = del ? xDel : xIns;
    const yStep = xStep - k;
    const keeps = x - xStep;
    if (keeps > 0) rev.push([KEEP, keeps]);
    if (del) {
      rev.push([DELETE, 1]);
      x = xStep - 1;
      y = yStep;
    } else {
      rev.push([INSERT, 1]);
      x = xStep;
      y = yStep - 1;
    }
  }
  if (x > 0) rev.push([KEEP, x]);
  rev.reverse();
  // Merge neighbours of one kind.
  const runs = [];
  for (const [kind, count] of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, text, hasNewline) {
  return hasNewline ? `${op}${text}\n` : `${op}${text}\n%\n`;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldT = tokenize(input.old);
  const newT = tokenize(input.new);
  const { a, b } = intern(oldT, newT);
  const n = oldT.count;
  const m = newT.count;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix))) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldT.parts[at], oldT.hasNewline[at] === 1));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldT.parts[c.o + i], oldT.hasNewline[c.o + i] === 1));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newT.parts[c.p + i], newT.hasNewline[c.p + i] === 1));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldT.parts[at], oldT.hasNewline[at] === 1));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
