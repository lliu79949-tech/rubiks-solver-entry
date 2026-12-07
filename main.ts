// Rubik's Cube solver: Kociemba two-phase search written from scratch.
//
// The cubie model is derived at startup from a small geometric description of
// the cube (sticker positions and normals), so no move tables are copied in:
// face turns are rotations of one layer, and the cubie permutations and
// orientation deltas are read off the rotated stickers. On top of that sit
// the usual phase-1 coordinates (corner twist, edge flip, UD-slice position)
// and phase-2 coordinates (corner permutation, UD-edge permutation, slice
// permutation), each with BFS pruning tables built at startup. Phase 1
// also uses a combined twist+flip pruning table, which cuts the phase-1
// enumeration enough to reach the same average length at a lower node
// budget, and the first two levels of the phase-1 DFS get fair-share
// subtree caps so one huge subtree cannot starve its siblings.
//
// Search is budgeted by node count only, never by the clock, so two runs on
// the same set produce byte-identical answers. Each cube is attacked from
// six directions (three choices of phase-1 axis, each also on the inverse
// cube) sharing one incumbent bound, which is what makes the solutions
// materially shorter than a first-solution two-phase solver.
//
// Input:  /input/<id>/cube.txt   54 facelets, faces U R F D L B, row by row.
// Output: /output/<id>/solution.txt   moves separated by spaces, HTM.
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the roots for local runs.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- geometry

const FACES = 'URFDLB';
// Face f: outward normal, and sticker position for grid row r, column c
// (row by row as the face is seen from outside, F at the bottom of U's
// picture and at the top of D's).
const FACE_DEF = [
  { n: [0, 1, 0], pos: (r, c) => [c - 1, 1, r - 1] }, // U
  { n: [1, 0, 0], pos: (r, c) => [1, 1 - r, 1 - c] }, // R
  { n: [0, 0, 1], pos: (r, c) => [c - 1, 1 - r, 1] }, // F
  { n: [0, -1, 0], pos: (r, c) => [c - 1, -1, 1 - r] }, // D
  { n: [-1, 0, 0], pos: (r, c) => [-1, 1 - r, c - 1] }, // L
  { n: [0, 0, -1], pos: (r, c) => [1 - c, 1 - r, -1] }, // B
];

const STICKERS = []; // {pos, n} per facelet index 0..53
const STICKER_AT = new Map();
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const pos = FACE_DEF[f].pos(r, c);
      const n = FACE_DEF[f].n;
      STICKER_AT.set(pos.join(',') + '|' + n.join(','), STICKERS.length);
      STICKERS.push({ pos, n });
    }
  }
}
const stickerIndex = (pos, n) => STICKER_AT.get(pos.join(',') + '|' + n.join(','));

// Rotate v by -90 degrees about unit axis a (clockwise seen from the tip of
// a): Rodrigues with cos = 0, sin = -1.
function rotCW(v, a) {
  const d = a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
  return [
    a[0] * d - (a[1] * v[2] - a[2] * v[1]),
    a[1] * d - (a[2] * v[0] - a[0] * v[2]),
    a[2] * d - (a[0] * v[1] - a[1] * v[0]),
  ];
}

// Facelet permutation of one clockwise quarter turn of face f:
// result[perm[i]] takes the sticker that was at i... stored as dest[i] = the
// index the sticker at i moves to.
function faceTurnPerm(f) {
  const a = FACE_DEF[f].n;
  const dest = new Int32Array(54);
  for (let i = 0; i < 54; i++) {
    const { pos, n } = STICKERS[i];
    if (pos[0] * a[0] + pos[1] * a[1] + pos[2] * a[2] === 1) {
      dest[i] = stickerIndex(rotCW(pos, a), rotCW(n, a));
    } else {
      dest[i] = i;
    }
  }
  return dest;
}

const SOLVED = [...FACES].map((ch) => ch.repeat(9)).join('');

export function applyFaceletMoves(facelets, moves) {
  const a = facelets.split('');
  for (const m of moves) {
    const perm = FACELET_PERM[m];
    const b = new Array(54);
    for (let i = 0; i < 54; i++) b[perm[i]] = a[i];
    for (let i = 0; i < 54; i++) a[i] = b[i];
  }
  return a.join('');
}

// Move numbering: m = face * 3 + (power - 1); power 1 = clockwise quarter,
// 2 = half, 3 = counter-clockwise quarter.
const FACELET_PERM = [];
for (let f = 0; f < 6; f++) {
  const q = faceTurnPerm(f);
  let cur = Int32Array.from({ length: 54 }, (_, i) => i);
  for (let p = 0; p < 3; p++) {
    const next = new Int32Array(54);
    for (let i = 0; i < 54; i++) next[i] = q[cur[i]];
    FACELET_PERM.push(next);
    cur = next;
  }
}
const moveFace = (m) => (m / 3) | 0;
const movePower = (m) => (m % 3) + 1;
export const moveName = (m) => FACES[moveFace(m)] + ['', '2', "'"][m % 3];

// ------------------------------------------------------------------- cubies

