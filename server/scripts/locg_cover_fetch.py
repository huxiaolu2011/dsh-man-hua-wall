#!/usr/bin/env python3
"""LOCG cover fetch for 漫画推荐墙 (DSH Host).

Input: plan.json written by the DSH plugin:
  {"books":[{"title":"Example Title #1","release_date":"2099-01-01",
             "variants":["Cover A","Cover B"], "locg_url": null}]}

For each book the script:
  1. reads the LOCG new-comics page for the release date and matches the issue
     slug (e.g. /comic/7974305/example-title-1);
  2. reads that issue page and maps variant labels (Cover A = main OG image,
     Cover B/C/... = ?variant=<id> anchors) to S3 cover ids;
  3. downloads the large cover (S3 public CDN; never medium/small thumbnails);
  4. validates the JPEG magic, resizes to <=480px wide, and compresses to
     <=80KB (quality steps 82..40, never below original width);
  5. writes cover files + manifest.json for the Host to write back with
     add_release (only the variants fetched here).

It uses Python's normal urllib stack, which follows the local system proxy
(this is what makes LOCG pages reachable on the user's machine while the
Node fetch/safe-fetch direct route receives Cloudflare 403). No credentials,
no login, no paywall bypass; one request every --delay seconds (default 1.5).

Usage:
  python locg_cover_fetch.py plan.json out_dir [--delay 1.5]
"""
from __future__ import annotations

import argparse
import io
import json
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from difflib import SequenceMatcher
from html import unescape
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

try:
    from PIL import Image
except Exception:  # pragma: no cover - Pillow is present on the target host
    Image = None

UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Accept": "text/html,image/jpeg,*/*",
    "Accept-Language": "en-US,en;q=0.9",
}
BASE = "https://leagueofcomicgeeks.com"
S3_LARGE = "https://s3.amazonaws.com/comicgeeks/comics/covers/large-{cid}.jpg"

ISSUE_LINK_RE = re.compile(r'href="(/comic/(\d+)/([a-z0-9][a-z0-9-]*))"', re.I)
ISSUE_SLUG_RE = re.compile(r"/comic/(\d+)/([a-z0-9][a-z0-9-]*)", re.I)
OG_IMAGE_RE = re.compile(
    r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)["\']', re.I
)
OG_IMAGE_RE_REV = re.compile(
    r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:image["\']', re.I
)
COVER_ID_RE = re.compile(r"covers/(?:large|medium|small)-(\d+)\.jpg", re.I)
VARIANT_ANCHOR_RE = re.compile(
    r'<a[^>]+href="([^"]*?variant=(\d+)[^"]*)"[^>]*>(.*?)</a>', re.I | re.S
)
TITLE_ATTR_RE = re.compile(r'title="([^"]*)"', re.I)
ALT_ATTR_RE = re.compile(r'alt="([^"]*)"', re.I)
COVER_LABEL_RE = re.compile(r"\bCover\s+([A-Z0-9]+)\b", re.I)

MAX_WIDTH = 480
MAX_BYTES = 80 * 1024
QUALITY_STEPS = (82, 76, 70, 64, 58, 52, 46, 40)

_last_request = 0.0
_delay = 1.5
_page_cache: dict[str, str] = {}
_blocked_until_index = -1


class Blocked(Exception):
    def __init__(self, status: int, url: str):
        super().__init__(f"HTTP {status} from {url}")
        self.status = status
        self.url = url


def _pace() -> None:
    global _last_request
    wait = _last_request + _delay - time.monotonic()
    if wait > 0:
        time.sleep(wait)
    _last_request = time.monotonic()


def http_get(url: str, binary: bool = False, timeout: int = 35) -> bytes | str:
    """One polite request. Raises Blocked for 403/429 (caller stops the batch)."""
    _pace()
    req = Request(url, headers=HEADERS)
    try:
        with urlopen(req, timeout=timeout) as resp:
            data = resp.read()
            return data if binary else data.decode("utf-8", "ignore")
    except HTTPError as exc:
        if exc.code in (403, 429):
            raise Blocked(exc.code, url) from exc
        raise
    except URLError as exc:
        raise RuntimeError(f"fetch failed: {exc.reason}") from exc


def _looks_blocked(html: str) -> bool:
    low = html[:8000].lower()
    return "just a moment" in low or "access restricted" in low or "cf-chl" in low


def slugify(text: str) -> str:
    s = unescape(text or "").lower().replace("&", " and ")
    s = re.sub(r"['’]", "", s)
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s


def label_letter(variant_name: str) -> str | None:
    m = re.match(r"^\s*Cover\s+([A-Z0-9]+)\b", variant_name or "", re.I)
    return m.group(1).upper() if m else None


def parse_issue_links(html: str) -> list[dict]:
    seen: set[str] = set()
    out: list[dict] = []
    for path, cid, slug in ISSUE_LINK_RE.findall(html):
        if path not in seen:
            seen.add(path)
            out.append({"path": path, "id": cid, "slug": slug.lower()})
    return out


def _slug_similarity(target: str, candidate: str) -> float:
    """Conservative fallback matcher; exact slug always wins.

    The old token-overlap version accepted "spider-punk-1" as a match for
    "the-amazing-spider-man-symbie-1" because both contain "spider" and "1".
    A wrong cover is worse than a missing one, so fallback now requires the
    same issue number and a near-identical full slug (difflib ratio).
    """
    if target == candidate:
        return 1.0
    def strip_article(s: str) -> str:
        return s[4:] if s.startswith("the-") else s
    t = strip_article(target)
    c = strip_article(candidate)
    if t == c:
        return 1.0
    if not t or not c:
        return 0.0
    t_parts = t.split("-")
    c_parts = c.split("-")
    t_issue = next((x for x in t_parts if x.isdigit()), None)
    c_issue = next((x for x in c_parts if x.isdigit()), None)
    if t_issue != c_issue:
        return 0.0
    ratio = SequenceMatcher(None, t, c).ratio()
    # LOCG sometimes drops punctuation in abbreviations: P.O.V. -> pov.
    # Compare the alphanumeric-only forms as well; the same-issue-number gate
    # above still prevents cross-issue false positives.
    compact_t = t.replace("-", "")
    compact_c = c.replace("-", "")
    if compact_t and compact_c:
        ratio = max(ratio, SequenceMatcher(None, compact_t, compact_c).ratio())
    return ratio


def match_issue(html: str, title: str, release_date: str | None = None) -> dict | None:
    links = parse_issue_links(html)
    target = slugify(title)
    exact = [x for x in links if x["slug"] == target]
    if len(exact) == 1:
        return exact[0]
    scored: list[tuple[float, dict]] = []
    for link in links:
        score = _slug_similarity(target, link["slug"])
        if score > 0:
            scored.append((score, link))
    scored.sort(key=lambda x: x[0], reverse=True)
    if not scored:
        return None
    best, link = scored[0]
    # 0.93+ means a near-identical slug (e.g. punctuation or "the" drift),
    # not merely a shared series word. Anything less stays missing.
    if best < 0.93:
        return None
    # Ambiguity is debt, not a guess.
    if len(scored) > 1 and abs(scored[1][0] - best) < 1e-9:
        return None
    return link


def get_date_page(release_date: str) -> str:
    key = "date:" + release_date
    if key not in _page_cache:
        y, m, d = release_date.split("-")
        url = f"{BASE}/comics/new-comics/{y}/{m}/{d}"
        html = http_get(url)
        if _looks_blocked(html):
            raise Blocked(403, url)
        _page_cache[key] = html
    return _page_cache[key]


def get_issue_page(locg_url: str) -> str:
    # Strip query for the canonical issue page; we parse all variants from it.
    url = locg_url.split("?", 1)[0]
    key = "issue:" + url
    if key not in _page_cache:
        html = http_get(url)
        if _looks_blocked(html):
            raise Blocked(403, url)
        _page_cache[key] = html
    return _page_cache[key]


def parse_issue_page(html: str) -> tuple[str | None, dict[str, dict]]:
    """Return (main cover id from og:image, {label_letter: variant info})."""
    og = OG_IMAGE_RE.search(html) or OG_IMAGE_RE_REV.search(html)
    main_id = None
    if og:
        m = COVER_ID_RE.search(unescape(og.group(1)))
        if m:
            main_id = m.group(1)
    variants: dict[str, dict] = {}
    for href, vid, inner in VARIANT_ANCHOR_RE.findall(html):
        block = href + " " + inner
        tm = TITLE_ATTR_RE.search(inner) or TITLE_ATTR_RE.search(href)
        # The title/alt is on the <a> tag or the nested <img>. Pull from the
        # whole anchor match by looking for the first title/alt near it.
        full = inner + " " + href
        # href lacks attrs; use outer anchor text captured via a broader pass
        alt_m = ALT_ATTR_RE.search(inner)
        label_txt = ""
        m = COVER_LABEL_RE.search(unescape(alt_m.group(1)) if alt_m else "")
        if not m:
            m = COVER_LABEL_RE.search(unescape(inner[:400]))
        if m:
            label_txt = m.group(1)
        if label_txt and label_txt.upper() not in variants:
            variants[label_txt.upper()] = {
                "id": vid,
                "href": unescape(href),
                "alt": unescape(alt_m.group(1)) if alt_m else "",
            }
    # The title attribute lives on the <a> tag, outside the captured group.
    # Pull labels from the raw anchor opening tags as a second pass.
    for tag_match in re.finditer(
        r'<a[^>]+href="([^"]*?variant=(\d+)[^"]*)"[^>]*>', html, re.I
    ):
        tag, vid = tag_match.group(1), tag_match.group(2)
        m = COVER_LABEL_RE.search(unescape(tag))
        if not m:
            continue
        label = m.group(1).upper()
        if label not in variants:
            variants[label] = {"id": vid, "href": unescape(tag), "alt": ""}
    return main_id, variants


def compress_jpeg(raw: bytes, dest: Path) -> dict:
    """Validate + 480px/<=80KB JPEG. Returns metadata."""
    if len(raw) < 1024 or raw[:3] != b"\xff\xd8\xff":
        raise ValueError("not a JPEG (blocked page / placeholder / HTML)")
    if Image is None:
        raise RuntimeError("Pillow is required for cover compression")
    im = Image.open(io.BytesIO(raw))
    im.load()
    original = im.size
    im = im.convert("RGB")
    if im.width > MAX_WIDTH:
        im = im.resize(
            (MAX_WIDTH, max(1, round(im.height * MAX_WIDTH / im.width))),
            Image.LANCZOS,
        )
    for q in QUALITY_STEPS:
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=q, optimize=True)
        if buf.tell() <= MAX_BYTES:
            dest.write_bytes(buf.getvalue())
            return {
                "width": im.width,
                "height": im.height,
                "original_width": original[0],
                "original_height": original[1],
                "bytes": buf.tell(),
                "quality": q,
            }
    raise ValueError("could not compress cover under 80KB")


def retry_after_for(release_date: str) -> str:
    try:
        rd = date.fromisoformat(release_date)
        days = (rd - date.today()).days
    except Exception:
        days = 999
    return (date.today() + timedelta(days=(2 if 0 <= days <= 7 else 7))).isoformat()


def process_book(book: dict, out_dir: Path, delay: float) -> dict:
    global _delay
    _delay = delay
    title = str(book.get("title") or "").strip()
    release_date = str(book.get("release_date") or "").strip()
    wanted = [str(v).strip() for v in (book.get("variants") or []) if str(v).strip()]
    rec: dict = {
        "title": title,
        "release_date": release_date,
        "locg_url": book.get("locg_url") or None,
        "locg_main_id": None,
        "status": "missing",
        "variants": [],
        "note": "",
    }
    base_url = rec["locg_url"]
    try:
        if not base_url:
            if not release_date:
                raise ValueError("book has neither locg_url nor release_date")
            date_html = get_date_page(release_date)
            match = match_issue(date_html, title, release_date)
            if not match:
                rec["note"] = "no LOCG /comic/ link matched this title on the release-date page"
                return _finish_missing(rec, wanted, release_date)
            base_url = BASE + match["path"]
            rec["locg_url"] = base_url
        html = get_issue_page(base_url)
    except Blocked as exc:
        rec["note"] = f"LOCG HTTP {exc.status}; batch stopped, left as debt"
        rec["blocked"] = True
        return _finish_missing(rec, wanted, release_date)
    except Exception as exc:
        rec["note"] = f"page fetch failed: {str(exc)[:240]}"
        return _finish_missing(rec, wanted, release_date)

    main_id, variants = parse_issue_page(html)
    rec["locg_main_id"] = main_id
    ok = 0
    for name in wanted:
        label = label_letter(name)
        vrec: dict = {
            "name": name,
            "status": "missing",
            "file": None,
            "cover_url": None,
            "bytes": None,
            "width": None,
            "height": None,
            "note": "",
            "retry_after": retry_after_for(release_date),
        }
        if not label:
            vrec["note"] = "variant name is not a Cover <letter> label"
            rec["variants"].append(vrec)
            continue
        cid = main_id if label == "A" else (variants.get(label) or {}).get("id")
        if not cid:
            vrec["note"] = f"LOCG page has no Cover {label} entry for this issue"
            rec["variants"].append(vrec)
            continue
        cover_url = S3_LARGE.format(cid=cid)
        vrec["cover_url"] = cover_url
        if label != "A":
            vrec["locg_url"] = BASE + (variants[label].get("href") or "")
        else:
            vrec["locg_url"] = base_url
        dest = out_dir / f"{slugify(title)}-cover-{label.lower()}.jpg"
        try:
            raw = http_get(cover_url, binary=True)
            meta = compress_jpeg(raw, dest)
            vrec.update(
                status="ok",
                file=dest.name,
                bytes=meta["bytes"],
                width=meta["width"],
                height=meta["height"],
                note=f"{meta['width']}x{meta['height']} q{meta['quality']} ({meta['bytes']} bytes)",
                retry_after=None,
            )
            ok += 1
        except Blocked as exc:
            vrec["note"] = f"S3 HTTP {exc.status} (cover id {cid})"
        except Exception as exc:
            vrec["note"] = str(exc)[:240]
        rec["variants"].append(vrec)
        print(
            f"{'ok' if vrec['status'] == 'ok' else 'missing'} {title} / {name}: "
            f"{vrec.get('file') or vrec['note']}",
            flush=True,
        )

    rec["status"] = "ok" if ok == len(wanted) and wanted else ("partial" if ok else "missing")
    if rec["status"] == "ok":
        rec.pop("blocked", None)
    return rec


def _finish_missing(rec: dict, wanted: list[str], release_date: str) -> dict:
    for name in wanted:
        rec["variants"].append(
            {
                "name": name,
                "status": "missing",
                "file": None,
                "cover_url": None,
                "bytes": None,
                "width": None,
                "height": None,
                "note": rec.get("note") or "not fetched",
                "retry_after": retry_after_for(release_date),
            }
        )
    return rec


def main() -> int:
    ap = argparse.ArgumentParser(description="LOCG cover fetch for 漫画推荐墙")
    ap.add_argument("plan", help="plan.json")
    ap.add_argument("out_dir", help="output directory")
    ap.add_argument("--delay", type=float, default=1.5, help="seconds between requests (min 0.5)")
    args = ap.parse_args()
    delay = max(0.5, float(args.delay))
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    books = plan.get("books") or []
    manifest = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": "locg_cover_fetch.py",
        "delay_seconds": delay,
        "books": [],
    }
    blocked = False
    for i, book in enumerate(books):
        if blocked:
            rec = {
                "title": book.get("title", ""),
                "release_date": book.get("release_date", ""),
                "locg_url": book.get("locg_url") or None,
                "locg_main_id": None,
                "status": "missing",
                "variants": [],
                "note": "not attempted: batch stopped after HTTP 403/429",
            }
            _finish_missing(rec, [str(v) for v in (book.get("variants") or [])], rec["release_date"])
            manifest["books"].append(rec)
            continue
        try:
            rec = process_book(book, out_dir, delay)
        except Exception as exc:  # keep the manifest usable even on a bug
            rec = {
                "title": book.get("title", ""),
                "release_date": book.get("release_date", ""),
                "locg_url": book.get("locg_url") or None,
                "locg_main_id": None,
                "status": "missing",
                "variants": [],
                "note": f"unexpected error: {str(exc)[:300]}",
            }
            _finish_missing(rec, [str(v) for v in (book.get("variants") or [])], rec["release_date"])
        manifest["books"].append(rec)
        if rec.pop("blocked", False):
            blocked = True
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    ok = sum(1 for b in manifest["books"] for v in b["variants"] if v["status"] == "ok")
    wanted = sum(len(b["variants"]) for b in manifest["books"])
    print(f"done {ok}/{wanted} covers -> {manifest_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
