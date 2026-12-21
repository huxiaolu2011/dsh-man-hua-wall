#!/usr/bin/env python3
"""Midtown Deals of the Day + homepage promo sync for 漫画推荐墙.

Fetches (through the local system proxy, like locg_cover_fetch.py):
  - https://www.midtowncomics.com/deal-of-the-day/   -> product cards
  - https://www.midtowncomics.com/?dc=1              -> current promo banner

Parses only what is actually on the pages: title (normalized to "#N"),
publisher, original price, sale price, product id -> product URL
(https://www.midtowncomics.com/product/<id>), real cover image, current
site-wide promo. Never guesses a price; a block with missing/odd price fields
is skipped and logged. Discount is computed from original vs sale (not the
page's rounded label); Deals need >10% off to be written.

The Host (midtown-jobs.ts) consumes manifest.json and writes via the existing
actions add_midtown_deal / set_midtown_promo. A missing cover never blocks a
price entry: the deal is still included with cover_file=null.

Usage:
  python midtown_sync.py out_dir [--delay 1.5]
Test fixtures:
  python midtown_sync.py out_dir --deal-html deal.html --home-html home.html --no-covers
"""
from __future__ import annotations

import argparse
import io
import json
import re
import sys
import time
from datetime import date, datetime, time as daytime, timedelta, timezone
from html import unescape
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

try:
    from PIL import Image
