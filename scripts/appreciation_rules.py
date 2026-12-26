#!/usr/bin/env python3
"""升值空间规则引擎（源自 Muse 2026-12-24 非 AI 脚本包，仅作初筛对照）。

把结构化信号换算成五维参考分/依据模板；最终上墙分的依据与画面判断仍由
AI 负责。规则不把“是否用户偏好画师”作为加分；画师按市场热度名单分档。

用法（在 DSH 项目根目录）：
  python scripts/appreciation_rules.py signals.json
  Get-Content signals.json -Raw | python scripts/appreciation_rules.py

signals.json 可为一条对象或多条数组：
  {"title": "...", "artist": "...", "buzz_score": 60,
   "art_score": 12, "key_flags": ["series_hot"], "reprint_count": 2}
  变体另加 "variant": true，art_score 仍是 0-20（脚本换算成 0-35）。
缺信号时用保守默认分，绝不把默认分冒充已查证结果。
"""
import json
import sys
from pathlib import Path

# 市场画师热度分档（封面画师维 0-20；变体按 0-40 分档）。
ARTIST_TIERS = {
    20: [
        "Jorge Corona", "Dexter Soy", "AKA", "药妖", "Daniel Warren Johnson",
        "Peach Momoko", "Jenny Frison", "Artgerm", "Stanley Lau",
    ],
    16: ["Joshua Sway Swaby", "Sway", "Marguerite Sauvage", "Rickie Yagawa"],
    12: [],
}
SERIES_HOT = ["Chainkata", "Infernal Hulk", "Absolute Batman", "Ultimate Spider-Man"]
KEY_SCORES = {
    "first_appearance": 20, "major_event": 16, "series_hot": 12,
    "anniversary": 10, "new_series_1": 12, "death": 14,
}


def artist_score(name):
    if not name:
        return 6, "画师未知，给保守分"
    for score, names in ARTIST_TIERS.items():
        if any(n.lower() in name.lower() for n in names):
            return score, f"{name} 在热度名单 {score} 分档"
    return 8, f"{name} 不在名单，按普通画师保守分（爆红需手动加名单）"


def score_book(sig):
    buzz = sig.get("buzz_score")  # 只应传当前 v3 讨论度；旧口径分不要传
    topic = round(buzz / 5) if isinstance(buzz, (int, float)) else 6
    artist, artist_note = artist_score(sig.get("artist", ""))
    art = sig.get("art_score")
    art = art if isinstance(art, (int, float)) else 10
    key_flags = sig.get("key_flags", [])
    key = max([KEY_SCORES.get(f, 0) for f in key_flags], default=6)
    title = sig.get("title", "")
    series = 16 if any(s.lower() in title.lower() for s in SERIES_HOT) else 10
    if sig.get("reprint_count", 0) >= 2:
        series = min(18, series + 2)
    dims = {
        "话题讨论": topic,
        "封面画师": artist,
        "画面本身": art,
        "关键性": key,
        "系列/角色热度": series,
    }
    total = sum(dims.values())
    return {
        "title": title,
        "dimensions": dims,
        "total": total,
        "level": "高" if total >= 70 else "中" if total >= 45 else "低",
        "notes": [
            artist_note,
            "激励比例不计分" if sig.get("incentive_ratio") else "无激励比例信息",
            "画面分需 AI 目检" if "art_score" not in sig else "画面分来自 AI 目检",
        ],
    }


VARIANT_ARTIST = {
    "Peach Momoko": 38, "Jorge Corona": 34, "Dexter Soy": 32, "AKA": 24,
    "Daniel Warren Johnson": 22, "Jenny Frison": 34, "Artgerm": 34,
    "Joshua Sway Swaby": 28, "Marguerite Sauvage": 26,
}


def score_variant(sig):
    """单张变体封面：画师 0-40 + 画面 0-35 + 话题 0-25。"""
    name = sig.get("artist", "")
    artist = next(
        (v for k, v in VARIANT_ARTIST.items() if k.lower() in name.lower()),
        None,
    )
    if artist is None:
        base, _note = artist_score(name)
        artist = base * 2 - 2
        note = f"{name} 未在变体市场名单，按普通画师保守分"
    else:
        note = f"{name} 变体市场分档 {artist}/40（Muse 已收藏样本校准）"
    art = sig.get("art_score")
    art35 = round(art / 20 * 35) if isinstance(art, (int, float)) else 24
    buzz = sig.get("buzz_score")
    topic = round(buzz / 4) if isinstance(buzz, (int, float)) else 4
    total = artist + art35 + topic
    return {
        "title": sig.get("title", ""),
        "variant_total": total,
        "level": "高" if total >= 70 else "中" if total >= 45 else "低",
        "breakdown": {"画师": artist, "画面": art35, "话题": topic},
        "notes": [note],
    }


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    raw = (
        Path(sys.argv[1]).read_text(encoding="utf-8")
        if len(sys.argv) > 1
        else sys.stdin.read()
    )
    sig = json.loads(raw)
    items = sig if isinstance(sig, list) else [sig]
    out = [score_variant(i) if i.get("variant") else score_book(i) for i in items]
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
