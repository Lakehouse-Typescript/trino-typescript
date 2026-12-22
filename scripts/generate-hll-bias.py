"""Convert Airlift 451's Apache-2.0 HLL bias tables to TypeScript.

Usage: python3 scripts/generate-hll-bias.py /path/to/BiasCorrection.java
"""
import json
import re
import sys
from pathlib import Path


def read_table(source: str, name: str) -> list[list[float]]:
    match = re.search(r"double\[\]\[\] " + name + r" = \{(.*?)\n    \};", source, re.S)
    if match is None:
        raise ValueError(f"Missing table {name}")
    rows = re.findall(r"\{([^{}]+)\}", match.group(1))
    return [[float(value) for value in row.split(",") if value.strip()] for row in rows]


source = Path(sys.argv[1]).read_text()
print("// Generated from Airlift 451 BiasCorrection.java. See NOTICE.")
for name in ("RAW_ESTIMATES", "BIAS"):
    table = read_table(source, name)
    if len(table) != 13:
        raise ValueError(f"Unexpected table length for {name}")
    print(f"export const {name}: readonly (readonly number[])[] = [")
    for row in table:
        print("  " + json.dumps(row, separators=(",", ":")) + ",")
    print("];")
