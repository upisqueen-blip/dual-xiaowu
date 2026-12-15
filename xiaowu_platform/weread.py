"""微信读书开放 API 对接（Agent API Gateway）。

能力边界（实测 /_list 确认）：开放 API 只有元数据——书架、阅读进度、笔记划线、
阅读统计、书评、搜书/推荐，**没有书籍正文/章节内容接口**。因此本模块只做
A 屏「微信读书」数据卡片：本周阅读统计 + 在读进度 + 热门划线金句。
设备上的正文阅读仍走 TF 卡 TXT 方案，两者互补不冲突。

调用规范（官方 skills/SKILL.md v1.0.6）：
- 统一入口  POST https://i.weread.qq.com/api/agent/gateway
- 鉴权      Authorization: Bearer wrk-xxxx（key 绑定个人微信读书账号 vid）
- Body      业务参数与 api_name/skill_version 平铺同一层（禁止包 params）
- 每次请求必须带 skill_version；回包 upgrade_info 仅为非阻塞升级提示

API key 来源优先级：
1. 设备配置 content.wereadApiKey（每个家庭绑自己的微信读书账号）
2. 环境变量 WEREAD_API_KEY（单机/自用部署）

渲染入口 render_a_screen() 由 render.py 的 mode=="weread" 分支调用，
失败一律降级出图（参考 finance.py 模式），绝不让 /api/render 500。
"""
from __future__ import annotations

import json
import logging
import os
import time
import urllib.error
import urllib.request
from datetime import datetime
from typing import Any, Optional

logger = logging.getLogger(__name__)

_GATEWAY_URL = "https://i.weread.qq.com/api/agent/gateway"
_SKILL_VERSION = "1.0.6"

# 阅读数据低频变化（微信读书 App 端才有实时性要求），30 分钟缓存足够；
# 设备端 /api/render 每 5~15 分钟拉一次，缓存保证不会打爆微信读书网关。
_CACHE_TTL = 1800.0
_MAX_CACHE = 128
_cache: dict[str, tuple[float, Any]] = {}


class WeReadError(RuntimeError):
    """微信读书网关返回 errcode != 0 或网络失败。"""


def resolve_api_key(dual_config: Optional[dict], a_cfg: Optional[dict]) -> str:
    """设备配置优先，回落环境变量。key 绑定账号，绝不能硬编码进固件。"""
    for cfg in (a_cfg or {}, (dual_config or {}).get("content") or {}):
        key = str((cfg or {}).get("wereadApiKey") or (cfg or {}).get("apiKey") or "").strip()
        if key:
            return key
    return os.getenv("WEREAD_API_KEY", "").strip()