// Corner and edge positions with their facelets in orientation order: the
// U/D facelet first for corners (then clockwise seen from outside the
// corner), the primary facelet first for edges (U/D for UD edges, F/B for
// slice edges). Positions are named by their home faces.
const CORNER_DEF = [
  ['URF', [1, 1, 1]], ['UFL', [-1, 1, 1]], ['ULB', [-1, 1, -1]], ['UBR', [1, 1, -1]],
  ['DFR', [1, -1, 1]], ['DLF', [-1, -1, 1]], ['DBL', [-1, -1, -1]], ['DRB', [1, -1, -1]],
];
const EDGE_DEF = [
  ['UR', [1, 1, 0]], ['UF', [0, 1, 1]], ['UL', [-1, 1, 0]], ['UB', [0, 1, -1]],
  ['DR', [1, -1, 0]], ['DF', [0, -1, 1]], ['DL', [-1, -1, 0]], ['DB', [0, -1, -1]],
  ['FR', [1, 0, 1]], ['FL', [-1, 0, 1]], ['BL', [-1, 0, -1]], ['BR', [1, 0, -1]],
];
// Ordered face names per position (orientation reference first).
const CORNER_FACES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_FACES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function faceletOf(pos, face) {
  return stickerIndex(pos, FACE_DEF[FACES.indexOf(face)].n);
}
const CORNER_FACELET = CORNER_DEF.map(([, pos], i) =>
  [...CORNER_FACES[i]].map((ch) => faceletOf(pos, ch)));
const EDGE_FACELET = EDGE_DEF.map(([, pos], i) =>
  [...EDGE_FACES[i]].map((ch) => faceletOf(pos, ch)));

const cornerByColors = new Map(CORNER_FACES.map((s, i) => [[...s].sort().join(''), i]));
const edgeByColors = new Map(EDGE_FACES.map((s, i) => [[...s].sort().join(''), i]));

// Facelet string -> cubie state {cp, co, ep, eo}, or null if it names no cube.
export function cubieFromFacelets(s) {
  if (s.length !== 54) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    const cols = CORNER_FACELET[i].map((ix) => s[ix]);
    const cubie = cornerByColors.get([...cols].sort().join(''));
    if (cubie === undefined || seenC.has(cubie)) return null;
    seenC.add(cubie);
    cp[i] = cubie;
    co[i] = cols.findIndex((ch) => ch === 'U' || ch === 'D');
    if (co[i] < 0) return null;
  }
  for (let i = 0; i < 12; i++) {
    const cols = EDGE_FACELET[i].map((ix) => s[ix]);
    const cubie = edgeByColors.get([...cols].sort().join(''));
    if (cubie === undefined || seenE.has(cubie)) return null;
    seenE.add(cubie);
    ep[i] = cubie;
    // Primary colour: the cubie's U/D colour, or its F/B colour for slice
    // cubies. Oriented (0) when it sits on the position's primary facelet.
    const home = EDGE_FACES[cubie];
    const primary = [...home].find((ch) => ch === 'U' || ch === 'D') ??
      [...home].find((ch) => ch === 'F' || ch === 'B');
    eo[i] = cols[0] === primary ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

const solvedCubie = () => ({
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: new Array(12).fill(0),
});

// Cubie form of each of the 18 moves, read off the rotated solved cube.
const MOVE_CUBIE = [];
for (let m = 0; m < 18; m++) {
  MOVE_CUBIE.push(cubieFromFacelets(applyFaceletMoves(SOLVED, [m])));
}

export function applyCubieMove(state, m) {
  const M = MOVE_CUBIE[m];
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = state.cp[M.cp[i]];
    co[i] = (state.co[M.cp[i]] + M.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = state.ep[M.ep[i]];
    eo[i] = state.eo[M.ep[i]] ^ M.eo[i];
  }
  return { cp, co, ep, eo };
}

function invertCubie(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[s.cp[i]] = i; co[s.cp[i]] = (3 - s.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[s.ep[i]] = i; eo[s.ep[i]] = s.eo[i]; }
  return { cp, co, ep, eo };
}

// --------------------------------------------------------------- coordinates

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) {
    BINOM[n][k] = k === 0 || k === n ? 1 : k > n ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k];
  }
}

const twistOf = (co) => {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
};
const flipOf = (eo) => {
  let t = 0;
  for (let i = 10; i >= 0; i--) t = t * 2 + eo[i];
  return t;
};
// Rank of the set of positions holding slice edges (cubies 8..11), colex.
function sliceOf(ep) {
  let rank = 0, j = 0;
  for (let i = 0; i < 12; i++) {
    if (ep[i] >= 8) { rank += BINOM[i][j + 1]; j++; }
  }
  return rank;
}
const SLICE_GOAL = sliceOf(solvedCubie().ep); // 494

function permRank(p) {
  let rank = 0;
  for (let i = 0; i < p.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) smaller++;
    rank += smaller * FACT[p.length - 1 - i];
  }
  return rank;
}
function permUnrank(rank, n) {
  const avail = Array.from({ length: n }, (_, i) => i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const d = (rank / f) | 0;
    rank -= d * f;
    p[i] = avail.splice(d, 1)[0];
  }
  return p;
}

