#!/usr/bin/env python3
"""AI agent usage for the island notch: sessions, activity and estimated cost.

Reads Claude Code transcripts incrementally (byte offsets kept in a cache file),
desktop-app session records for titles and "turn running" state, the Qwen worker
status file, and opencode's database when present. Prints one JSON object.

Costs are estimates at public API prices; subscription billing is not visible here.
"""
import argparse
import glob
import json
import os
import re
import sqlite3
import sys
import time
from datetime import datetime

HOME = os.path.expanduser('~')
DEFAULT_QWEN = os.path.join(HOME, '.cache', 'qwen-worker', 'status.json')
DEFAULT_OPENCODE = os.path.join(HOME, '.local', 'share', 'opencode', 'opencode.db')
ACTIVE_WINDOW_S = 90
STALE_TURN_S = 12 * 3600
MAX_SESSIONS = 30

# (family, version) -> (input $/MTok, output $/MTok, cache-read multiplier, fast input, fast output)
PRICES = {
    ('fable', '5-2'): (8, 40, 0.025, 16, 80), ('mythos', '5-2'): (8, 40, 0.025, 16, 80),
    ('fable', '5-1'): (10, 50, 0.025, None, None), ('mythos', '5-1'): (10, 50, 0.025, None, None),
    ('fable', '5'): (10, 50, 0.1, None, None), ('mythos', '5'): (10, 50, 0.1, None, None),
    ('opus', '5-6'): (4, 20, 0.05, 8, 40), ('opus', '5-5'): (4, 20, 0.05, 8, 40),
    ('opus', '5'): (5, 25, 0.1, 10, 50),
    ('opus', '4-8'): (5, 25, 0.1, None, None), ('opus', '4-7'): (5, 25, 0.1, None, None),
    ('opus', '4-6'): (5, 25, 0.1, None, None), ('opus', '4-5'): (5, 25, 0.1, None, None),
    ('opus', '4-1'): (15, 75, 0.1, None, None), ('opus', '4'): (15, 75, 0.1, None, None),
    ('sonnet', '5-6'): (2, 10, 0.05, None, None), ('sonnet', '5-5'): (2, 10, 0.05, None, None),
    ('sonnet', '5'): (2, 10, 0.1, None, None),
    ('sonnet', '4-6'): (3, 15, 0.1, None, None), ('sonnet', '4-5'): (3, 15, 0.1, None, None),
    ('sonnet', '4'): (3, 15, 0.1, None, None),
    ('haiku', '5-5'): (0.10, 0.50, 0.1, None, None), ('haiku', '4-5'): (1, 5, 0.1, None, None),
}
FALLBACK = ('opus', '5-5')
HAIKU55_LONG = (0.50, 2.50)   # prompts over 100k tokens
WEB_SEARCH_USD = 0.01


def model_key(model):
    m = re.sub(r'\[.*?\]$', '', (model or '').lower())
    m = re.sub(r'-\d{8}$', '', m)
    hit = re.search(r'(opus|sonnet|haiku|fable|mythos)-(\d+(?:-\d+)?)$', m)
    if not hit:
        return None
    key = (hit.group(1), hit.group(2))
    if key in PRICES:
        return key
    major = (hit.group(1), hit.group(2).split('-')[0])
    return major if major in PRICES else None


def price(model, usage, speed=None):
    key = model_key(model) or FALLBACK
    inp, out, read_mult, fast_in, fast_out = PRICES[key]
    speed = speed or usage.get('speed')
    if speed == 'fast' and fast_in:
        inp, out = fast_in, fast_out
    i = usage.get('input_tokens') or 0
    o = usage.get('output_tokens') or 0
    cw = usage.get('cache_creation_input_tokens') or 0
    cr = usage.get('cache_read_input_tokens') or 0
    if key == ('haiku', '5-5') and i + cw + cr > 100_000:
        inp, out = HAIKU55_LONG
    cc = usage.get('cache_creation') or {}
    w1h = cc.get('ephemeral_1h_input_tokens') or 0
    w5m = cc.get('ephemeral_5m_input_tokens')
    if w5m is None:
        w5m = max(cw - w1h, 0)
    cost = (i * inp + o * out + w5m * inp * 1.25 + w1h * inp * 2 + cr * inp * read_mult) / 1e6
    if usage.get('inference_geo') == 'us':
        cost *= 1.1
    cost += ((usage.get('server_tool_use') or {}).get('web_search_requests') or 0) * WEB_SEARCH_USD
    return cost


