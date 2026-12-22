"""Refresh SQL result fixtures from a Trino coordinator.

Usage: python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484.json
"""
import json
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def request(url: str, sql: str | None = None, language: str | None = None, capabilities: list[str] | None = None, time_zone: str = "UTC") -> dict:
    headers = {
        "X-Trino-User": "fixture-capture",
        "X-Trino-Time-Zone": time_zone,
        "X-Trino-Client-Capabilities": ",".join(["PARAMETRIC_DATETIME", "PARAMETRIC_INTERVAL", "NUMBER", *(capabilities or [])]),
    }
    if language is not None:
        headers["X-Trino-Language"] = language
    data = None if sql is None else sql.encode()
    with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=60) as response:
        return json.load(response)


def capture(base: str, case: dict) -> dict:
    sql = case["sql"]
    comparison = {key: case[key] for key in ("maxUlps", "absoluteTolerance", "relativeTolerance", "wktTolerance", "language", "clientCapabilities", "timeZone") if key in case}
    page = request(base + "/v1/statement", sql, case.get("language"), case.get("clientCapabilities"), case.get("timeZone", "UTC"))
    columns = []
    rows = []
    for _ in range(1000):
        if "error" in page:
            error = page["error"]
            return {
                "sql": sql,
                **comparison,
                "error": error["errorName"],
                "errorCode": error["errorCode"],
                "errorType": error["errorType"],
            }
        columns = page.get("columns", columns)
        rows.extend(page.get("data", []))
        if "nextUri" not in page:
            return {
                "sql": sql,
                **comparison,
                "columns": [{"name": column["name"], "type": column["type"]} for column in columns],
                "rows": rows,
            }
        page = request(page["nextUri"], language=case.get("language"))
    raise RuntimeError("Trino returned too many pages")


base = sys.argv[1].rstrip("/")
destination = Path(sys.argv[2])
fixture = json.loads(destination.read_text())
version = request(base + "/v1/info")["nodeVersion"]["version"]
if version != fixture["referenceVersion"]:
    raise ValueError(f"Expected Trino {fixture['referenceVersion']}, received {version}")
with ThreadPoolExecutor(max_workers=4) as executor:
    cases = list(executor.map(lambda case: capture(base, case), fixture["cases"]))
destination.write_text(json.dumps({"referenceVersion": version, "cases": cases}, indent=2, ensure_ascii=False) + "\n")
print(f"Captured {len(cases)} queries from Trino {version}")
