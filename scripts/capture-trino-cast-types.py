"""Capture explicit cast compatibility from Trino 484.

Usage: python3 scripts/capture-trino-cast-types.py http://localhost:8080 test/fixtures/trino-484-cast-types.json
"""

import json
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TYPES = [
    "tinyint", "smallint", "integer", "bigint", "real", "double", "decimal(8,2)", "number",
    "boolean", "varchar", "char(3)", "json", "uuid", "varbinary", "date", "time(3)",
    "time(3) with time zone", "timestamp(3)", "timestamp(3) with time zone",
    "interval day to second", "interval year to month", "array(integer)", "array(varchar)",
    "map(integer,integer)", "row(integer)",
]


def request(url: str, sql: str | None = None) -> dict:
    headers = {"X-Trino-User": "fixture-capture", "X-Trino-Time-Zone": "UTC"}
    data = None if sql is None else sql.encode()
    with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=120) as response:
        return json.load(response)


def capture(pair: tuple[str, str]) -> tuple[str, str, bool]:
    source, target = pair
    page = request(base + "/v1/statement", f"SELECT TRY_CAST(CAST(NULL AS {source}) AS {target})")
    for _ in range(1000):
        if "error" in page:
            error = page["error"]["errorName"]
            if error != "TYPE_MISMATCH":
                raise RuntimeError(f"{source} to {target}: {error}")
            return source, target, False
        if "nextUri" not in page:
            return source, target, True
        page = request(page["nextUri"])
    raise RuntimeError("Trino returned too many pages")


base = sys.argv[1].rstrip("/")
version = request(base + "/v1/info")["nodeVersion"]["version"]
if version != "484":
    raise ValueError(f"Expected Trino 484, received {version}")
with ThreadPoolExecutor(max_workers=8) as executor:
    results = list(executor.map(capture, ((source, target) for source in TYPES for target in TYPES)))
allowed = {source: [target for current, target, valid in results if current == source and valid] for source in TYPES}
Path(sys.argv[2]).write_text(json.dumps({"referenceVersion": version, "types": TYPES, "allowed": allowed}, indent=2) + "\n")
print(f"Captured {len(results)} cast pairs from Trino {version}")
