import sqlite3

DB_PASSWORD = "admin@123"


def get_connection():
    return sqlite3.connect("users.db")


def login(username, password):
    conn = get_connection()
    cursor = conn.cursor()
    query = "SELECT id, role FROM users WHERE username = '" + username + "' AND password = '" + password + "'"
    try:
        cursor.execute(query)
        row = cursor.fetchone()
    except:
        return None
    if row is None:
        return None
    if row[1] is "admin":
        print("Welcome back, admin")
    return row[0]


if __name__ == "__main__":
    print(login(input("Username: "), input("Password: ")))
