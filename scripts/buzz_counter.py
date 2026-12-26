#!/usr/bin/env python3
"""讨论度数量分预检（源自 Muse 2026-12-24 非 AI 脚本包）。

只做确定性部分：Google News RSS 数近 14 天新闻/文章条数、检测标题事件
关键词，输出证据清单和数量分（满分 50）。

不能脚本化的部分：新闻相关性、社媒互动 30 分、事件驱动 20 分仍由 AI
判断。Reddit/Bluesky 公开接口在 Muse 实测被拦，所以脚本不把“新闻数”当
最终讨论度，也不把没查到当作绝对没人聊。

用法（在 DSH 项目根目录）：
  python scripts/buzz_counter.py "Chainkata #3" "Superman #46"
输出 JSON 数组；每项带 news_count_14d / quantity_score_of_50 / evidence /
error / ai_still_needed。脚本失败时 error 非空，不编造条数。
"""
import json
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime

EVENT_KW = [
    "movie", "film", "cast", "trailer", "sold out", "reprint", "printing",
    "orders", "variant", "announces", "series", "death", "dies",
    "first appearance",
]


def news_items(query):
    url = (
        "https://news.google.com/rss/search?q="
        + urllib.parse.quote(query + " comic")
        + "&hl=en-US&gl=US&ceid=US:en"
    )
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    xml = urllib.request.urlopen(req, timeout=30).read()
    root = ET.fromstring(xml)
    cutoff = datetime.now(timezone.utc) - timedelta(days=14)
    items = []
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        pub = it.findtext("pubDate") or ""
        try:
            dt = parsedate_to_datetime(pub)
        except Exception:
            continue
        if dt < cutoff:
            continue
        items.append(
            {
                "title": title,
                "date": dt.date().isoformat(),
                "link": it.findtext("link") or "",
                "event_hits": [k for k in EVENT_KW if k in title.lower()],
            }
        )
    return items


def quantity_score(n):
    # 与漫画墙口径一致：0=0, 1=15, 2-3=30, 4-6=40, 7+=50。
    return 0 if n == 0 else 15 if n == 1 else 30 if n <= 3 else 40 if n <= 6 else 50


def main():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    queries = sys.argv[1:]
    if not queries:
        print('用法: python scripts/buzz_counter.py "书名1" ["书名2" ...]', file=sys.stderr)
        return 1
    out = []
    for q in queries:
        try:
            items = news_items(q)
            err = None
        except Exception as exc:  # noqa: BLE001 - report to the caller; never invent a count
            items, err = [], str(exc)
        out.append(
            {
                "query": q,
                "window_days": 14,
                "news_count_14d": len(items),
                "quantity_score_of_50": quantity_score(len(items)),
                "event_signal_titles": [i["title"] for i in items if i["event_hits"]][:5],
                "evidence": items[:10],
                "error": err,
                "ai_still_needed": "相关性判断 + 互动分(0-30) + 事件驱动分(0-20)；社媒计数接口被拦，脚本拿不到",
            }
        )
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