# ── 网关调用（带 TTL 缓存） ──────────────────────────────────
def _gateway(api_name: str, params: Optional[dict] = None,
             api_key: str = "", force: bool = False) -> dict[str, Any]:
    body = {"api_name": api_name, "skill_version": _SKILL_VERSION}
    body.update(params or {})
    # 缓存键必须含 api_key：key 绑定账号，不同用户的同参数请求绝不能共享缓存，
    # 否则 B 设备会拿到 A 账号的书架/划线（隐私事故）。force 用于绑定校验
    # （刚领的 key 必须实时验证，不能吃到任何缓存）。
    cache_key = api_name + "|" + repr(sorted((params or {}).items())) + "|" + api_key
    now = time.time()
    hit = _cache.get(cache_key)
    if hit and not force and now - hit[0] < _CACHE_TTL:
        return hit[1]

    req = urllib.request.Request(
        _GATEWAY_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        # 坏 Key/过期 Key 走 HTTP 401/403：先尝试读回包 JSON，读不出就带状态码抛错
        try:
            data = json.loads(exc.read().decode("utf-8"))
        except Exception:  # noqa: BLE001
            raise WeReadError(f"网关返回 HTTP {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise WeReadError(f"网络请求失败: {exc}") from exc
    if not isinstance(data, dict):
        raise WeReadError("网关返回非 JSON 对象")
    errcode = data.get("errcode")
    # 实测：正常回包 errcode 为 None 或 0；非 0 数字才是错误
    if isinstance(errcode, int) and errcode != 0:
        raise WeReadError(f"微信读书网关错误 errcode={errcode}: {data.get('errmsg') or ''}")

    if len(_cache) >= _MAX_CACHE:
        oldest = min(_cache, key=lambda k: _cache[k][0])
        _cache.pop(oldest, None)
    _cache[cache_key] = (now, data)
    return data


# ── 绑定校验 ─────────────────────────────────────────────
def validate_key(api_key: str) -> dict[str, Any]:
    """绑定流程用：实时校验用户粘贴的 Key，返回 {ok, nickname, reason}。

    - ok=True        → Key 有效，nickname 为该账号昵称
    - ok=False       → reason 为面向用户的中文提示（不泄露内部细节）
    force=True 绕过缓存：绑定必须打实时请求。
    """
    key = str(api_key or "").strip()
    if not key:
        return {"ok": False, "reason": "请先粘贴 API Key"}
    if not key.startswith("wrk-"):
        return {"ok": False,
                "reason": "Key 格式不对：应以 wrk- 开头，请回微信读书页面重新复制"}
    try:
        user = _gateway("/user", api_key=key, force=True)
        nickname = _clean_text(user.get("name"))
        return {"ok": bool(nickname), "nickname": nickname or "",
                "reason": "" if nickname else "网关未返回昵称，请重试"}
    except WeReadError as exc:
        msg = str(exc)
        if "errcode=" in msg or "HTTP 401" in msg or "HTTP 403" in msg:
            # key 无效/过期：网关回非 0 errcode 或 401/403
            return {"ok": False,
                    "reason": "Key 无效或已过期，请回微信读书页面重新领取并粘贴"}
        return {"ok": False, "reason": "网络异常，请稍后再试"}
    except Exception:  # noqa: BLE001
        return {"ok": False, "reason": "验证失败，请稍后再试"}


# ── 数据聚合：周统计 + 在读进度 + 金句 ───────────────────────
def fetch_summary(api_key: str) -> dict[str, Any]:
    """聚合卡片所需数据。任何子项失败都置 None 并继续，不让整卡失败。"""
    out: dict[str, Any] = {
        "user": None, "week": None, "reading": [], "quote": None,
    }
    try:
        out["user"] = _clean_text(_gateway("/user", api_key=api_key).get("name"))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[WEREAD] /user failed: %s", exc)

    # 1) 本周统计
    week = {}
    try:
        rd = _gateway("/readdata/detail", {"mode": "weekly"}, api_key)
        week = {
            "total_sec": int(rd.get("totalReadTime") or 0),
            "days": int(rd.get("readDays") or 0),
            "compare": rd.get("compare"),
            "longest": rd.get("readLongest") or [],
        }
    except Exception as exc:  # noqa: BLE001
        logger.warning("[WEREAD] /readdata/detail failed: %s", exc)
    out["week"] = week

    # 2) 在读列表：优先本周读得最多的书；本周没读则按书架最近阅读时间取前 3
    candidates: list[dict] = []
    seen_ids: set[str] = set()
    for item in week.get("longest") or []:
        book = item.get("book") or item.get("albumInfo") or {}
        bid = str(book.get("bookId") or "")
        if bid and bid not in seen_ids:
            seen_ids.add(bid)
            candidates.append({
                "bookId": bid,
                "title": _clean_text(book.get("title")),
                "author": _clean_text(book.get("author")),
                "readTime": int(item.get("readTime") or 0),
            })
    if len(candidates) < 3:
        try:
            shelf = _gateway("/shelf/sync", api_key=api_key)
            books = sorted(shelf.get("books") or [],
                           key=lambda b: int(b.get("readUpdateTime") or 0),
                           reverse=True)
            for b in books:
                bid = str(b.get("bookId") or "")
                if bid and bid not in seen_ids:
                    seen_ids.add(bid)
                    candidates.append({
                        "bookId": bid,
                        "title": str(b.get("title") or ""),
                        "author": str(b.get("author") or ""),
                        "readTime": 0,
                    })
                if len(candidates) >= 3:
                    break
        except Exception as exc:  # noqa: BLE001
            logger.warning("[WEREAD] /shelf/sync failed: %s", exc)

    # 3) 每本拉一次阅读进度（progress 0-100；0=没开始读）
    active_first: list[dict] = []
    for c in candidates[:3]:
        try:
            gp = _gateway("/book/getprogress", {"bookId": c["bookId"]}, api_key)
            bk = gp.get("book") or {}
            c["progress"] = int(bk.get("progress") or 0)
            c["started"] = bool(bk.get("isStartReading"))
            c["updateTime"] = int(bk.get("updateTime") or 0)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[WEREAD] /book/getprogress(%s) failed: %s", c["bookId"], exc)
            c["progress"] = None
            c["started"] = False
        active_first.append(c)
    # 开始读过的排前面，方便「正在读」语义
    active_first.sort(key=lambda c: (0 if c.get("started") else 1,
                                     -int(c.get("updateTime") or 0)))
    out["reading"] = active_first

    # 4) 金句：第一本在读/最近在读的书的热门划线第一名（全场最多人划）
    if active_first:
        top = active_first[0]
        try:
            bb = _gateway("/book/bestbookmarks",
                          {"bookId": top["bookId"], "chapterUid": 0}, api_key)
            items = bb.get("items") or []
            if items:
                best = max(items, key=lambda it: int(it.get("totalCount") or 0))
                text = _clean_text(best.get("markText"))
                if text:
                    out["quote"] = {
                        "text": text,
                        "likes": int(best.get("totalCount") or 0),
                        "book": top["title"],
                    }
        except Exception as exc:  # noqa: BLE001
            logger.warning("[WEREAD] /book/bestbookmarks failed: %s", exc)
    return out


def _fmt_duration(seconds: int) -> str:
    if seconds <= 0:
        return "0分钟"
    h, m = seconds // 3600, (seconds % 3600) // 60
    if h and m:
        return f"{h}小时{m}分"
    if h:
        return f"{h}小时"
    return f"{m}分钟"


def _clean_text(text: str) -> str:
    """剥掉 Noto CJK 字体打不出的字符（emoji/装饰符号），避免屏上豆腐块。"""
    out = []
    for ch in str(text or ""):
        code = ord(ch)
        if code == 0x200D or code == 0xFE0F:      # ZWJ / 变体选择符
            continue
        if 0x1F000 <= code <= 0x1FAFF:            # emoji 主区
            continue
        if 0x2600 <= code <= 0x27BF:              # 杂项符号/装饰箭头
            continue
        out.append(ch)
    return "".join(out).strip() or "微信读书用户"


# ── 渲染（黑白 1-bit，400x300 基准缩放） ─────────────────────
def render_a_screen(a_cfg: dict[str, Any], dual_config: Optional[dict],
                    w: int, h: int, mac: str = "",
                    battery: Optional[int] = None):
    from PIL import Image, ImageDraw

    from .render import (_draw_battery_indicator, _ellipsis_text, _load_cjk,
                         _text_w)

    scale = w / 400.0
    img = Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    font_title = _load_cjk(max(16, int(22 * scale)))
    font_body = _load_cjk(max(13, int(16 * scale)))
    font_meta = _load_cjk(max(11, int(13 * scale)))
    font_quote = _load_cjk(max(12, int(15 * scale)))

    today = datetime.now()
    api_key = resolve_api_key(dual_config, a_cfg)

    # 头部：标题 + 日期（与 render_reading 同款布局）
    draw.text((int(14 * scale), int(14 * scale)), "微信读书", fill=0, font=font_title)
    date_str = f"{today.month}月{today.day}日"
    draw.text((w - int(14 * scale) - _text_w(draw, date_str, font_meta),
               int(18 * scale)), date_str, fill=0, font=font_meta)
    draw.line([(int(10 * scale), int(44 * scale)),
               (w - int(10 * scale), int(44 * scale))], fill=0, width=1)

    if not api_key:
        draw.text((int(14 * scale), int(70 * scale)),
                  "未绑定微信读书账号", fill=0, font=font_body)
        draw.text((int(14 * scale), int(100 * scale)),
                  "在设备配置中填入 wereadApiKey", fill=0, font=font_meta)
        if battery is not None:
            _draw_battery_indicator(draw, w - int(16 * scale), int(20 * scale),
                                    battery, scale)
        return img

    try:
        summary = fetch_summary(api_key)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[WEREAD] summary failed: %s", exc)
        draw.text((int(14 * scale), int(80 * scale)),
                  "微信读书数据暂时获取失败", fill=0, font=font_body)
        draw.text((int(14 * scale), int(108 * scale)),
                  _ellipsis_text(draw, str(exc)[:40], font_meta,
                                 w - int(28 * scale)),
                  fill=0, font=font_meta)
        return img

    # 统计块：本周时长（大字）+ 天数/对比
    week = summary.get("week") or {}
    total_sec = int(week.get("total_sec") or 0)
    days = int(week.get("days") or 0)
    compare = week.get("compare")
    stat_y = int(56 * scale)
    draw.text((int(14 * scale), stat_y), "本周阅读", fill=0, font=font_body)
    draw.text((int(110 * scale), stat_y - int(3 * scale)),
              _fmt_duration(total_sec), fill=0, font=font_title)
    if days:
        draw.text((w - int(14 * scale) - _text_w(draw, f"{days}天", font_meta),
                   stat_y + int(2 * scale)), f"{days}天", fill=0, font=font_meta)
    cmp_txt = ""
    if isinstance(compare, (int, float)) and compare != 0:
        cmp_txt = f"比上周{'+' if compare > 0 else ''}{round(compare * 100)}%"
    if cmp_txt:
        draw.text((int(110 * scale), stat_y + int(26 * scale)),
                  cmp_txt, fill=0, font=font_meta)
    y = stat_y + int(30 * scale)
    if cmp_txt:
        y += int(6 * scale)
    draw.line([(int(10 * scale), y + int(6 * scale)),
               (w - int(10 * scale), y + int(6 * scale))], fill=0, width=1)

    # 在读列表（最多 3 本，标题左 · 进度右）
    y += int(16 * scale)
    reading = summary.get("reading") or []
    row_h = int(26 * scale)
    shown = 0
    for book in reading[:3]:
        title = str(book.get("title") or "")
        shown_title = title if title.startswith(("《", "「")) else f"《{title}》"
        progress = book.get("progress")
        started = book.get("started")
        right = "未开始" if not started else (
            f"{int(progress)}%" if progress is not None else "")
        max_w = w - int(14 * scale) * 2 - _text_w(draw, right, font_meta) - int(12 * scale)
        draw.text((int(14 * scale), y), _ellipsis_text(draw, shown_title, font_body, max_w),
                  fill=0, font=font_body)
        if right:
            draw.text((w - int(14 * scale) - _text_w(draw, right, font_meta),
                       y + int(2 * scale)), right, fill=0, font=font_meta)
        y += row_h
        shown += 1
        draw.line([(int(10 * scale), y - int(4 * scale)),
                   (w - int(10 * scale), y - int(4 * scale))], fill=0, width=1)
    if not shown:
        draw.text((int(14 * scale), y), "书架暂无图书", fill=0, font=font_body)
        y += row_h

    # 金句：热门划线第一名
    quote = summary.get("quote")
    quote_top = y + int(8 * scale)
    quote_bottom = h - int(30 * scale)
    if quote and quote_bottom - quote_top > int(34 * scale):
        text = str(quote.get("text") or "").strip()
        book_title = str(quote.get("book") or "")
        likes = int(quote.get("likes") or 0)
        # 简单按宽度折行（最多 3 行，超出省略）
        max_w = w - int(28 * scale)
        lines: list[str] = []
        cur = ""
        for ch in text:
            if _text_w(draw, cur + ch, font_quote) > max_w:
                lines.append(cur)
                cur = ch
                if len(lines) == 3:
                    break
            else:
                cur += ch
        if len(lines) < 3 and cur:
            lines.append(cur)
        if len(lines) == 3 and (len("".join(lines)) < len(text)):
            lines[2] = _ellipsis_text(draw, lines[2], font_quote, max_w)
        draw.text((int(14 * scale), quote_top), "「", fill=0, font=font_quote)
        qy = quote_top
        for i, line in enumerate(lines):
            prefix = "" if i == 0 else " "
            draw.text((int(22 * scale), qy), prefix + line, fill=0, font=font_quote)
            qy += int(20 * scale)
        src = f"—— {book_title[:12]}{'…' if len(book_title) > 12 else ''} · {likes}人划线"
        draw.text((int(14 * scale), min(qy + int(4 * scale), quote_bottom)),
                  _ellipsis_text(draw, src, font_meta, w - int(28 * scale)),
                  fill=0, font=font_meta)

    # 底部 footer
    nick = summary.get("user")
    footer = f"{nick} 的阅读时光" if nick else "微信读书 · 数据卡片"
    draw.text((int(14 * scale), h - int(20 * scale)),
              _ellipsis_text(draw, footer, font_meta, w // 2), fill=0, font=font_meta)
    if battery is not None:
        _draw_battery_indicator(draw, w - int(16 * scale), h - int(14 * scale),
                                battery, scale)
    return img
