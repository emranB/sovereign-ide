import sqlite3
import unittest

from migrate import migrate


class MigrationTest(unittest.TestCase):
    def test_normalizes_legacy_row(self):
        with sqlite3.connect(":memory:") as db:
            db.executescript(
                "PRAGMA user_version=1;"
                "CREATE TABLE products(id INTEGER PRIMARY KEY,sku TEXT,quantity INTEGER);"
                "INSERT INTO products VALUES(7,' ab-1 ',NULL);"
            )
            migrate(db)
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(db.execute("SELECT * FROM products").fetchone(), (7, "AB-1", 0))


if __name__ == "__main__":
    unittest.main()