def tokens_of(usage):
    return sum(usage.get(k) or 0 for k in
               ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'))


def parse_ts(ts):
    try:
        return datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp()
    except (AttributeError, ValueError):
        return None


def day_key(epoch):
    return time.strftime('%Y-%m-%d', time.localtime(epoch))


def period_keys(now):
    lt = time.localtime(now)
    today = day_key(now)
    week = day_key(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday - lt.tm_wday, 12, 0, 0, 0, 0, -1)))
    return today, week, today[:7]


def load_records(records_dir):
    out = {}
    for path in glob.glob(os.path.join(records_dir, '*', '*', 'local_*.json')):
        try:
            with open(path) as f:
                rec = json.load(f)
        except (OSError, ValueError):
            continue
        sid = rec.get('cliSessionId')
        if sid:
            out[sid] = rec
    return out


def _new_file_cache():
    return {'offset': 0, 'seen': [], 'days': {}, 'sid': None, 'title': None,
            'model': None, 'first': None, 'last': None}


def read_file(path, fc):
    """Consume complete new lines of one transcript into its cache entry."""
    with open(path, 'rb') as f:
        f.seek(fc['offset'])
        data = f.read()
    end = data.rfind(b'\n')
    if end < 0:
        return
    seen = set(fc['seen'])
    for raw in data[:end].split(b'\n'):
        if not (b'"usage"' in raw or b'custom-title' in raw or (fc['sid'] is None and b'sessionId' in raw)):
            continue
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        if fc['sid'] is None and d.get('sessionId'):
            fc['sid'] = d['sessionId']
        if d.get('type') == 'custom-title' and d.get('customTitle'):
            fc['title'] = d['customTitle']
            continue
        msg = d.get('message')
        if not isinstance(msg, dict) or not isinstance(msg.get('usage'), dict):
            continue
        mid = msg.get('id') or d.get('requestId') or d.get('uuid')
        if not mid or mid in seen:
            continue
        seen.add(mid)
        fc['seen'].append(mid)
        ts = parse_ts(d.get('timestamp'))
        if ts is None:
            continue
        cost = price(msg.get('model'), msg['usage'])
        day = fc['days'].setdefault(day_key(ts), [0.0, 0])
        day[0] += cost
        day[1] += tokens_of(msg['usage'])
        if msg.get('model') and not msg['model'].startswith('<'):
            fc['model'] = msg['model']
        fc['first'] = ts if fc['first'] is None else min(fc['first'], ts)
        fc['last'] = ts if fc['last'] is None else max(fc['last'], ts)
    fc['offset'] += end + 1


def session_key(path, fc):
    if fc['sid']:
        return fc['sid']
    parts = path.split(os.sep)
    if len(parts) >= 3 and parts[-2] == 'subagents':
        return parts[-3]
    return os.path.splitext(parts[-1])[0]


def _is_active(rec, mtime, now):
    if rec and rec.get('turnOpenAt') is not None and rec.get('lastTurnEdgeAt') is not None:
        open_at = rec['turnOpenAt'] / 1000
        return rec['turnOpenAt'] > rec['lastTurnEdgeAt'] and now - open_at < STALE_TURN_S
    return now - mtime < ACTIVE_WINDOW_S


def _qwen_session(path, now):
    try:
        with open(path) as f:
            st = json.load(f)
    except (OSError, ValueError):
        return None
    started = st.get('started') or 0
    if now - started > 24 * 3600:
        return None
    running = st.get('state') == 'running'
    return {'id': f"qwen-{st.get('pid', '')}", 'title': 'Qwen worker · ' + os.path.basename(st.get('dir') or ''),
            'model': 'qwen-4 (local)', 'source': 'qwen', 'start': started,
            'last': now if running else (st.get('ended') or started), 'since': started, 'tokens': 0, 'cost': 0.0,
            'active': running, 'days': {}}


def _opencode_sessions(path):
    """Best effort: opencode's session_v2 table (cost, tokens, title, times)."""
    if not path or not os.path.exists(path):
        return []
    try:
        con = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=1)
        cols = {r[1] for r in con.execute('PRAGMA table_info(session_v2)')}
        if 'cost' not in cols:
            return []
        tcol = next((c for c in ('time_updated', 'updated_at', 'time_created', 'created_at') if c in cols), None)
        sel = ', '.join(c if c in cols else 'NULL' for c in ('id', 'title', 'cost', 'tokens', 'model'))
        rows = con.execute(f'SELECT {sel}, {tcol or "NULL"} FROM session_v2').fetchall()
        con.close()
    except sqlite3.Error:
        return []
    out = []
    for sid, title, cost, tokens, model, t in rows:
        t = (t or 0) / 1000 if (t or 0) > 1e11 else (t or 0)
        try:
            tok = int(tokens) if not isinstance(tokens, str) else sum(
                v for v in json.loads(tokens).values() if isinstance(v, (int, float)))
        except (ValueError, TypeError, AttributeError):
            tok = 0
        try:
            mname = json.loads(model).get('modelID', '') if isinstance(model, str) and model.startswith('{') else (model or '')
        except ValueError:
            mname = ''
        out.append({'id': f'opencode-{sid}', 'title': title or 'opencode session', 'model': mname,
                    'source': 'opencode', 'start': t, 'last': t, 'since': t, 'tokens': tok, 'cost': float(cost or 0),
                    'active': False, 'days': {day_key(t): [float(cost or 0), tok]} if t else {}})
    return out


