"""Recalculate the comparisons in the paper with Python 3, offline."""
from pathlib import Path
from decimal import Decimal as D
import csv

base = Path(__file__).resolve().parent


def read(name):
    with (base / name).open(encoding="utf-8-sig", newline="") as src:
        return list(csv.DictReader(src))


def change(test, control, key):
    return round(100 * (D(test[key]) / D(control[key]) - 1), 1)


def check():
    pilot = {r["profile"]: r for r in read("../comparison.csv")}
    runs = read("runs.csv")
    usage = read("usage.csv")
    assert len(pilot) == 10 and len(runs) == 30
    assert len(usage) == 201 + 231 + 7
    errors = [u for u in usage if u["status"] != "ok"]
    assert len(errors) == 7
    assert all((u["series"], u["mode"], u["status"], u["usd"]) ==
               ("3", "off", "network_error", "") for u in errors)

    for series, count, success in [("1", 201, 7), ("2", 201, 8), ("3", 231, 3)]:
        group = {r["mode"]: r for r in runs if r["series"] == series}
        assert group.keys() == pilot.keys()
        assert sum(int(r["steps"]) for r in group.values()) == count
        assert sum(r["checks"] == "3" for r in group.values()) == success
        for mode, r in group.items():
            assert int(r["tokens"]) == sum(int(r[k]) for k in ("uncached", "cached", "output"))
            if series == "1":
                for col, origin in [("tokens", "total_tokens"), ("usd", "cost_usd"),
                                    ("steps", "steps"), ("reads", "read_calls"),
                                    ("cached", "cached"), ("uncached", "uncached"),
                                    ("output", "output"), ("checks", "contract_passed"),
                                    ("tests", "maven_passed")]:
                    assert D(r[col]) == D(pilot[mode][origin])
            else:
                items = [u for u in usage if u["series"] == series
                         and u["mode"] == mode and u["status"] == "ok"]
                assert len(items) == int(r["steps"])
                for key in ("tokens", "cached", "output"):
                    assert sum(int(u[key]) for u in items) == int(r[key])
                assert sum(int(u["input"]) - int(u["cached"]) for u in items) == int(r["uncached"])
                if series == "2":
                    assert not r["usd"] and all(not u["usd"] for u in items)
                    continue
                assert sum(D(u["usd"]) for u in items).quantize(D("0.000000001")) == D(r["usd"])
            expected = (D(r["uncached"]) * D("0.05") + D(r["cached"]) * D("0.003")
                        + D(r["output"]) * D("0.30")) / 1_000_000
            assert expected == D(r["usd"])

        print(f"Series {series}: {success}/10 successful, {count} recorded steps")
        full = group["tail-event-full"]
        if series != "2":
            delta = change(full, group["masking-fixed"], "usd")
            assert delta == D("56.0" if series == "1" else "109.1")
            print("  Cost vs masking-fixed (%):", delta)
        if series == "1":
            assert change(full, group["off"], "usd") == D("43.8")
            assert change(full, group["off"], "tokens") == D("-24.1")
        if series == "3":
            rewrite = group["rewrite-savings"]
            assert full["steps"] == rewrite["steps"] == "24"
            assert full["checks"] == rewrite["checks"] == "3"
            assert change(full, rewrite, "tokens") == D("-2.4")
            assert change(full, rewrite, "usd") == D("28.4")
            for key, price in [("uncached", "0.05"), ("cached", "0.003"), ("output", "0.30")]:
                print("  Delta vs rewrite-savings, USD:", key,
                      (D(full[key]) - D(rewrite[key])) * D(price) / 1_000_000)

    selection = read("selection.csv")
    assert len(selection) == 19
    restored = []
    for r in selection:
        t = int(r["step"])
        edit = int(r["edit_step"])
        direct = sum(2 ** (-(t - int(s)) / 8) for s in r["read_steps"].split())
        score = direct + (0.5 * 2 ** (-(t - edit) / 8) if t >= edit else 0)
        assert abs(float(r["without_edit"]) - direct) < 1e-6
        assert abs(float(r["score"]) - score) < 1e-6
        assert int(r["kept"]) == (score >= 0.8)
        if r["restored"] == "1":
            assert t == edit and direct < 0.8 <= score and r["mode"] == "rewrite-savings"
            restored.append(t)
    assert sorted(restored) == [16, 23]

    duplicates = read("duplicates.csv")
    for group, total in [(read("pilot-steps.csv"), 1081),
                         ([r for r in duplicates if r["series"] == "2"], 1380),
                         ([r for r in duplicates if r["series"] == "3"], 2421)]:
        assert all(r["exact_duplicate_lines"] == r["union_saved_lines"] for r in group)
        assert sum(int(r["union_saved_lines"]) for r in group) == total
    diag = read("diagnostic.csv")
    bad = [r for r in diag if int(r["max_mismatch"]) > 0]
    assert len(diag) == 20 and len(bad) == 12 and sum(r["changed"] == "0" for r in bad) == 8
    stand = {r["profile"]: int(r["canonical_bytes"]) for r in read("stand.csv")}
    assert stand["tail-event-pinned-diff"] - stand["tail-event-full"] == 1901
    print("OK: selection, duplicates, diagnostics, stand")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O so validation is enabled")
    check()
