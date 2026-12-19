"""Build a new private Key Quota DB from a read-only CPA usage-statistics snapshot."""
import argparse
import collections
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import sqlite3
from decimal import Decimal

WINDOW = dt.timedelta(days=30)
MILLION = Decimal(1_000_000)


def opaque(domain, value):
    return hashlib.sha256(domain + value.encode()).hexdigest() if value else ""


def usage(r):
    read = max(r["cache_read_tokens"], r["cached_tokens"])
    write = r["cache_creation_tokens"]
    prompt, output = r["input_tokens"], r["output_tokens"]
    total = r["total_tokens"]
    if prompt >= read + write and not (total and total >= prompt + output + read + write):
        prompt -= read + write
    if total >= prompt + output + read + write + r["reasoning_tokens"]:
        output += r["reasoning_tokens"]
    return prompt, output, read, write


def amount(r, units, rates):
    if r["failed"] or not sum(units):
        return None
    key = (r["provider"], r["model"], r["service_tier"])
    for rule in rates.get(key, []):
        if not rule["from"] <= r["timestamp"][:19] < rule["until"]:
            continue
        prices = rule["rates"]
        if "over" in rule and sum(units) - units[1] > rule["over"]:
            prices = rule["long"]
        if len(prices) != 4 or any(n and price is None for n, price in zip(units, prices)):
            return None
        return sum(Decimal(n) * Decimal(str(price)) for n, price in zip(units, prices) if n) / MILLION
    return None


def build(source, output, schedule, state, now):
    os.umask(0o077)
    rates = collections.defaultdict(list)
    for rule in schedule:
        key = (rule["provider"], rule["model"], rule["tier"])
        if any(max(rule["from"], x["from"]) < min(rule["until"], x["until"]) for x in rates[key]):
            raise ValueError("overlapping price windows")
        rates[key].append(rule)
    # A previous aggregate with no line-item evidence must not be charged twice.
    legacy = {s for s, t in state["totals"].items() if t.get("cost", 0) > 0}
    src = sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)
    src.row_factory = sqlite3.Row
    output.touch(mode=0o600, exist_ok=False)
    dst = sqlite3.connect(output)
    cutoff = int((now - WINDOW).timestamp() * 1000)
    stats = collections.defaultdict(lambda: [0, 0, 0, 0, Decimal(0)])
    counts = collections.Counter()
    total = Decimal(0)
    try:
        dst.executescript((Path(__file__).resolve().parents[1] / "history.sql").read_text())
        with dst:
            for r in src.execute("""SELECT timestamp, api_key, auth_id, provider, model, alias,
                service_tier, input_tokens, output_tokens, cached_tokens, cache_read_tokens,
                cache_creation_tokens, reasoning_tokens, total_tokens, failed, latency_ms
                FROM usage_records ORDER BY timestamp,id"""):
                stamp = dt.datetime.fromisoformat(r["timestamp"].replace("Z", "+00:00"))
                if stamp.utcoffset() != dt.timedelta(0):
                    raise ValueError("expected UTC source timestamps")
                ms = int(stamp.timestamp() * 1000)
                scope = opaque(b"cli-proxy-api:caller-scope:v1\0", r["api_key"].strip())
                channel = opaque(b"key-quota:channel:v1\0", r["auth_id"])
                model = r["alias"].strip() or r["model"]
                units = usage(r)
                price = amount(r, units, rates)
                if not scope or scope in legacy:
                    price = None
                status = ("failed" if r["failed"] else "legacy" if scope in legacy
                          else "unpriced" if price is None else "historical")
                counts[status] += 1
                row = stats[scope, r["provider"], r["model"]]
                row[0] += 1
                row[1] += int(status == "historical")
                row[2] += int(status == "unpriced")
                row[3] += int(status == "failed")
                if price is not None:
                    row[4] += price
                    total += price
                    counts["free" if price == 0 else "positive"] += 1
                if ms >= cutoff:
                    counts["detail"] += 1
                    dst.execute("""INSERT INTO calls(at_ms,scope,channel,provider,model,upstream,
                        input,output,cache_read,cache_write,failed,latency_ms,cost,source)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (ms, scope, channel, r["provider"], model, r["model"], *units, r["failed"],
                         r["latency_ms"], float(price) if price is not None else None, status))
            dst.executemany("INSERT INTO backfill VALUES(?,?,?,?,?,?,?,?)",
                            [(*k, *v[:4], float(v[4])) for k, v in stats.items()])
        if dst.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("history integrity check failed")
        return dict(counts, cost_usd=str(total), records=sum(v[0] for v in stats.values()))
    finally:
        src.close()
        dst.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "output", "schedule", "state"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.output, json.loads(args.schedule.read_text()),
                           json.loads(args.state.read_text()), dt.datetime.now(dt.timezone.utc))))
