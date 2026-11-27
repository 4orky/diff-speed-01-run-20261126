// Fast drop-in for makefun-diff 1.0.0.
//
// Same rule, stated in the house baseline's header: lines are cut after every
// '\n' ('\r' stays inside its line); the common prefix is kept, then the
// common suffix of what is left; between them Myers's greedy search keeps, on
// each diagonal, the path reaching furthest into the old text, takes the
// deletion when a deletion and an insertion reach the same point, never moves
// past either text's end, prunes no edge diagonal, and follows every run of
// equal lines as far as it goes; the first path to reach both ends is the
// script. The patch is then rendered exactly as makefun-diff renders it.
//
// Speed: lines are hashed to small integers once (a shared Map), the search
// runs on Int32Arrays, and the forward pass stores one Int32Array of furthest
// x per diagonal per depth (the trace) so the script is recovered by
// backtracking instead of by carrying a linked path object per diagonal the
// way jsdiff does. No allocation happens inside the search's inner loop.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its '\n' (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

/**
 * The edit script of the middle slices A (length n) into B (length m) as
 * merged runs [{kind, count}] in order, kind in {KEEP, DELETE, INSERT}.
 * Replicates the baseline's forward search exactly, including its tie-break.
 */
function editRuns(A, B) {
  const n = A.length;
  const m = B.length;
  // Flat trace: depth d's furthest-x values live at offset d*d, index k+d,
  // length 2d+1; -1 means that diagonal has no path at that depth. One
  // buffer, grown by doubling, so the search allocates nothing per depth.
  let cap = 1 << 24;
  let trace = new Int32Array(cap);
  trace.fill(-1);
  const ensure = (need) => {
    if (need <= cap) return;
    let nc = cap;
    while (nc < need) nc *= 2;
    const nt = new Int32Array(nc);
    nt.fill(-1);
    nt.set(trace);
    trace = nt;
    cap = nc;
  };
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) { x++; y++; }
  trace[0] = x;
  let D = 0;
  let kEnd = 0;
  if (x < n || y < m) {
    outer: for (let d = 1; d <= n + m; d++) {
      const base = d * d;
      ensure(base + 2 * d + 1);
      const pbase = (d - 1) * (d - 1);
      for (let i = 0; i <= 2 * d; i += 2) {
        const k = i - d;
        // Deletion candidate: from diagonal k-1 at depth d-1 (prev index i-2),
        // one old line on. Insertion: from k+1 (prev index i), one new line on.
        const pvDel = trace[pbase + i - 2];
        const delX = pvDel >= 0 && pvDel < n ? pvDel + 1 : -1;
        const pvIns = trace[pbase + i];
        const insX = pvIns >= 0 && pvIns - (k + 1) < m ? pvIns : -1;
        if (delX < 0 && insX < 0) continue; // no candidate on this diagonal
        // Deletion wins ties, exactly as the baseline.
        let cur = delX >= insX ? delX : insX;
        let yy = cur - k;
        while (cur < n && yy < m && A[cur] === B[yy]) { cur++; yy++; }
        trace[base + i] = cur;
        if (cur >= n && yy >= m) { D = d; kEnd = k; break outer; }
      }
    }
  }

  // Backtrack from (n, m) to (0, 0), collecting segments in reverse order.
  const segs = []; // [kind, count], end first
  x = n;
  y = m;
  let k = kEnd;
  for (let d = D; d >= 1; d--) {
    const pbase = (d - 1) * (d - 1);
    const i = k + d;
    const pvDel = trace[pbase + i - 2];
    const delX = pvDel >= 0 && pvDel < n ? pvDel + 1 : -1;
    const pvIns = trace[pbase + i];
    const insX = pvIns >= 0 && pvIns - (k + 1) < m ? pvIns : -1;
    let stepX;
    let moveKind;
    let prevK;
    if (delX >= insX) { stepX = delX; moveKind = DELETE; prevK = k - 1; }
    else { stepX = insX; moveKind = INSERT; prevK = k + 1; }
    const snake = x - stepX;
    if (snake > 0) segs.push([KEEP, snake]);
    segs.push([moveKind, 1]);
    x = trace[pbase + prevK + d - 1];
    y = x - prevK;
    k = prevK;
  }
  if (x > 0) segs.push([KEEP, x]);

  // Reverse and merge consecutive runs of the same kind.
  const runs = [];
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    const last = runs.length ? runs[runs.length - 1] : null;
    if (last && last.kind === s[0]) last.count += s[1];
    else runs.push({ kind: s[0], count: s[1] });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and '%' on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Hash every distinct line to a small integer, shared by both texts.
  const ids = new Map();
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let id = ids.get(a[i]);
    if (id === undefined) { id = ids.size; ids.set(a[i], id); }
    A[i] = id;
  }
  const B = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    let id = ids.get(b[i]);
    if (id === undefined) { id = ids.size; ids.set(b[i], id); }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const mid = editRuns(A.subarray(prefix, n - suffix), B.subarray(prefix, m - suffix));
  for (const r of mid) {
    const last = runs.length ? runs[runs.length - 1] : null;
    if (last && last.kind === r.kind) last.count += r.count;
    else runs.push(r);
  }
  if (suffix > 0) {
    const last = runs.length ? runs[runs.length - 1] : null;
    if (last && last.kind === KEEP) last.count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const CONTEXT = 3;
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes.length ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length ? hunks[hunks.length - 1] : undefined;
    const prev = h ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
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
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
