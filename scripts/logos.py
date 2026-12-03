#!/usr/bin/env python3
"""Company logos for the registry's instruments, as SVG, in the database's logo table.

    python3 scripts/logos.py fetch [<id> ...]        # missing logos only, from Wikidata (JSON out)
    python3 scripts/logos.py set <id> <file | data:URL | ->   # one by hand; a fetch never replaces it
    python3 scripts/logos.py delete <id>             # take one out (then `fetch` may find it again)
    python3 scripts/logos.py list                    # every instrument and its logo, if any (JSON)
    python3 scripts/logos.py export > logos.json     # every logo, SVG and all (JSON)
    python3 scripts/logos.py import < logos.json     # write an export's logos into this database

`fetch` looks at instruments without a logo only (all of them, or the ids given). It asks
Wikidata's API (not its query service, which rate-limits hard) for the company carrying each ISIN
(P946) and its logo image (P154), and downloads that SVG from Wikimedia Commons. Wikidata lacks
many ISINs, so an instrument still unmatched — and not a fund: no ETF/UCITS/ETC/Fund in its name —
is then searched by name, the first hit taken only if it is a company listed on a stock exchange
(P414) with a logo; those come back with "by": "name", to be checked by eye. Whatever is left (a
GDR such as SK Hynix's US78392B1070, an ETF, a warrant) is listed under "none" — set one by hand.
A logo with "white", "negative" or "inverted" in its name is passed over (made for a dark
background), as is anything that is not SVG, or over MAX_BYTES.

`set` takes a file, `-` for stdin, or a data: URL as copied from a browser
(data:image/svg+xml;base64,… or its URL-encoded form). An icon-site sprite — a hidden <svg> holding a
<symbol>, then an <svg><use href="#…"/></svg> — is unwrapped into one plain <svg> with the
symbol's viewBox and shapes, a leading comment (source, licence) kept. Whatever comes in must then
parse as an <svg>.

`export` and `import` move logos between databases without fetching anything again, e.g. dev to prod:
    python3 scripts/logos.py export | ssh cube 'cd <prod folder> && python3 scripts/logos.py import'
Each logo keeps its source (a hand-set one stays one, so a fetch never replaces it) and replaces
whatever logo the instrument had; one for an instrument this registry lacks is skipped and listed.

The page must show a logo only as an image (<img src="data:image/svg+xml,…">), never inline it: an
SVG can carry script, which an image never runs.
"""
import base64, json, re, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET

import db

ISIN = re.compile(r"^[A-Z]{2}[A-Z0-9]{9}[0-9]$")
UA = {"User-Agent": "portfolioviz-logos/1.0 (personal portfolio viewer; python urllib)"}
API = "https://www.wikidata.org/w/api.php?"
FILE_PATH = "https://commons.wikimedia.org/wiki/Special:FilePath/"
MAX_BYTES = 300_000
DARK_ONLY = re.compile(r"white|negative|inverted|reversed", re.I)
FUND = re.compile(r"\b(ETF|ETC|ETN|UCITS|Fund|Fd|Index)\b", re.I)
LEGAL = re.compile(r"[,.]?\s+(Inc|Corp|Corporation|Co|Ltd|plc|AG|SE|ADR|ADS|GDR|N\.?V|S\.?A|Holdings?|Group"
                   r"|Class [A-C]|'[A-C]'|[A-C])\.?$", re.I)
RANK = {"preferred": 0, "normal": 1}


def get(url, limit=-1):
    """The body (at most `limit` bytes), retried when Wikimedia says too many requests (429), after
    the wait it asks for."""
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
                return r.read(limit)
        except urllib.error.HTTPError as err:
            if err.code != 429 or attempt == 3:
                raise
            wait = err.headers.get("Retry-After", "")
            time.sleep(min(int(wait) if wait.isdigit() else 5 * (attempt + 1), 60))


