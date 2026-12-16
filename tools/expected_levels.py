"""Write the expected skill levels used by tests/e2e.mjs, from the Python reference engine.

    python3 tools/expected_levels.py data/catalog.json <arcadestat record/all JSON> data/supplement.json data/prices.json > expected.json

Output: {"Double": {skill: level|null}, "Single": {...}, "base": {...same without the supplement tags...},
         "ss": {"Double": SS level, "Single": ...}}   (SS level from data/prices.json, same rules as js/prices.js)
"""
import json, sys
import engine_reference as E


def load(rows, supp=None):
    cat = {r[0]: dict(id=r[0], title=r[1], chart=r[2], mode='Single' if r[2][0] == 'S' else 'Double', level=int(r[2][1:]),
                      clevel=int(r[2][1:]) + (r[3] or 0.0), tags={E.UI[i]: v for i, v in zip(r[5], r[6])}, deleted=bool(r[4]))
           for r in rows}
    if supp: E.add_supplement(cat, supp)
    return cat


def ss_levels(prices, cat, rec, near=2.5):
    """The player's SS level per mode: max likelihood of log misses with a weak prior; after a first pass only
    charts at most `near` levels below the estimate count (mirrors js/prices.js)."""
    import math
    K = prices['K']; Y = math.log(20000 + K); rows = {r[0]: r for r in prices['charts']}
    best = E.best_clears(rec); out = {}
    for mode in ('Double', 'Single'):
        obs = [(math.log(1e6 - b['score'] + K), rows[k]) for k, b in best.items()
               if k in cat and k in rows and cat[k]['mode'] == mode]
        if len(obs) < 5: out[mode] = None; continue
        pm, ps = prices['modes'][mode]['thetaMean'], 3 * prices['modes'][mode]['thetaSd']
        def fit(o):  # closed form: the log-likelihood is quadratic in the level
            a = 1 / ps ** 2 + sum((r[2] / r[3]) ** 2 for _, r in o)
            b = pm / ps ** 2 + sum(r[2] * (r[2] * r[1] - (y - Y)) / r[3] ** 2 for y, r in o)
            return b / a
        lv = fit(obs)
        for _ in range(10):
            o = [x for x in obs if x[1][1] >= lv - near]
            if len(o) < 5: break
            nxt = fit(o); done = abs(nxt - lv) < 1e-3; lv = nxt
            if done: break
        out[mode] = lv
    return out


def levels(cat, rec):
    return {mode: {sk: v['level'] for sk, v in d.items()} for mode, d in E.compute(cat, rec).items()}


if __name__ == '__main__':
    rows = json.load(open(sys.argv[1], encoding='utf-8'))['charts']
    rec = json.load(open(sys.argv[2], encoding='utf-8'))['list']
    supp = json.load(open(sys.argv[3], encoding='utf-8'))['charts']
    out = levels(load(rows, supp), rec)
    out['base'] = levels(load(rows), rec)
    if len(sys.argv) > 4:
        out['ss'] = ss_levels(json.load(open(sys.argv[4], encoding='utf-8')), load(rows), rec)
    json.dump(out, sys.stdout)