except Exception:  # pragma: no cover
    Image = None

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Accept": "text/html,image/jpeg,*/*",
    "Accept-Language": "en-US,en;q=0.9",
}
DEAL_URL = "https://www.midtowncomics.com/deal-of-the-day/"
HOME_URL = "https://www.midtowncomics.com/?dc=1"
MAX_WIDTH = 480
MAX_BYTES = 80 * 1024
QUALITY_STEPS = (82, 76, 70, 64, 58, 52, 46, 40)
SH = ZoneInfo("Asia/Shanghai")
ET = ZoneInfo("America/New_York")

_last_request = 0.0
_delay = 1.5


def _pace() -> None:
    global _last_request
    wait = _last_request + _delay - time.monotonic()
    if wait > 0:
        time.sleep(wait)
    _last_request = time.monotonic()


def http_get(url: str, binary: bool = False, timeout: int = 40) -> bytes | str:
    _pace()
    req = Request(url, headers=HEADERS)
    try:
        with urlopen(req, timeout=timeout) as resp:
            data = resp.read()
            return data if binary else data.decode("utf-8", "ignore")
    except HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code} from {url}") from exc
    except URLError as exc:
        raise RuntimeError(f"fetch failed: {exc.reason}") from exc


def text_of(fragment: str) -> str:
    return re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", " ", fragment or ""))).strip()


def clean_title(raw: str) -> str:
    t = text_of(raw)
    # "Edge Of Spider-Verse Vol 2 # 5 Cover C..." -> "#5"
    t = re.sub(r"#\s+(\d)", r"#\1", t)
    return re.sub(r"\s+", " ", t).strip()


def money(block: str, cls: str) -> float | None:
    """Extract the number after the hidden 'Original/Current price:' span."""
    m = re.search(
        rf'class="[^"]*\b{cls}\b[^"]*"[^>]*>\s*<p>\s*<span[^>]*>.*?</span>\s*\$?([\d,]+(?:\.\d+)?)',
        block,
        re.I | re.S,
    )
    if not m:
        return None
    try:
        return round(float(m.group(1).replace(",", "")), 2)
    except ValueError:
        return None


def deal_expiry() -> str:
    """Today's Deal of the Day is valid through 23:59:59 US Eastern."""
    now_et = datetime.now(timezone.utc).astimezone(ET)
    end_et = datetime.combine(now_et.date(), daytime(23, 59, 59), tzinfo=ET)
    return end_et.astimezone(SH).isoformat(timespec="seconds")


def parse_target_date(html: str) -> tuple[str, str] | None:
    """The page's own countdown target is this batch's expiry (US Eastern).

    Trusting the fetched page instead of the local clock means a page that
    still shows yesterday's batch gets yesterday's expiry; it can never be
    silently re-stamped as a new day's deal.
    """
    m = re.search(
        r'^\s*TargetDate\s*=\s*["\'](\d{1,2})/(\d{1,2})/(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)["\']',
        html,
        re.I | re.M,
    )
    if not m:
        return None
    month, day, year, hour, minute = (int(m.group(i)) for i in range(1, 6))
    hour = hour % 12 + (12 if m.group(6).lower() == "pm" else 0)
    try:
        end_et = datetime(year, month, day, hour, minute, 59, tzinfo=ET)
    except ValueError:
        return None
    return end_et.astimezone(SH).isoformat(timespec="seconds"), end_et.date().isoformat()


def normalize_cover_url(url: str) -> str:
    url = unescape(url).strip()
    if "imagecomingsoon" in url.lower():
        return ""
    if url.startswith("//"):
        url = "https:" + url
    if url.startswith("/"):
        url = "https://www.midtowncomics.com" + url
    return url


def parse_deals(html: str) -> list[dict]:
    deals: list[dict] = []
    starts = [m.start() for m in re.finditer(r'class="[^"]*\bamz2-d\b', html, re.I)]
    for i, start in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else start + 40000
        block = html[start:end]
        pid_m = re.search(r"product_detail_modal\((\d+)\)", block) or re.search(
            r"/images/PRODUCT/[^/]+/(\d+)_ful\.jpg", block, re.I
        )
        title_m = re.search(
            r'<h4[^>]*class="[^"]*comic-title2[^"]*"[^>]*>\s*<a[^>]*>(.*?)</a>',
            block,
            re.I | re.S,
        )
        if not (pid_m and title_m):
            continue
        title = clean_title(title_m.group(1))
        if not title:
            continue
        pub_m = re.search(
            r'By\s*<a[^>]*>\s*<span[^>]*>(.*?)</span>', block, re.I | re.S
        )
        publisher = text_of(pub_m.group(1)) if pub_m else "Other"
        original = money(block, "standard-price")
        sale = money(block, "discount-price")
        if original is None or sale is None or original <= 0 or sale <= 0:
            continue
        if sale > original:
            continue
        pct = round((1 - sale / original) * 100, 1)
        if pct <= 10:
            continue
        img_m = re.search(
            r'<img[^>]*class="[^"]*product-image[^"]*"[^>]*src="([^"]+)"', block, re.I
        )
        if not img_m:
            img_m = re.search(
                r'<img[^>]*src="([^"]*/images/PRODUCT/[^"]+_ful\.jpg)"', block, re.I
            )
        cover_url = normalize_cover_url(img_m.group(1)) if img_m else ""
        pid = pid_m.group(1)
        # The list card's "ful" image is only 200px wide. The product page
        # exposes the same cover at XL (900px) as /images/PRODUCT/XL/<id>_xl.jpg;
        # prefer it, with the list-card image as a fallback if XL is missing.
        xl_url = f"https://www.midtowncomics.com/images/PRODUCT/XL/{pid}_xl.jpg"
        deal = {
            "product_id": pid,
            "title": title,
            "publisher": publisher,
            "original_price": original,
            "sale_price": sale,
            "discount_percent": pct,
            "product_url": f"https://www.midtowncomics.com/product/{pid}",
            "cover_url": xl_url,
            "fallback_cover_url": cover_url or None,
            "cover_file": None,
            "cover_bytes": None,
            "cover_width": None,
            "cover_height": None,
            "cover_note": "",
        }
        deals.append(deal)
    # biggest saving first; deterministic fallback by product id
    deals.sort(
        key=lambda d: (
            -(round(d["original_price"] - d["sale_price"], 2)),
            d["title"].lower(),
        )
    )
    return deals


def parse_promo(html: str) -> dict | None:
    for m in re.finditer(
        r'<div[^>]*class="[^"]*ad-banner-header-slide[^"]*"[^>]*>(.*?)</div>',
        html,
        re.I | re.S,
    ):
        block = m.group(1)
        a = re.search(r'<a[^>]*href="([^"]+)"', block, re.I)
        img = re.search(r'<img[^>]*alt="([^"]+)"', block, re.I)
        if not (a and img):
            continue
        alt = text_of(img.group(1))
        if not re.search(r"(off|sale|deal|discount)", alt, re.I):
            continue
        href = unescape(a.group(1)).strip()
        if href.startswith("/"):
            href = "https://www.midtowncomics.com" + href
        pct_m = re.search(r"(\d+)\s*%\s*off", alt, re.I)
        discount = int(pct_m.group(1)) if pct_m else None
        # "Holiday Blowout Sale: Up to 75% Off Everything Online"
        title, subtitle = alt, None
        parts = re.split(r"\s*[:：]\s*", alt, maxsplit=1)
        if len(parts) == 2 and parts[0].strip() and parts[1].strip():
            title, subtitle = parts[0].strip(), parts[1].strip()
        elif discount is not None:
            title = re.sub(r"\s*[-–]?\s*up to\s+\d+\s*%\s*off.*$", "", alt, flags=re.I).strip()
        if not title:
            title = alt
        return {
            "title": title[:200],
            "subtitle": (subtitle or alt)[:300],
            "discount_percent": discount,
            "url": href,
        }
    return None


