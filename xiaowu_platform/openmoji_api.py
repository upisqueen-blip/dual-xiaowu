"""OpenMoji 开放素材中台（供换图系统 / 创作者平台调用）。

背景：OpenMoji 没有官方 REST Search API，分发方式是「一份元数据 json + CDN SVG」。
本模块把这套能力包装成中台接口：

  GET /api/openmoji/search?q=cat&page=1   中英双语搜索，返回条目（不含 SVG 本体）
  GET /api/openmoji/svg/{hexcode}?size=   拉 CDN 原始 SVG → 清洗 → 四色映射 → 返回 SVG
  GET /api/openmoji/manifest              返回当前加载的元数据规模 / 版本信息

设计要点：
- 元数据本地化：data/openmoji.json（4567 条，2.2MB），启动加载一次常驻内存，零网络依赖。
  联网拉取作为可选兜底（NETWORK_REFRESH=1），避免 GitHub SSL 抖动拖慢启动。
- SVG 主源 openmoji.org（本环境稳定），备源 jsdelivr；结果内存缓存 15 分钟。
- 四色映射：#000000 / #FFFFFF / #D82626 / #FFD300，删除渐变/滤镜/半透明，
  与墨水屏 BWYR 色板一致；前端 XwImage 管线会再做一次抖动量化，双重保障。
- 许可证 CC BY-SA 4.0：所有响应带 attribution 字段，调用方需在前端展示署名。

依赖：仅 httpx（项目已有），无 bs4 / cairosvg（Windows 装 cairo 系统库易失败，
PNG 渲染交给换图系统前端 Canvas 管线完成）。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Optional

import httpx
from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse, Response

# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------
_HERE = Path(__file__).resolve().parent
_META_PATH = _HERE.parent / "data" / "openmoji.json"
_META_URL = "https://raw.githubusercontent.com/hfg-gmuend/openmoji/master/data/openmoji.json"

# 主源稳定（openmoji.org），备源 jsdelivr；组合序列 hexcode 带 '-' 原样拼接
_SVG_SOURCES = [
    "https://openmoji.org/data/color/svg/{hexcode}.svg",
    "https://cdn.jsdelivr.net/gh/hfg-gmuend/openmoji/color/svg/{hexcode}.svg",
]

CACHE_TTL = 15 * 60          # SVG 缓存 15 分钟
PAGE_SIZE = 24               # 每页条数
ATTRIBUTION = "Emoji 素材来自 OpenMoji (CC BY-SA 4.0)"

# BWYR 四色板（与换图系统 config.js PALETTE 保持一致）
PALETTE = ["#000000", "#FFFFFF", "#D82626", "#FFD300"]
_PALETTE_RGB = [(0, 0, 0), (255, 255, 255), (216, 38, 38), (255, 211, 0)]

# 中文关键词 → 英文检索词。国内用户搜「猫 / 微笑 / 星星」也能命中。
# 值会也被追加进匹配串，因此一个中文词可映射多个英文词（空格分隔）。
ZH_TAGS = {
    "猫": "cat kitten", "猫咪": "cat kitten", "小狗": "dog puppy", "狗": "dog puppy",
    "熊猫": "panda", "兔子": "rabbit bunny", "熊": "bear", "狐狸": "fox",
    "笑脸": "smile happy grin", "微笑": "smile happy", "笑": "laugh smile happy",
    "哭": "cry sad tear", "生气": "angry mad", "爱心": "heart love", "心": "heart love",
    "星星": "star", "太阳": "sun", "月亮": "moon", "云": "cloud", "彩虹": "rainbow",
    "花": "flower blossom", "树": "tree", "叶子": "leaf", "草": "grass",
    "房子": "house home building", "家": "house home", "车": "car vehicle",
    "火车": "train", "飞机": "airplane plane rocket", "火箭": "rocket",
    "食物": "food", "苹果": "apple", "香蕉": "banana", "蛋糕": "cake",
    "咖啡": "coffee", "冰淇淋": "ice cream", "水果": "fruit",
    "男孩": "boy man", "女孩": "girl woman", "婴儿": "baby", "家庭": "family",
    "医生": "doctor", "老师": "teacher", "警察": "police", "工人": "worker",
    "礼物": "gift present", "生日": "birthday", "圣诞": "christmas santa",
    "火焰": "fire", "水": "water drop", "雪": "snow", "闪电": "lightning",
    "书": "book", "音乐": "music", "灯泡": "bulb light", "眼睛": "eye",
    "手": "hand", "拇指": "thumbs up", "胜利": "victory peace", "ok": "ok",
    "时钟": "clock time", "闹钟": "alarm clock", "天气": "weather",
    "地球": "earth globe", "世界": "earth globe", "旗帜": "flag",
    "奖牌": "medal trophy", "奖杯": "trophy", "金钱": "money dollar",
    "感叹": "exclamation", "问号": "question", "数字": "number",
    "运动": "sport ball", "足球": "football soccer", "篮球": "basketball",
    "旅行": "travel", "海滩": "beach", "山": "mountain",
}

# ---------------------------------------------------------------------------
# 元数据索引（启动加载一次）
# ---------------------------------------------------------------------------
_META: list[dict] = []
_BY_HEX: dict[str, dict] = {}
_INDEX: list[tuple[dict, str]] = []   # (item, 拼好的小写检索串)
_LOCK = threading.Lock()


def _load_meta() -> list[dict]:
    """优先本地元数据；NETWORK_REFRESH=1 时联网拉取并回写本地。"""
    if os.getenv("OPENMOJI_NETWORK_REFRESH", "").lower() in {"1", "true", "yes"}:
        try:
            resp = httpx.get(_META_URL, timeout=25, trust_env=True)
            resp.raise_for_status()
            data = resp.json()
            if isinstance(data, list) and len(data) > 1000:
                _META_PATH.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                return data
        except Exception:
            pass  # 联网失败就用本地文件
    if _META_PATH.exists():
        try:
            data = json.loads(_META_PATH.read_text(encoding="utf-8"))
            if isinstance(data, list):
                return data
        except Exception:
            pass
    return []


def _rebuild_index(data: list[dict]) -> None:
    global _META, _BY_HEX, _INDEX
    _META = data
    _BY_HEX = {}
    _INDEX = []
    for item in data:
        hexcode = item.get("hexcode") or ""
        if not hexcode:
            continue
        _BY_HEX[hexcode.upper()] = item
        # 拼检索串：annotation + tags + openmoji_tags + group + subgroups + emoji
        hay = " ".join(str(item.get(k) or "") for k in (
            "annotation", "tags", "openmoji_tags", "group", "subgroups", "emoji"
        )).lower().replace("_", " ")
        _INDEX.append((item, hay))


_rebuild_index(_load_meta())


def _tokenize(text: str) -> list[str]:
    """把逗号/空格分隔的字符串拆成独立小写 token（不做子串）。"""
    return [w for w in re.split(r"[,\s]+", str(text or "").strip().lower()) if w]


def _expand_query(q: str) -> list[str]:
    """中文词扩展成英文检索词；每个英文词独立成 token，避免连续串误匹配。"""
    q = (q or "").strip().lower()
    if not q:
        return []
    words = _tokenize(q)
    # 中文整词优先：长词先匹配，且命中长词后跳过被它包含的短词
    # （如「熊猫」命中后不再扩展「猫」，否则 cat 会混进结果）
    matched_zh: list[str] = []
    for zh in sorted(ZH_TAGS, key=len, reverse=True):
        if zh in q and not any(zh in longer for longer in matched_zh):
            matched_zh.append(zh)
            words.extend(_tokenize(ZH_TAGS[zh]))
    return list(dict.fromkeys(words))


def _token_set(*fields) -> set[str]:
    raw = " ".join(str(f or "").lower().replace("_", " ") for f in fields)
    return set(re.findall(r"[a-z0-9]+", raw))


def _score(item: dict, words: list[str]) -> int:
    """按命中字段加权：annotation > openmoji_tags > tags > group。"""
    w = set(words)
    score = 0
    score += 5 * len(w & _token_set(item.get("annotation")))
    score += 3 * len(w & _token_set(item.get("openmoji_tags")))
    score += 1 * len(w & _token_set(item.get("tags")))
    score += 1 * len(w & _token_set(item.get("group"), item.get("subgroups")))
    return score


def search(q: str = "", page: int = 1, page_size: int = PAGE_SIZE) -> dict:
    """中英双语搜索。token 精确匹配 + 字段加权，返回统一结构供换图系统消费。"""
    words = _expand_query(q)
    page = max(1, int(page or 1))
    page_size = max(1, min(60, int(page_size or PAGE_SIZE)))

    if not words:
        matched = sorted(_INDEX, key=lambda t: (t[0].get("order") or 0))[:page * page_size]
        total = len(_INDEX)
    else:
        scored = [(_score(item, words), item) for item, _ in _INDEX]
        scored = [(s, it) for s, it in scored if s > 0]
        scored.sort(key=lambda t: (-t[0], t[1].get("order") or 0))
        matched = [(it, "") for s, it in scored]
        total = len(matched)

    start = (page - 1) * page_size
    chunk = matched[start:start + page_size]
    items = []
    for item, _ in chunk:
        hexcode = item.get("hexcode") or ""
        items.append({
            "id": "openmoji:" + hexcode,
            "hexcode": hexcode,
            "emoji": item.get("emoji") or "",
            "title": (item.get("annotation") or hexcode).replace("_", " ").capitalize(),
            "tags": item.get("openmoji_tags") or item.get("tags") or "",
            "group": item.get("group") or "",
            "hasSkinTone": bool(item.get("skintone")),
            "source": "openmoji",
            "sourceName": "OpenMoji",
            "license": "CC BY-SA 4.0",
            "attribution": ATTRIBUTION,
            "link": f"https://openmoji.org/library/?search={hexcode}",
            "thumb": f"/api/openmoji/svg/{hexcode}",
            "url": f"/api/openmoji/svg/{hexcode}",
        })

    return {
        "ok": True,
        "items": items,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "hasMore": start + page_size < total,
        "attribution": ATTRIBUTION,
    }


# ---------------------------------------------------------------------------
# SVG 清洗 + 四色映射
# ---------------------------------------------------------------------------
_SVG_CACHE: dict[str, dict] = {}   # hexcode -> {t, svg}


def _hex_to_rgb(s: str):
    s = s.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return None
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return None


def _nearest_palette(rgb) -> str:
    r, g, b = rgb
    best, best_d = PALETTE[0], 1 << 30
    for color, (pr, pg, pb) in zip(PALETTE, _PALETTE_RGB):
        d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2
        if d < best_d:
            best_d, best = d, color
    return best


def _map_fill(match: re.Match) -> str:
    """把 fill="..." 就近映射到四色板；none/url(...) 等保留或转黑。"""
    raw = match.group(1) or ""
    if raw.lower() == "none":
        return match.group(0)
    rgb = _hex_to_rgb(raw)
    if rgb is None:
        # rgb(r,g,b) 形式
        m = re.match(r"rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)", raw, re.I)
        rgb = (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else (0, 0, 0)
    return 'fill="' + _nearest_palette(rgb) + '"'


def _map_stroke(match: re.Match) -> str:
    raw = match.group(1) or ""
    if raw.lower() == "none":
        return match.group(0)
    # 描边统一转黑：墨水屏描边用纯黑最清晰
    return 'stroke="#000000"'


def clean_svg(raw: str, size: Optional[int] = None) -> str:
    """删除渐变/滤镜/半透明，颜色映射到 BWYR 四色，可选套尺寸。"""
    svg = raw.strip()
    # 去掉 XML 声明
    svg = re.sub(r"<\?xml[^>]*\?>", "", svg)
    # 删除 defs（渐变/滤镜/裁剪定义）与 style 标签
    svg = re.sub(r"<defs\b.*?</defs>", "", svg, flags=re.S | re.I)
    svg = re.sub(r"<style\b.*?</style>", "", svg, flags=re.S | re.I)
    svg = re.sub(r"<(linearGradient|radialGradient|filter|clipPath|mask|pattern)\b.*?</\1\s*>", "", svg, flags=re.S | re.I)
    svg = re.sub(r"<(linearGradient|radialGradient|filter|clipPath|mask|pattern)\b[^>]*/>", "", svg, flags=re.I)
    # 删除半透明相关属性
    svg = re.sub(r'\s(opacity|fill-opacity|stroke-opacity|filter|clip-path|mask)="[^"]*"', "", svg, flags=re.I)
    # 颜色映射
    svg = re.sub(r'fill="([^"]*)"', _map_fill, svg, flags=re.I)
    svg = re.sub(r'stroke="([^"]*)"', _map_stroke, svg, flags=re.I)
    # style 内联属性里的颜色（少数 emoji 用 style="fill:#xxx"）
    def _map_style(m: re.Match) -> str:
        body = m.group(1)
        body = re.sub(r"fill:\s*([^;\"']+)", lambda x: "fill:" + (
            _nearest_palette(_hex_to_rgb(x.group(1).strip())) if _hex_to_rgb(x.group(1).strip()) else "#000000"
        ), body, flags=re.I)
        body = re.sub(r"stroke:\s*([^;\"']+)", "stroke:#000000", body, flags=re.I)
        return 'style="' + body + '"'
    svg = re.sub(r'style="([^"]*)"', _map_style, svg, flags=re.I)
    # 根标签加 crispEdges 与 viewBox（OpenMoji 原生 72×72）
    if "<svg" in svg:
        svg = re.sub(r"<svg\b", '<svg shape-rendering="crispEdges"', svg, count=1)
        if "viewBox" not in svg:
            svg = re.sub(r"<svg\b", '<svg viewBox="0 0 72 72"', svg, count=1)
        # 尺寸：先去掉原有 width/height，再统一加（避免重复属性互相覆盖）
        svg = re.sub(r'\s(width|height)="[^"]*"', "", svg, count=2)
        if size:
            svg = re.sub(r"<svg\b", f'<svg width="{size}" height="{size}"', svg, count=1)
    # 细节过多检测：path 数量过多在墨水屏上糊成一团
    path_count = len(re.findall(r"<path\b", svg, flags=re.I))
    return svg, path_count


def _set_svg_size(svg: str, size: Optional[int]) -> str:
    """给 SVG 根标签套尺寸（原版只有 viewBox，需补 width/height 才能在 <img> 里正常显示）。"""
    out = svg
    if size:
        out = re.sub(r"\s(width|height)=\"[^\"]*\"", "", out, count=2)
        out = re.sub(r"<svg\b", f'<svg width="{size}" height="{size}"', out, count=1)
    return out


async def _fetch_raw_svg(key: str) -> str:
    """从 CDN 拉原版彩色 SVG（不清洗）。"""
    last_err = ""
    for tpl in _SVG_SOURCES:
        url = tpl.format(hexcode=key)
        try:
            async with httpx.AsyncClient(timeout=12, trust_env=True) as client:
                resp = await client.get(url)
            if resp.status_code == 200 and "<svg" in resp.text:
                return re.sub(r"<\?xml[^>]*\?>", "", resp.text).strip()
            last_err = f"status {resp.status_code}"
        except Exception as e:
            last_err = str(e)
    raise RuntimeError(f"SVG 拉取失败: {last_err}")


async def fetch_svg(hexcode: str, size: Optional[int] = None, raw: bool = False) -> dict:
    """拉 CDN SVG →（默认四色清洗 / raw 原版彩色）→ 返回 {svg, pathCount}。带 15min 缓存。

    raw=True 用于「前台显示彩色原图」：OpenMoji 原版本身是扁平配色 + 少量渐变，
    浏览器 Canvas 可直接渲染，效果比中台粗暴映射好看；推送时前端 XwImage 管线仍会
    做真实四色抖动量化，满足墨水屏硬件要求。
    """
    key = hexcode.upper()
    cache_key = key + ":raw" if raw else key
    cached = _SVG_CACHE.get(cache_key)
    if cached and time.time() - cached["t"] < CACHE_TTL:
        svg = cached["svg"]
    else:
        raw_svg = await _fetch_raw_svg(key)
        svg = raw_svg if raw else clean_svg(raw_svg, None)[0]
        with _LOCK:
            _SVG_CACHE[cache_key] = {"t": time.time(), "svg": svg}

    out = _set_svg_size(svg, size)
    path_count = len(re.findall(r"<path\b", out, flags=re.I))
    return {"svg": out, "pathCount": path_count}


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------
router = APIRouter(prefix="/api/openmoji", tags=["openmoji"])


@router.get("/manifest")
def manifest():
    return {
        "ok": True,
        "count": len(_META),
        "attribution": ATTRIBUTION,
        "license": "CC BY-SA 4.0",
        "metaSource": "data/openmoji.json (local)",
        "svgSources": _SVG_SOURCES,
        "cacheTtl": CACHE_TTL,
    }


@router.get("/search")
def api_search(
    q: str = Query("", description="关键词，支持中文（猫/狗/微笑…）或英文（cat/dog/smile…）"),
    page: int = Query(1, ge=1),
    pageSize: int = Query(PAGE_SIZE, ge=1, le=60),
):
    return search(q, page, pageSize)


@router.get("/svg/{hexcode}")
async def api_svg(
    hexcode: str,
    size: Optional[int] = Query(None, ge=32, le=1024, description="输出尺寸，如 200"),
    raw: bool = Query(False, description="true=返回 OpenMoji 原版彩色 SVG；默认 false=四色清洗"),
):
    item = _BY_HEX.get(hexcode.upper())
    if not item:
        return JSONResponse({"ok": False, "error": "未知的 hexcode"}, status_code=404)
    try:
        result = await fetch_svg(hexcode, size, raw=raw)
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=502)
    return Response(
        content=result["svg"],
        media_type="image/svg+xml",
        headers={
            "Cache-Control": f"public, max-age={CACHE_TTL}",
            "X-OpenMoji-License": "CC BY-SA 4.0",
            "X-OpenMoji-Attribution": "OpenMoji",
            "X-Path-Count": str(result["pathCount"]),
        },
    )
