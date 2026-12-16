// Community price rows: the typical best score on a chart for players at each "SS level".
// SS level = the chart level where a player usually scores SS (980,000). Fitted from the official OVER LV.20
// rankings (Lv20+) and Arrow Eclipse averages by player level (other charts); see data/prices.json.
//   log misses  y = ln(1,000,000 - score + K)  ~  Normal(A - B * level, sigma),  A = ln(20,000 + K) + B * D
import { MAX_SCORE } from './engine.js';

export function loadPrices(json) {
  const rows = new Map();
  for (const [id, D, B, S, n, src] of json.charts) rows.set(id, { D, B, S, n, src });
  return { K: json.K, rows, modes: json.modes, boardsFetched: json.boardsFetched, aeFetched: json.arrowEclipseFetched };
}

const ncdf = z => {  // standard normal CDF (Abramowitz-Stegun 7.1.26 on erf), |error| < 1.5e-7
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const e = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + e) : 0.5 * (1 - e);
};
const ySS = P => Math.log(MAX_SCORE - 980000 + P.K);
const yOf = (P, s) => Math.log(MAX_SCORE - s + P.K);
const mu = (P, r, lv) => ySS(P) + r.B * (r.D - lv);

/** Typical (median) best score at SS level lv, rounded to 10 points. */
export function typicalScore(P, id, lv) {
  const r = P.rows.get(id); if (!r) return null;
  const s = MAX_SCORE + P.K - Math.exp(mu(P, r, lv));
  return Math.max(0, Math.min(MAX_SCORE, Math.round(s / 10) * 10));
}

/** Share of players at SS level lv (who cleared the chart) whose best score is at least `score`. */
export function shareAtLeast(P, id, lv, score) {
  const r = P.rows.get(id); if (!r) return null;
  if (score > MAX_SCORE) return 0;
  return ncdf((yOf(P, score) - mu(P, r, lv)) / r.S);
}

/** The player's SS level for a mode from their best clears: maximum of the likelihood, with a weak prior. */
// Charts far below a player's level say little about it (scores bunch up near 1,000,000 and easy charts are often
// played casually), so after a first pass only clears on charts at most NEAR levels below the estimate are used.
const NEAR = 2.5;
export function ssLevel(P, cat, best, mode) {
  const all = [];
  for (const [id, b] of best) {
    const c = cat.get(id), r = P.rows.get(id);
    if (c && r && c.mode === mode) all.push([yOf(P, b.score), r]);
  }
  if (all.length < 5) return null;
  let est = fitLevel(P, all, mode);
  for (let i = 0; i < 10; i++) {
    const near = all.filter(([, r]) => r.D >= est.level - NEAR);
    if (near.length < 5) break;
    const next = fitLevel(P, near, mode);
    const done = Math.abs(next.level - est.level) < 1e-3; est = next;
    if (done) break;
  }
  return est;
}

function fitLevel(P, obs, mode) {
  const m = P.modes[mode], pm = m.thetaMean, ps = 3 * m.thetaSd, Y = ySS(P);
  const ll = lv => {
    let s = -0.5 * ((lv - pm) / ps) ** 2;
    for (const [y, r] of obs) { const z = (y - Y - r.B * (r.D - lv)) / r.S; s -= 0.5 * z * z; }
    return s;
  };
  let lo = 5, hi = 32;                       // log-likelihood is concave in lv: golden-section search
  const g = (Math.sqrt(5) - 1) / 2;
  let a = hi - g * (hi - lo), b = lo + g * (hi - lo), fa = ll(a), fb = ll(b);
  for (let i = 0; i < 60; i++) {
    if (fa < fb) { lo = a; a = b; fa = fb; b = lo + g * (hi - lo); fb = ll(b); }
    else { hi = b; b = a; fb = fa; a = hi - g * (hi - lo); fa = ll(a); }
  }
  const lv = (lo + hi) / 2;
  let info = 1 / ps ** 2; for (const [, r] of obs) info += (r.B / r.S) ** 2;
  return { level: lv, sd: 1 / Math.sqrt(info), charts: obs.length };
}

/** How reachable a target is for this player: share of players at their level with at least that score. */
export function reach(p) {
  return p == null ? null : p >= 0.5 ? 'likely' : p >= 0.2 ? 'stretch' : 'reach';
}