def check_svg(raw):
    """The SVG as text, or ValueError: too big, not XML, or not an <svg>."""
    if len(raw) > MAX_BYTES:
        raise ValueError(f"over {MAX_BYTES // 1000} kB")
    text = raw.decode("utf-8-sig") if isinstance(raw, bytes) else raw
    try:
        root = ET.fromstring(text.encode("utf-8"))
    except ET.ParseError as err:
        raise ValueError(f"not XML: {err}")
    if root.tag.rsplit("}", 1)[-1] != "svg":
        raise ValueError(f"root element is <{root.tag}>, not <svg>")
    return text.strip()


def api(**params):
    time.sleep(0.3)                           # Wikimedia asks for a gentle pace
    answer = json.loads(get(API + urllib.parse.urlencode(dict(params, format="json"))))
    if "error" in answer:
        raise ValueError(f"Wikidata: {answer['error'].get('info') or answer['error']}")
    return answer


def entities(qids):
    """Wikidata items by id, with their claims."""
    out = {}
    for i in range(0, len(qids), 50):
        out.update(api(action="wbgetentities", ids="|".join(qids[i:i + 50]), props="claims")["entities"])
    return out


def values(item, prop):
    return [(c.get("rank"), c["mainsnak"].get("datavalue", {}).get("value"))
            for c in item.get("claims", {}).get(prop, [])]


def logo_files(item):
    """An item's logo files on Commons, best first: SVG only, none for a dark background."""
    return [f for _, f in sorted((RANK[r], f) for r, f in values(item, "P154")
                                 if r in RANK and isinstance(f, str) and f.lower().endswith(".svg")
                                 and not DARK_ONLY.search(f))]


def isin_logos(isins):
    """Per ISIN, its company's logo files — the items found by Wikidata's search on P946."""
    qids = []
    for i in range(0, len(isins), 20):
        q = "haswbstatement:" + "|".join(f"P946={x}" for x in isins[i:i + 20])
        qids += [r["title"] for r in api(action="query", list="search", srsearch=q, srlimit=50)["query"]["search"]]
    found = {}
    for item in entities(qids).values():
        files = logo_files(item)
        for _, isin in values(item, "P946"):
            if files and isin in isins and isin not in found:
                found[isin] = files
    return found


def by_name(name):
    """The first of Wikidata's matches for a name that is a listed company (P414) with a logo."""
    qids = [x["id"] for x in api(action="wbsearchentities", search=name, language="en", type="item",
                                  limit=7)["search"]]
    items = entities(qids) if qids else {}
    for q in qids:
        if values(items.get(q, {}), "P414") and logo_files(items[q]):
            return logo_files(items[q])
    return []


def short_name(name):
    prev = None
    while prev != name:
        prev, name = name, LEGAL.sub("", name).strip()
    return name


def fetch(ids):
    have = db.logos()
    instruments = db.instruments()
    todo = {r["id"]: r["isin"] for r in instruments
            if r["id"] not in have and ISIN.match(r["isin"] or "") and (not ids or r["id"] in ids)}
    out = {"fetched": [], "none": [], "failed": []}
    if not todo:
        return out
    by_isin = {}                              # one ISIN may be two instruments (other listings)
    for iid, isin in todo.items():
        by_isin.setdefault(isin, []).append(iid)
    isins = sorted(by_isin)
    try:
        found = isin_logos(isins)
    except (OSError, ValueError, KeyError) as err:
        sys.exit(f"Wikidata's ISIN search failed: {err}")
    names = {r["id"]: r["name"] or r["display"] for r in instruments}
    downloaded = {}                           # file -> svg, for a logo two instruments share
    for isin in isins:
        iids, how = by_isin[isin], "isin"
        files = found.get(isin)
        try:
            if not files and not FUND.search(names[iids[0]]):
                files, how = by_name(short_name(names[iids[0]])), "name"
        except (OSError, ValueError, KeyError) as err:
            out["failed"] += [{"id": iid, "error": f"name search: {err}"} for iid in iids]
            continue
        if not files:
            out["none"] += iids
            continue
        errors = []
        for file in files:
            try:
                if file not in downloaded:
                    downloaded[file] = check_svg(get(FILE_PATH + urllib.parse.quote(file), MAX_BYTES + 1))
                    time.sleep(1)
                svg = downloaded[file]
            except (OSError, ValueError) as err:
                errors.append(f"{file}: {err}")
                continue
            for iid in iids:
                db.set_logo(iid, svg, "wikidata", file)
                out["fetched"].append({"id": iid, "file": file,
                                       **({"by": "name", "name": names[iid]} if how == "name" else {})})
            break
        else:
            out["failed"] += [{"id": iid, "error": "; ".join(errors)} for iid in iids]
    return out


