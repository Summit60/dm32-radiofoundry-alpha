"""SQLite stand-in for D1 for the local preview and integration tests.
Only invoked locally; SQL comes from the Worker code, never from HTTP clients.
"""
import json, sqlite3, sys
from pathlib import Path

db = sqlite3.connect(sys.argv[1])
db.row_factory = sqlite3.Row
db.executescript(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8-sig"))

def statement(spec):
    cur = db.execute(spec["sql"], spec.get("params", []))
    results = [dict(x) for x in cur.fetchall()] if cur.description else []
    return {"results": results, "success": True, "meta": {"changes": max(0, cur.rowcount)}}

for line in sys.stdin:
    try:
        req = json.loads(line)
        db.execute("BEGIN IMMEDIATE")
        results = [statement(x) for x in req["statements"]]
        db.commit()
        print(json.dumps({"id": req["id"], "results": results}, ensure_ascii=True), flush=True)
    except Exception as e:
        db.rollback()
        print(json.dumps({"id": req.get("id"), "error": str(e)}), flush=True)
