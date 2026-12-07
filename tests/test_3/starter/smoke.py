import sqlite3
import unittest

from migrate import migrate


class MigrationTest(unittest.TestCase):
    def test_normalizes_legacy_row(self):
        with sqlite3.connect(":memory:") as db:
            db.executescript(
                "PRAGMA user_version=1;"
                "CREATE TABLE products(id INTEGER PRIMARY KEY,sku TEXT,quantity INTEGER);"
                "INSERT INTO products VALUES(7,' ab-1 ',NULL),(9,' cd-2 ',5);"
            )
            migrate(db)
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(
                db.execute("SELECT * FROM products ORDER BY id").fetchall(),
                [(7, "AB-1", 0), (9, "CD-2", 5)],
            )
            migrate(db)
            self.assertEqual(
                db.execute("SELECT product_id,delta FROM inventory_events ORDER BY product_id").fetchall(),
                [(7, 0), (9, 5)],
            )


    def test_invalid_rows_leave_version_and_data_unchanged(self):
        for rows in (
            [(3, "item-A", 2), (9, " ", 1)],
            [(3, "item-A", 2), (9, "item-B", -1)],
            [(3, "item-A", 2), (9, " ITEM-a ", 0)],
        ):
            with self.subTest(rows=rows), sqlite3.connect(":memory:") as db:
                db.executescript(
                    "PRAGMA user_version=1;"
                    "CREATE TABLE products(id INTEGER PRIMARY KEY,sku TEXT,quantity INTEGER);"
                )
                db.executemany("INSERT INTO products VALUES(?,?,?)", rows)
                db.commit()
                with self.assertRaises(Exception):
                    migrate(db)
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (1,))
                self.assertEqual(db.execute("SELECT * FROM products ORDER BY id").fetchall(), rows)
                self.assertIsNone(db.execute(
                    "SELECT name FROM sqlite_master WHERE name='inventory_events'"
                ).fetchone())

if __name__ == "__main__":
    unittest.main()