def unsprite(text):
    """A sprite (a <symbol> in a hidden <svg>, then a <use> of it) as one plain SVG; else as is."""
    m = re.search(r"<symbol\b([^>]*)>(.*?)</symbol>", text, re.S)
    if not m:
        return text
    box = re.search(r'viewBox\s*=\s*"([^"]+)"', m.group(1))
    note = re.match(r"\s*(<!--.*?-->)", text, re.S)
    return ('<svg xmlns="http://www.w3.org/2000/svg"' + (f' viewBox="{box.group(1)}"' if box else "") + ">\n"
            + (note.group(1) + "\n" if note else "") + m.group(2).strip() + "\n</svg>\n")


def read_source(arg):
    if arg == "-":
        return sys.stdin.read()
    if arg.startswith("data:"):
        head, _, body = arg.partition(",")
        if "svg" not in head:
            sys.exit(f"not an SVG data URL: {head}")
        return base64.b64decode(body).decode("utf-8") if head.endswith(";base64") \
            else urllib.parse.unquote(body)
    with open(arg, encoding="utf-8-sig") as fh:
        return fh.read()


def main():
    args = sys.argv[1:]
    usage = __doc__.strip().split("\n\n")[1]
    known = {r["id"] for r in db.instruments()}
    if args[:1] == ["fetch"]:
        unknown = [a for a in args[1:] if a not in known]
        if unknown:
            sys.exit(f"not in the registry: {', '.join(unknown)}")
        print(json.dumps(fetch(set(args[1:])), indent=1, ensure_ascii=False))
    elif args[:1] == ["set"] and len(args) == 3:
        if args[1] not in known:
            sys.exit(f"{args[1]} is not in the registry")
        try:
            svg = check_svg(unsprite(read_source(args[2])))
        except (OSError, ValueError) as err:
            sys.exit(f"{args[2][:60]}: {err}")
        db.set_logo(args[1], svg, "manual")
    elif args[:1] == ["delete"] and len(args) == 2:
        if not db.delete_logo(args[1]):
            sys.exit(f"{args[1]} has no logo")
    elif args == ["export"]:
        have = db.logos()
        print(json.dumps([{"id": i, "source": r["source"], "file": r["file"], "svg": db.logo(i)}
                          for i, r in have.items()], indent=1, ensure_ascii=False))
    elif args == ["import"]:
        try:
            rows = json.load(sys.stdin)
        except ValueError as err:
            sys.exit(f"not a logos export: {err}")
        out = {"imported": [], "skipped": [], "failed": []}
        for r in rows:
            if r.get("id") not in known:
                out["skipped"].append(r.get("id"))
                continue
            try:
                svg = check_svg(r["svg"])
                if r.get("source") not in ("wikidata", "manual"):
                    raise ValueError(f"unknown source {r.get('source')!r}")
            except (KeyError, ValueError) as err:
                out["failed"].append({"id": r["id"], "error": str(err)})
                continue
            db.set_logo(r["id"], svg, r["source"], r.get("file") or "")
            out["imported"].append(r["id"])
        print(json.dumps(out, indent=1, ensure_ascii=False))
    elif args == ["list"]:
        have = db.logos()
        print(json.dumps([{"id": r["id"], "display": r["display"] or r["name"], **(
            {k: have[r["id"]][k] for k in ("source", "file", "size", "updated")} if r["id"] in have
            else {"source": None})} for r in db.instruments()], indent=1, ensure_ascii=False))
    else:
        sys.exit(usage)


if __name__ == "__main__":
    main()