def scan(projects_dir, records_dir, cache, now, qwen_status=DEFAULT_QWEN, opencode_db=DEFAULT_OPENCODE):
    files = cache.setdefault('files', {})
    records = load_records(records_dir)
    paths = glob.glob(os.path.join(projects_dir, '**', '*.jsonl'), recursive=True)
    for gone in set(files) - set(paths):
        del files[gone]

    sessions = {}
    for path in paths:
        try:
            st = os.stat(path)
        except OSError:
            continue
        fc = files.get(path)
        if fc is None or st.st_size < fc['offset']:
            fc = files[path] = _new_file_cache()
        if st.st_size > fc['offset']:
            try:
                read_file(path, fc)
            except OSError:
                continue
        key = session_key(path, fc)
        s = sessions.setdefault(key, {'id': key, 'title': None, 'model': None, 'source': 'claude',
                                      'start': None, 'last': None, 'tokens': 0, 'cost': 0.0,
                                      'mtime': 0, 'days': {}})
        if fc['title'] and not path.split(os.sep)[-2] == 'subagents':
            s['title'] = fc['title']
        s['model'] = s['model'] or fc['model']
        s['mtime'] = max(s['mtime'], st.st_mtime)
        for k, (c, t) in fc['days'].items():
            d = s['days'].setdefault(k, [0.0, 0])
            d[0] += c
            d[1] += t
        for k in ('first', 'last'):
            if fc[k] is not None:
                cur = s['start' if k == 'first' else 'last']
                pick = min if k == 'first' else max
                s['start' if k == 'first' else 'last'] = fc[k] if cur is None else pick(cur, fc[k])

    out_sessions = []
    for key, s in sessions.items():
        if not s['days']:
            continue
        rec = records.get(key)
        s['title'] = s['title'] or (rec or {}).get('title') or 'Untitled session'
        s['model'] = (rec or {}).get('model') or s['model'] or ''
        s['active'] = _is_active(rec, s.pop('mtime'), now)
        # when the running turn began (live timer); falls back to the session start
        turn = (rec or {}).get('turnOpenAt')
        s['since'] = turn / 1000 if s['active'] and turn else s['start']
        s['cost'] = sum(c for c, _ in s['days'].values())
        s['tokens'] = sum(t for _, t in s['days'].values())
        if not s['tokens'] and not s['active']:
            continue
        out_sessions.append(s)

    if qwen_status:
        q = _qwen_session(qwen_status, now)
        if q:
            out_sessions.append(q)
    out_sessions.extend(_opencode_sessions(opencode_db))

    today, week, month = period_keys(now)
    totals = {}
    for name, test in (('today', lambda k: k == today), ('week', lambda k: k >= week),
                       ('month', lambda k: k.startswith(month))):
        cost = tokens = n = 0
        for s in out_sessions:
            hit = [v for k, v in s['days'].items() if test(k)]
            if hit or (name == 'today' and s['active']):
                n += 1
            cost += sum(c for c, _ in hit)
            tokens += sum(t for _, t in hit)
        totals[name] = {'cost': round(cost, 6), 'tokens': tokens, 'sessions': n}

    out_sessions.sort(key=lambda s: (not s['active'], -(s['last'] or 0)))
    for s in out_sessions:
        s.pop('days', None)
        s['cost'] = round(s['cost'], 6)
    return {'generated': now, 'totals': totals, 'sessions': out_sessions[:MAX_SESSIONS]}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--cache', default=os.path.join(HOME, '.cache', 'island-notch', 'agents-cache.json'))
    ap.add_argument('--projects', default=os.path.join(HOME, '.claude', 'projects'))
    ap.add_argument('--records', default=os.path.join(HOME, '.config', 'Claude', 'claude-code-sessions'))
    ap.add_argument('--now', type=float, default=None)
    a = ap.parse_args(argv)
    try:
        with open(a.cache) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    out = scan(a.projects, a.records, cache, a.now or time.time())
    os.makedirs(os.path.dirname(a.cache), exist_ok=True)
    tmp = a.cache + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(cache, f)
    os.replace(tmp, a.cache)
    json.dump(out, sys.stdout)
    sys.stdout.write('\n')


if __name__ == '__main__':
    main()
