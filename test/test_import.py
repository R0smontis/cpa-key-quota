import datetime as dt
import sqlite3
import tempfile
import unittest
from pathlib import Path

from tools.import_history import build


class TestBackfill(unittest.TestCase):
    def test_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, output = (Path(tmp) / name for name in ("raw", "history"))
            db = sqlite3.connect(source)
            db.execute("""CREATE TABLE usage_records(id INTEGER PRIMARY KEY,
                timestamp,api_key,auth_id,provider,model,alias,service_tier,input_tokens,
                output_tokens,cached_tokens,cache_read_tokens,cache_creation_tokens,
                reasoning_tokens,total_tokens,failed,latency_ms)""")
            for day, model, failed in [('01-01', 'm', 0), ('02-01', 'm', 0),
                                       ('02-02', 'm', 0), ('02-03', 'unknown', 0),
                                       ('02-04', 'm', 1)]:
                db.execute("""INSERT INTO usage_records VALUES(NULL,?,'fake-key','fake-account',
                    'p',?,'alias','auto',100,10,50,50,10,0,110,?,4)""",
                           (f'2026-{day}T12:00:00.123Z', model, failed))
            db.commit()
            db.close()
            common = {"provider": "p", "model": "m", "tier": "auto"}
            rates = [{**common, "from": "2026-01-01", "until": "2026-02-02", "rates": [0]*4},
                     {**common, "from": "2026-02-02", "until": "2026-03-01", "over": 99,
                      "rates": [1]*4, "long": [2, 3, 1, 4]}]
            args = (source, output, rates, {"totals": {}},
                    dt.datetime(2026, 2, 5, tzinfo=dt.timezone.utc))
            result = build(*args)
            self.assertEqual(result["records"], 5)
            self.assertEqual(result["detail"], 4)
            self.assertEqual(result["free"], 2)
            self.assertEqual(result["failed"], 1)
            self.assertEqual(result["unpriced"], 1)
            self.assertEqual(float(result["cost_usd"]), 0.0002)
            self.assertNotIn(b"fake-key", output.read_bytes())
            self.assertNotIn(b"fake-account", output.read_bytes())
            with self.assertRaises(FileExistsError):
                build(*args)


if __name__ == "__main__":
    unittest.main()
