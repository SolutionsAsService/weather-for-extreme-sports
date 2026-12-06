// Outrider server: serves ../site and a small logbook API backed by PostgreSQL (DATABASE_URL).
// The table is created on first use, so there is no migration step.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const SITE = path.join(__dirname, "..", "site");
const PORT = Number(process.env.PORT || 3000);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };
const SPORTS = new Set(["mtb", "climb", "para", "kite", "paddle", "run"]);

// ---------- database backends ----------
// libSQL over HTTPS (LIBSQL_URL + LIBSQL_AUTH_TOKEN, what a DevHub sqlite database injects) works from
// a function's sandbox. PostgreSQL (DATABASE_URL) is used when no libSQL database is attached.
let pool = null;
let ready = null;

function hranaBase() {
  // LIBSQL_HTTP_URL overrides the published DSN host when the platform advertises an address that
  // does not serve this database (the hosted DevHub advertises api.shadw.cloud).
  const u = process.env.LIBSQL_HTTP_URL || process.env.LIBSQL_URL;
  if (!u || !process.env.LIBSQL_AUTH_TOKEN) return null;
  const base = u.replace(/^libsql:\/\//, "https://");
  return (base.endsWith("/") ? base : base + "/") + "v2/pipeline";
}
const backend = () => (hranaBase() ? "libsql" : process.env.DATABASE_URL ? "postgres" : null);

const hArg = (v) => v == null ? { type: "null" } : Number.isInteger(v) ? { type: "integer", value: String(v) } : typeof v === "number" ? { type: "float", value: v } : { type: "text", value: String(v) };
const hVal = (c) => !c || c.type === "null" ? null : c.type === "integer" ? Number(c.value) : c.type === "float" ? Number(c.value) : c.value;

async function hrana(sql, params = []) {
  const res = await fetch(hranaBase(), { method: "POST", signal: AbortSignal.timeout(8000),
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LIBSQL_AUTH_TOKEN}` },
    body: JSON.stringify({ requests: [{ type: "execute", stmt: { sql, args: params.map(hArg) } }, { type: "close" }] }) });
  if (!res.ok) throw new Error(`libsql HTTP ${res.status}`);
  const out = (await res.json()).results[0];
  if (out.type === "error") throw new Error((out.error && out.error.message) || "libsql error");
  const r = out.response.result, cols = r.cols.map((c) => c.name);
  return { rows: r.rows.map((row) => Object.fromEntries(cols.map((n, i) => [n, hVal(row[i])]))), lastId: r.last_insert_rowid == null ? null : Number(r.last_insert_rowid) };
}

function pg() {
  if (!pool) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
      ssl: process.env.DATABASE_SSL === "require" ? { rejectUnauthorized: false } : undefined });
    pool.on("error", () => {});
  }
  return pool;
}
async function q(sql, params = []) {
  if (backend() === "libsql") return hrana(sql, params);
  const r = await pg().query(sql, params);
  return { rows: r.rows, lastId: r.rows[0] && r.rows[0].id != null ? Number(r.rows[0].id) : null };
}

const DDL = {
  libsql: [`CREATE TABLE IF NOT EXISTS readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      place TEXT NOT NULL, lat REAL, lon REAL, sport TEXT NOT NULL, verdict TEXT NOT NULL,
      temp_f REAL, feels_f REAL, wind_mph REAL, gust_mph REAL, rain_pct REAL, note TEXT NOT NULL DEFAULT '')`,
    "CREATE INDEX IF NOT EXISTS readings_logged_at ON readings (logged_at DESC)"],
  postgres: [`CREATE TABLE IF NOT EXISTS readings (
      id BIGSERIAL PRIMARY KEY, logged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      place TEXT NOT NULL, lat DOUBLE PRECISION, lon DOUBLE PRECISION, sport TEXT NOT NULL, verdict TEXT NOT NULL,
      temp_f REAL, feels_f REAL, wind_mph REAL, gust_mph REAL, rain_pct REAL, note TEXT NOT NULL DEFAULT '')`,
    "CREATE INDEX IF NOT EXISTS readings_logged_at ON readings (logged_at DESC)"]
};
function ensure() {
  const b = backend();
  if (!b) return Promise.reject(new Error("no database is attached (LIBSQL_URL or DATABASE_URL)"));
  if (!ready) ready = (async () => { for (const sql of DDL[b]) await q(sql); })().catch((e) => { ready = null; throw e; });
  return ready;
}
function target() {
  try { const u = new URL(backend() === "libsql" ? hranaBase() : process.env.DATABASE_URL); return `${u.hostname}${u.port ? ":" + u.port : ""}`; } catch (_) { return null; }
}
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const text = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

async function health() {
  const t0 = Date.now();
  try {
    await ensure();
    const r = (await q(backend() === "libsql" ? "SELECT 'SQLite ' || sqlite_version() AS v, (SELECT count(*) FROM readings) AS n" : "SELECT version() AS v, (SELECT count(*) FROM readings) AS n")).rows[0];
    return { code: 200, body: { status: "healthy", database: "connected", backend: backend(), engine: String(r.v).split(" on ")[0], rows: Number(r.n), roundTripMs: Date.now() - t0 } };
  } catch (e) {
    let addr = null;
    try { const h = target(); if (h) addr = (await require("dns").promises.lookup(h.split(":")[0])).address; } catch (d) { addr = String(d.code || d.message); }
    return { code: 503, body: { status: "degraded", resolved: addr, database: backend() ? "unreachable" : "not configured", message: String(e.message || e).slice(0, 120) + (e.cause ? ` [${e.cause.code || e.cause.message}]` : ""), backend: backend(), target: target(), roundTripMs: Date.now() - t0 } };
  }
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 8192) throw new Error("too large"); chunks.push(c); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function api(req, res, url) {
  if (url.pathname === "/api/health") { const h = await health(); return json(res, h.code, h.body); }
  if (url.pathname === "/api/readings" && req.method === "GET") {
    try {
      await ensure();
      const list = await q("SELECT id, logged_at, place, sport, verdict, temp_f, feels_f, wind_mph, gust_mph, rain_pct, note FROM readings ORDER BY id DESC LIMIT 12");
      const st = await q("SELECT count(*) AS total, count(CASE WHEN verdict='go' THEN 1 END) AS go, count(CASE WHEN verdict='marginal' THEN 1 END) AS marginal, count(CASE WHEN verdict='nogo' THEN 1 END) AS nogo, count(DISTINCT place) AS places, round(avg(wind_mph)::numeric, 1) AS avg_wind FROM readings".replace("::numeric", backend() === "libsql" ? "" : "::numeric"));
      const n = (v) => (v == null ? 0 : Number(v)), r0 = st.rows[0];
      return json(res, 200, { readings: list.rows.map((x) => ({ ...x, logged_at: new Date(x.logged_at).toISOString() })), stats: { total: n(r0.total), go: n(r0.go), marginal: n(r0.marginal), nogo: n(r0.nogo), places: n(r0.places), avg_wind: r0.avg_wind == null ? null : Number(r0.avg_wind) } });
    } catch (e) { return json(res, 503, { error: "database unavailable" }); }
  }
  if (url.pathname === "/api/readings" && req.method === "POST") {
    let b;
    try { b = await readBody(req); } catch (_) { return json(res, 400, { error: "bad request" }); }
    const place = text(b.place, 80), sport = text(b.sport, 12), verdict = text(b.verdict, 10);
    if (!place || !SPORTS.has(sport) || !["go", "marginal", "nogo"].includes(verdict)) return json(res, 400, { error: "place, sport and verdict are required" });
    try {
      await ensure();
      const r = await q(
        backend() === "libsql"
          ? "INSERT INTO readings (place, lat, lon, sport, verdict, temp_f, feels_f, wind_mph, gust_mph, rain_pct, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
          : "INSERT INTO readings (place, lat, lon, sport, verdict, temp_f, feels_f, wind_mph, gust_mph, rain_pct, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
        [place, num(b.lat, -90, 90), num(b.lon, -180, 180), sport, verdict, num(b.temp, -100, 160), num(b.feels, -100, 160), num(b.wind, 0, 250), num(b.gust, 0, 300), num(b.rain, 0, 100), text(b.note, 140)]);
      return json(res, 201, { saved: true, id: r.lastId });
    } catch (e) { return json(res, 503, { error: "database unavailable" }); }
  }
  return json(res, 404, { error: "not found" });
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(SITE, path.normalize(p));
  if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      return fs.readFile(path.join(SITE, "404.html"), (e2, nf) => { res.writeHead(404, { "content-type": TYPES[".html"] }); res.end(nf || "Not found"); });
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "public, max-age=300" });
    res.end(buf);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) return api(req, res, url).catch(() => json(res, 500, { error: "server error" }));
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  serveStatic(req, res, url);
}).listen(PORT, () => {
  console.log(`outrider listening on ${PORT}`);
  health().then((h) => console.log("database check:", JSON.stringify(h.body)));
});
