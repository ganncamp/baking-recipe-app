#!/usr/bin/env python3
"""Baking recipe app: recipes in grams with baker's percentages.

Standard library only. Start with ./start.sh (local) or `python3 app.py`.
Login credentials come from the APP_USERNAME and APP_PASSWORD environment variables.
"""
import json
import math
import os
import re
import secrets
import sqlite3
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
DB_PATH = Path(os.environ.get("DB_PATH", BASE / "data" / "recipes.db"))
MAX_BODY = 1_000_000
MAX_GRAMS = 10_000_000
SESSION_COOKIE = "session"
SESSIONS = {}

STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}

# (name, kind). kind is flour, liquid, or other. Hydration = liquids / total flour.
INGREDIENTS = [
    ("All-purpose flour", "flour"),
    ("Bread flour", "flour"),
    ("00 flour", "flour"),
    ("Whole wheat flour", "flour"),
    ("Water", "liquid"),
    ("Milk", "liquid"),
    ("Eggs", "other"),
    ("Butter", "other"),
    ("Olive oil", "other"),
    ("Sugar", "other"),
    ("Salt", "other"),
    ("Instant yeast", "other"),
    ("Sourdough starter", "other"),
]

# (name, notes, [(ingredient, grams)])
SEED_RECIPES = [
    ("Country sourdough", "Long cold ferment. Bake in a preheated Dutch oven.",
     [("Bread flour", 900), ("Whole wheat flour", 100), ("Water", 750), ("Salt", 20), ("Sourdough starter", 200)]),
    ("Focaccia", "High hydration. Dimple the dough and pour olive oil over before baking.",
     [("Bread flour", 1000), ("Water", 800), ("Olive oil", 50), ("Salt", 22), ("Instant yeast", 4)]),
    ("Sandwich loaf", "Soft crumb, good for toast.",
     [("Bread flour", 1000), ("Water", 650), ("Sugar", 60), ("Butter", 50), ("Salt", 20), ("Instant yeast", 10)]),
    ("Brioche", "Enriched dough. Mix long, chill overnight before shaping.",
     [("Bread flour", 1000), ("Milk", 250), ("Eggs", 500), ("Butter", 500), ("Sugar", 120), ("Salt", 20), ("Instant yeast", 20)]),
    ("Neapolitan pizza dough", "Use within 24 hours for the best stretch.",
     [("00 flour", 1000), ("Water", 620), ("Salt", 28), ("Instant yeast", 2), ("Olive oil", 20)]),
    ("Shortbread", "No liquid. Chill the dough before cutting.",
     [("All-purpose flour", 1000), ("Butter", 660), ("Sugar", 330), ("Salt", 10)]),
]


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    conn = connect()
    with conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS ingredients (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL CHECK (kind IN ('flour', 'liquid', 'other'))
            );
            CREATE TABLE IF NOT EXISTS recipes (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                notes TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS recipe_ingredients (
                recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
                ingredient_id INTEGER NOT NULL REFERENCES ingredients(id),
                grams REAL NOT NULL CHECK (grams > 0),
                position INTEGER NOT NULL,
                PRIMARY KEY (recipe_id, ingredient_id)
            );
            """
        )
        conn.executemany("INSERT OR IGNORE INTO ingredients (name, kind) VALUES (?, ?)", INGREDIENTS)
        if conn.execute("SELECT COUNT(*) FROM recipes").fetchone()[0] == 0:
            ids = {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM ingredients")}
            for name, notes, items in SEED_RECIPES:
                rid = conn.execute("INSERT INTO recipes (name, notes) VALUES (?, ?)", (name, notes)).lastrowid
                for pos, (ing, grams) in enumerate(items):
                    conn.execute(
                        "INSERT INTO recipe_ingredients (recipe_id, ingredient_id, grams, position) VALUES (?, ?, ?, ?)",
                        (rid, ids[ing], grams, pos),
                    )
    conn.close()


def derive(items):
    """items: list of dicts with name, kind, grams. Adds baker's percent; returns totals."""
    flour_total = sum(i["grams"] for i in items if i["kind"] == "flour")
    liquid_total = sum(i["grams"] for i in items if i["kind"] == "liquid")
    out = []
    for i in items:
        pct = (i["grams"] / flour_total * 100) if flour_total else 0
        out.append({"name": i["name"], "kind": i["kind"], "grams": round(i["grams"], 1), "percent": round(pct, 1)})
    hydration = round(liquid_total / flour_total * 100, 1) if flour_total else 0
    return {"ingredients": out, "flour_total": round(flour_total, 1), "hydration": hydration}


def load_items(conn, recipe_id):
    rows = conn.execute(
        """SELECT i.name, i.kind, ri.grams FROM recipe_ingredients ri
           JOIN ingredients i ON i.id = ri.ingredient_id
           WHERE ri.recipe_id = ? ORDER BY ri.position""",
        (recipe_id,),
    ).fetchall()
    return [{"name": r["name"], "kind": r["kind"], "grams": r["grams"]} for r in rows]


def load_recipe(conn, recipe_id):
    row = conn.execute("SELECT id, name, notes FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
    if row is None:
        raise ApiError(404, "Recipe not found")
    items = load_items(conn, recipe_id)
    return {"id": row["id"], "name": row["name"], "notes": row["notes"], "raw": items, **derive(items)}


def public_recipe(recipe):
    return {k: v for k, v in recipe.items() if k != "raw"}


def positive_number(value, label, maximum=MAX_GRAMS):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ApiError(400, f"{label} must be a number")
    if value <= 0:
        raise ApiError(400, f"{label} must be greater than zero")
    if value > maximum:
        raise ApiError(400, f"{label} must be at most {maximum}")
    return float(value)


def scale_recipe(recipe, body):
    mode = body.get("mode")
    target = next((i for i in recipe["raw"] if i["name"] == body.get("ingredient")), None)
    if target is None:
        raise ApiError(400, "Ingredient is not in this recipe")
    if mode == "amount":
        amount = positive_number(body.get("amount"), "Amount")
        factor = amount / target["grams"]
        scaled = [{**i, "grams": i["grams"] * factor} for i in recipe["raw"]]
    elif mode == "percent":
        if target["kind"] == "flour":
            raise ApiError(400, "Percentage mode applies to non-flour ingredients")
        percent = positive_number(body.get("percent"), "Percentage", 1000)
        new_grams = recipe["flour_total"] * percent / 100
        scaled = [{**i, "grams": new_grams if i is target else i["grams"]} for i in recipe["raw"]]
    else:
        raise ApiError(400, "Mode must be 'amount' or 'percent'")
    return {"id": recipe["id"], "name": recipe["name"], **derive(scaled)}


def validate_recipe(conn, body):
    name = body.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ApiError(400, "Name is required")
    name = name.strip()
    if len(name) > 100:
        raise ApiError(400, "Name must be at most 100 characters")
    notes = body.get("notes", "")
    if not isinstance(notes, str) or len(notes) > 2000:
        raise ApiError(400, "Notes must be text of at most 2000 characters")
    items = body.get("ingredients")
    if not isinstance(items, list) or not items:
        raise ApiError(400, "At least one ingredient is required")
    known = {r["name"]: r for r in conn.execute("SELECT id, name, kind FROM ingredients")}
    seen = set()
    clean = []
    for item in items:
        if not isinstance(item, dict) or item.get("name") not in known:
            raise ApiError(400, "Each ingredient must be chosen from the recognized list")
        if item["name"] in seen:
            raise ApiError(400, f"{item['name']} appears more than once")
        seen.add(item["name"])
        grams = positive_number(item.get("grams"), f"Grams for {item['name']}")
        clean.append((known[item["name"]]["id"], grams, known[item["name"]]["kind"]))
    if not any(kind == "flour" for _, _, kind in clean):
        raise ApiError(400, "A recipe needs at least one flour")
    return name, notes, clean


def save_recipe(conn, recipe_id, name, notes, items):
    with conn:
        if recipe_id is None:
            recipe_id = conn.execute("INSERT INTO recipes (name, notes) VALUES (?, ?)", (name, notes)).lastrowid
        else:
            conn.execute("UPDATE recipes SET name = ?, notes = ? WHERE id = ?", (name, notes, recipe_id))
            conn.execute("DELETE FROM recipe_ingredients WHERE recipe_id = ?", (recipe_id,))
        for pos, (ing_id, grams, _kind) in enumerate(items):
            conn.execute(
                "INSERT INTO recipe_ingredients (recipe_id, ingredient_id, grams, position) VALUES (?, ?, ?, ?)",
                (recipe_id, ing_id, grams, pos),
            )
    return recipe_id


RECIPE_PATH = re.compile(r"^/api/recipes/(\d+)$")
SCALE_PATH = re.compile(r"^/api/recipes/(\d+)/scale$")


class Handler(BaseHTTPRequestHandler):
    server_version = "BakingApp/1.0"

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    def do_DELETE(self):
        self.route("DELETE")

    def route(self, method):
        parsed = urlparse(self.path)
        try:
            if parsed.path.startswith("/api/"):
                self.handle_api(method, parsed.path, parse_qs(parsed.query))
            elif method == "GET" and parsed.path in STATIC_FILES:
                self.serve_static(parsed.path)
            elif method == "GET":
                raise ApiError(404, "Not found")
            else:
                raise ApiError(405, "Method not allowed")
        except ApiError as err:
            self.send_json(err.status, {"error": err.message})
        except Exception as err:  # keep the server alive; report a generic error
            self.log_error("Unhandled error: %r", err)
            self.send_json(500, {"error": "Internal server error"})

    # ---- helpers
    def send_json(self, status, payload, headers=None):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def serve_static(self, path):
        filename, content_type = STATIC_FILES[path]
        data = (STATIC / filename).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(400, "Invalid Content-Length")
        if length > MAX_BODY:
            raise ApiError(413, "Request body too large")
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            raise ApiError(400, "Body must be valid JSON")
        if not isinstance(body, dict):
            raise ApiError(400, "Body must be a JSON object")
        return body

    def current_user(self):
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        morsel = cookie.get(SESSION_COOKIE)
        return SESSIONS.get(morsel.value) if morsel else None

    def require_user(self):
        user = self.current_user()
        if user is None:
            raise ApiError(401, "Log in to do this")
        return user

    # ---- API
    def handle_api(self, method, path, query):
        if path == "/api/me" and method == "GET":
            return self.send_json(200, {"user": self.current_user()})
        if path == "/api/login" and method == "POST":
            return self.login(self.read_body())
        if path == "/api/logout" and method == "POST":
            cookie = SimpleCookie(self.headers.get("Cookie", ""))
            morsel = cookie.get(SESSION_COOKIE)
            if morsel:
                SESSIONS.pop(morsel.value, None)
            return self.send_json(200, {"user": None}, {"Set-Cookie": f"{SESSION_COOKIE}=; Path=/; Max-Age=0"})

        conn = connect()
        try:
            self.handle_data_api(conn, method, path, query)
        finally:
            conn.close()

    def login(self, body):
        expected_user = os.environ.get("APP_USERNAME")
        expected_pass = os.environ.get("APP_PASSWORD")
        if not expected_user or not expected_pass:
            raise ApiError(503, "Login is not configured on this server")
        user, password = body.get("username"), body.get("password")
        ok = (
            isinstance(user, str)
            and isinstance(password, str)
            and secrets.compare_digest(user.encode(), expected_user.encode())
            and secrets.compare_digest(password.encode(), expected_pass.encode())
        )
        if not ok:
            raise ApiError(401, "Wrong username or password")
        token = secrets.token_urlsafe(32)
        SESSIONS[token] = user
        self.send_json(200, {"user": user}, {"Set-Cookie": f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax"})

    def handle_data_api(self, conn, method, path, query):
        if path == "/api/ingredients" and method == "GET":
            rows = conn.execute("SELECT name, kind FROM ingredients ORDER BY name").fetchall()
            return self.send_json(200, {"ingredients": [dict(r) for r in rows]})

        if path == "/api/search" and method == "GET":
            name = (query.get("ingredient") or [""])[0]
            if not conn.execute("SELECT 1 FROM ingredients WHERE name = ?", (name,)).fetchone():
                raise ApiError(400, "Choose an ingredient from the recognized list")
            rows = conn.execute(
                """SELECT DISTINCT r.id FROM recipes r
                   JOIN recipe_ingredients ri ON ri.recipe_id = r.id
                   JOIN ingredients i ON i.id = ri.ingredient_id
                   WHERE i.name = ? ORDER BY r.name""",
                (name,),
            ).fetchall()
            return self.send_json(200, {"ingredient": name, "recipes": [self.summary(conn, r["id"]) for r in rows]})

        if path == "/api/recipes" and method == "GET":
            rows = conn.execute("SELECT id FROM recipes ORDER BY name").fetchall()
            return self.send_json(200, {"recipes": [self.summary(conn, r["id"]) for r in rows]})

        if path == "/api/recipes" and method == "POST":
            self.require_user()
            name, notes, items = validate_recipe(conn, self.read_body())
            rid = save_recipe(conn, None, name, notes, items)
            return self.send_json(201, public_recipe(load_recipe(conn, rid)))

        match = SCALE_PATH.match(path)
        if match and method == "POST":
            recipe = load_recipe(conn, int(match.group(1)))
            return self.send_json(200, scale_recipe(recipe, self.read_body()))

        match = RECIPE_PATH.match(path)
        if match:
            rid = int(match.group(1))
            if method == "GET":
                return self.send_json(200, public_recipe(load_recipe(conn, rid)))
            if method == "PUT":
                self.require_user()
                load_recipe(conn, rid)
                name, notes, items = validate_recipe(conn, self.read_body())
                save_recipe(conn, rid, name, notes, items)
                return self.send_json(200, public_recipe(load_recipe(conn, rid)))
            if method == "DELETE":
                self.require_user()
                load_recipe(conn, rid)
                with conn:
                    conn.execute("DELETE FROM recipes WHERE id = ?", (rid,))
                return self.send_json(200, {"deleted": rid})

        raise ApiError(404, "Not found")

    def summary(self, conn, recipe_id):
        recipe = load_recipe(conn, recipe_id)
        return {
            "id": recipe["id"],
            "name": recipe["name"],
            "hydration": recipe["hydration"],
            "ingredient_count": len(recipe["ingredients"]),
        }


def main():
    init_db()
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "3000"))
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"Baking recipe app on http://{host}:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
