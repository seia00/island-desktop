import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import agents  # noqa: E402

SID = 'aaaa-1111'


def assistant(msg_id, ts, usage, model='claude-opus-5-5', sid=SID):
    return {'type': 'assistant', 'sessionId': sid, 'timestamp': ts,
            'message': {'id': msg_id, 'model': model, 'usage': usage}}


U = {'input_tokens': 2, 'cache_creation_input_tokens': 48695, 'cache_read_input_tokens': 32881,
     'output_tokens': 556, 'cache_creation': {'ephemeral_1h_input_tokens': 48695, 'ephemeral_5m_input_tokens': 0},
     'speed': 'standard'}
U_COST = 0.000008 + 0.38956 + 0.0065762 + 0.01112
NOW = time.mktime((2026, 12, 23, 20, 0, 0, 0, 0, -1))  # Wednesday, local time


def iso(epoch):
    return time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(epoch))


class Fixture:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.projects = os.path.join(self.tmp.name, 'projects')
        self.records = os.path.join(self.tmp.name, 'records')
        os.makedirs(os.path.join(self.projects, '-proj'))
        os.makedirs(os.path.join(self.records, 'a', 'b'))
        self.path = os.path.join(self.projects, '-proj', SID + '.jsonl')
        open(self.path, 'w').close()

    def write(self, *lines, raw=''):
        with open(self.path, 'a') as f:
            for line in lines:
                f.write(json.dumps(line) + '\n')
            f.write(raw)

    def record(self, **kw):
        rec = {'recordKind': 'ccd', 'cliSessionId': SID, 'title': 'From record', 'model': 'claude-opus-5-5'}
        rec.update(kw)
        with open(os.path.join(self.records, 'a', 'b', 'local_x.json'), 'w') as f:
            json.dump(rec, f)

    def scan(self, cache=None, now=NOW):
        return agents.scan(self.projects, self.records, cache if cache is not None else {}, now,
                           qwen_status=None, opencode_db=None)


class PriceTest(unittest.TestCase):
    def test_price_opus55_with_1h_cache(self):
        self.assertAlmostEqual(agents.price('claude-opus-5-5', U), U_COST, places=9)

    def test_price_5m_cache_and_fast(self):
        u = {'input_tokens': 1_000_000, 'output_tokens': 1_000_000, 'cache_creation_input_tokens': 1_000_000,
             'cache_creation': {'ephemeral_5m_input_tokens': 1_000_000}, 'speed': 'fast'}
        # fast: 8 in, 40 out; 5m write 1.25 x fast input 8 = 10
        self.assertAlmostEqual(agents.price('claude-opus-5-5', u), 8 + 40 + 10, places=6)

    def test_unknown_model_priced_as_opus55(self):
        self.assertAlmostEqual(agents.price('coder', U), U_COST, places=9)


class ScanTest(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()

    def tearDown(self):
        self.fx.tmp.cleanup()

    def test_dedupes_message_ids(self):
        self.fx.write(assistant('m1', iso(NOW - 60), U), assistant('m1', iso(NOW - 60), U))
        out = self.fx.scan()
        self.assertAlmostEqual(out['totals']['today']['cost'], U_COST, places=6)
        self.assertEqual(len(out['sessions']), 1)

    def test_partial_last_line_ignored(self):
        line = json.dumps(assistant('m2', iso(NOW - 60), U))
        self.fx.write(assistant('m1', iso(NOW - 60), U), raw=line[:40])
        cache = {}
        out = self.fx.scan(cache)
        self.assertAlmostEqual(out['totals']['today']['cost'], U_COST, places=6)
        self.fx.write(raw=line[40:] + '\n')
        out = self.fx.scan(cache)
        self.assertAlmostEqual(out['totals']['today']['cost'], 2 * U_COST, places=6)

    def test_cache_resumes_from_offset(self):
        self.fx.write(assistant('m1', iso(NOW - 60), U))
        cache = {}
        self.fx.scan(cache)
        offset = cache['files'][self.fx.path]['offset']
        self.assertEqual(offset, os.path.getsize(self.fx.path))
        # rewrite the already-read part: a resumed scan must not see it
        with open(self.fx.path, 'r+') as f:
            f.write(' ' * offset)
        self.fx.write(assistant('m2', iso(NOW - 30), U))
        out = self.fx.scan(cache)
        self.assertAlmostEqual(out['totals']['today']['cost'], 2 * U_COST, places=6)

    def test_title_from_custom_title_then_record(self):
        self.fx.write(assistant('m1', iso(NOW - 60), U))
        self.fx.record()
        self.assertEqual(self.fx.scan()['sessions'][0]['title'], 'From record')
        self.fx.write({'type': 'custom-title', 'customTitle': 'Custom', 'sessionId': SID})
        self.assertEqual(self.fx.scan()['sessions'][0]['title'], 'Custom')

    def test_week_starts_monday(self):
        monday = time.mktime((2026, 12, 21, 9, 0, 0, 0, 0, -1))
        sunday = time.mktime((2026, 12, 20, 9, 0, 0, 0, 0, -1))
        self.fx.write(assistant('m1', iso(monday), U), assistant('m2', iso(sunday), U))
        t = self.fx.scan()['totals']
        self.assertAlmostEqual(t['week']['cost'], U_COST, places=6)
        self.assertAlmostEqual(t['month']['cost'], 2 * U_COST, places=6)
        self.assertEqual(t['today']['cost'], 0)

    def test_active_from_record_turn_open(self):
        self.fx.write(assistant('m1', iso(NOW - 3600), U))
        self.fx.record(turnOpenAt=int(NOW * 1000) - 5000, lastTurnEdgeAt=int(NOW * 1000) - 9000)
        os.utime(self.fx.path, (NOW - 3600, NOW - 3600))
        first = self.fx.scan()['sessions'][0]
        self.assertTrue(first['active'])
        self.assertAlmostEqual(first['since'], NOW - 5, places=3)
        self.fx.record(turnOpenAt=int(NOW * 1000) - 9000, lastTurnEdgeAt=int(NOW * 1000) - 5000)
        self.assertFalse(self.fx.scan()['sessions'][0]['active'])

    def test_empty_usage_session_hidden(self):
        zero = {'input_tokens': 0, 'output_tokens': 0}
        self.fx.write(assistant('m1', iso(NOW - 3600), zero, model='<synthetic>'))
        os.utime(self.fx.path, (NOW - 3600, NOW - 3600))
        self.assertEqual(self.fx.scan()['sessions'], [])

    def test_cli_session_active_by_recent_write(self):
        self.fx.write(assistant('m1', iso(NOW - 10), U))
        os.utime(self.fx.path, (NOW - 10, NOW - 10))
        self.assertTrue(self.fx.scan()['sessions'][0]['active'])


if __name__ == '__main__':
    unittest.main()
