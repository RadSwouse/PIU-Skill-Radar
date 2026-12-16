// End-to-end test: serves the site, mocks the PIU Scores API, loads scores through the token form,
// and checks every skill level against levels computed by tools/engine_reference.py.
//
//   node tests/e2e.mjs <catalog.json> <arcadestat record_all.json> <expected.json> [screenshotDir]
//
// The mock answers like PIU Scores' api/v2: Basic auth, cursor pages with an absolute `next` link
// (deliberately on http:// to check the client keeps requests on the API's https origin), one 429
// with Retry-After, cut songs listed without their suffix, plus co-op charts and an unknown chart.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [catalogPath, recordsPath, expectedPath, shots] = process.argv.slice(2);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-token-123';
const API = 'https://piuscores.arroweclip.se/api/v2';

const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')).charts;
const records = JSON.parse(fs.readFileSync(recordsPath, 'utf8')).list.filter(p => !p.isUnknownScore);
const expected = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
const expectedBase = expected.base; delete expected.base;   // ArcadeStat tags only (supplement switched off)
const expectedSS = expected.ss; delete expected.ss;         // SS level per mode (price rows)

// ---- mock data ----
const guid = id => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
const charts = catalog.map(([id, title, chart], k) => {
  let songName = title, songType = 'Arcade';
  if (/ - SHORT CUT -$/.test(title)) { songType = 'ShortCut'; if (k % 2) songName = title.replace(/ - SHORT CUT -$/, ''); }
  if (/ - FULL SONG -$/.test(title)) { songType = 'FullSong'; if (k % 2) songName = title.replace(/ - FULL SONG -$/, ''); }
  if (k % 7 === 0) songName = songName.toUpperCase();
  return { id: guid(id), songName, songType, type: chart[0] === 'S' ? 'Single' : 'Double', level: +chart.slice(1), difficulty: chart };
});
charts.push({ id: guid(999999001), songName: 'Some Co-op Song', songType: 'Arcade', type: 'CoOp', level: 2, difficulty: 'CoOp x2' });
charts.push({ id: guid(999999002), songName: 'Not On ArcadeStat', songType: 'Arcade', type: 'Double', level: 21, difficulty: 'D21' });

const at = d => d.slice(0, 10) + 'T20:00:00+09:00';
const best = new Map();
for (const p of records) {
  const b = best.get(p.stepId), cand = { clear: p.isBreakOn, score: p.totalScore, date: p.date };
  if (!b || (cand.clear && !b.clear) || (cand.clear === b.clear && cand.score > b.score)) best.set(p.stepId, cand);
}
const scores = [...best].map(([id, b]) => ({ chartId: guid(id), recordedAt: at(b.date), score: b.score, isBroken: !b.clear, plate: null }));
scores.push({ chartId: guid(999999002), recordedAt: at('2026-10-01'), score: 990000, isBroken: false });
const journal = records.map(p => ({ occurredAt: at(p.date), chartId: guid(p.stepId), isBest: false, score: p.totalScore,
                                    isBroken: !p.isBreakOn, isStageBroken: false }));
journal.push({ occurredAt: at('2026-10-20'), chartId: guid(catalog.find(r => r[2] === 'D22')[0]), isBest: false,
               score: 1000000, isBroken: false, isStageBroken: true });   // must be ignored

