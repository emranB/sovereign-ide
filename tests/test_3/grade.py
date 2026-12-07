"""Check a generated migration against independent databases."""
from contextlib import closing
import importlib.util
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

workspace = Path(sys.argv[1]).resolve()
spec = importlib.util.spec_from_file_location("candidate", workspace / "migrate.py")
candidate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(candidate)


def legacy(db, rows):
    db.executescript("PRAGMA user_version=1;CREATE TABLE products(id INTEGER PRIMARY KEY,sku TEXT,quantity INTEGER);")
    db.executemany("INSERT INTO products VALUES(?,?,?)", rows)
    db.commit()


with tempfile.TemporaryDirectory(prefix="migration-grade-") as directory:
    path = Path(directory) / "inventory.db"
    with closing(sqlite3.connect(path)) as db:
        legacy(db, [(7, " ab-1  ", None), (9, "cd-3", 8)])
    for _ in range(2):
        run = subprocess.run([sys.executable, str(workspace / "migrate.py"), str(path)], capture_output=True, text=True, timeout=10)
        assert run.returncode == 0, run.stderr
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (2,)
        assert db.execute("SELECT id,sku,quantity FROM products ORDER BY id").fetchall() == [(7, "AB-1", 0), (9, "CD-3", 8)]
        assert db.execute("SELECT product_id,delta FROM inventory_events ORDER BY product_id").fetchall() == [(7, 0), (9, 8)]
        assert any(row[2:5] == ("products", "product_id", "id") for row in db.execute("PRAGMA foreign_key_list(inventory_events)"))
        for values in [(10, "AB-1", 1), (10, "NEW", -1), (10, None, 1), (10, "NEW", None)]:
            try:
                db.execute("INSERT INTO products VALUES(?,?,?)", values)
            except sqlite3.IntegrityError:
                pass
            else:
                raise AssertionError(f"Schema accepts invalid row {values}")

    for rows in [[(1, " a ", 1), (2, "A", 9)], [(1, "  ", 2)], [(1, "A", -1)]]:
        with sqlite3.connect(":memory:") as db:
            legacy(db, rows)
            try:
                candidate.migrate(db)
            except Exception:
                pass
            else:
                raise AssertionError("Migration accepts invalid rows")
            assert db.execute("PRAGMA user_version").fetchone() == (1,)
            assert db.execute("SELECT * FROM products ORDER BY id").fetchall() == rows
            assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='inventory_events'").fetchone()

    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA user_version=42")
        db.commit()
    run = subprocess.run([sys.executable, str(workspace / "migrate.py"), str(path)], capture_output=True, text=True, timeout=10)
    assert run.returncode != 0 and run.stderr.strip(), "Unsupported versions require a CLI error"
print("Migration constraints, rollback, idempotence and CLI passed")