def compress_jpeg(raw: bytes, dest: Path) -> dict:
    if len(raw) < 1024 or raw[:3] != b"\xff\xd8\xff":
        raise ValueError("not a JPEG")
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
    raise ValueError("could not compress under 80KB")


def main() -> int:
    ap = argparse.ArgumentParser(description="Midtown deals + promo sync")
    ap.add_argument("out_dir")
    ap.add_argument("--delay", type=float, default=1.5)
    ap.add_argument("--deal-html", help="local fixture html instead of live deals page")
    ap.add_argument("--home-html", help="local fixture html instead of live homepage")
    ap.add_argument("--no-covers", action="store_true", help="skip cover downloads (fixture tests)")
    args = ap.parse_args()
    global _delay
    _delay = max(0.5, float(args.delay))
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    found_date = datetime.now(SH).date().isoformat()
    manifest: dict = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": "midtown_sync.py",
        "found_date": found_date,
        "expires_at": None,
        "deal_date": None,
        "expiry_source": None,
        "stale": False,
        "deal_url": DEAL_URL,
        "home_url": HOME_URL,
        "deals": [],
        "promo": None,
        "errors": [],
    }
    try:
        deal_html = (
            Path(args.deal_html).read_text(encoding="utf-8")
            if args.deal_html
            else http_get(DEAL_URL)
        )
        deals = parse_deals(deal_html)
        target = parse_target_date(deal_html)
        if target:
            manifest["expires_at"], manifest["deal_date"] = target
            manifest["expiry_source"] = "page_target_date"
            manifest["stale"] = datetime.fromisoformat(manifest["expires_at"]) <= datetime.now(timezone.utc)
        else:
            manifest["expires_at"] = deal_expiry()
            manifest["expiry_source"] = "fallback_clock"
            manifest["errors"].append("TargetDate not found on deals page; used the local clock as a fallback")
        if not deals:
            manifest["errors"].append("no qualifying Deals of the Day cards parsed (page may be blocked or changed)")
        if manifest["stale"]:
            manifest["errors"].append(
                "deals page still shows an expired batch (TargetDate "
                f"{manifest['expires_at']}); skipped cover/homepage downloads and write-back"
            )
        for deal in ([] if manifest["stale"] else deals[:30]):
            if args.no_covers or not deal.get("cover_url"):
                if not args.no_covers and not deal.get("cover_url"):
                    deal["cover_note"] = "no cover URL on card"
                manifest["deals"].append(deal)
                continue
            dest = out_dir / f"midtown-deal-{deal['product_id']}.jpg"
            candidates = [deal.get("cover_url"), deal.get("fallback_cover_url")]
            errors = []
            for candidate in dict.fromkeys(x for x in candidates if x):
                try:
                    raw = http_get(candidate, binary=True)
                    meta = compress_jpeg(raw, dest)
                    deal.update(
                        cover_file=dest.name,
                        cover_url=candidate,
                        cover_bytes=meta["bytes"],
                        cover_width=meta["width"],
                        cover_height=meta["height"],
                        cover_note=f"{meta['width']}x{meta['height']} q{meta['quality']} ({meta['bytes']} bytes) from {candidate.rsplit('/', 2)[-2]}",
                    )
                    errors = []
                    break
                except Exception as exc:
                    errors.append(f"{candidate.rsplit('/', 2)[-2]}: {str(exc)[:140]}")
            if errors:
                deal["cover_note"] = "cover failed: " + "; ".join(errors)
            manifest["deals"].append(deal)
        if manifest["stale"]:
            home_html = ""
        elif args.home_html:
            home_html = Path(args.home_html).read_text(encoding="utf-8")
        else:
            try:
                home_html = http_get(HOME_URL)
            except Exception as exc:
                home_html = ""
                manifest["errors"].append(f"homepage promo fetch failed: {str(exc)[:200]}")
        if home_html:
            promo = parse_promo(home_html)
            if promo:
                promo["found_date"] = found_date
                manifest["promo"] = promo
            else:
                manifest["errors"].append("no active site-wide promo banner parsed on homepage")
    except Exception as exc:
        manifest["errors"].append(str(exc)[:500])
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"done {len(manifest['deals'])} deals, promo={'yes' if manifest['promo'] else 'no'}, "
        f"{len(manifest['errors'])} errors -> {manifest_path}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
