#!/usr/bin/env python3
"""LOCG metadata enrichment for the 漫画推荐墙 appreciation channel.

Fetches only LOCG issue pages (through the same system proxy path as
locg_cover_fetch.py) and extracts:
  - main cover artist(s) from the top-level credits (Cover A)
  - per-variant artists from "Cover B <Artist> ... Variant" anchor titles
  - Writer / Artist / Cover Artist role rows elsewhere on the issue page
No cover bytes are downloaded, no web research/price data is invented.
The Host only fills EMPTY variant.artist fields and EMPTY creators; existing
curated values are never overwritten. This is deterministic (zero model).

Usage: python locg_metadata_fetch.py plan.json out_dir [--delay 1.5]
plan.json: {"books":[{"title":"Example Title #1","release_date":"2099-01-01","locg_url":null}]}
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from html import unescape
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import locg_cover_fetch as lc  # noqa: E402

ROLE_NAME_RE = re.compile(
    r'<div class="role[^"]*">\s*([^<]+?)\s*</div>\s*<div class="name[^"]*">\s*<a[^>]*>(.*?)</a>',
    re.I | re.S,
)
VARIANT_ANCHOR_RE = re.compile(
    r'<a[^>]+href="([^"]*?variant=(\d+)[^"]*)"[^>]*>.*?</a>', re.I | re.S
)
TITLE_RE = re.compile(r'title="([^"]*)"', re.I)
ALT_RE = re.compile(r'alt="([^"]*)"', re.I)

# Descriptive tail words found in LOCG variant names. Trim them from the end
# only (never from the middle) to get "Jonboy Meyers" out of
# "Cover B Jonboy Meyers Variant". Prefix-based stripping never guesses IDs.
TAIL_WORDS = {
    "variant", "cover", "card", "stock", "foil", "incentive", "virgin",
    "connecting", "design", "homage", "gallery", "special", "bloodbath",
    "sweater", "weather", "paper", "doll", "thwip", "raw", "art", "black",
    "white", "celebrity", "cameo", "kevin", "smith", "left", "right",
    "midnight", "horror", "noir", "exclusive", "limited", "sketch", "blank",
    "open", "order", "ratio",
}


def text_of(fragment: str) -> str:
    return re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", " ", fragment or ""))).strip()


def artist_from_variant_title(title: str, label: str | None) -> str | None:
    s = text_of(title)
    if not s:
        return None
    if label:
        s = re.sub(r"^\s*Cover\s+" + re.escape(label) + r"\b", "", s, flags=re.I).strip()
    # ratio prefix: "1:25 Betsy Cola Variant"
    s = re.sub(r"^\s*\d+\s*:\s*\d+\s*", "", s)
    tokens = s.split()
    while tokens and tokens[-1].strip("!?.,:;").lower() in TAIL_WORDS:
        tokens.pop()
    if not tokens:
        return None
    artist = " ".join(tokens).strip(" -–—")
    if artist.lower() == "aka":
        return "AKA"  # canonical preferred-artist label used by the wall
    if len(artist) > 80:
        return None
    return artist or None


def parse_issue_metadata(html: str) -> dict:
    writers: list[str] = []
    interior_artists: list[str] = []
    cover_artists: list[str] = []
    for m in ROLE_NAME_RE.finditer(html):
        role = text_of(m.group(1)).lower()
        name = text_of(m.group(2))
        if not name or len(name) > 100:
            continue
        if role == "cover artist" or role == "cover artists":
            if name not in cover_artists:
                cover_artists.append(name)
        elif "writer" in role:
            if name not in writers:
                writers.append(name)
        elif role == "artist":
            if name not in interior_artists:
                interior_artists.append(name)
    variant_artists: dict[str, str] = {}
    for m in VARIANT_ANCHOR_RE.finditer(html):
        tag_inner = m.group(0)
        title_m = TITLE_RE.search(tag_inner)
        alt_m = ALT_RE.search(tag_inner)
        label_txt = text_of(title_m.group(1)) if title_m else (text_of(alt_m.group(1)) if alt_m else "")
        label_m = lc.COVER_LABEL_RE.search(label_txt)
        if not label_m:
            continue
        label = label_m.group(1).upper()
        if label == "A":
            continue  # main cover is handled from cover_artists (credits)
        artist = artist_from_variant_title(label_txt, label)
        if artist and label not in variant_artists:
            variant_artists[label] = artist
    # Cover A = main cover artist(s) from top-level credits.
    if cover_artists:
        variant_artists["A"] = " / ".join(cover_artists)
    return {
        "writers": writers,
        "artists": interior_artists,
        "cover_artists": cover_artists,
        "variant_artists": variant_artists,
    }


def process_book(book: dict) -> dict:
    title = str(book.get("title") or "").strip()
    release_date = str(book.get("release_date") or "").strip()
    rec: dict = {
        "title": title,
        "release_date": release_date,
        "locg_url": book.get("locg_url") or None,
        "status": "missing",
        "cover_artists": [],
        "writers": [],
        "artists": [],
        "variant_artists": {},
        "note": "",
    }
    try:
        base = rec["locg_url"]
        if not base or "/comic/" not in base:
            if not release_date:
                rec["note"] = "no locg_url and no release_date"
                return rec
            date_html = lc.get_date_page(release_date)
            match = lc.match_issue(date_html, title, release_date)
            if not match:
                rec["note"] = "no LOCG /comic/ link matched on release-date page"
                return rec
            base = lc.BASE + match["path"]
        rec["locg_url"] = base.split("?", 1)[0]
        html = lc.get_issue_page(base)
        meta = parse_issue_metadata(html)
        rec.update(meta)
        rec["status"] = "ok" if (meta["cover_artists"] or meta["variant_artists"] or meta["writers"]) else "missing"
        if rec["status"] == "missing":
            rec["note"] = "page contained no recognizable credits/variant artists"
    except lc.Blocked as exc:
        rec["note"] = f"LOCG HTTP {exc.status}; batch stopped"
        rec["blocked"] = True
    except Exception as exc:
        rec["note"] = str(exc)[:260]
    return rec


def main() -> int:
    ap = argparse.ArgumentParser(description="LOCG metadata enrichment")
    ap.add_argument("plan")
    ap.add_argument("out_dir")
    ap.add_argument("--delay", type=float, default=1.5)
    args = ap.parse_args()
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    lc._delay = max(0.5, float(args.delay))
    plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": "locg_metadata_fetch.py",
        "books": [],
    }
    blocked = False
    for book in plan.get("books") or []:
        if blocked:
            rec = {
                "title": book.get("title", ""),
                "release_date": book.get("release_date", ""),
                "locg_url": None,
                "status": "missing",
                "cover_artists": [],
                "writers": [],
                "artists": [],
                "variant_artists": {},
                "note": "not attempted: batch stopped after HTTP 403/429",
            }
        else:
            rec = process_book(book)
            if rec.pop("blocked", False):
                blocked = True
        manifest["books"].append(rec)
        va = ", ".join(f"{k}={v}" for k, v in rec.get("variant_artists", {}).items())
        print(f"{rec['status']} {rec['title']}: {va or rec.get('note', '')}", flush=True)
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    ok = sum(1 for b in manifest["books"] if b["status"] == "ok")
    print(f"done {ok}/{len(manifest['books'])} books with metadata -> {out_dir / 'manifest.json'}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