// Move tables for coordinates, filled by initTables().
let twistMove, flipMove, sliceMove; // [coord * 18 + move]
let cornerPermMove, udEdgePermMove, slicePermMove; // [coord * 10 + p2move]
let cornerPermMove18, cornerPermLB, cornerDist18; // [coord * 18 + move], [coord]
let twistSlicePrune, flipSlicePrune; // [coord * 495 + slice]
let twistFlipPrune = null; // [twist * 2048 + flip]
let cornerSlicePrune, edgeSlicePrune; // [perm * 24 + slicePerm]

// Phase-2 moves: U and D in any power, the rest half turns only.
const P2_MOVES = [];
for (let f = 0; f < 6; f++) {
  for (let p = 1; p <= 3; p++) {
    if (f === 0 || f === 3 || p === 2) P2_MOVES.push(f * 3 + (p - 1));
  }
}

function bfsPrune(sizeA, sizeB, moveA, moveB, nMoves, goalA, goalB) {
  const dist = new Uint8Array(sizeA * sizeB).fill(255);
  const queue = new Int32Array(sizeA * sizeB);
  let head = 0, tail = 0;
  const start = goalA * sizeB + goalB;
  dist[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0;
    const b = cur - a * sizeB;
    const d = dist[cur] + 1;
    const aBase = a * nMoves, bBase = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nxt = moveA[aBase + m] * sizeB + moveB[bBase + m];
      if (dist[nxt] === 255) {
        dist[nxt] = d;
        queue[tail++] = nxt;
      }
    }
  }
  return dist;
}

function unrank8(rank, out) {
  let avail = 0xff;
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const d = (rank / f) | 0;
    rank -= d * f;
    let k = d, v = 0;
    for (;;) { if (avail & (1 << v)) { if (k === 0) break; k--; } v++; }
    out[i] = v;
    avail &= ~(1 << v);
  }
}
function rank8(p) {
  let rank = 0;
  for (let i = 0; i < 7; i++) {
    let smaller = 0;
    const v = p[i];
    for (let j = i + 1; j < 8; j++) if (p[j] < v) smaller++;
    rank += smaller * FACT[7 - i];
  }
  return rank;
}

let tablesReady = false;
export function initTables() {
  if (tablesReady) return;
  tablesReady = true;

  twistMove = new Int32Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = new Array(8);
    let x = t, sum = 0;
    for (let i = 0; i < 7; i++) { co[i] = x % 3; sum += co[i]; x = (x / 3) | 0; }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      const M = MOVE_CUBIE[m];
      const nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = (co[M.cp[i]] + M.co[i]) % 3;
      twistMove[t * 18 + m] = twistOf(nc);
    }
  }

  flipMove = new Int32Array(2048 * 18);
  for (let t = 0; t < 2048; t++) {
    const eo = new Array(12);
    let parity = 0;
    for (let i = 0; i < 11; i++) { eo[i] = (t >> i) & 1; parity ^= eo[i]; }
    eo[11] = parity;
    for (let m = 0; m < 18; m++) {
      const M = MOVE_CUBIE[m];
      const ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = eo[M.ep[i]] ^ M.eo[i];
      flipMove[t * 18 + m] = flipOf(ne);
    }
  }

  sliceMove = new Int32Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    // Unrank the position set, then a representative edge arrangement.
    const positions = [];
    let rest = s;
    for (let j = 4; j >= 1; j--) {
      let p = j - 1;
      while (BINOM[p + 1][j] <= rest) p++;
      positions[j - 1] = p;
      rest -= BINOM[p][j];
    }
    const ep = new Array(12);
    let ud = 0, sl = 8;
    for (let i = 0; i < 12; i++) ep[i] = positions.includes(i) ? sl++ : ud++;
    for (let m = 0; m < 18; m++) {
      const M = MOVE_CUBIE[m];
      const ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = ep[M.ep[i]];
      sliceMove[s * 18 + m] = sliceOf(ne);
    }
  }

  cornerPermMove = new Int32Array(40320 * 10);
  udEdgePermMove = new Int32Array(40320 * 10);
  slicePermMove = new Int32Array(24 * 10);
  cornerPermMove18 = new Int32Array(40320 * 18);
  {
    const cp = new Int32Array(8), ep = new Int32Array(12);
    const nc = new Int32Array(8), ne = new Int32Array(8);
    for (let r = 0; r < 40320; r++) {
      unrank8(r, cp);
      for (let i = 0; i < 8; i++) ep[i] = cp[i];
      ep[8] = 8; ep[9] = 9; ep[10] = 10; ep[11] = 11;
      for (let k = 0; k < 10; k++) {
        const M = MOVE_CUBIE[P2_MOVES[k]];
        for (let i = 0; i < 8; i++) { nc[i] = cp[M.cp[i]]; ne[i] = ep[M.ep[i]]; }
        cornerPermMove[r * 10 + k] = rank8(nc);
        udEdgePermMove[r * 10 + k] = rank8(ne);
      }
      for (let m = 0; m < 18; m++) {
        const M = MOVE_CUBIE[m];
        for (let i = 0; i < 8; i++) nc[i] = cp[M.cp[i]];
        cornerPermMove18[r * 18 + m] = rank8(nc);
      }
    }
  }
  for (let r = 0; r < 24; r++) {
    const sp = permUnrank(r, 4);
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, ...sp.map((v) => v + 8)];
    for (let k = 0; k < 10; k++) {
      const M = MOVE_CUBIE[P2_MOVES[k]];
      const ne = ep.map((_, i) => ep[M.ep[i]]);
      slicePermMove[r * 10 + k] = permRank(ne.slice(8).map((v) => v - 8));
    }
  }

  // Exact corner-permutation distance under all 18 moves: a lower bound on
  // the moves still needed from any phase-1 node, whatever the phase split.
  cornerDist18 = new Uint8Array(40320).fill(255);
  {
    const queue = new Int32Array(40320);
    let head = 0, tail = 0;
    cornerDist18[0] = 0; queue[tail++] = 0;
    while (head < tail) {
      const cur = queue[head++];
      const d = cornerDist18[cur] + 1;
      for (let m = 0; m < 18; m++) {
        const nxt = cornerPermMove18[cur * 18 + m];
        if (cornerDist18[nxt] === 255) { cornerDist18[nxt] = d; queue[tail++] = nxt; }
      }
    }
  }

  twistSlicePrune = bfsPrune(2187, 495, twistMove, sliceMove, 18, 0, SLICE_GOAL);
  flipSlicePrune = bfsPrune(2048, 495, flipMove, sliceMove, 18, 0, SLICE_GOAL);
  twistFlipPrune = bfsPrune(2187, 2048, twistMove, flipMove, 18, 0, 0);
  cornerSlicePrune = bfsPrune(40320, 24, cornerPermMove, slicePermMove, 10, 0, 0);
  cornerPermLB = new Uint8Array(40320);
  for (let c = 0; c < 40320; c++) {
    let mn = 255;
    for (let s = 0; s < 24; s++) mn = Math.min(mn, cornerSlicePrune[c * 24 + s]);
    cornerPermLB[c] = mn;
  }
  edgeSlicePrune = bfsPrune(40320, 24, udEdgePermMove, slicePermMove, 10, 0, 0);
}