let throttled = false, nonHttpsHits = 0;
function page(rows, url) {
  const limit = Math.min(500, +(url.searchParams.get('limit') || 100)), from = +(url.searchParams.get('cursor') || 0);
  const next = from + limit < rows.length ? new URL(url) : null;
  if (next) { next.protocol = 'http:'; next.searchParams.set('cursor', String(from + limit)); }
  return { data: rows.slice(from, from + limit), limit, next: next ? next.toString() : null };
}
async function apiRoute(route) {
  const req = route.request(), url = new URL(req.url());
  if (url.protocol !== 'https:') nonHttpsHits++;
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
  if (req.headers()['authorization'] !== 'Basic ' + Buffer.from('skill-radar:' + TOKEN).toString('base64'))
    return route.fulfill({ status: 401, headers: cors, body: '{}' });
  const p = url.pathname.replace('/api/v2', '');
  if (p === '/players/me') return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ username: 'testplayer', gameTag: 'TESTPLAYER#0001' }) });
  if (p === '/charts') {
    if (url.searchParams.get('cursor') && !throttled) { throttled = true; return route.fulfill({ status: 429, headers: { ...cors, 'retry-after': '1' }, body: '{}' }); }
    const types = (url.searchParams.get('type') || '').split(',');
    return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(page(charts.filter(c => !types[0] || types.includes(c.type)), url)) });
  }
  if (p === '/players/me/scores') {
    return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(page(scores, url)) });
  }
  if (p === '/players/me/journal') return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(page(journal, url)) });
  return route.fulfill({ status: 404, headers: cors, body: '{}' });
}

// ---- static server ----
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const base = `http://localhost:${server.address().port}/`;

