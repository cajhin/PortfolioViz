#!/usr/bin/env python3
"""What the page reads, out of the database: the api/ routes server.py answers.

    python3 scripts/api.py 'api/prices?id=IE00B4L5Y983'     # one route's body on stdout

A route answers in the shape of the file it replaced — a CSV with the same header, or the same
JSON — so the page parses it exactly as it parsed the file. The command line form is how
check_portfolio.js reads the same routes without a server, through this same code.

    api/config                      the global settings (was config.json)
    api/instruments                 the registry (was registry/instruments.csv)
    api/price-sources                                    (registry/price_sources.csv)
    api/sector-colors                                    (registry/sector_colors.csv)
    api/logos                       which instruments have a logo: id, updated, aspect (width/height)
    api/logo?id=ID                  one instrument's logo, as SVG (scripts/logos.py)
    api/prices?id=ID                one instrument's closes (gen_prices/<id>-<slug>.csv)
    api/latest                      the newest close per instrument (gen_prices/_latest.csv)
    api/live                        live prices fresher than any close (gen_prices/_live.csv)
    api/portfolio?portfolio=P       a portfolio's own settings (private-profiles/<p>/profile.json)
    api/positions?portfolio=P         its positions (positions.csv), open and closed
    api/activities?portfolio=P        its activities (activities.csv)
    api/cash?portfolio=P              its cash bookings (cash.csv)
    api/deleted?portfolio=P           its imported rows deleted on the page, in the activities' shape
                                        (deposits, withdrawals and interest typed as such)
An unknown portfolio is a 404 on each of these, its body (plain text) saying why — the page
shows it in place of the data it could not load.
"""
import csv, io, json, re, sys, urllib.parse

import db


def to_csv(fields, rows):
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(fields)
    w.writerows([db.text(r.get(f)) for f in fields] for r in rows)
    return out.getvalue()


def aspect(svg):
    """An SVG's width over its height, from its viewBox, else its width and height; 1 if neither."""
    head = svg[:svg.find(">", svg.find("<svg")) + 1]
    m = re.search(r'viewBox\s*=\s*["\']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)', head)
    if not m:
        m = re.search(r'\swidth\s*=\s*["\']([\d.]+)(?:px)?["\'].*?\sheight\s*=\s*["\']([\d.]+)(?:px)?["\']', head, re.S)
    try:
        return round(float(m.group(1)) / float(m.group(2)), 3) if m else 1
    except (ValueError, ZeroDivisionError):
        return 1


def no_portfolio(pid):
    """Why a portfolio cannot be shown, in words for the page's error box."""
    ids = [p["id"] for p in db.portfolios()]
    if not ids:
        return ("The database has no portfolios yet — it was created empty (scripts/sqlite-install.sh). "
                "Copy a backup over data/portfolio.db (made with scripts/db.py backup), or create a portfolio "
                "on the page's Config tab.")
    return (f"No portfolio {pid!r} in the database — it has {', '.join(ids)}. Pick one with "
            f"?portfolio=<id>, or change the default: scripts/db.py config set defaultPortfolio '\"<id>\"'.")


def get(path):
    """(status, content type, body) for one route — path as the page asks for it, query included."""
    url = urllib.parse.urlparse(path)
    route = url.path.lstrip("/")
    q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
    CSV, JSON = "text/csv; charset=utf-8", "application/json"
    if route == "api/config":
        return 200, JSON, json.dumps(db.settings(""), indent=2, ensure_ascii=False)
    if route == "api/instruments":
        return 200, CSV, to_csv(db.INSTRUMENT_FIELDS, db.instruments())
    if route == "api/price-sources":
        return 200, CSV, to_csv(db.SOURCE_FIELDS, db.sources().values())
    if route == "api/sector-colors":
        return 200, CSV, to_csv(db.SECTOR_COLOR_FIELDS, db.sector_colors())
    if route == "api/logos":
        have = db.logos()
        return 200, CSV, to_csv(["id", "updated", "aspect"],
                                [{"id": i, "updated": r["updated"], "aspect": aspect(db.logo(i))}
                                 for i, r in have.items()])
    if route == "api/logo":
        svg = db.logo(q.get("id", ""))
        return (200, "image/svg+xml", svg) if svg else (404, CSV, "")
    if route == "api/prices":
        rows = db.series(q.get("id", ""))
        return (200, CSV, to_csv(db.SERIES_FIELDS, rows)) if rows else (404, CSV, "")
    if route == "api/latest":
        return 200, CSV, to_csv(db.LATEST_FIELDS, db.latest().values())
    if route == "api/live":
        return 200, CSV, to_csv(db.LIVE_FIELDS, db.live())
    if route in ("api/portfolio", "api/positions", "api/activities", "api/cash", "api/deleted"):
        pid = q.get("portfolio", "")
        cfg = db.portfolio_config(pid)
        if cfg is None:
            return 404, "text/plain; charset=utf-8", no_portfolio(pid)
        if route == "api/portfolio":
            return 200, JSON, json.dumps(cfg, indent=2, ensure_ascii=False)
        if route == "api/deleted":
            return 200, CSV, to_csv(db.PORTFOLIO_TABLES["activity"], deleted_rows(pid))
        table = {"api/positions": "position", "api/activities": "activity", "api/cash": "cash"}[route]
        return 200, CSV, to_csv(db.PORTFOLIO_TABLES[table], db.portfolio_rows(pid, table))
    return 404, CSV, ""


def deleted_rows(pid):
    """The imported rows deleted on the page (kept in the ledger, left out of every figure), shaped
    as activities by import_tr's own conversion — run on them alone, so a deleted sale's realised
    gain means nothing; the list shows only what the row booked. A cash booking the conversion
    leaves to the cash table comes as a row of its kind (deposit, withdrawal, interest)."""
    import import_tr
    rows = db.deleted_ledger(pid)
    if not rows:
        return []
    activities, _, _ = import_tr.convert(rows)
    done = {a["transactionId"] for a in activities}
    for c in import_tr.cash_rows(rows):
        if c["transactionId"] not in done and c["kind"] in ("deposit", "withdrawal", "interest"):
            activities.append({"depot": c["depot"], "name": "", "identifier": "", "type": c["kind"],
                               "datetime": c["datetime"], "shares": "0", "price": "0",
                               "amount": c["amount"], "amountNet": c["amount"], "fee": "0",
                               "tax": "0", "currency": "EUR", "transactionId": c["transactionId"]})
    return sorted(activities, key=lambda r: r["datetime"])


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__.strip().split("\n\n")[1])
    status, _, body = get(sys.argv[1])
    sys.stdout.write(body)
    sys.exit(0 if status == 200 else 4)


if __name__ == "__main__":
    main()