// -------------------------------------------------------------------- search

// Axis of a face: UD = 0, RL = 1, FB = 2. Within an axis, the first-named
// face (U, R, F) is canonical-first to kill commuting duplicates.
const AXIS = [0, 1, 2, 0, 1, 2];
const AXIS_FIRST = [true, true, true, false, false, false];

const ALLOWED_MOVES = [];
for (let prev = -1; prev < 6; prev++) {
  const list = [];
  for (let m = 0; m < 18; m++) if (moveAllowed(moveFace(m), prev)) list.push(m);
  ALLOWED_MOVES.push(list);
}
const ALLOWED_P2 = [];
for (let prev = -1; prev < 6; prev++) {
  const list = [];
  for (let k = 0; k < 10; k++) if (moveAllowed(moveFace(P2_MOVES[k]), prev)) list.push(k);
  ALLOWED_P2.push(list);
}

function moveAllowed(face, prevFace) {
  if (prevFace < 0) return true;
  if (face === prevFace) return false;
  if (AXIS[face] === AXIS[prevFace] && AXIS_FIRST[face]) return false;
  return true;
}

class Budget {
  constructor(limit) { this.limit = limit; this.used = 0; this.aborted = false; }
}


// Rank of the permutation arr[off .. off+n) with `base` subtracted from each.
function permRankRange(arr, off, n, base) {
  let rank = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    const v = arr[off + i];
    for (let j = i + 1; j < n; j++) if (arr[off + j] < v) smaller++;
    rank += smaller * FACT[n - 1 - i];
  }
  return rank;
}

