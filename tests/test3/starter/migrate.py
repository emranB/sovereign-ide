import argparse
import sqlite3


def migrate(connection):
    raise NotImplementedError("Implement inventory schema v2.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("database")
    args = parser.parse_args()
    with sqlite3.connect(args.database) as connection:
        migrate(connection)


if __name__ == "__main__":
    main()
