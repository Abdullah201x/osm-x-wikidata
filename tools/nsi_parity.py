"""
Compares pipeline/nsi.py with NSI's own matcher. Run after porting an upstream change:

  bun tools/build_nsi_index.ts --parity parity.json
  python tools/nsi_parity.py parity.json
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from pipeline.nsi import load_nsi  # noqa: E402


def main(path: str) -> int:
    with open(path, encoding="utf-8") as f:
        cases = json.load(f)
    matcher = load_nsi().matcher
    different = 0
    for k, v, name, country, expected in cases:
        ours = [[h["match"], h.get("itemID"), h.get("kv")] for h in matcher.match(k, v, name, country)]
        if ours != expected:
            different += 1
            if different <= 20:
                print(json.dumps({"kind": f"{k}/{v}", "name": name, "in": country, "nsi": expected, "ours": ours}))
    print(f"{len(cases) - different:,} of {len(cases):,} answers are the same.")
    return 1 if different else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main(sys.argv[1]))