// Phase 2: exact IDA* from a phase-1-solved cubie, seeking a solution of
// length <= bound (shortest first). Returns move array or null. Results are
// memoised by coordinate triple across the whole run: many phase-1 goals
// share phase-2 coordinates, and a proven lower bound is as useful as a
// solution. The memo is a pure function of the coordinates, so it does not
// affect determinism.
const phase2Memo = new Map();
function searchPhase2(state, bound, budget, cKnown = -1) {
  const c0 = cKnown >= 0 ? cKnown : permRankRange(state.cp, 0, 8, 0);
  const e0 = permRankRange(state.ep, 0, 8, 0);
  const s0 = permRankRange(state.ep, 8, 4, 8);
  const key = (c0 * 40320 + e0) * 24 + s0;
  const memo = phase2Memo.get(key);
  if (memo) {
    if (memo.moves && memo.moves.length <= bound) return memo.moves;
    if (memo.lb > bound) return null;
  }
  const h0 = Math.max(cornerSlicePrune[c0 * 24 + s0], edgeSlicePrune[e0 * 24 + s0]);
  if (h0 > bound) {
    if (phase2Memo.size > 400000) phase2Memo.clear();
    phase2Memo.set(key, { moves: memo?.moves ?? null, lb: h0 });
    return null;
  }
  const path = [];
  let found = null;
  const cMove = cornerPermMove, eMove = udEdgePermMove, sMove = slicePermMove;
  const cPrune = cornerSlicePrune, ePrune = edgeSlicePrune;
  // Candidate buffers per depth, reused to keep the inner loop allocation-free.
  const bufK = new Int32Array(20 * 10), bufC = new Int32Array(20 * 10);
  const bufE = new Int32Array(20 * 10), bufS = new Int32Array(20 * 10);
  const bufH = new Int32Array(20 * 10);

  function dfs(c, e, s, depth, limit, prevFace) {
    if (found) return true;
    if (++budget.used > budget.limit) { budget.aborted = true; return true; }
    const h = Math.max(cPrune[c * 24 + s], ePrune[e * 24 + s]);
    if (depth + h > limit) return false;
    if (h === 0) { found = path.slice(); return true; }
    if (depth === limit) return false;
    const base = depth * 10;
    let cnt = 0;
    for (const k of ALLOWED_P2[prevFace + 1]) {
      const nc = cMove[c * 10 + k];
      const ne = eMove[e * 10 + k];
      const ns = sMove[s * 10 + k];
      const nh = Math.max(cPrune[nc * 24 + ns], ePrune[ne * 24 + ns]);
      if (depth + 1 + nh > limit) continue;
      // insertion sort by nh
      let j = cnt++;
      while (j > 0 && bufH[base + j - 1] > nh) {
        bufH[base + j] = bufH[base + j - 1]; bufK[base + j] = bufK[base + j - 1];
        bufC[base + j] = bufC[base + j - 1]; bufE[base + j] = bufE[base + j - 1];
        bufS[base + j] = bufS[base + j - 1]; j--;
      }
      bufH[base + j] = nh; bufK[base + j] = k;
      bufC[base + j] = nc; bufE[base + j] = ne; bufS[base + j] = ns;
    }
    for (let j = 0; j < cnt; j++) {
      const k = bufK[base + j];
      path.push(P2_MOVES[k]);
      if (dfs(bufC[base + j], bufE[base + j], bufS[base + j], depth + 1, limit,
        moveFace(P2_MOVES[k]))) return true;
      path.pop();
      if (budget.aborted) return true;
    }
    return false;
  }

  for (let limit = h0; limit <= bound; limit++) {
    if (dfs(c0, e0, s0, 0, limit, -1) && found) {
      if (phase2Memo.size > 400000) phase2Memo.clear();
      phase2Memo.set(key, { moves: found, lb: found.length });
      return found;
    }
    if (budget.aborted) return null;
  }
  if (phase2Memo.size > 400000) phase2Memo.clear();
  phase2Memo.set(key, { moves: memo?.moves ?? null, lb: bound + 1 });
  return null;
}

// Merge adjacent same-face moves (and drop cancellations) in a move list.
function simplify(moves) {
  const out = [];
  for (const m of moves) {
    const face = moveFace(m);
    let power = movePower(m);
    while (out.length && moveFace(out[out.length - 1]) === face) {
      power = (power + movePower(out.pop())) % 4;
      if (power === 0) break;
    }
    if (power !== 0) out.push(face * 3 + (power - 1));
  }
  return out;
}

