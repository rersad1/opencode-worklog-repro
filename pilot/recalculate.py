"""Recompute the ten-profile table from the published, allowlisted usage rows."""
from csv import DictReader
from decimal import Decimal
from pathlib import Path

root = Path(__file__).parent
rows = list(DictReader((root / "comparison.csv").open(newline="")))
assert len(rows) == 10
assert sum(int(x["maven_passed"]) == 17 and int(x["contract_passed"]) == 3 for x in rows) == 7

def total(name):
    with (root / "usage" / (name + ".csv")).open(newline="") as stream:
        requests = list(DictReader(stream))
    assert list(map(int, (x["request"] for x in requests))) == list(range(1, len(requests) + 1))
    known = [r for r in requests if r["cost_usd"] != ""]
    counts = {c: sum(int(r[c]) for r in known) for c in ("input_tokens", "cached_input_tokens",
                                                        "output_tokens", "total_tokens")}
    cost = sum((Decimal(r["cost_usd"]) for r in known), Decimal(0))
    return counts, cost, requests, known

means = {}
for row in rows:
    name = row["profile"]
    counts, cost, requests, known = total(name)
    assert len(known) == len(requests) == int(row["requests"]), name
    for data, expected in (("input_tokens", "input"), ("cached_input_tokens", "cached"),
                           ("output_tokens", "output"), ("total_tokens", "total_tokens")):
        assert counts[data] == int(row[expected]), (name, data)
    assert counts["input_tokens"] - counts["cached_input_tokens"] == int(row["uncached"]), name
    assert cost.quantize(Decimal("0.000000001")) == Decimal(row["cost_usd"]), name
    assert sum(int(x["cached_input_tokens"]) > 0 for x in known) == int(row["cache_hits"]), name
    means[name] = counts, cost

def percent(value, baseline):
    return (Decimal(value) / Decimal(baseline) - 1) * 100

base, base_cost = means["off"]
print("profile                 total tokens  uncached input  known cost, USD   tokens vs off  cost vs off")
for name in ("off", "masking-fixed", "tail-event-full"):
    c, cost = means[name]
    print(f"{name:23}{c['total_tokens']:13,}{c['input_tokens'] - c['cached_input_tokens']:16,}"
          f"{cost:17.9f}{percent(c['total_tokens'], base['total_tokens']):14.1f}%{percent(cost, base_cost):11.1f}%")
partial, cost, retry, known = total("tail-event-full-attempt-1")
unknown = [(int(r["request"]), int(r["http_status"])) for r in retry if r["cost_usd"] == ""]
assert unknown == [(6, 429)] and len(known) == 17
assert partial["total_tokens"] == 206018 and cost.quantize(Decimal("0.000000001")) == Decimal("0.006245624")
print(f"First tail-event-full attempt: {partial['total_tokens']:,} known tokens, USD {cost:.9f}; request 6 "
      "(HTTP 429) has unknown tokens and cost, not zero.")
print("All 10 published profiles match their recorded usage; 7/10 passed the pilot success criteria.")
