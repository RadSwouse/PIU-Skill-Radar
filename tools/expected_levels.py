"""Write the expected skill levels used by tests/e2e.mjs, from the Python reference engine.

    python3 tools/expected_levels.py data/catalog.json <arcadestat record/all JSON> data/supplement.json > expected.json

Output: {"Double": {skill: level|null}, "Single": {...}, "base": {...same without the supplement tags...}}.
"""
import json, sys
import engine_reference as E


def load(rows, supp=None):
    cat = {r[0]: dict(id=r[0], title=r[1], chart=r[2], mode='Single' if r[2][0] == 'S' else 'Double', level=int(r[2][1:]),
                      clevel=int(r[2][1:]) + (r[3] or 0.0), tags={E.UI[i]: v for i, v in zip(r[5], r[6])}, deleted=bool(r[4]))
           for r in rows}
    if supp: E.add_supplement(cat, supp)
    return cat


def levels(cat, rec):
    return {mode: {sk: v['level'] for sk, v in d.items()} for mode, d in E.compute(cat, rec).items()}


if __name__ == '__main__':
    rows = json.load(open(sys.argv[1], encoding='utf-8'))['charts']
    rec = json.load(open(sys.argv[2], encoding='utf-8'))['list']
    supp = json.load(open(sys.argv[3], encoding='utf-8'))['charts']
    out = levels(load(rows, supp), rec)
    out['base'] = levels(load(rows), rec)
    json.dump(out, sys.stdout)
