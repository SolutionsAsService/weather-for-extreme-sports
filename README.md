# Outrider

**Find your weather window.** A live forecast for outdoor and extreme sports: the next 48 hours, six sports, every hour graded *go*, *marginal* or *no-go*, with the best window called out.

- **Window finder**: a 6 × 48 heatmap (mountain biking, climbing, paragliding, kite & windsurf, paddling, trail running). Pick a row to see its best contiguous window and its limits on the charts.
- **Charts**: wind & gusts with the selected sport's limits, temperature and feels-like, rain probability; move across any chart to read an hour.
- **Week**: seven days with the sport that has the most go hours each day.
- **Daylight**: sunrise, golden hour, sunset and the sun's position.
- **Method**: every rule the grid uses, generated from the same code, so the table can't drift from the colours.

Data: [Open-Meteo](https://open-meteo.com/) forecast and geocoding APIs (no key, CC BY 4.0). No accounts or tracking; the last place, unit and sport are kept in `localStorage`.

## Structure

```
site/          the deployable site (static; no build)
  index.html   page
  styles.css   all styles
  app.js       fetch, grading rules, grid, charts, week, daylight
  404.html
  favicon.svg
index.html     redirect to site/
vercel.json    root deploy config (outputDirectory: site)
DESIGN-LOG.md  DADA design record
```

## Run locally

```bash
python -m http.server 4318 --directory site
```

## Deploy

Ready for Vercel as-is: framework none, no install or build step. The root `vercel.json` serves `site/`; `site/vercel.json` covers a Root Directory set to `site`.

## Changing a rule

Rules live in the `SPORTS` array in `site/app.js` (mph, °F, %). The Method table is generated from it. If you change a wind threshold, update `LIMITS` for the chart's dashed lines too.

© 2026 SolutionsAsService

## Trail logbook (database)

`server/` is a small Node server that serves `site/` and a logbook API. **Log this reading** saves the current place, sport, verdict and weather to a database; the section shows the database's health and the latest entries.

- `GET /api/health`: database status, engine, round-trip time, row count.
- `GET /api/readings`: latest 12 readings and totals. `POST /api/readings`: save one.
- The `readings` table is created on first use. Two backends: a DevHub **sqlite** database over HTTPS (`LIBSQL_URL` + `LIBSQL_AUTH_TOKEN`, plus `LIBSQL_HTTP_URL` when the platform advertises the wrong host), which works from a function's sandbox; or PostgreSQL (`DATABASE_URL`, `DATABASE_SSL=require` for TLS), which needs a network path to the database. libSQL wins when both are set.
- `fluid.json` runs `server/server.js` as one function (Autheo DevHub / Shadw). `server/node_modules` is committed because that deploy runs no install step. On a plain static host the logbook says it is offline and the rest of the site works.

Local: `cd server && npm install && DATABASE_URL=postgres://... node server.js`