const fails = [];
const check = (ok, msg) => { if (!ok) fails.push(msg); console.log((ok ? 'ok   ' : 'FAIL ') + msg); };

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, colorScheme: 'dark' });
  await ctx.route(/piuscores\.arroweclip\.se/, apiRoute);
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await ctx.route(/piugame\.com\/data\//, r => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  const pg = await ctx.newPage();
  const errors = []; pg.on('pageerror', e => errors.push(e.message));
  await pg.goto(base);
  check(await pg.isVisible('#hero'), 'empty state shows the intro card');
  check(!(await pg.isVisible('#app')), 'radar hidden before any scores load');
  if (shots) await pg.screenshot({ path: path.join(shots, 'e2e-empty.png'), fullPage: true });

  await pg.fill('#token', 'wrong-token'); await pg.click('#load');
  await pg.waitForFunction(() => document.getElementById('status').classList.contains('err'));
  check(/did not accept/.test(await pg.textContent('#status')), 'a bad token shows the token error');

  await pg.fill('#token', TOKEN); await pg.check('#remember'); await pg.click('#load');
  await pg.waitForFunction(() => document.getElementById('status').classList.contains('ok'), null, { timeout: 30000 });
  const status = await pg.textContent('#status');
  check(/Loaded \d+ charts from PIU Scores for TESTPLAYER#0001/.test(status), 'status after load: ' + status);
  check(nonHttpsHits === 0, 'every API request stayed on https (next links rewritten)');
  check(throttled, 'a 429 was answered and retried');
  check(/1 played chart couldn.t be matched/.test(await pg.textContent('#unmatched')), 'the unknown chart is reported as unmatched');
  check(await pg.inputValue('#token') === '', 'token field cleared after loading');

  const got = await pg.evaluate(() => { const R = window.__skillRadar.result, o = {};
    for (const m in R) { o[m] = {}; for (const s in R[m].skills) o[m][s] = R[m].skills[s].level; } return o; });
  let maxd = 0; const bad = [];
  for (const m in expected) for (const s in expected[m]) {
    const a = expected[m][s], b = got[m][s];
    if ((a == null) !== (b == null)) bad.push(`${m} ${s}`); else if (a != null) maxd = Math.max(maxd, Math.abs(a - b));
  }
  check(bad.length === 0 && maxd < 1e-6, `levels match the Python reference (max diff ${maxd.toExponential(1)}${bad.length ? ', mismatched: ' + bad : ''})`);
  if (shots) await pg.screenshot({ path: path.join(shots, 'e2e-loaded.png'), fullPage: true });

  // ---- contributing scores and next score targets ----
  const sk1 = await pg.evaluate(() => { const R = window.__skillRadar.result.Double.skills;
    return Object.keys(R).filter(s => R[s].level != null).sort((a, b) => R[b].level - R[a].level)[0]; });
  await pg.locator('#list .row', { hasText: sk1 }).first().click();
  const nUsed = await pg.evaluate(s => window.__skillRadar.result.Double.skills[s].used.length, sk1);
  check(await pg.locator('#detail .contrib .cs').count() === nUsed, `contributing scores show the ${nUsed} counted charts for ${sk1}`);
  await pg.waitForFunction(() => [...document.querySelectorAll('#detail .contrib img.jk')].some(i => i.complete && i.naturalWidth > 0));
  check(await pg.evaluate(() => [...document.querySelectorAll('#detail img.jk')].every(i => i.src.startsWith('https://piugame.com/data/song_img'))),
        'jackets load from piugame.com');
  const tv = await pg.evaluate(async sk => {
    const E = await import('/js/engine.js'), A = window.__skillRadar, bad = []; let n = 0;
    for (const g of [0.01, 0.05]) {
      const T = A.targets('Double', sk, g), base = A.result.Double.skills[sk].raw;
      for (const x of T.raise.slice(0, 4).concat(T.replace.slice(0, 4), T.replace.filter(r => r.cur == null).slice(0, 2))) {
        const lv = s => E.compute(A.catalog, A.data.plays.concat([[x.id, s, 1, 0, '2099-01-01']]))['Double'].skills[sk].raw;
        const floor = x.cur == null ? 0 : x.cur + 1;
        n++; if (lv(x.target) - base < g - 1e-9 || (x.target > floor && lv(x.target - 1) - base >= g - 1e-9)) bad.push(`${x.chart} ${x.title} ${g}`);
      }
    }
    return { n, bad };
  }, sk1);
  const retiredTargets = await pg.evaluate(() => { const A = window.__skillRadar; let n = 0, bad = 0;
    for (const m of ['Double', 'Single']) for (const sk in A.result[m].skills) { const d = A.result[m].skills[sk]; if (d.level == null) continue;
      const T = A.targets(m, sk, 0.01); for (const x of T.raise.concat(T.replace)) { n++; if (A.catalog.get(x.id).deleted) bad++; } }
    return { n, bad, deleted: [...A.catalog.values()].filter(c => c.deleted).length }; });
  check(retiredTargets.deleted > 0 && retiredTargets.bad === 0, `no score target is a retired chart (${retiredTargets.n} targets checked, ${retiredTargets.deleted} retired charts in the catalog)`);
  check(tv.n > 0 && tv.bad.length === 0, `each score target is the lowest score that gives the gain (${tv.n} checked)` + (tv.bad.length ? ': ' + tv.bad : ''));
  const rows0 = await pg.locator('#detail .tg').count();
  check(rows0 > 0 && await pg.locator('#detail .tg-nest-head', { hasText: 'Replace with' }).count() === 1, 'targets list has its Replace with group');
  await pg.locator('#detail .btn.more', { hasText: /Show \d+ more/ }).click();
  check(await pg.locator('#detail .tg').count() > rows0, 'Show more adds targets');
  await pg.selectOption('#detail .gain-sel', '0.05');
  const gains = await pg.locator('#detail .tg-gain').allTextContents();
  check(gains.length > 0 && gains.every(t => parseFloat(t) >= 0.05), 'minimum gain +0.05 filters the targets');
  await pg.selectOption('#detail .gain-sel', '0.01');

  // ---- community price rows ----
  const ss = await pg.evaluate(() => { const L = window.__skillRadar.ssLevel; return { Double: L.Double && L.Double.level, Single: L.Single && L.Single.level }; });
  check(expectedSS && ['Double', 'Single'].every(m => Math.abs(ss[m] - expectedSS[m]) < 0.01),
        `SS level matches the Python reference (Double ${ss.Double && ss.Double.toFixed(2)}, Single ${ss.Single && ss.Single.toFixed(2)})`);
  const ssText = await pg.textContent('#detail .tg-ss strong');
  check(ssText === ss.Double.toFixed(1), `targets panel shows the Double SS level (${ssText})`);
  const pm = await pg.evaluate(async () => { const P = await import('/js/prices.js'), A = window.__skillRadar, pr = A.prices; let n = 0, bad = 0;
    for (const id of [...pr.rows.keys()].slice(0, 400)) for (const lv of [18, 20.3, 23]) {
      const t = P.typicalScore(pr, id, lv), p = P.shareAtLeast(pr, id, lv, t), p2 = P.shareAtLeast(pr, id, lv + 1, t);
      n++; if (!(t > 0 && t <= 1e6) || (t < 999000 && Math.abs(p - 0.5) > 0.02) || p2 < p - 1e-9) bad++; }
    return { n, bad }; });
  check(pm.n > 0 && pm.bad === 0, `typical score is the median at each level and stronger players reach it more often (${pm.n} checked)`);
  const nBadges = await pg.locator('#detail .tg-reach').count();
  check(nBadges > 0, `targets show how many players at your level reach them (${nBadges} badges)`);
  const first = pg.locator('#detail .tg.has-pr').first();
  await first.click();
  const cols = await pg.locator('#detail .pr .pr-tbl thead th').count();
  check(await pg.locator('#detail .pr').count() === 1 && cols === 7 && await pg.locator('#detail .pr .pr-tbl td.me').count() === 1,
        'tapping a target opens its price row with your level marked');
  await pg.locator('#detail .tg.has-pr.open').press('Enter');
  check(await pg.locator('#detail .pr').count() === 0, 'Enter closes the price row again');

  // ---- tag supplement: public view has no developer tools ----
  check(!(await pg.isVisible('#supp-row')) && await pg.locator('#radar .base-outline').count() === 0, 'public view: no tag switch or comparison outline');
  await pg.locator('.row', { hasText: 'Side' }).first().click();
  check(await pg.locator('#detail .added-pill').count() === 0 && await pg.locator('#list .delta').count() === 0, 'public view: no added markers or deltas');
  await pg.goto(base + '?dev'); await pg.waitForSelector('#radar polygon');
  check(await pg.isVisible('#supp-row'), '?dev shows the tag switch');
  const cmp = (exp, which) => pg.evaluate(([exp, which]) => { const R = window.__skillRadar[which]; if (!R) return { maxd: NaN, bad: ['missing'] };
    let maxd = 0; const bad = [];
    for (const m in exp) for (const s in exp[m]) { const a = exp[m][s], b = R[m].skills[s].level;
      if ((a == null) !== (b == null)) bad.push(m + ' ' + s); else if (a != null) maxd = Math.max(maxd, Math.abs(a - b)); }
    return { maxd, bad }; }, [exp, which]);
  let c1 = await cmp(expectedBase, 'baseResult');
  check(c1.bad.length === 0 && c1.maxd < 1e-6, `ArcadeStat-only levels match the reference (max diff ${c1.maxd})`);
  check(await pg.locator('#radar .base-outline').count() === 1, 'dashed ArcadeStat-only outline is drawn');
  check(await pg.isVisible('#supp-legend'), 'legend shown while added tags are on');
  await pg.locator('.row', { hasText: 'Side' }).first().click();
  check(await pg.locator('#detail .added-pill').count() > 0, 'added tags are marked in the detail table');
  check(await pg.locator('#list .delta').count() > 0, 'skill list shows changes against ArcadeStat-only levels');
  await pg.uncheck('#supp-on');
  c1 = await cmp(expectedBase, 'result');
  check(c1.bad.length === 0 && c1.maxd < 1e-6, 'switching added tags off gives the ArcadeStat-only levels');
  check(await pg.locator('#radar .base-outline').count() === 0 && !(await pg.isVisible('#supp-legend')), 'outline and legend hidden when off');
  check(await pg.locator('#detail .added-pill').count() === 0 && await pg.locator('#list .delta').count() === 0, 'no added markers when off');
  await pg.reload(); await pg.waitForSelector('#radar polygon');
  check(!(await pg.isChecked('#supp-on')), 'the switch setting is remembered');
  await pg.check('#supp-on');
  c1 = await cmp(expected, 'result');
  check(c1.bad.length === 0 && c1.maxd < 1e-6, 'switching back on restores the supplemented levels');

  // ---- replay ----
  await pg.click('#replay-toggle');
  check(await pg.isVisible('#timeline'), 'replay panel opens');
  const replayBad = await pg.evaluate(() => {
    const S = window.__skillRadar, H = S.history, bad = [];
    H.dates.forEach((d, i) => {
      const v = S.replayValuesAt(Date.parse(d + 'T00:00:00Z'));
      for (const sk in v) { const a = v[sk].level, b = H.Double[sk][i];
        if ((a == null) !== (b == null) || (a != null && Math.abs(a - b) > 1e-9)) bad.push(d + ' ' + sk); }
    });
    return bad;
  });
  check(replayBad.length === 0, 'replay shows exactly the history values on every play day' + (replayBad.length ? ': ' + replayBad.slice(0, 5) : ''));
  const endMatches = await pg.evaluate(() => { const S = window.__skillRadar, R = S.result.Double.skills,
    v = S.replayValuesAt(S.replay.t); return Object.keys(R).every(k => (R[k].level == null) === (v[k].level == null) && (R[k].level == null || Math.abs(R[k].level - v[k].level) < 1e-9)); });
  check(endMatches, 'replay opens on the current radar');
  const between = await pg.evaluate(() => {
    const S = window.__skillRadar, H = S.history, t0 = Date.parse(H.dates[10] + 'T00:00:00Z'), t1 = Date.parse(H.dates[11] + 'T00:00:00Z');
    const mid = S.replayValuesAt((t0 + t1) / 2);
    return Object.keys(mid).every(k => { const a = H.Double[k][10], b = H.Double[k][11], m = mid[k].level;
      if (a == null || b == null) return true; return m >= Math.min(a, b) - 1e-9 && m <= Math.max(a, b) + 1e-9; });
  });
  check(between, 'in-between frames sit between the neighbouring days');
  // A skill getting its first level starts on the radar outline (between its rated neighbours)
  // and moves steadily to its level, in both play styles.
  const appearCheck = () => pg.evaluate(() => {
    const S = window.__skillRadar, H = S.history, { lo, hi } = S.scale();
    const mode = document.body.classList.contains('mode-single') ? 'Single' : 'Double';
    const names = Object.keys(H[mode]), n = names.length, ts = H.dates.map(d => Date.parse(d + 'T00:00:00Z'));
    const rn = v => Math.max(0, Math.min(1, (v - lo) / (hi - lo))), ang = j => -Math.PI / 2 + j * 2 * Math.PI / n;
    const pt = (j, v) => [rn(v) * Math.cos(ang(j)), rn(v) * Math.sin(ang(j))];
    let events = 0, onLine = 0; const bad = [];
    for (let i = 0; i < ts.length - 1; i++) names.forEach((sk, k) => {
      const a = H[mode][sk][i], b = H[mode][sk][i + 1];
      if (a != null || b == null) return;
      const rated = names.map((x, j) => j).filter(j => H[mode][names[j]][i] != null);
      if (rated.length < 3) return;                                   // no outline yet
      events++;
      let p = k, q = k;
      do { p = (p - 1 + n) % n; } while (H[mode][names[p]][i] == null);
      do { q = (q + 1) % n; } while (H[mode][names[q]][i] == null);
      const gapSum = ((k - p + n) % n) + ((q - k + n) % n);
      const v0 = S.replayValuesAt(ts[i] + (ts[i + 1] - ts[i]) * 1e-6)[sk].level;
      const vm = S.replayValuesAt(ts[i] + (ts[i + 1] - ts[i]) * 0.5)[sk].level;
      const P = pt(p, H[mode][names[p]][i]), Q = pt(q, H[mode][names[q]][i]), X = pt(k, v0);
      const cross = (Q[0] - P[0]) * (X[1] - P[1]) - (Q[1] - P[1]) * (X[0] - P[0]);
      if (gapSum < n / 2) { if (Math.abs(cross) < 1e-4) onLine++; else bad.push(`${H.dates[i]} ${sk} off the outline`); }
      else if (Math.abs(v0 - lo) > 1e-3) bad.push(`${H.dates[i]} ${sk} should start at the centre (started at ${v0.toFixed(2)})`);
      if (Math.abs(b - v0) > 0.05 && Math.abs(vm - v0) < 1e-6) bad.push(`${H.dates[i]} ${sk} does not move`);
      if (!(vm >= Math.min(v0, b) - 1e-9 && vm <= Math.max(v0, b) + 1e-9)) bad.push(`${H.dates[i]} ${sk} overshoots`);
    });
    return { events, onLine, bad };
  });
  const dApp = await appearCheck();
  check(dApp.events > 0 && dApp.bad.length === 0, `Double: new skills start on the outline and move to their level (${dApp.onLine} on an edge, ${dApp.events - dApp.onLine} from the centre)${dApp.bad.length ? ': ' + dApp.bad.slice(0, 4) : ''}`);
  await pg.click('#btn-single');
  const sApp = await appearCheck();
  check(sApp.events > 0 && sApp.bad.length === 0, `Single: new skills start on the outline and move to their level (${sApp.onLine} on an edge, ${sApp.events - sApp.onLine} from the centre)${sApp.bad.length ? ': ' + sApp.bad.slice(0, 4) : ''}`);
  await pg.click('#btn-double');

  await pg.focus('#timeline'); await pg.keyboard.press('Home');
  check(/Play day 1 of \d+/.test(await pg.textContent('#replay-day')), 'Home jumps to the first play day');
  await pg.keyboard.press('ArrowRight'); await pg.keyboard.press('ArrowRight');
  check(/Play day 3 of/.test(await pg.textContent('#replay-day')), 'arrow keys step between play days');
  const labelsOk = await pg.evaluate(() => {
    const S = window.__skillRadar, H = S.history, vals = [...document.querySelectorAll('#radar .ax-val')].map(t => t.textContent);
    const names = [...document.querySelectorAll('#radar .ax-name')].map(t => t.textContent);
    return names.every((n, i) => { const v = H.Double[n][2]; return v == null ? vals[i] === '—' : vals[i] === v.toFixed(1); });
  });
  check(labelsOk, 'radar labels show that day\u2019s levels');
  if (shots) await pg.screenshot({ path: path.join(shots, 'e2e-replay-day3.png'), fullPage: false });
  await pg.selectOption('#replay-speed', '4');
  const before = await pg.innerHTML('#radar');
  await pg.click('#replay-play');
  await pg.waitForTimeout(700);
  const midState = await pg.evaluate(() => window.__skillRadar.replay);
  const during = await pg.innerHTML('#radar');
  check(midState.playing && during !== before, 'Play animates the radar');
  if (shots) await pg.screenshot({ path: path.join(shots, 'e2e-replay-playing.png'), fullPage: false });
  await pg.waitForFunction(() => !window.__skillRadar.replay.playing, null, { timeout: 20000 });
  const lastDay = await pg.evaluate(() => { const H = window.__skillRadar.history; return H.dates.length; });
  check(new RegExp(`Play day ${lastDay} of ${lastDay}`).test(await pg.textContent('#replay-day')), 'playback stops on the last play day');
  await pg.click('#btn-single');
  check(/Play day/.test(await pg.textContent('#replay-day')), 'switching to Single keeps the replay working');
  await pg.click('#btn-double');
  await pg.click('#replay-toggle');
  check(!(await pg.isVisible('#timeline')), 'replay panel closes');

  await pg.reload();
  await pg.waitForSelector('#app:not(.app-hidden)');
  check(/Showing .* from PIU Scores/.test(await pg.textContent('#status')), 'scores reload from this device after a refresh');
  check(await pg.isVisible('text=Refresh from PIU Scores'), 'remembered token offers Refresh');
  await pg.click('text=Forget my token');
  check(!(await pg.isVisible('text=Refresh from PIU Scores')), 'Forget my token removes the Refresh button');
  await pg.click('text=Clear my scores');
  check(await pg.isVisible('#hero'), 'Clear my scores returns to the empty state');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join('; ') : ''));
} finally {
  await browser.close(); server.close();
}
console.log(fails.length ? `\n${fails.length} check(s) failed` : '\nall checks passed');
process.exit(fails.length ? 1 : 0);