// Cubie state after applying `path` to `state`, in scratch buffers (the
// caller must consume it before the next call).
const scratchCp = new Int32Array(8), scratchEp = new Int32Array(12);
const scratchCo = new Int32Array(8), scratchEo = new Int32Array(12);
const tmpCp = new Int32Array(8), tmpEp = new Int32Array(12);
const tmpCo = new Int32Array(8), tmpEo = new Int32Array(12);
const scratchState = { cp: scratchCp, co: scratchCo, ep: scratchEp, eo: scratchEo };
function cubieAfter(state, path) {
  scratchCp.set(state.cp); scratchCo.set(state.co);
  scratchEp.set(state.ep); scratchEo.set(state.eo);
  const tcp = tmpCp, tco = tmpCo, tep = tmpEp, teo = tmpEo;
  for (const m of path) {
    const M = MOVE_CUBIE[m];
    for (let i = 0; i < 8; i++) {
      tcp[i] = scratchCp[M.cp[i]];
      tco[i] = (scratchCo[M.cp[i]] + M.co[i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      tep[i] = scratchEp[M.ep[i]];
      teo[i] = scratchEo[M.ep[i]] ^ M.eo[i];
    }
    scratchCp.set(tcp); scratchCo.set(tco);
    scratchEp.set(tep); scratchEo.set(teo);
  }
  return scratchState;
}

const epScratch = new Int32Array(12), epTmp = new Int32Array(12);
const epState = { cp: scratchCp, co: scratchCo, ep: epScratch, eo: scratchEo };
function epAfter(state, path) {
  epScratch.set(state.ep);
  for (const m of path) {
    const Mep = MOVE_CUBIE[m].ep;
    for (let i = 0; i < 12; i++) epTmp[i] = epScratch[Mep[i]];
    epScratch.set(epTmp);
  }
  return epState;
}

// One direction of attack: enumerate phase-1 solutions by increasing length
// (the order that reaches good totals soonest), solve phase 2 exactly for
// each goal, keep anything shorter than `best`. Returns
// {moves, length, exhausted}; moves is null when nothing beat `best`.
// exhausted means the direction proved no shorter solution exists.
function searchDirection(state, best, budget, startD1 = -1) {
  const twist0 = twistOf(state.co);
  const flip0 = flipOf(state.eo);
  const slice0 = sliceOf(state.ep);
  const h1 = Math.max(twistSlicePrune[twist0 * 495 + slice0],
    flipSlicePrune[flip0 * 495 + slice0]);
  let incumbent = null;
  const path = [];
  const tMove = twistMove, fMove = flipMove, sMove = sliceMove, cMove18 = cornerPermMove18;
  const tsPrune = twistSlicePrune, fsPrune = flipSlicePrune, cDist = cornerDist18;
  const tfPrune = twistFlipPrune;
  const bufM = new Int32Array(13 * 18), bufT = new Int32Array(13 * 18);
  const bufF = new Int32Array(13 * 18), bufS = new Int32Array(13 * 18);
  const bufC = new Int32Array(13 * 18), bufH = new Int32Array(13 * 18);
  let curBudget = budget;
  let capped = false;

  const allowed = ALLOWED_MOVES;

  function atGoal(d1, cperm) {
    const bound = best - 1 - d1;
    if (bound < 0) return;
    if (cornerPermLB[cperm] > bound) return;
    const p2 = searchPhase2(epAfter(state, path), bound, curBudget, cperm);
    if (p2) {
      const full = simplify([...path, ...p2]);
      if (full.length < best) {
        best = full.length;
        incumbent = full;
      }
    }
  }

  function dfs(twist, flip, slice, cperm, depth, d1, prevFace, h) {
    if (++curBudget.used > curBudget.limit) { curBudget.aborted = true; return; }
    if (depth + h > d1) return;
    if (depth + cDist[cperm] >= best) return;
    if (depth === d1) {
      if (h === 0) atGoal(d1, cperm);
      return;
    }
    const base = depth * 18;
    let cnt = 0;
    const list = allowed[prevFace + 1];
    for (let li = 0; li < list.length; li++) {
      const m = list[li];
      const nt = tMove[twist * 18 + m];
      const nf = fMove[flip * 18 + m];
      const ns = sMove[slice * 18 + m];
      let nh = Math.max(tsPrune[nt * 495 + ns],
        fsPrune[nf * 495 + ns]);
      { const t = tfPrune[nt * 2048 + nf]; if (t > nh) nh = t; }
      if (depth + 1 + nh > d1) continue;
      const nc = cMove18[cperm * 18 + m];
      if (depth + 1 + cDist[nc] >= best) continue;
      bufM[base + cnt] = m; bufT[base + cnt] = nt; bufF[base + cnt] = nf;
      bufS[base + cnt] = ns; bufC[base + cnt] = nc; bufH[base + cnt] = nh;
      cnt++;
    }
    for (let j = 0; j < cnt; j++) {
      const m = bufM[base + j];
      path.push(m);
      if (depth < 2 && cnt - j > 1) {
        // Fair share of the remaining budget for this subtree, so a huge
        // first subtree cannot starve its siblings.
        const remaining = curBudget.limit - curBudget.used;
        const cap = Math.floor(remaining / (cnt - j));
        const parent = curBudget;
        const sub = new Budget(cap);
        curBudget = sub;
        dfs(bufT[base + j], bufF[base + j], bufS[base + j], bufC[base + j],
          depth + 1, d1, moveFace(m), bufH[base + j]);
        curBudget = parent;
        parent.used += sub.used;
        if (sub.aborted) {
          if (parent.used >= parent.limit) { parent.aborted = true; path.pop(); return; }
          capped = true;
        }
      } else {
        dfs(bufT[base + j], bufF[base + j], bufS[base + j], bufC[base + j],
          depth + 1, d1, moveFace(m), bufH[base + j]);
      }
      path.pop();
      if (curBudget.aborted) return;
    }
  }

  let completedD1 = startD1;
  for (let d1 = Math.max(h1, startD1 + 1); d1 <= 12 && d1 < best; d1++) {
    capped = false;
    dfs(twist0, flip0, slice0, permRank(state.cp), 0, d1, -1, h1);
    if (budget.aborted) break;
    if (!capped) completedD1 = d1;
    else if (d1 === 12) completedD1 = 11; // resume redoes the capped depth
  }
  return {
    moves: incumbent,
    length: best,
    exhausted: !budget.aborted && !capped,
    completedD1,
  };
}


// Quick first solution (at most 22 moves): phase-1 IDA* by increasing depth,
// first goal whose exact phase 2 fits. Seeds the incumbent so the improving
// search always starts from a real bound, and the entry always has an
// answer even if every direction budget is spent.
function quickFirst(state, budget) {
  const twist0 = twistOf(state.co);
  const flip0 = flipOf(state.eo);
  const slice0 = sliceOf(state.ep);
  const h1 = Math.max(twistSlicePrune[twist0 * 495 + slice0],
    flipSlicePrune[flip0 * 495 + slice0]);
  const path = [];
  let answer = null;
  const bufM = new Int32Array(13 * 18), bufT = new Int32Array(13 * 18);
  const bufF = new Int32Array(13 * 18), bufS = new Int32Array(13 * 18);
  const bufH = new Int32Array(13 * 18);

  function dfs(twist, flip, slice, depth, d1, prevFace) {
    if (answer) return;
    if (++budget.used > budget.limit) { budget.aborted = true; return; }
    const h = Math.max(twistSlicePrune[twist * 495 + slice],
      flipSlicePrune[flip * 495 + slice]);
    if (depth + h > d1) return;
    if (depth === d1) {
      if (h === 0) {
        const p2 = searchPhase2(cubieAfter(state, path), 22 - d1, budget);
        if (p2) answer = simplify([...path, ...p2]);
      }
      return;
    }
    const base = depth * 18;
    let cnt = 0;
    for (const m of ALLOWED_MOVES[prevFace + 1]) {
      const nt = twistMove[twist * 18 + m];
      const nf = flipMove[flip * 18 + m];
      const ns = sliceMove[slice * 18 + m];
      const nh = Math.max(twistSlicePrune[nt * 495 + ns],
        flipSlicePrune[nf * 495 + ns]);
      if (depth + 1 + nh > d1) continue;
      let j = cnt++;
      while (j > 0 && bufH[base + j - 1] > nh) {
        bufH[base + j] = bufH[base + j - 1]; bufM[base + j] = bufM[base + j - 1];
        bufT[base + j] = bufT[base + j - 1]; bufF[base + j] = bufF[base + j - 1];
        bufS[base + j] = bufS[base + j - 1]; j--;
      }
      bufH[base + j] = nh; bufM[base + j] = m;
      bufT[base + j] = nt; bufF[base + j] = nf; bufS[base + j] = ns;
    }
    for (let j = 0; j < cnt; j++) {
      const m = bufM[base + j];
      path.push(m);
      dfs(bufT[base + j], bufF[base + j], bufS[base + j], depth + 1, d1, moveFace(m));
      path.pop();
      if (answer || budget.aborted) return;
    }
  }

  for (let d1 = h1; d1 <= 12 && !answer; d1++) {
    dfs(twist0, flip0, slice0, 0, d1, -1);
    if (budget.aborted) break;
  }
  return answer;
}

// Whole-cube rotations that move a different axis into the UD role, as
// facelet permutations plus the face relabelling they induce. Rotating the
// cube and renaming colours so centres are standard again turns a solution
// of the rotated cube into one of the original by mapping each move's face
// through the inverse rotation.
function rotationVariant(axes) {
  // Rotate the whole cube by -90 degrees about each named axis in turn.
  const R = (v) => axes.reduce(
    (w, axis) => rotCW(w, axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : [0, 0, 1]), v);
  const dest = new Int32Array(54);
  for (let i = 0; i < 54; i++) {
    const { pos, n } = STICKERS[i];
    dest[i] = stickerIndex(R(pos), R(n));
  }
  // Colour relabel: a sticker of colour face g (normal n_g) ends up facing
  // R(n_g); rename it to that face so centres read standard.
  const relabel = {};
  for (let g = 0; g < 6; g++) {
    const rn = R(FACE_DEF[g].n);
    const f2 = FACE_DEF.findIndex((d) => d.n.join() === rn.join());
    relabel[FACES[g]] = FACES[f2];
  }
  // A move on face f of the rotated cube is a move on face g of the
  // original where relabel[g] = f.
  const faceBack = new Array(6);
  for (let g = 0; g < 6; g++) faceBack[FACES.indexOf(relabel[FACES[g]])] = g;
  return { dest, relabel, faceBack };
}

function rotateFacelets(facelets, variant) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[variant.dest[i]] = variant.relabel[facelets[i]];
  return out.join('');
}

// Node budget per cube across all six directions. The twist+flip prune
// table makes each node more expensive (~1.4x) but far more effective
// (the same average length at roughly 40% of the nodes), so the budget
// is lowered from 7.5M to 5.5M to keep the wall time close to the
// earlier calibration (~30 s for ten cubes plus table building, well
// inside the 60 s wall on a single CPU).
export const NODE_BUDGET_PER_CUBE = 5500000;

export function solveFacelets(facelets, totalBudget = NODE_BUDGET_PER_CUBE) {
  return solveCube(facelets, totalBudget, null).moves;
}

// Solve one cube with a node budget, optionally improving an incumbent
// solution from an earlier pass. Returns {moves, spent}.
export function solveCube(facelets, totalBudget, state) {
  const incumbent = state ? state.moves : null;
  initTables();
  const base = cubieFromFacelets(facelets);
  if (!base) throw new Error('facelets name no cube');
  if (facelets === SOLVED) return { moves: [], spent: 0, state: { moves: [], exhausted: new Array(6).fill(true), quickLen: [0,0,0,0,0,0], dirDone: [12,12,12,12,12,12] } };

  // Directions: three choices of phase-1 axis, each also on the inverse
  // cube.
  const variants = [];
  for (const axes of [[], ['z'], ['x']]) {
    if (axes.length === 0) {
      variants.push({ state: base, mapBack: (moves) => moves });
      variants.push({ state: invertCubie(base), mapBack: invertMoves });
    } else {
      const v = rotationVariant(axes);
      const rotated = cubieFromFacelets(rotateFacelets(facelets, v));
      const mapRot = (moves) => moves.map((m) => v.faceBack[moveFace(m)] * 3 + (m % 3));
      variants.push({ state: rotated, mapBack: mapRot });
      variants.push({
        state: invertCubie(rotated),
        mapBack: (moves) => mapRot(invertMoves(moves)),
      });
    }
  }

  // Seed the incumbent with a quick first solution from each direction
  // (cheap), then spend the node budget improving it. Directions are
  // ordered by their quick length, most promising first, and get
  // decreasing shares of the remaining budget; unused share from a
  // direction that exhausts its search carries to the next. Across
  // rounds a direction resumes at the first phase-1 depth it has not
  // fully enumerated, and an exhausted direction is never revisited:
  // its completed depths were checked against a bound at least as loose
  // as any later one.
  let best = incumbent ? incumbent.length : 23;
  let bestMoves = incumbent;
  let spent = 0;
  const quickLen = state && state.quickLen ? state.quickLen : variants.map((v) => {
    if (incumbent) return 99; // directions were quick-seeded in pass one
    const budget = new Budget(4000000);
    const quick = quickFirst(v.state, budget);
    spent += budget.used;
    if (!quick) return 99;
    const moves = simplify(v.mapBack(quick));
    if (moves.length < best) { best = moves.length; bestMoves = moves; }
    return moves.length;
  });
  const exhausted = state && state.exhausted ? state.exhausted : new Array(6).fill(false);
  const dirDone = state && state.dirDone ? state.dirDone : new Array(6).fill(-1);
  const order = variants.map((_, i) => i)
    .filter((i) => !exhausted[i])
    .sort((a, b) => (incumbent ? a - b : quickLen[a] - quickLen[b] || a - b));
  const SHARES = [0.30, 0.22, 0.17, 0.13, 0.10, 0.08];
  for (let r = 0; r < order.length; r++) {
    if (best <= 14 || spent >= totalBudget) break;
    const i = order[r];
    const allowance = Math.floor((totalBudget - spent) *
      (SHARES[r] / SHARES.slice(r, order.length).reduce((a, b) => a + b, 0)));
    const budget = new Budget(allowance);
    const hit = searchDirection(variants[i].state, best, budget, dirDone[i]);
    spent += budget.used;
    if (hit.exhausted) exhausted[i] = true;
    dirDone[i] = hit.completedD1;
    if (hit.moves) {
      const moves = simplify(variants[i].mapBack(hit.moves));
      if (moves.length < best) {
        best = moves.length;
        bestMoves = moves;
      }
    }
  }
  if (!bestMoves) throw new Error('no solution found within budget');
  return { moves: bestMoves, spent, state: { moves: bestMoves, exhausted, quickLen, dirDone } };
}

function invertMoves(moves) {
  return moves.slice().reverse()
    .map((m) => moveFace(m) * 3 + (3 - movePower(m)));
}

// ---------------------------------------------------------------------- main

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  initTables();
  const ids = readdirSync(I).sort();
  const cubes = ids.map((id) => readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
  // Rounds over one node pool: a moderate first round for every cube, then
  // a second round weighted toward the cubes whose solutions are longest
  // (the hard ones), resuming each direction where it left off.
  const pool = NODE_BUDGET_PER_CUBE * ids.length;
  const ROUND_FRACS = [0.15, 0.85];
  const results = new Array(ids.length).fill(null);
  const states = new Array(ids.length).fill(null);
  let spent = 0;
  for (let round = 0; round < ROUND_FRACS.length; round++) {
    const roundPool = Math.floor(pool * ROUND_FRACS[round]) +
      (round === ROUND_FRACS.length - 1 ? pool - spent - Math.floor(pool * ROUND_FRACS[round]) : 0);
    let weights;
    if (round === 0) {
      weights = ids.map(() => 1);
    } else {
      weights = results.map((m) => (m.length > 14 ? (m.length - 13) ** 2 : 0));
    }
    const weightSum = weights.reduce((a, b) => a + b, 0);
    if (weightSum === 0) break;
    for (let i = 0; i < ids.length; i++) {
      if (weights[i] === 0) continue;
      const allowance = Math.floor(roundPool * weights[i] / weightSum);
      if (allowance <= 0) continue;
      const r = solveCube(cubes[i], allowance, states[i]);
      results[i] = r.moves;
      states[i] = r.state;
      spent += r.spent;
    }
    if (spent >= pool) break;
  }
  for (let i = 0; i < ids.length; i++) {
    mkdirSync(join(O, ids[i]), { recursive: true });
    writeFileSync(join(O, ids[i], 'solution.txt'),
      results[i].map(moveName).join(' ') + '\n');
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}
