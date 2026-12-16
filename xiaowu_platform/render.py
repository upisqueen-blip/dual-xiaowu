"""
双屏模式渲染器（自包含、无 LLM / 天气依赖）
============================================

由固件在 /api/render?persona=DUAL_A / DUAL_B 时调用，以及浏览器快照 /api/preview 调用。

- DUAL_A（A 屏 / FPC1 黑白快刷 SSD1619）：渲染便签 / 作业 / 阅读 / 相册 / 场景模块，
  输出 1bpp BMP。
- DUAL_B（B 屏 / FPC2 彩色 SSD2683ZA）：渲染今日课程表 / 相册 / 场景模块，
  输出 2bpp 彩色原始帧（0=黑 1=白 2=黄 3=红，与固件 PackInkSightFourColor 一致）。

渲染逻辑全部在服务端（复用 PIL + 自带中文字体），固件侧只负责拉图 + 刷屏，
无需在 MCU 上做文本排版，规避墨水屏字号/编码痛点。

移植自 backend/core/dual_render.py，去掉了对 image_processing / json_renderer /
mode_registry 的依赖，相册走简化版照片管线，天气模式在无数据源时降级为文字看板，
保证「开箱即跑、无外部 API 也能出图」。
"""
from __future__ import annotations

import io
import logging
import re
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Optional

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont
from . import data_api
from .settings import settings
from .store import Store

store = Store(settings.database_path)

logger = logging.getLogger(__name__)

# 自带中文字体（项目内 fonts/ 目录，随仓库分发，无需外网下载）。
_FONT_DIR = Path(__file__).resolve().parent / "fonts"
_UPLOAD_DIR = Path(__file__).resolve().parent.parent / "data" / "uploads"

_WEEKDAY_CN = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]

# 设备没有任何内容配置时的兜底场景：系统场景（A 屏欢迎页 + B 屏天气）。
# 旧版缺省是 study，结果未配置设备一上来就是「作业/课程表」，对刚拆封的用户是噪音。
DEFAULT_SCENE_KEY = "system"


# ── 字体 / 打包助手 ──────────────────────────────────────────
def _load_cjk(size: int, bold: bool = False):
    """加载中文黑体（优先自带 Noto Sans SC）；逐级回落，绝不崩溃。

    顺序：Noto Sans SC（Regular/Bold）→ Noto Serif SC → 系统微软雅黑/
    Noto CJK（Linux）/ 苹方（macOS）→ Pillow 默认字体。
    """
    candidates: list[Path] = [
        _FONT_DIR / ("NotoSansSC-Bold.otf" if bold else "NotoSansSC-Regular.otf"),
        _FONT_DIR / "NotoSerifSC-Regular.ttf",
    ]
    if bold:
        candidates.append(Path("C:/Windows/Fonts/msyhbd.ttc"))
        candidates.append(Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"))
    candidates.append(Path("C:/Windows/Fonts/msyh.ttc"))
    candidates.append(Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"))
    candidates.append(Path("/System/Library/Fonts/PingFang.ttc"))
    for path in candidates:
        try:
            if path.is_file():
                return ImageFont.truetype(str(path), size)
        except Exception:  # noqa: BLE001
            continue
    return ImageFont.load_default()


def _load_serif(size: int, bold: bool = False):
    """加载中文宋体（欢迎页/引导页用，观感更正式）；缺字体时回落黑体。"""
    candidates: list[Path] = [
        _FONT_DIR / ("NotoSerifSC-Bold.ttf" if bold else "NotoSerifSC-Regular.ttf"),
        Path("C:/Windows/Fonts/simsun.ttc"),
        Path("/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc"),
    ]
    for path in candidates:
        try:
            if path.is_file():
                return ImageFont.truetype(str(path), size)
        except Exception:  # noqa: BLE001
            continue
    return _load_cjk(size, bold=bold)


def image_to_bmp_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="BMP")
    return buf.getvalue()


def image_to_png_bytes(img: Image.Image) -> bytes:
    if img.mode == "1":
        img = img.convert("L")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def image_to_raw_2bpp(img: Image.Image) -> bytes:
    """4 色 e-ink 2bpp 打包：0=黑 1=白 2=黄 3=红，4 像素/字节，MSB 优先。"""
    if img.mode != "P":
        img = img.convert("P")
    pixels = img.load()
    w, h = img.size
    out = bytearray(w * h // 4)
    idx = 0
    for y in range(h):
        for x in range(0, w, 4):
            packed = 0
            for bit in range(4):
                px = x + bit
                color = (pixels[px, y] & 0x03) if px < w else 0x01
                packed |= color << (6 - bit * 2)
            out[idx] = packed
            idx += 1
    return bytes(out)


def image_to_raw_4bpp(img: Image.Image) -> bytes:
    """6 色（E6）4bpp 打包：2 像素/字节，高 nibble=左像素。"""
    if img.mode != "P":
        img = img.convert("P")
    pixels = img.load()
    w, h = img.size
    out = bytearray((w + 1) // 2 * h)
    idx = 0
    for y in range(h):
        for x in range(0, w, 2):
            hi = (pixels[x, y] & 0x0F) if x < w else 0x01
            lo = (pixels[x + 1, y] & 0x0F) if x + 1 < w else 0x01
            out[idx] = (hi << 4) | lo
            idx += 1
    return bytes(out)


def _palette_p_image(w: int, h: int, colors: int = 4) -> Image.Image:
    """彩色调色板图像：索引 0=黑 1=白 2=黄(四色)/红(三色) 3=红。"""
    img = Image.new("P", (w, h), 1)  # 默认白底
    palette = []
    for i in range(256):
        if i == 0:
            palette += [0, 0, 0]
        elif i == 1:
            palette += [255, 255, 255]
        elif i == 2:
            palette += [255, 214, 0] if colors >= 4 else [230, 30, 30]
        elif i == 3:
            palette += [230, 30, 30]
        else:
            palette += [255, 255, 255]
    img.putpalette(palette)
    return img


# 面板支持的色数：2=黑白，3=黑白红（BWR），4=黑白红黄（BWRY/E4）
_PANEL_COLORS = (2, 3, 4)


# 屏幕规格节点：A/B 各自独立。历史配置只有一个 `screen` 节点，其中 colors
# 的语义固定是 B 屏（FPC2），所以 A 屏必须读自己的键，绝不能回退到 colors，
# 否则老配置会把黑白 A 屏误判成彩色。
_SCREEN_NODE_KEYS = {
    "A": ("screen", "screenA", "screen_a", "screen_a_config"),
    "B": ("screen", "screenB", "screen_b", "screen_b_config"),
}
_SCREEN_COLOR_KEYS = {
    "A": ("aColors", "colorsA", "a_colors"),
    "B": ("colors", "bColors", "colorsB", "b_colors"),
}


def _norm_screen(screen: Optional[str]) -> str:
    return "A" if str(screen or "B").strip().upper() == "A" else "B"


def screen_colors_from_config(dual_config: Optional[dict],
                              screen: str = "B") -> Optional[int]:
    """读取内容后台「A/B 屏色彩」选择，返回 2/3/4 或 None（未设置）。

    B 屏沿用历史上的 `screen.colors`；A 屏新增 `screen.aColors`。只接受
    2/3/4，其它值（含 bool）视为未设置，由设备请求或默认值兜底。
    """
    if not isinstance(dual_config, dict):
        return None
    which = _norm_screen(screen)
    for node_key in _SCREEN_NODE_KEYS[which]:
        node = dual_config.get(node_key)
        if not isinstance(node, dict):
            continue
        for value_key in _SCREEN_COLOR_KEYS[which]:
            value = node.get(value_key)
            if isinstance(value, bool):  # bool 是 int 子类，必须排除
                continue
            if isinstance(value, int) and value in _PANEL_COLORS:
                return value
    return None


def resolve_dual_colors(dual_config: Optional[dict],
                        requested: Optional[int] = None,
                        default: int = 4,
                        screen: str = "B") -> tuple[int, str]:
    """决定某块屏按几色渲染，返回 (色数, 来源)。

    优先级：后台选择 > 设备请求 > 默认值（A 屏 2 色，B 屏 4 色）。

    后台选择必须压过固件编译期值（B 屏的 `FPC2_COLOR_COUNT`、A 屏的
    `EPD_A_PANEL_COLORS`）：同一个后台要同时服务黑白/三色/四色板，运营在
    「屏幕规格」里给某块屏选了三色，那块屏就该出三色版式（红为唯一强调色、
    无黄色像素），选了四色才用黄色做强调。反过来若让固件请求当上限，三色板
    固件会让后台选的四色永远是死设置。
    """
    which = _norm_screen(screen)
    picked = screen_colors_from_config(dual_config, which)
    if picked is not None:
        return picked, "console"
    if isinstance(requested, int) and not isinstance(requested, bool) and requested in _PANEL_COLORS:
        return requested, "device"
    return default, "default"


# ——— 刷新周期 ———
# 内容后台的「刷新频率」是文案枚举（"每 30 分钟"），历史上只写进配置、从未被
# 下发链路读取：/api/render 一直返回写死的 A=5 / B=30 分钟，用户在下拉里改什么
# 都不生效。这里把它变成服务端真实决策，并做上下限保护：墨水屏全刷一次 20~30 秒，
# 低于 2 分钟等于持续刷屏（残影 + 老化），超过 24 小时也没有更慢的必要。
REFRESH_MIN_MINUTES = 2
REFRESH_MAX_MINUTES = 24 * 60

_REFRESH_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(秒钟|秒|分钟|分|小时|钟头|天)")
_REFRESH_UNIT_MINUTES = {"秒钟": 1 / 60, "秒": 1 / 60, "分钟": 1, "分": 1,
                         "小时": 60, "钟头": 60, "天": 24 * 60}


def parse_refresh_minutes(text: Any) -> Optional[int]:
    """把「每 30 分钟 / 每12小时 / 30 分钟」解析成分钟数，解析不出返回 None。

    「随双屏刷新」「每次唤醒」「自定义」这类非周期文案一律视为未设置，
    由调用方按默认周期兜底——硬给一个数字反而会覆盖用户原来的意图。
    """
    if not isinstance(text, str):
        return None
    matched = _REFRESH_RE.search(text.replace(" ", ""))
    if not matched:
        return None
    minutes = float(matched.group(1)) * _REFRESH_UNIT_MINUTES[matched.group(2)]
    if minutes <= 0:
        return None
    return max(REFRESH_MIN_MINUTES, min(REFRESH_MAX_MINUTES, int(round(minutes))))


def _scene_screens(dual_config: Optional[dict], scene_key: Optional[str] = None) -> dict:
    """取某场景的 `{a: {...}, b: {...}}`；sceneKey 缺失时若只有一个场景就用它。"""
    if not isinstance(dual_config, dict):
        return {}
    config = dual_config.get("config")
    if not isinstance(config, dict):
        return {}
    key = scene_key or dual_config.get("sceneKey")
    node = config.get(key) if isinstance(key, str) else None
    if not isinstance(node, dict):
        if len(config) != 1:
            return {}
        node = next(iter(config.values()))
    return node if isinstance(node, dict) else {}


def refresh_minutes_from_config(dual_config: Optional[dict],
                                screen: str = "A",
                                default: int = 5,
                                scene_key: Optional[str] = None) -> tuple[int, str]:
    """读取当前场景里某块屏的刷新周期，返回 (分钟, 来源)。

    优先级：后台该场景该屏的 `refresh` > 默认值（A 屏 5 分钟 / B 屏 30 分钟）。
    来源串会随响应头回给固件侧日志，用于排查「后台改了下拉但屏没变」。
    """
    which = _norm_screen(screen)
    screens = _scene_screens(dual_config, scene_key)
    node = screens.get(which.lower())
    if not isinstance(node, dict):
        return default, "default"
    minutes = parse_refresh_minutes(node.get("refresh"))
    if minutes is None:
        return default, "default"
    return minutes, "console"


def _new_canvas(w: int, h: int, colors: int = 2) -> Image.Image:
    """白底画布：彩色屏必须用调色板图（索引 1 = 白），不能画在 mode "1" 上。

    1bit 图打 2bpp 裸帧时会先 convert("P")，PIL 给白底的调色板索引是 255，
    与 image_to_raw_2bpp 里的 &0x03 叠加正好等于 3（红）——这就是「引导图在
    彩色屏上整屏泛红」的根因。
    """
    if colors >= 3:
        return _palette_p_image(w, h, colors)
    return Image.new("1", (w, h), 1)


# ── 通用绘制助手 ─────────────────────────────────────────────
def _text_w(draw: ImageDraw.ImageDraw, text: str, font) -> int:
    try:
        return int(draw.textlength(text, font=font))
    except Exception:  # noqa: BLE001
        return len(text) * (font.size // 2)


def _ellipsis_text(draw: ImageDraw.ImageDraw, text: str, font, max_w: int) -> str:
    if _text_w(draw, text, font) <= max_w:
        return text
    out = text
    while out and _text_w(draw, out + "…", font) > max_w:
        out = out[:-1]
    return (out + "…") if out else "…"


def _draw_list_header(draw: ImageDraw.ImageDraw, title: str, date_str: str,
                      count_str: str, w: int, scale: float,
                      font_title, font_meta, battery: Optional[int] = None, fg=0):
    title_x = int(14 * scale)
    title_y = int(10 * scale)
    draw.text((title_x, title_y), title, fill=fg, font=font_title)
    date_x = title_x + _text_w(draw, title, font_title) + int(12 * scale)
    draw.text((date_x, title_y + max(0, (font_title.size - font_meta.size) // 2)),
              date_str, fill=fg, font=font_meta)
    cy = title_y + font_title.size // 2
    right = w - int(14 * scale)
    if battery is not None:
        pct = f"{max(0, min(100, int(battery)))}%"
        _draw_battery_with_text(draw, right, cy, scale, battery, font_meta, fg)
        right -= int(74 * scale) + int(12 * scale)
    if count_str:
        draw.text((right - _text_w(draw, count_str, font_meta),
                   title_y + max(0, (font_title.size - font_meta.size) // 2)),
                  count_str, fill=fg, font=font_meta)
    draw.line([(int(10 * scale), int(40 * scale)),
               (w - int(10 * scale), int(40 * scale))], fill=fg, width=max(1, int(2 * scale)))


def _draw_battery_indicator(draw: ImageDraw.ImageDraw, x_right: int, y_center: int,
                            scale: float, level: int, fg=0):
    level = max(0, min(100, int(level)))
    bw = int(30 * scale)
    bh = int(14 * scale)
    cap = max(2, int(3 * scale))
    lw = max(1, int(2 * scale))
    x0 = x_right - bw
    y0 = y_center - bh // 2
    draw.rectangle([x0, y0, x0 + bw, y0 + bh], outline=fg, width=lw)
    draw.rectangle([x0 + bw + lw, y0 + bh // 2 - cap // 2,
                    x0 + bw + lw + cap, y0 + bh // 2 + cap - cap // 2], fill=fg)
    inner_w = bw - lw - int(4 * scale)
    fill_w = int(inner_w * level / 100)
    if fill_w > 0:
        draw.rectangle([x0 + lw + int(1 * scale), y0 + lw + int(1 * scale),
                        x0 + lw + int(1 * scale) + fill_w,
                        y0 + bh - lw - int(1 * scale)], fill=fg)


def _draw_battery_with_text(draw: ImageDraw.ImageDraw, x_right: int, y_center: int,
                            scale: float, level: int, font, fg=0):
    text = f"{max(0, min(100, int(level)))}%"
    icon_w = int(30 * scale) + max(2, int(3 * scale)) + max(1, int(2 * scale))
    _draw_battery_indicator(draw, x_right, y_center, scale, level, fg)
    tx = x_right - icon_w - int(6 * scale) - _text_w(draw, text, font)
    draw.text((tx, y_center - font.size // 2), text, fill=fg, font=font)


def _fit_rows(n: int, top: int, bottom: int, scale: float,
              overflow_reserve: int = 0) -> tuple[int, int, int]:
    avail = bottom - top
    row_h = max(int(26 * scale), min(int(38 * scale), avail // max(1, n)))
    fit = max(1, avail // row_h)
    if n > fit and overflow_reserve:
        bottom -= overflow_reserve
        avail = bottom - top
        row_h = max(int(26 * scale), min(int(38 * scale), avail // n))
        fit = max(1, avail // row_h)
    return fit, row_h, bottom


def _draw_overflow_hint(draw: ImageDraw.ImageDraw, w: int, h: int, scale: float,
                        font, hidden: int, unit: str = "条", fg=0):
    if hidden <= 0:
        return
    text = f"…还有 {hidden} {unit}"
    draw.text((w - int(14 * scale) - _text_w(draw, text, font), h - int(16 * scale)),
              text, fill=fg, font=font)


# ── 相册（极简照片管线，无外部依赖）───────────────────────────
def _album_photos(dual_config: Optional[dict]) -> list[dict]:
    content = (dual_config or {}).get("content") or {}
    album = content.get("album") or {}
    if not isinstance(album, dict):
        return []
    photos = album.get("photos") or []
    out = []
    for p in photos:
        if isinstance(p, dict) and (p.get("id") or p.get("url")):
            out.append(p)
    return out


def _load_album_image(photo: dict) -> Optional[Image.Image]:
    pid = (photo.get("id") or "").strip()
    if not pid and photo.get("url"):
        m = re.search(r"/uploads/([0-9a-fA-F]{24}|\S+)", str(photo.get("url")))
        if m:
            pid = m.group(1)
    if not pid:
        return None
    path = _UPLOAD_DIR / f"{pid}.bin"
    if not path.is_file():
        # 也兼容直接存原扩展名
        for ext in (".png", ".jpg", ".jpeg", ".webp"):
            alt = _UPLOAD_DIR / f"{pid}{ext}"
            if alt.is_file():
                path = alt
                break
    if not path.is_file():
        return None
    try:
        with Image.open(path) as img:
            return img.convert("RGB")
    except Exception as exc:  # noqa: BLE001
        logger.warning("[DUAL-RENDER] album image load failed id=%s: %s", pid, exc)
        return None


def _fit_cover(src: Image.Image, w: int, h: int) -> Image.Image:
    """居中裁切铺满 (w×h)，保持比例。"""
    sw, sh = src.size
    scale = max(w / sw, h / sh)
    tw, th = int(sw * scale), int(sh * scale)
    resized = src.resize((tw, th), Image.LANCZOS)
    left = (tw - w) // 2
    top = (th - h) // 2
    return resized.crop((left, top, left + w, top + h))


def _quantize_color(src: Image.Image, colors: int) -> Image.Image:
    """把照片量化到面板 4 色调色板（索引 0=黑 1=白 2=黄/红 3=红），配 Floyd 抖动。"""
    pal_img = _palette_p_image(src.width, src.height, colors)
    return src.convert("RGB").quantize(palette=pal_img, dither=Image.FLOYDSTEINBERG)


# 4x4 Bayer 有序抖动阈值（0..15 的经典矩阵，换算成 8..248 的 L 值）。
# 三色屏只用有序抖动：Floyd-Steinberg 的随机误差扩散在只有三档颜色的面板上
# 会撒出满屏孤立色点，屏幕看过去像一层脏噪点；Bayer 是规则网点，远看是干净
# 的灰度层次，这也是所有三色墨水屏相框的通行做法。
_BAYER4 = (
    (0, 8, 2, 10),
    (12, 4, 14, 6),
    (3, 11, 1, 9),
    (15, 7, 13, 5),
)
_BAYER4_LEVELS = [int((v + 0.5) * 255.0 / 16.0) for row in _BAYER4 for v in row]


def _ordered_threshold_bytes(w: int, h: int) -> bytes:
    """铺一张 w×h 的 Bayer 阈值底图（L 模式原始字节），比逐像素 Python 循环快。"""
    row_cache: dict[int, bytes] = {}
    rows = []
    for y in range(h):
        off = (y % 4) * 4
        line = row_cache.get(off)
        if line is None:
            line = bytes(
                _BAYER4_LEVELS[off + (x % 4)] for x in range(w)
            )
            row_cache[off] = line
        rows.append(line)
    return b"".join(rows)


def _eink_tone(lum: Image.Image) -> Image.Image:
    """墨水屏照片调色：按 2%/98% 分位拉伸对比度 + 轻微提亮（gamma 0.85）。

    白底墨水屏的反射率远低于显示器，直接拿原始亮度做抖动，照片会整片发灰、
    层次糊成一块；先拉伸到画面真正用到的亮度区间再提亮，出来的网点干净很多。
    """
    hist = lum.histogram()
    total = sum(hist) or 1
    lo, hi = 0, 255
    acc = 0
    for v, n in enumerate(hist):
        acc += n
        if acc >= total * 0.02:
            lo = v
            break
    acc = 0
    for v, n in enumerate(hist):
        acc += n
        if acc >= total * 0.98:
            hi = v
            break
    if hi - lo < 32:  # 近乎单色画面不要拉伸，否则噪点被放大
        lo, hi = 0, 255

    span = max(1, hi - lo)
    table = []
    for i in range(256):
        t = (i - lo) / span
        t = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)
        table.append(int(255 * (t ** 0.85)))
    return lum.point(table)


def _quantize_bwr(src: Image.Image, colors: int = 3) -> Image.Image:
    """三色（黑/白/红）专用量化：黑白走有序抖动，红只留在真正红的地方。

    三色屏只有三档颜色，红色是唯一的强调色，必须"贵"着用：
      1. 红色只从**明显偏红**的像素里取（R 比 G/B 高出阈值），而不是让调色板
         量化去决定——那样任何偏暖的中间调都会被判成红，整屏红噪点。
      2. 红色区域先做中值滤波去孤立点，再膨胀，避免细碎红斑。
      3. 其余区域按亮度做 Bayer 有序抖动，得到干净的黑白网点。
      4. 红色占比超过 30% 时自动收紧阈值（红底照片如苹果、红墙），
         保证红色始终是"重点"而不是"底色"。
    """
    rgb = src.convert("RGB")
    w, h = rgb.size
    r, g, b = rgb.split()

    def _red_mask(rg_thr: int, r_min: int = 80) -> Image.Image:
        # 红色判据：R 同时明显高于 G 和 B，且本身不太暗
        d1 = ImageChops.subtract(r, g)
        d2 = ImageChops.subtract(r, b)
        m = ImageChops.darker(d1, d2).point(lambda v: 255 if v >= rg_thr else 0)
        bright = r.point(lambda v: 255 if v >= r_min else 0)
        m = ImageChops.multiply(m, bright)
        # 去掉孤立像素（细碎红点），再闭运算填掉内部小孔
        m = m.filter(ImageFilter.MedianFilter(3))
        m = m.filter(ImageFilter.MaxFilter(3))
        m = m.filter(ImageFilter.MedianFilter(3))
        return m

    red_mask = _red_mask(55)
    total = max(1, w * h)
    red_ratio = red_mask.histogram()[255] / total
    if red_ratio > 0.30:
        red_mask = _red_mask(80, r_min=100)

    # 黑白网点
    lum = _eink_tone(rgb.convert("L"))
    thresh = Image.frombytes("L", (w, h), _ordered_threshold_bytes(w, h))
    white_mask = ImageChops.subtract(lum, thresh).point(lambda v: 255 if v > 0 else 0)

    img = _palette_p_image(w, h, colors)  # 全白打底（索引 1）
    black_mask = ImageChops.subtract(ImageChops.invert(white_mask), red_mask)
    img.paste(0, mask=black_mask)
    img.paste(2, mask=red_mask)  # 3 色面板索引 2 = 红
    return img


def _render_album_empty(w: int, h: int, colors: int, msg: str) -> Image.Image:
    scale = w / 400.0
    if colors >= 3:
        img = _palette_p_image(w, h, colors)
    else:
        img = Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    draw.text((int(14 * scale), int(70 * scale)), msg, fill=0, font=_load_cjk(max(14, int(18 * scale))))
    return img


def render_album(mac: str, w: int, h: int, colors: int,
                 dual_config: Optional[dict]) -> Image.Image:
    photos = _album_photos(dual_config)
    if not photos:
        return _render_album_empty(w, h, colors, "暂无照片")
    today = datetime.now()
    base_idx = (today.month * 31 + today.day) % len(photos)
    src = None
    photo = None
    for step in range(len(photos)):
        candidate = photos[(base_idx + step) % len(photos)]
        loaded = _load_album_image(candidate)
        if loaded is not None:
            src = loaded
            photo = candidate
            break
    if src is None:
        return _render_album_empty(w, h, colors, "照片读取失败")

    scale = w / 400.0
    caption = (photo.get("caption") or "").strip()
    cap_h = int(26 * scale) if caption else 0
    box_h = max(1, h - cap_h)
    fitted = _fit_cover(src, w, box_h)
    canvas = Image.new("RGB", (w, h), (255, 255, 255))
    canvas.paste(fitted, (0, 0))

    if colors >= 3:
        # 三色（BWR）与四色（BWRY）走不同量化：三色屏没有黄，且只有三档颜色，
        # 用四色那套误差扩散会把整张照片撒成红噪点。
        img = _quantize_color(canvas, colors) if colors >= 4 else _quantize_bwr(canvas, colors)
    else:
        img = canvas.convert("L").convert("1")  # PIL 默认 Floyd 抖动

    if caption:
        draw = ImageDraw.Draw(img)
        by = h - int(24 * scale)
        draw.rectangle([0, by - int(4 * scale), w, h], fill=1)
        font = _load_cjk(max(12, int(15 * scale)))
        draw.text((int(14 * scale), by), _ellipsis_text(draw, caption, font, w - int(28 * scale)),
                  fill=0, font=font)
    return img


# ── 便签底色 ─────────────────────────────────────────────────
_NOTE_RGB = {
    "yellow": (255, 243, 199), "pink": (253, 228, 236), "blue": (220, 235, 251),
    "green": (223, 242, 228), "white": (255, 255, 255),
}


def _a_mode_has_data(mode: str, dual_config: Optional[dict]) -> bool:
    content = (dual_config or {}).get("content") or {}
    today = datetime.now().strftime("%Y-%m-%d")
    if mode == "homework":
        items = content.get("homework") or []
        return any(isinstance(it, dict) and (it.get("date") or today) == today for it in items)
    if mode == "reading":
        return bool(content.get("reading"))
    if mode == "notes":
        items = content.get("notes") or []
        return any(isinstance(n, dict) and (n.get("persistent") or (n.get("date") or today) == today) for n in items)
    if mode == "weread":
        return True
    if mode == "album":
        return bool(_album_photos(dual_config))
    return True


# ── A 屏：便签 / 作业 / 阅读 ─────────────────────────────────
def render_notes(mac: str, w: int, h: int, dual_config: Optional[dict],
                 battery: Optional[int] = None, colors: int = 2) -> Image.Image:
    scale = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    font_title = _load_cjk(max(16, int(22 * scale)))
    font_body = _load_cjk(max(13, int(16 * scale)))
    font_meta = _load_cjk(max(11, int(13 * scale)))

    today = datetime.now()
    today_str = today.strftime("%Y-%m-%d")
    content = (dual_config or {}).get("content") or {}
    notes = content.get("notes") or []
    cleaned: list[tuple[str, str, str]] = []
    for n in notes:
        if isinstance(n, dict):
            text = (n.get("text") or "").strip()
            if not text:
                continue
            date = n.get("date") or today_str
            if not (bool(n.get("persistent")) or date == today_str):
                continue
            sender = n.get("sender") or "家长"
            st = n.get("sender_type") or ("teacher" if sender == "老师" else "")
        elif isinstance(n, str) and n.strip():
            text = n.strip()
            sender = "家长"
            st = "parent"
        else:
            continue
        cleaned.append((text, sender, st))

    _draw_list_header(draw, "老师便签", f"{today.month}月{today.day}日",
                      f"共 {len(cleaned)} 条", w, scale, font_title, font_meta, battery,
                       fg=3 if colors >= 3 else 0)
    if not cleaned:
        draw.text((int(14 * scale), int(70 * scale)), "暂无通知", fill=0, font=font_body)
        return img

    top = int(52 * scale)
    bottom = int(h - 12 * scale)
    fit, row_h, _ = _fit_rows(len(cleaned), top, bottom, scale, int(28 * scale))
    y = top
    max_w = w - int(14 * scale) * 2 - int(24 * scale)
    for i, (text, sender, st) in enumerate(cleaned[:fit]):
        cy = y + max(2, (row_h - font_body.size) // 2)
        draw.rectangle([int(14 * scale), y + int(7 * scale),
                        int(14 * scale) + max(2, int(4 * scale)),
                        y + row_h - int(7 * scale)], fill=0)
        prefix = "师·" if st == "teacher" else ""
        full = (prefix + text) if prefix else text
        draw.text((int(28 * scale), cy), _ellipsis_text(draw, full, font_body, max_w),
                  fill=0, font=font_body)
        y += row_h
        if i < fit - 1:
            draw.line([(int(10 * scale), y), (w - int(10 * scale), y)], fill=0, width=1)
    _draw_overflow_hint(draw, w, h, scale, font_meta, len(cleaned) - fit)
    return img


def _collect_items(raw, text_key: str) -> list[dict]:
    out: list[dict] = []
    for it in raw or []:
        if isinstance(it, dict):
            text = (it.get(text_key) or "").strip()
            if not text:
                continue
            item = dict(it)
            item[text_key] = text
            out.append(item)
        elif isinstance(it, str) and it.strip():
            out.append({text_key: it.strip()})
    return out


def render_homework(mac: str, w: int, h: int, dual_config: Optional[dict],
                    battery: Optional[int] = None, colors: int = 2) -> Image.Image:
    scale = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    font_title = _load_cjk(max(16, int(22 * scale)))
    font_body = _load_cjk(max(13, int(16 * scale)))
    font_meta = _load_cjk(max(11, int(13 * scale)))

    today = datetime.now()
    today_str = today.strftime("%Y-%m-%d")
    content = (dual_config or {}).get("content") or {}
    items = _collect_items(content.get("homework"), "text")
    cleaned: list[tuple[str, bool, str, str]] = []
    for it in items:
        if (it.get("date") or today_str) != today_str:
            continue
        sender = it.get("sender") or "家长"
        st = it.get("sender_type") or ("teacher" if sender == "老师" else "")
        cleaned.append((it["text"], bool(it.get("done")), sender, st))

    done_n = sum(1 for _, d, _, _ in cleaned if d)
    _draw_list_header(draw, "今日作业", f"{today.month}月{today.day}日",
                      f"共 {len(cleaned)} 项", w, scale, font_title, font_meta, battery,
                       fg=3 if colors >= 3 else 0)
    if not cleaned:
        draw.text((int(14 * scale), int(70 * scale)), "暂无作业", fill=0, font=font_body)
        return img

    top = int(52 * scale)
    bottom = int(h - 12 * scale)
    fit, row_h, _ = _fit_rows(len(cleaned), top, bottom, scale, int(28 * scale))
    y = top
    box = max(8, int(13 * scale))
    max_w = w - int(14 * scale) * 2 - box - int(12 * scale)
    for i, (text, done, sender, st) in enumerate(cleaned[:fit]):
        cy = y + max(2, (row_h - font_body.size) // 2)
        by = y + (row_h - box) // 2
        draw.rectangle([int(14 * scale), by, int(14 * scale) + box, by + box],
                       outline=0, width=max(1, int(2 * scale)))
        if done:
            draw.rectangle([int(14 * scale) + max(1, int(2 * scale)),
                            by + max(1, int(2 * scale)),
                            int(14 * scale) + box - max(1, int(2 * scale)),
                            by + box - max(1, int(2 * scale))], fill=0)
        prefix = "师·" if st == "teacher" else ""
        full = (prefix + text) if prefix else text
        shown = _ellipsis_text(draw, full, font_body, max_w)
        draw.text((int(14 * scale) + box + int(12 * scale), cy), shown, fill=0, font=font_body)
        if done:
            tx = int(14 * scale) + box + int(12 * scale)
            ty = cy + font_body.size // 2
            draw.line([(tx, ty), (tx + _text_w(draw, shown, font_body), ty)],
                      fill=0, width=max(1, int(2 * scale)))
        y += row_h
        if i < fit - 1:
            draw.line([(int(10 * scale), y), (w - int(10 * scale), y)], fill=0, width=1)
    _draw_overflow_hint(draw, w, h, scale, font_meta, len(cleaned) - fit, "项")
    if len(cleaned) <= fit:
        draw.text((int(14 * scale), h - int(16 * scale)),
                  f"已完成 {done_n}/{len(cleaned)}", fill=0, font=font_meta)
    return img


def render_reading(mac: str, w: int, h: int, dual_config: Optional[dict],
                   battery: Optional[int] = None, colors: int = 2) -> Image.Image:
    scale = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    font_title = _load_cjk(max(16, int(22 * scale)))
    font_body = _load_cjk(max(13, int(16 * scale)))
    font_meta = _load_cjk(max(11, int(13 * scale)))

    today = datetime.now()
    content = (dual_config or {}).get("content") or {}
    items = _collect_items(content.get("reading"), "title")
    cleaned = [(it["title"], (it.get("progress") or "").strip()) for it in items]

    _draw_list_header(draw, "阅读任务", f"{today.month}月{today.day}日",
                      f"共 {len(cleaned)} 项", w, scale, font_title, font_meta, battery,
                       fg=3 if colors >= 3 else 0)
    if not cleaned:
        draw.text((int(14 * scale), int(70 * scale)), "暂无阅读任务", fill=0, font=font_body)
        return img

    top = int(52 * scale)
    bottom = int(h - 12 * scale)
    fit, row_h, _ = _fit_rows(len(cleaned), top, bottom, scale, int(28 * scale))
    y = top
    for i, (title, progress) in enumerate(cleaned[:fit]):
        cy = y + max(2, (row_h - font_body.size) // 2)
        shown_title = title if title.startswith(("《", "「", "\"")) else f"《{title}》"
        meta_w = _text_w(draw, progress, font_meta) + int(16 * scale) if progress else 0
        max_w = w - int(14 * scale) * 2 - meta_w - int(14 * scale)
        draw.text((int(14 * scale), cy), _ellipsis_text(draw, shown_title, font_body, max_w),
                  fill=0, font=font_body)
        if progress:
            draw.text((w - int(14 * scale) - _text_w(draw, progress, font_meta), cy),
                      progress, fill=0, font=font_meta)
        y += row_h
        if i < fit - 1:
            draw.line([(int(10 * scale), y), (w - int(10 * scale), y)], fill=0, width=1)
    _draw_overflow_hint(draw, w, h, scale, font_meta, len(cleaned) - fit, "项")
    return img


# ── B 屏：课程表 ─────────────────────────────────────────────
def _collect_today_courses(dual_config: Optional[dict], today: datetime) -> tuple[list[dict], int]:
    content = (dual_config or {}).get("content") or {}
    ct = content.get("courseTable") or {}
    periods = ct.get("periods") or []
    grid = ct.get("grid") or []
    today_idx = today.weekday()
    rows: list[dict] = []
    now_min = today.hour * 60 + today.minute
    current_idx = -1
    for p, per in enumerate(periods):
        cell = None
        if isinstance(grid, list) and today_idx < len(grid) and p < len(grid[today_idx]):
            cell = grid[today_idx][p]
        if isinstance(cell, dict) and cell.get("name"):
            sh = int(per.get("start_hour", 0))
            sm = int(per.get("start_minute", 0))
            eh = int(per.get("end_hour", sh))
            em = int(per.get("end_minute", sm + 40))
            start = sh * 60 + sm
            end = eh * 60 + em
            rows.append({
                "idx": p, "time": f"{sh:02d}:{sm:02d}", "start": start, "end": end,
                "name": cell.get("name", ""), "teacher": cell.get("teacher") or "",
                "room": cell.get("room") or "",
            })
            if start <= now_min < end and current_idx < 0:
                current_idx = len(rows) - 1
    if current_idx < 0:
        for i, r in enumerate(rows):
            if r["start"] > now_min:
                current_idx = i
                break
    return rows, current_idx


def render_course(mac: str, w: int, h: int, colors: int,
                  dual_config: Optional[dict]) -> Image.Image:
    scale = w / 400.0
    is_color = colors >= 3
    img = _palette_p_image(w, h, colors) if is_color else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0

    font_title = _load_cjk(max(16, int(24 * scale)))
    font_body = _load_cjk(max(12, int(16 * scale)))
    font_meta = _load_cjk(max(10, int(12 * scale)))
    font_period = _load_cjk(max(11, int(14 * scale)))

    content = (dual_config or {}).get("content") or {}
    ct = content.get("courseTable") or {}
    enabled = ct.get("enabled", True)
    school = (ct.get("school") or "").strip()
    class_name = (ct.get("class_name") or "").strip()

    today = datetime.now()
    today_idx = today.weekday()
    date_str = f"{today.month}月{today.day}日 {_WEEKDAY_CN[today_idx]}"
    title = class_name or school or "课程表"

    # 与看板/板块动向一致：三色用红、四色用黄做版头强调，切换色数一眼可辨。
    if is_color:
        draw.rectangle([int(10 * scale), int(12 * scale), int(13 * scale), int(34 * scale)], fill=2)
    draw.text((int(18 * scale) if is_color else int(14 * scale), int(10 * scale)), title, fill=fg, font=font_title)
    draw.text((w - int(14 * scale) - _text_w(draw, date_str, font_meta), int(16 * scale)),
              date_str, fill=fg, font=font_meta)
    draw.line([(int(10 * scale), int(44 * scale)),
               (w - int(10 * scale), int(44 * scale))], fill=fg, width=max(1, int(2 * scale)))

    if not enabled:
        draw.text((int(14 * scale), int(70 * scale)), "课程表未启用", fill=fg, font=font_body)
        return img

    rows, current_idx = _collect_today_courses(dual_config, today)
    top = int(54 * scale)
    bottom = int(h - 12 * scale)
    if not rows:
        draw.text((int(14 * scale), top + int(10 * scale)), "今日无课", fill=fg, font=font_body)
        return img

    avail_h = bottom - top
    row_h = max(int(26 * scale), min(int(40 * scale), avail_h // len(rows)))
    fit = max(1, avail_h // row_h)
    if len(rows) > fit:
        bottom = int(h - 26 * scale)
        avail_h = bottom - top
        row_h = max(int(26 * scale), min(int(40 * scale), avail_h // len(rows)))
        fit = max(1, avail_h // row_h)
    y = top
    for i, r in enumerate(rows[:fit]):
        hl = is_color and i == current_idx
        if hl:
            draw.rectangle([int(10 * scale), y, w - int(10 * scale), y + row_h - 2], fill=2)
        col = (1 if colors < 4 else fg) if hl else fg  # 三色红底白字；四色黄底黑字
        cy = y + max(2, (row_h - font_body.size) // 2)
        draw.text((int(14 * scale), cy), f"{r['idx'] + 1}", fill=col, font=font_period)
        draw.text((int(42 * scale), cy), r["time"], fill=col, font=font_meta)
        draw.text((int(104 * scale), cy), r["name"], fill=col, font=font_body)
        meta = ""
        if r["teacher"]:
            meta += f"{r['teacher']}"
        if r["room"]:
            meta += f" · {r['room']}" if r["teacher"] else f"{r['room']}"
        if meta:
            draw.text((w - int(14 * scale) - _text_w(draw, meta, font_meta), cy),
                      meta, fill=col, font=font_meta)
        y += row_h
        draw.line([(int(10 * scale), y), (w - int(10 * scale), y)], fill=fg, width=1)
    if len(rows) > fit:
        draw.text((w - int(14 * scale) - _text_w(draw, f"…还有 {len(rows) - fit} 节", font_meta),
                   h - int(14 * scale)), f"…还有 {len(rows) - fit} 节", fill=fg, font=font_meta)
    return img


_LOGO_MARK = Path(__file__).resolve().parent / "assets" / "logo-mark.png"
_logo_mask_cache: dict[tuple[int, int], Any] = {}


def _logo_mark_mask(width: int, height: int):
    """品牌 logo 的 1bpp 墨量蒙版（255=上墨）。

    米色小间距描边在 1bpp 面板上无法还原，统一按白处理，只保留水滴轮廓、
    猴脸与文字笔画——这样缩小到 70×100 左右仍然认得出来。
    资源缺失时返回 None，由调用方退回抽象图形。
    """
    key = (width, height)
    cached = _logo_mask_cache.get(key)
    if cached is not None:
        return cached
    try:
        src = Image.open(_LOGO_MARK).convert("RGBA")
    except Exception:  # noqa: BLE001 —— 缺资源不应让整页出图失败
        logger.warning("logo 资源缺失：%s", _LOGO_MARK)
        return None
    flat = Image.new("RGBA", src.size, (255, 255, 255, 255))
    flat.alpha_composite(src)
    gray = flat.convert("L").resize((max(1, width), max(1, height)), Image.LANCZOS)
    mask = gray.point(lambda v: 255 if v < 150 else 0)
    _logo_mask_cache[key] = mask
    return mask


def _paste_logo(img: Image.Image, x: int, y: int, width: int, height: int, ink: int) -> bool:
    mask = _logo_mark_mask(width, height)
    if mask is None:
        return False
    img.paste(ink, (x, y, x + width, y + height), mask)
    return True


# 品牌 logo（水滴 + 猴脸 + AI 芯片）的宽高比，与 assets/logo-mark.png 一致。
# 换 logo 图时同步改这里，否则贴图会被横向压扁。
_LOGO_ASPECT = 0.812


def _render_welcome(w: int, h: int, colors: int, battery: Optional[int] = None,
                    mac: str = "", title: str = "小悟 AI") -> Image.Image:
    """A 屏：产品引导页（一体双屏介绍）。

    出厂/首次开机、以及后台把 A 屏显式选成「产品引导」时走这一页。它要在
    一块 400x300 的黑白屏上讲清三件事：**这是什么产品、怎么唤醒、能配哪些场景**。
    不依赖任何内容数据，断网也能出图（固件另有内置烘焙页做更深一层兜底）。

    黑白 1bpp 友好：全部实心/描边图形，不用灰阶；场景用描边胶囊排列，
    比纯文字列表更容易一眼扫完。
    """
    s = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0
    wht = 1
    f_brand = _load_serif(max(18, int(28 * s)), bold=True)
    f_sub = _load_cjk(max(9, int(11 * s)))
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_label = _load_cjk(max(9, int(11 * s)))
    f_hero = _load_serif(max(15, int(22 * s)), bold=True)
    f_chip = _load_cjk(max(10, int(13 * s)))

    pad = int(16 * s)

    # ── 顶部：英文小标 + 日期 ────────────────────────────────
    draw.text((pad, int(8 * s)), "XIAOWU AI", fill=fg, font=f_meta)
    today = datetime.now().strftime("%m月%d日")
    draw.text((w - pad - _text_w(draw, today, f_meta), int(8 * s)),
              today, fill=fg, font=f_meta)
    draw.line([(pad, int(26 * s)), (w - pad, int(26 * s))], fill=fg, width=1)

    # ── 品牌行：logo 贴左边，名称与副标排在右面 ──────────────
    logo_h = int(84 * s)
    logo_w = int(logo_h * _LOGO_ASPECT)
    bx, by = pad, int(33 * s)
    if not _paste_logo(img, bx, by, logo_w, logo_h, fg):
        # 兜底：抽象双屏图标（logo 资源缺失时仍要有品牌感）
        bw, bh = int(50 * s), int(38 * s)
        off = int(7 * s)
        draw.rounded_rectangle([bx + off, by - off + int(19 * s),
                                bx + bw + off, by + bh - off + int(19 * s)],
                               radius=int(3 * s), outline=fg, width=max(1, int(2 * s)))
        draw.rounded_rectangle([bx, by + int(19 * s), bx + bw, by + bh + int(19 * s)],
                               radius=int(3 * s), fill=fg)
        for i in range(3):
            ly = by + int((30 + i * 9) * s)
            draw.line([(bx + int(8 * s), ly), (bx + bw - int(8 * s), ly)],
                      fill=wht, width=max(1, int(2 * s)))

    tx = bx + logo_w + int(14 * s)
    draw.text((tx, by + int(3 * s)), title[:8], fill=fg, font=f_brand)
    draw.text((tx, by + int(44 * s)), "一体双屏墨水屏 · 森穹小悟", fill=fg, font=f_sub)
    draw.text((tx, by + int(62 * s)), "XiaoWu Dual-Screen E-Ink", fill=fg, font=f_meta)

    draw.line([(pad, int(124 * s)), (w - pad, int(124 * s))],
              fill=fg, width=max(1, int(2 * s)))

    # ── 语音唤醒（本页视觉重点：唤醒词比任何说明都重要）──────
    y = int(132 * s)
    draw.text((pad, y + int(6 * s)), "语音唤醒", fill=fg, font=f_label)
    hx = pad + _text_w(draw, "语音唤醒", f_label) + int(12 * s)
    draw.text((hx, y), "你好小悟", fill=fg, font=f_hero)
    bar_w = _text_w(draw, "你好小悟", f_hero)
    bar_y = y + int(28 * s)
    draw.rectangle([hx, bar_y, hx + bar_w, bar_y + max(2, int(3 * s))], fill=fg)

    # ── 后台可配置场景（两行三列，描边胶囊）──────────────────
    y = int(170 * s)
    draw.text((pad, y), "后台可配置场景", fill=fg, font=f_label)
    hint = "也可自定义"
    draw.text((w - pad - _text_w(draw, hint, f_label), y), hint, fill=fg, font=f_label)

    chips = ["养生", "家庭场景", "理财炒股", "传统文化", "学习场景", "办公场景"]
    gap = int(7 * s)
    chip_h = int(30 * s)
    gap_y = int(7 * s)
    chip_w = (w - pad * 2 - gap * 2) // 3
    top = int(190 * s)
    for index, label in enumerate(chips):
        row, col = divmod(index, 3)
        x0 = pad + col * (chip_w + gap)
        y0 = top + row * (chip_h + gap_y)
        draw.rectangle([x0, y0, x0 + chip_w - 1, y0 + chip_h],
                       outline=fg, width=max(1, int(2 * s)))
        tw = _text_w(draw, label, f_chip)
        draw.text((x0 + (chip_w - tw) // 2,
                   y0 + (chip_h - f_chip.size) // 2 - int(2 * s)),
                  label, fill=fg, font=f_chip)

    # ── 底部：尾号 / 网址（居中）/ 电量（右对齐）────────────
    draw.line([(pad, h - int(26 * s)), (w - pad, h - int(26 * s))], fill=fg, width=1)
    tail = str(mac or "").replace(":", "").strip().upper()
    # 只有真正的 MAC 才显示尾号；预览用的占位串（DEMO 等）不显示，避免出图上出现「尾号 DEMO」
    if len(tail) >= 4 and all(c in "0123456789ABCDEF" for c in tail):
        draw.text((pad, h - int(19 * s)), f"尾号 {tail[-4:]}", fill=fg, font=f_meta)
    site = "xiaowuai.vip"
    draw.text(((w - _text_w(draw, site, f_meta)) // 2, h - int(19 * s)),
              site, fill=fg, font=f_meta)
    if battery is not None:
        _draw_battery_with_text(draw, w - pad, h - int(14 * s), s,
                                battery, f_meta, fg)
    return img


def _fit_text_to_width(draw: ImageDraw.ImageDraw, text: str, font, max_w: int) -> str:
    """按像素宽度裁剪文本，超宽补省略号。中英混排时按字符宽度算，比按字数靠谱。"""
    if max_w <= 0:
        return ""
    if _text_w(draw, text, font) <= max_w:
        return text
    out = text
    while out and _text_w(draw, out + "…", font) > max_w:
        out = out[:-1]
    return (out + "…") if out else ""


# 一天里这几件事最该出现在 A 屏首页：日程 → 作业 → 便签。
# 注意：这里不要定义模块级 _WEEKDAY_CN —— 文件里已有同名全局，且后面还有一处
# 重定义成「星期一」样式，重复定义会把下方既有代码的取词悄悄改掉。


def _today_rows(cfg_root: dict, limit: int = 4) -> tuple[list[str], int]:
    """取「今天」的待办行：当日日程 + 未完成作业 + 便签。返回 (前 limit 条, 总数)。"""
    content = cfg_root.get("content") or {}
    today_key = date.today().isoformat()
    rows: list[str] = []
    events = [x for x in (content.get("familySchedule") or []) if isinstance(x, dict)]
    events = [x for x in events if str(x.get("date") or "")[:10] == today_key]
    events.sort(key=lambda x: str(x.get("time") or ""))
    for ev in events:
        name = str(ev.get("title") or ev.get("text") or "").strip()
        if not name:
            continue
        clock = str(ev.get("time") or "").strip()
        rows.append(f"{clock} {name}".strip() if clock else name)
    for item in content.get("homework") or []:
        if isinstance(item, dict) and not item.get("done"):
            text = str(item.get("text") or "").strip()
            if text:
                rows.append(f"作业 · {text}")
    for item in content.get("notes") or []:
        if isinstance(item, dict):
            text = str(item.get("text") or "").strip()
            if text:
                rows.append(f"便签 · {text}")
    return rows[:limit], len(rows)


def _render_xiaowu_today(cfg_root: dict, a_cfg: dict, w: int, h: int, colors: int,
                         battery: Optional[int] = None, mac: str = "") -> Image.Image:
    """系统场景 A 屏：小悟今日首页。

    与「欢迎页」的分工：欢迎页是出厂/未绑定阶段的引导（怎么唤醒、去哪配网），
    本页是绑定之后的日常首页——日期 + 今天的安排 + 电量，内容一变屏上就变。
    黑白 1bpp 友好：只用实心/描边，不依赖灰阶，也不使用任何彩色像素。
    """
    s = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0
    f_brand = _load_serif(max(16, int(28 * s)), bold=True)
    f_sub = _load_cjk(max(9, int(11 * s)))
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_section = _load_cjk(max(11, int(13 * s)))
    f_body = _load_cjk(max(11, int(14 * s)))

    now = datetime.now()
    # 局部常量，避免与模块级 _WEEKDAY_CN（且被多处重定义）互相污染。
    weekday_cn = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")[now.weekday()]
    title = (str(a_cfg.get("title") or "小悟今日")).strip()[:8] or "小悟今日"

    # ── 顶部：英文小标 + 日期/星期 ──────────────────────────
    draw.text((int(16 * s), int(10 * s)), "XIAOWU AI", fill=fg, font=f_meta)
    stamp = f"{now.month}月{now.day}日 {weekday_cn}"
    draw.text((w - int(16 * s) - _text_w(draw, stamp, f_meta), int(10 * s)),
              stamp, fill=fg, font=f_meta)
    draw.line([(int(16 * s), int(26 * s)), (w - int(16 * s), int(26 * s))],
              fill=fg, width=1)

    # ── 品牌行：logo + 标题 + 副标（左对齐，logo 贴边）────────
    logo_h = int(58 * s)
    logo_w = int(logo_h * _LOGO_ASPECT)
    bx, by = int(16 * s), int(36 * s)
    if not _paste_logo(img, bx, by, logo_w, logo_h, fg):
        # logo 资源缺失时的兜底：实心圆 + 两条白线，保持品牌位不空着
        r = logo_h // 2
        draw.ellipse([bx, by, bx + 2 * r, by + 2 * r], fill=fg)
        for i in range(2):
            ly = by + int(r * (0.7 + i * 0.45))
            draw.line([(bx + int(r * 0.4), ly), (bx + int(r * 1.6), ly)],
                      fill=1, width=max(1, int(2 * s)))
    tx = bx + logo_w + int(14 * s)
    draw.text((tx, by + int(2 * s)), title, fill=fg, font=f_brand)
    draw.text((tx, by + int(38 * s)), "森穹小悟 · 双屏墨水屏", fill=fg, font=f_sub)

    draw.line([(int(16 * s), int(104 * s)), (w - int(16 * s), int(104 * s))],
              fill=fg, width=max(1, int(2 * s)))

    # ── 今日安排 ────────────────────────────────────────────
    rows, total = _today_rows(cfg_root)
    draw.text((int(16 * s), int(112 * s)), "今日安排", fill=fg, font=f_section)
    count_text = f"{total} 项"
    draw.text((w - int(16 * s) - _text_w(draw, count_text, f_meta), int(114 * s)),
              count_text, fill=fg, font=f_meta)

    row_top = int(136 * s)
    step = int(30 * s)
    text_x = int(36 * s)
    max_text_w = w - text_x - int(16 * s)
    if rows:
        for index, row in enumerate(rows):
            y = row_top + index * step
            box = int(12 * s)
            draw.rectangle([int(16 * s), y + int(3 * s), int(16 * s) + box, y + int(3 * s) + box],
                           outline=fg, width=max(1, int(2 * s)))
            draw.text((text_x, y), _fit_text_to_width(draw, row, f_body, max_text_w),
                      fill=fg, font=f_body)
    else:
        draw.text((int(16 * s), row_top + int(2 * s)), "今天没有安排",
                  fill=fg, font=f_body)
        draw.text((int(16 * s), row_top + int(26 * s)), "长按 OK 键，说「你好小悟」",
                  fill=fg, font=f_meta)

    # ── 底部：尾号 / 网址（居中）/ 电量（右对齐）────────────
    draw.line([(int(16 * s), h - int(26 * s)), (w - int(16 * s), h - int(26 * s))],
              fill=fg, width=1)
    tail = str(mac or "").replace(":", "").strip().upper()
    if len(tail) >= 4 and all(c in "0123456789ABCDEF" for c in tail):
        tail_text = f"尾号 {tail[-4:]}"
        draw.text((int(16 * s), h - int(19 * s)), tail_text,
                  fill=fg, font=f_meta)
    else:
        tail_text = ""
    site = "xiaowuai.vip"
    site_w = _text_w(draw, site, f_meta)
    site_x = (w - site_w) // 2
    draw.text((site_x, h - int(19 * s)), site, fill=fg, font=f_meta)
    # 更新时间：A 屏内容为空时前后两帧一模一样，刷了也看不出来（用户以为没刷），
    # 这里挂一个「更新 15:36」，让每次刷新都有肉眼可见的变化，也方便排查到底刷没刷。
    updated = f"更新 {now:%H:%M}"
    upd_w = _text_w(draw, updated, f_meta)
    upd_x = int(16 * s) + (_text_w(draw, tail_text, f_meta) + int(12 * s) if tail_text else 0)
    if upd_x + upd_w < site_x - int(8 * s):
        draw.text((upd_x, h - int(19 * s)), updated, fill=fg, font=f_meta)
    if battery is not None:
        _draw_battery_with_text(draw, w - int(16 * s), h - int(14 * s), s,
                                battery, f_meta, fg)
    return img


def _render_clock(w: int, h: int, colors: int = 2,
                  battery: Optional[int] = None, mac: str = "") -> Image.Image:
    """系统默认 A 屏时钟版式（参考用户视频）：大号 HH:MM + 底线 + 日期/供电。

    设备每分钟整点拉一次 DUAL_A，分钟变化由 A 屏差分快刷完成（不是秒表），
    所以这里不画秒；日期、星期与供电信息取自服务端当前时间与设备上报电量。
    """
    s = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0
    now = datetime.now()
    time_text = now.strftime("%H:%M")

    # 大数字：按目标高度选字号，再横向压到视频里的窄长比例（1bpp 阈值化保持锐利）。
    target_h = max(1, int(h * 0.44))
    size = max(10, int(40 * s))
    limit = max(40, int(340 * s))
    font = _load_cjk(size)
    while size < limit:
        probe = _load_cjk(size + 1)
        box = draw.textbbox((0, 0), time_text, font=probe)
        if box[3] - box[1] > target_h:
            break
        size += 1
        font = probe
    box = draw.textbbox((0, 0), time_text, font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    pad = max(2, int(4 * s))
    layer = Image.new("L", (tw + pad * 2, th + pad * 2), 255)
    ImageDraw.Draw(layer).text((pad - box[0], pad - box[1]), time_text,
                               fill=0, font=font)
    max_w = int(w * 0.82)
    if layer.width > max_w:
        layer = layer.resize((max_w, layer.height), Image.LANCZOS)
    mask = layer.point(lambda v: 255 if v < 150 else 0)
    img.paste(fg, ((w - layer.width) // 2,
                   int(h * 0.42) - layer.height // 2), mask)

    # 底部分隔线 + 日期/星期/供电（未接电池 = USB 外接供电，与视频文案一致）。
    line_y = int(h * 0.80)
    draw.line([(int(w * 0.06), line_y), (w - int(w * 0.06), line_y)],
              fill=fg, width=max(1, int(round(1 * s))))
    weekdays = ("星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日")
    power = ("USB 供电" if battery is None
             else f"电量 {max(0, min(100, int(battery)))}%")
    meta = f"{now.month}月{now.day}日 {weekdays[now.weekday()]} · {power}"
    f_meta = _load_cjk(max(10, int(13 * s)))
    mb = draw.textbbox((0, 0), meta, font=f_meta)
    mw, mh = mb[2] - mb[0], mb[3] - mb[1]
    meta_y = line_y + (h - line_y - mh) // 2 - mb[1] - int(1 * s)
    draw.text(((w - mw) // 2 - mb[0], meta_y), meta, fill=fg, font=f_meta)
    return img


def render_scene_modules(title: str, modules: list, w: int, h: int, colors: int,
                         footer: str = "") -> Image.Image:
    scale = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0
    # 强调色：三色（BWR）用红，四色（BWRY）用黄。两版版式一致、配色不同，
    # 后台切换「B 屏色彩」时肉眼立刻能分辨。
    accent = 2 if colors >= 3 else 0
    font_title = _load_cjk(max(16, int(22 * scale)))
    font_body = _load_cjk(max(13, int(16 * scale)))
    font_meta = _load_cjk(max(10, int(12 * scale)))
    draw.rectangle([int(10 * scale), int(12 * scale), int(13 * scale), int(32 * scale)], fill=accent)
    draw.text((int(18 * scale), int(10 * scale)), title[:24], fill=fg, font=font_title)
    draw.text((w - int(14 * scale) - _text_w(draw, datetime.now().strftime("%m月%d日"), font_meta), int(16 * scale)),
              datetime.now().strftime("%m月%d日"), fill=fg, font=font_meta)
    draw.line([(int(10 * scale), int(40 * scale)), (w - int(10 * scale), int(40 * scale))], fill=fg, width=max(1, int(2 * scale)))
    rows = [str(item).strip() for item in modules if str(item).strip()][:6]
    top = int(52 * scale)
    row_h = max(int(26 * scale), min(int(38 * scale), (h - top - int(26 * scale)) // max(1, len(rows))))
    for index, row in enumerate(rows):
        y = top + index * row_h
        draw.text((int(14 * scale), y + max(1, (row_h - font_body.size) // 2)), row[:28], fill=fg, font=font_body)
        if index < len(rows) - 1:
            draw.line([(int(10 * scale), y + row_h), (w - int(10 * scale), y + row_h)], fill=fg, width=1)
    if footer:
        draw.text((int(14 * scale), h - int(18 * scale)), footer[:36], fill=fg, font=font_meta)
    return img


def _weather_kind(desc, code) -> str:
    """把天气文案/编码映射成线稿图标类型：sun/cloud/rain/partly。"""
    d = str(desc)
    try:
        c = int(code)
    except (TypeError, ValueError):
        c = -1
    if "雨" in d or c >= 50:
        return "rain"
    if "晴" in d and "云" in d:
        return "partly"
    if "晴" in d:
        return "sun"
    return "cloud"


def _draw_weather_icon(draw, kind, x, y, size, fg=0):
    """三色墨水屏适用的极简线稿天气图标（黑色描边，无填充，避免灰阶）。"""
    import math
    lw = max(1, int(size / 20))
    if kind in ("cloud", "rain", "partly"):
        cy = y + size * (0.64 if kind == "partly" else 0.56)
        draw.line([(x + size * 0.12, cy), (x + size * 0.88, cy)], fill=fg, width=lw)
        draw.ellipse([x + size * 0.08, cy - size * 0.30, x + size * 0.40, cy + size * 0.02], outline=fg, width=lw)
        draw.ellipse([x + size * 0.32, cy - size * 0.42, x + size * 0.74, cy - size * 0.04], outline=fg, width=lw)
        draw.ellipse([x + size * 0.56, cy - size * 0.28, x + size * 0.92, cy + size * 0.04], outline=fg, width=lw)
    if kind in ("sun", "partly"):
        sx = x + size * 0.30 if kind == "partly" else x + size * 0.5
        sy = y + size * 0.26 if kind == "partly" else y + size * 0.5
        r = size * (0.13 if kind == "partly" else 0.20)
        draw.ellipse([sx - r, sy - r, sx + r, sy + r], outline=fg, width=lw)
        for deg in range(0, 360, 45):
            a = math.radians(deg)
            x1 = sx + (r + size * 0.05) * math.cos(a)
            y1 = sy + (r + size * 0.05) * math.sin(a)
            x2 = sx + (r + size * 0.18) * math.cos(a)
            y2 = sy + (r + size * 0.18) * math.sin(a)
            draw.line([(x1, y1), (x2, y2)], fill=fg, width=lw)
    if kind == "rain":
        cy = y + size * 0.56
        for i in range(3):
            rx0 = x + size * (0.30 + i * 0.18)
            draw.line([(rx0, cy + size * 0.08), (rx0 - size * 0.06, cy + size * 0.28)], fill=fg, width=lw)


def render_weather(weather: dict, w: int, h: int, colors: int) -> Image.Image:
    """渲染成都天气卡片（B 屏默认，三色墨水屏：黑/白/黄强调色）。

    布局对齐后台设计稿：顶部城市 + 「天气」+ 节气黄标，中部左温区右日期
    （竖线分隔），三日预报，底部温馨提示与日出日落，页脚小悟AI·实时。
    数据来自 console_api._weather_payload（演示数据，替换该函数即可接真实源）。
    """
    s = w / 400.0
    is_color = colors >= 3
    img = _palette_p_image(w, h, colors) if is_color else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0          # 黑
    wht = 1         # 白
    acc = 2 if is_color else 0   # 三色第3色：colors>=4 黄，==3 红
    # 强调色块里的文字：三色屏的强调色是红，红底必须配白字（黑字压在红上在墨水屏
    # 上几乎看不清）；四色屏的强调色是黄，黄底配黑字。
    acc_fg = wht if colors == 3 else fg
    pad = int(14 * s)

    f_city = _load_cjk(max(20, int(26 * s)))
    f_pin = _load_cjk(max(9, int(11 * s)))
    f_temp = _load_cjk(max(34, int(48 * s)))
    f_desc = _load_cjk(max(13, int(17 * s)))
    f_meta = _load_cjk(max(10, int(12 * s)))
    f_big = _load_cjk(max(28, int(34 * s)))
    f_sm = _load_cjk(max(9, int(11 * s)))
    f_fc = _load_cjk(max(9, int(11 * s)))

    now = datetime.now()
    city = str(weather.get("city") or "成都")
    pinyin = str(weather.get("city_pinyin") or "")
    solar = "{} · 第{}天".format(weather.get("solar_term") or "—", weather.get("solar_term_day") or "1")
    cur = str(weather.get("current_temp") or "--")
    desc = str(weather.get("today_desc") or "晴")
    feels = str(weather.get("feels_like") or "--")
    low = str(weather.get("today_low") or "--")
    high = str(weather.get("today_high") or "--")
    humidity = str(weather.get("today_humidity") or "")
    wind = f"{weather.get('today_wind_dir') or ''} {weather.get('today_wind_level') or ''}".strip()
    plate = str(weather.get("plate_limit") or "不限行")
    advice = str(weather.get("advice") or "")
    sunrise = str(weather.get("sunrise") or "--:--")
    sunset = str(weather.get("sunset") or "--:--")
    lunar_date = str(weather.get("lunar_date") or "")
    lunar_year = str(weather.get("lunar_year") or "")
    zodiac = str(weather.get("lunar_zodiac") or "")
    weekday_cn = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"][now.weekday()]
    week_of_month = (now.day - 1) // 7 + 1
    day_num = str(now.day)
    date_label = f"{now.year}年{now.month}月"
    updated = str(weather.get("updated_at") or now.strftime("%Y-%m-%d %H:%M"))

    # ---- 顶部：城市 + 「天气」+ 节气黄标 ----
    draw.text((pad, int(8 * s)), city, fill=fg, font=f_city)
    if pinyin:
        # 拼音排在城市名右侧同一行：原先压在下方会顶到分隔线，远看像被划了道删除线。
        draw.text((pad + _text_w(draw, city, f_city) + int(8 * s), int(16 * s)),
                  pinyin.upper(), fill=fg, font=f_pin)
    st_w = _text_w(draw, solar, f_meta) + int(16 * s)
    st_x = w - pad - st_w
    draw.text((st_x - _text_w(draw, "天气", f_desc) - int(8 * s), int(10 * s)), "天气", fill=fg, font=f_desc)
    draw.rectangle([st_x, int(10 * s), st_x + st_w, int(10 * s) + int(20 * s)], fill=acc)
    draw.text((st_x + int(8 * s), int(13 * s)), solar, fill=acc_fg, font=f_meta)
    draw.line([(pad, int(46 * s)), (w - pad, int(46 * s))], fill=fg, width=max(1, int(2 * s)))

    # ---- 中部：左温区 / 右日期（竖线分隔）----
    y_top = int(54 * s)
    vx = int(200 * s)
    draw.line([(vx, y_top), (vx, int(186 * s))], fill=fg, width=max(1, int(1.5 * s)))

    # 左：大温度 + 描述 + 体感/湿度/风力 + 雨云图标
    draw.text((pad, y_top), cur, fill=fg, font=f_temp)
    tw = _text_w(draw, cur, f_temp)
    # 四色屏：黄色留给节气/日期标，恶劣天气（雨/雪/雾/霾/大风）用红色点名，
    # 三色屏红色是唯一强调色，天气描述保持黑色把红留给温度与节气标。
    desc_color = 3 if (colors >= 4 and any(k in desc for k in ("雨", "雪", "雾", "霾", "风", "寒", "高温"))) else fg
    draw.text((pad + tw + int(14 * s), y_top + int(8 * s)), desc, fill=desc_color, font=f_desc)
    _draw_weather_icon(draw, _weather_kind(desc, weather.get("today_code")),
                       vx - int(54 * s), y_top, int(50 * s), fg)
    meta_left = []
    if feels:
        meta_left.append(f"体感 {feels}")
    if humidity:
        meta_left.append(f"湿度 {humidity}")
    if wind:
        meta_left.append(f"风力 {wind}")
    for i, m in enumerate(meta_left):
        draw.text((pad, y_top + int(54 * s) + i * int(16 * s)), m, fill=fg, font=f_meta)

    # 右：日期块
    rx = vx + int(14 * s)
    draw.text((rx, y_top), f"{date_label} · 第{week_of_month}周", fill=fg, font=f_meta)
    draw.text((rx, y_top + int(18 * s)), day_num, fill=fg, font=f_big)
    rw = _text_w(draw, day_num, f_big)
    draw.text((rx + rw + int(8 * s), y_top + int(34 * s)), weekday_cn, fill=fg, font=f_meta)
    yy = y_top + int(56 * s)
    if lunar_date:
        draw.text((rx, yy), lunar_date, fill=fg, font=f_meta)
    if lunar_year or zodiac:
        draw.text((rx, yy + int(16 * s)), f"{lunar_year} / {zodiac}", fill=fg, font=f_sm)
    sy = yy + int(34 * s)
    sl_w = _text_w(draw, solar, f_sm) + int(14 * s)
    draw.rectangle([rx, sy, rx + sl_w, sy + int(16 * s)], fill=acc)
    draw.text((rx + int(7 * s), sy + int(1 * s)), solar, fill=acc_fg, font=f_sm)
    by = sy + int(24 * s)
    plate_txt = f"限行 {plate}"
    pb_w = _text_w(draw, plate_txt, f_sm) + int(14 * s)
    draw.rectangle([rx, by, rx + pb_w, by + int(16 * s)], fill=fg)
    draw.text((rx + int(7 * s), by + int(1 * s)), plate_txt, fill=wht, font=f_sm)

    # ---- 三日预报 ----
    y_fc = int(196 * s)
    draw.text((pad, y_fc), "三日天气 · 最高/最低/℃", fill=fg, font=f_meta)
    y_cells = y_fc + int(16 * s)
    cell_h = int(48 * s)  # 三行文字（11px 字号）在 44 高度里会压到下边框，右下角被切字
    inner_w = w - 2 * pad
    n = 3
    gap = int(6 * s)
    cw = (inner_w - gap * (n - 1)) // n
    fc = weather.get("forecast") or []
    icon_size = int(22 * s)
    for i in range(n):
        cx = pad + i * (cw + gap)
        draw.rectangle([cx, y_cells, cx + cw, y_cells + cell_h], outline=fg, width=max(1, int(1.5 * s)))
        item = fc[i] if i < len(fc) else {}
        d = str(item.get("day") or "")
        dt = str(item.get("date") or "")
        rng = str(item.get("temp_range") or "")
        dd = str(item.get("desc") or "")
        draw.text((cx + int(6 * s), y_cells + int(3 * s)), f"{d} {dt}", fill=fg, font=f_fc)
        draw.text((cx + int(6 * s), y_cells + int(20 * s)), dd, fill=fg, font=f_fc)
        draw.text((cx + int(6 * s), y_cells + int(33 * s)), rng, fill=fg, font=f_fc)
        # 图标固定在单元格右上角，左侧三行文本独立成列，避免与温度文字碰触
        _draw_weather_icon(draw, _weather_kind(dd, item.get("code")),
                           cx + cw - icon_size - int(4 * s), y_cells + int(4 * s), icon_size, fg)

    # ---- 底部：温馨提示 + 日出日落 ----
    y_bot = y_cells + cell_h + int(4 * s)
    tip_core = advice if advice else "今日天气平和"
    tb_w = _text_w(draw, "温馨提示", f_sm) + int(12 * s)
    draw.rectangle([pad, y_bot, pad + tb_w, y_bot + int(18 * s)], fill=fg)
    draw.text((pad + int(6 * s), y_bot + int(2 * s)), "温馨提示", fill=wht, font=f_sm)
    # 先确定右侧「日出/日落」位置，再限制左侧提示文案宽度，避免两行相撞/裁切
    sr = f"日出 {sunrise}  日落 {sunset}"
    sr_w = _text_w(draw, sr, f_sm)
    sr_x = w - pad - sr_w
    tip_x = pad + tb_w + int(8 * s)
    max_tip_w = max(int(20 * s), sr_x - tip_x - int(8 * s))
    draw.text((tip_x, y_bot + int(2 * s)),
              _ellipsis_text(draw, tip_core, f_sm, max_tip_w), fill=fg, font=f_sm)
    draw.text((sr_x, y_bot + int(2 * s)), sr, fill=fg, font=f_sm)

    # ---- 页脚 ----
    y_foot = y_bot + int(24 * s)
    draw.line([(pad, y_foot - int(4 * s)), (w - pad, y_foot - int(4 * s))], fill=fg, width=1)
    draw.text((pad, y_foot), f"天气预报 · {updated}", fill=fg, font=f_pin)
    draw.text((w - pad - _text_w(draw, "小悟AI · 实时", f_pin), y_foot), "小悟AI · 实时", fill=fg, font=f_pin)
    return img


def render_family_express_bills(express: list[dict], bills: list[dict], w: int, h: int,
                                colors: int) -> Image.Image:
    scale = w / 400.0
    img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
    draw = ImageDraw.Draw(img)
    fg = 0
    title_font = _load_cjk(max(16, int(22 * scale)))
    head_font = _load_cjk(max(13, int(16 * scale)))
    body_font = _load_cjk(max(10, int(13 * scale)))
    meta_font = _load_cjk(max(9, int(11 * scale)))
    pad = int(14 * scale)
    mid = w // 2
    draw.text((pad, int(10 * scale)), "家庭快递与缴费", fill=fg, font=title_font)
    draw.text((w - pad - _text_w(draw, datetime.now().strftime("%m月%d日"), meta_font), int(16 * scale)),
              datetime.now().strftime("%m月%d日"), fill=fg, font=meta_font)
    draw.line([(pad, int(42 * scale)), (w - pad, int(42 * scale))], fill=fg, width=max(1, int(2 * scale)))
    gutter = int(10 * scale)
    col_w = (w - 2 * pad - gutter) // 2
    x_left, x_right = pad, pad + col_w + gutter
    top = int(52 * scale)
    draw.text((x_left, top), f"快递/取件码 {len(express)}", fill=fg, font=head_font)
    draw.text((x_right, top), f"缴费台账 {len(bills)}", fill=fg, font=head_font)
    draw.line([(x_left, top + int(24 * scale)), (x_left + col_w, top + int(24 * scale))], fill=fg, width=1)
    draw.line([(x_right, top + int(24 * scale)), (x_right + col_w, top + int(24 * scale))], fill=fg, width=1)
    row_top = top + int(32 * scale)
    row_h = max(int(28 * scale), (h - row_top - int(26 * scale)) // 4)
    left_rows = [f"{x.get('pickupCode') or x.get('trackingNo') or '待补取件码'} {x.get('pickupPoint') or x.get('item') or ''}".strip() for x in express[:4]] or ["暂无待取包裹"]
    right_rows = [f"{x.get('name') or x.get('category') or '账单'} ¥{x.get('amount', 0)}" for x in bills[:4]] or ["暂无待缴项目"]
    max_chars = max(5, int(col_w / max(1, body_font.size * 0.95)))
    for idx in range(4):
        y = row_top + idx * row_h
        for x, rows in ((x_left, left_rows), (x_right, right_rows)):
            if idx < len(rows):
                text = str(rows[idx])
                if len(text) > max_chars:
                    text = text[:max(1, max_chars - 1)] + "…"
                draw.text((x, y), text, fill=fg, font=body_font)
            if idx < 3:
                draw.line([(x, y + row_h - int(5 * scale)), (x + col_w, y + row_h - int(5 * scale))], fill=fg, width=1)
    draw.line([(mid, top), (mid, h - int(22 * scale))], fill=fg, width=1)
    draw.text((pad, h - int(18 * scale)), "取件码手动登记 · 待缴账单提醒", fill=fg, font=meta_font)
    return img


# ── 家庭看板：A 屏「今日总览」/ B 屏「本周周历」──────────────────────
# 版式与内容后台「双屏配置」页的实时预览（FamilyTodayScreen / FamilyWeekScreen）
# 一一对应。此前用通用 render_scene_modules 把配置里的「模块名」当正文画出来，
# 结果后台预览是三栏卡片、屏上却是一列"月/周视图、成员标记"，用户没法把两边对上。
_WEEKDAY_CN = ("星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日")
_WEEKDAY_SHORT = ("一", "二", "三", "四", "五", "六", "日")


def _family_accent(colors: int) -> int:
    """家庭看板的强调色索引：三色=红(2)，四色=红(3)，黑白屏无彩色。"""
    if colors >= 4:
        return 3
    if colors >= 3:
        return 2
    return 0


def _family_events(content: dict) -> list[dict]:
    return [x for x in (content.get("familySchedule") or []) if isinstance(x, dict)]


def _family_member_count(content: dict) -> int:
    return max(1, len([x for x in (content.get("familyMembers") or []) if x]))


def render_family_today(content: dict, a_cfg: dict, w: int, h: int, colors: int,
                        battery: Optional[int] = None) -> Image.Image:
    """A 屏「家庭今日总览」：顶部日期、留档的三栏卡片（日程 / 待办 / 留言）。

    版式对齐内容后台「双屏配置」页的 FamilyTodayScreen，保证后台看到的就是
    屏上显示的。battery 参数仅为接口兼容保留 —— 后台预览不画电量，这里也不画，
    否则两边又会不一致。
    """
    _ = battery
    scale = scale_of(w)
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    fg = 0
    accent = _family_accent(colors)
    today = date.today()
    today_key = today.isoformat()

    events = _family_events(content)
    today_events = sorted(
        [x for x in events if str(x.get("date") or "") == today_key],
        key=lambda x: str(x.get("time") or "99:99"))
    upcoming = sorted(
        [x for x in events if str(x.get("date") or "") >= today_key],
        key=lambda x: (str(x.get("date") or "9999"), str(x.get("time") or "")))
    shown = (today_events or upcoming)[:4]
    todos = [x for x in (content.get("homework") or [])
             if isinstance(x, dict) and not x.get("done")][:3]
    notes = sorted([x for x in (content.get("notes") or []) if isinstance(x, dict)],
                   key=lambda x: str(x.get("date") or ""), reverse=True)
    note = notes[0] if notes else None
    mode = str(a_cfg.get("mode") or "family")

    f_date = _load_cjk(max(15, int(19 * scale)), bold=True)
    f_week = _load_cjk(max(9, int(11 * scale)))
    f_sec = _load_cjk(max(10, int(12 * scale)), bold=True)
    f_body = _load_cjk(max(9, int(12 * scale)))
    f_meta = _load_cjk(max(8, int(10 * scale)))

    pad = int(10 * scale)
    line_w = max(1, int(1 * scale))

    # —— 顶部：日期 + 星期 + 右上角概览 ——
    date_str = f"{today.month}月{today.day}日"
    draw.text((pad + int(2 * scale), int(4 * scale)), date_str, fill=fg, font=f_date)
    dx = pad + int(2 * scale) + _text_w(draw, date_str, f_date) + int(7 * scale)
    draw.text((dx, int(10 * scale)), _WEEKDAY_CN[today.weekday()], fill=fg, font=f_week)
    head_note = "家庭今日总览"
    draw.text((w - pad - _text_w(draw, head_note, f_meta), int(11 * scale)),
              head_note, fill=fg, font=f_meta)
    head_bottom = int(31 * scale)
    draw.line([(pad, head_bottom), (w - pad, head_bottom)], fill=fg,
              width=max(1, int(2 * scale)))

    # —— 主体：左侧日程卡片（62%），右侧「今日待办」+「最新留言」两张卡片 ——
    footer_h = int(14 * scale)
    body_top = head_bottom + int(5 * scale)
    body_bottom = h - footer_h - int(3 * scale)
    gap = int(6 * scale)
    left_x0 = pad
    left_x1 = pad + int((w - 2 * pad - gap) * 0.62)
    right_x0 = left_x1 + gap
    right_x1 = w - pad
    box_pad = int(5 * scale)

    # 左栏卡片
    draw.rectangle([left_x0, body_top, left_x1, body_bottom], outline=fg, width=line_w)
    if mode == "family-todos":
        sec_title, sec_right = "待办与便签", f"{len(todos)} 项待办"
    elif today_events:
        sec_title, sec_right = f"今天，全家 {len(today_events)} 项安排", "今日"
    else:
        sec_title, sec_right = "近期家庭安排", "接下来"
    inner_left = left_x0 + box_pad
    inner_right = left_x1 - box_pad
    draw.text((inner_left, body_top + int(4 * scale)),
              _ellipsis_text(draw, sec_title, f_sec,
                             inner_right - inner_left - int(30 * scale)),
              fill=fg, font=f_sec)
    draw.text((inner_right - _text_w(draw, sec_right, f_meta), body_top + int(6 * scale)),
              sec_right, fill=fg, font=f_meta)
    row_top = body_top + int(19 * scale)
    draw.line([(left_x0, row_top), (left_x1, row_top)], fill=fg, width=line_w)

    rows = shown if mode != "family-todos" else [
        {"time": "待办", "title": t.get("text") or "", "member": "家庭任务"} for t in todos]
    if rows:
        avail = body_bottom - row_top - int(3 * scale)
        row_h = max(int(24 * scale), min(int(32 * scale), avail // max(1, len(rows))))
        for index, item in enumerate(rows[:4]):
            y = row_top + index * row_h
            if index < len(rows) - 1 and y + row_h < body_bottom - int(2 * scale):
                draw.line([(inner_left, y + row_h), (inner_right, y + row_h)],
                          fill=fg, width=1)
            tstr = str(item.get("time") or
                       ("全天" if item.get("date") == today_key else "—"))[:5]
            draw.text((inner_left, y + int(6 * scale)), tstr, fill=fg, font=f_meta)
            dot_x = inner_left + int(33 * scale)
            draw.ellipse([dot_x, y + int(8 * scale), dot_x + int(5 * scale),
                          y + int(13 * scale)], fill=accent if colors >= 3 else fg)
            title_x = dot_x + int(8 * scale)
            max_w = inner_right - title_x
            draw.text((title_x, y + int(1 * scale)),
                      _ellipsis_text(draw, str(item.get("title") or ""), f_body, max_w),
                      fill=fg, font=f_body)
            sub = " · ".join([str(x) for x in (item.get("member") or "全家",
                                               item.get("note")) if x])
            if sub:
                draw.text((title_x, y + int(13 * scale)),
                          _ellipsis_text(draw, sub, f_meta, max_w), fill=fg, font=f_meta)
    else:
        draw.text((inner_left, row_top + int(8 * scale)), "今天还没有安排",
                  fill=fg, font=f_body)

    # 右上：今日待办卡片
    todo_bottom = body_top + int((body_bottom - body_top) * 0.40)
    draw.rectangle([right_x0, body_top, right_x1, todo_bottom], outline=fg, width=line_w)
    draw.text((right_x0 + box_pad, body_top + int(4 * scale)), "今日待办",
              fill=fg, font=f_sec)
    todo_count = f"{len(todos)} 项"
    draw.text((right_x1 - box_pad - _text_w(draw, todo_count, f_meta),
               body_top + int(6 * scale)), todo_count, fill=fg, font=f_meta)
    y = body_top + int(19 * scale)
    draw.line([(right_x0, y), (right_x1, y)], fill=fg, width=line_w)
    y += int(4 * scale)
    if todos:
        for todo in todos[:2]:
            bx = right_x0 + box_pad
            draw.rectangle([bx, y + int(2 * scale), bx + int(5 * scale), y + int(7 * scale)],
                           outline=fg, width=1)
            draw.text((bx + int(8 * scale), y),
                      _ellipsis_text(draw, str(todo.get("text") or ""), f_body,
                                     right_x1 - box_pad - bx - int(9 * scale)),
                      fill=fg, font=f_body)
            y += int(13 * scale)
    else:
        draw.text((right_x0 + box_pad, y), "暂无待办", fill=fg, font=f_meta)

    # 右下：最新留言卡片
    note_box_top = todo_bottom + int(4 * scale)
    draw.rectangle([right_x0, note_box_top, right_x1, body_bottom],
                   outline=fg, width=line_w)
    draw.text((right_x0 + box_pad, note_box_top + int(4 * scale)), "最新留言",
              fill=fg, font=f_sec)
    sender = str((note or {}).get("sender") or "家庭")
    draw.text((right_x1 - box_pad - _text_w(draw, sender, f_meta),
               note_box_top + int(6 * scale)), sender, fill=fg, font=f_meta)
    line_y = note_box_top + int(18 * scale)
    draw.line([(right_x0, line_y), (right_x1, line_y)], fill=fg, width=line_w)
    text = str((note or {}).get("text") or "家人留言会显示在这里")
    lines = _wrap_text(draw, text, f_body, right_x1 - right_x0 - 2 * box_pad)[:6]
    for index, line in enumerate(lines):
        draw.text((right_x0 + box_pad, line_y + int(4 * scale) + index * int(12 * scale)),
                  line, fill=fg, font=f_body)

    # —— 底部状态条 ——
    footer_y = h - footer_h
    draw.line([(pad, footer_y), (w - pad, footer_y)], fill=fg, width=1)
    draw.text((pad + int(2 * scale), footer_y + int(3 * scale)), "家庭日程",
              fill=fg, font=f_meta)
    right_text = f"{_family_member_count(content)} 位成员 · 已同步"
    draw.text((w - pad - int(2 * scale) - _text_w(draw, right_text, f_meta),
               footer_y + int(3 * scale)), right_text, fill=fg, font=f_meta)
    return img


def render_family_week(content: dict, w: int, h: int, colors: int) -> Image.Image:
    """B 屏「家庭周历」：本周 7 天列 + 每天事件块。

    对应后台预览 FamilyWeekScreen：顶部本周日期范围、7 列（周几 + 日期，今天反色）、
    每列最多 3 个事件块，底部本周安排数与成员数。
    """
    scale = scale_of(w)
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    fg = 0
    accent = _family_accent(colors)
    today = date.today()
    monday = today - timedelta(days=today.weekday())
    days = [monday + timedelta(days=i) for i in range(7)]
    week_start, week_end = days[0], days[-1]
    week_events = [x for x in _family_events(content)
                   if week_start.isoformat() <= str(x.get("date") or "") <= week_end.isoformat()]

    f_head = _load_cjk(max(12, int(16 * scale)), bold=True)
    f_day = _load_cjk(max(8, int(9 * scale)), bold=True)
    f_body = _load_cjk(max(7, int(8 * scale)))
    f_meta = _load_cjk(max(7, int(9 * scale)))

    pad = int(10 * scale)
    head_bottom = int(28 * scale)
    title = "本周安排"
    draw.text((pad + int(2 * scale), int(5 * scale)), title, fill=fg, font=f_head)
    hx = pad + int(2 * scale) + _text_w(draw, title, f_head) + int(8 * scale)
    range_text = f"{week_start.month}月{week_start.day}日 — {week_end.month}月{week_end.day}日"
    draw.text((hx, int(10 * scale)), range_text, fill=fg, font=f_meta)
    right_note = "家庭周历"
    draw.text((w - pad - _text_w(draw, right_note, f_meta), int(10 * scale)),
              right_note, fill=fg, font=f_meta)
    draw.line([(pad, head_bottom), (w - pad, head_bottom)], fill=fg,
              width=max(1, int(2 * scale)))

    footer_h = int(14 * scale)
    body_top = head_bottom + int(3 * scale)
    body_bottom = h - footer_h - int(2 * scale)
    col_w = (w - 2 * pad) // 7

    # 列头：周几 + 日期数字。今天整格反色，块高必须容得下两行字。
    day_head_h = int(24 * scale)
    for index, day in enumerate(days):
        x0 = pad + index * col_w
        x1 = x0 + col_w
        is_today = day == today
        if is_today:
            draw.rectangle([x0 + int(1 * scale), body_top, x1 - int(1 * scale),
                            body_top + day_head_h], fill=fg)
        text_color = 1 if is_today else fg
        week_label = _WEEKDAY_SHORT[day.weekday()]
        draw.text((x0 + (col_w - _text_w(draw, week_label, f_meta)) // 2,
                   body_top + int(2 * scale)), week_label, fill=text_color, font=f_meta)
        day_label = str(day.day)
        draw.text((x0 + (col_w - _text_w(draw, day_label, f_day)) // 2,
                   body_top + int(12 * scale)), day_label, fill=text_color, font=f_day)
        if index:
            draw.line([(x0, body_top), (x0, body_bottom)], fill=fg, width=1)

    # 事件块：每列最多 3 个，超出就截断
    ev_top = body_top + day_head_h + int(2 * scale)
    for index, day in enumerate(days):
        x0 = pad + index * col_w + int(1 * scale)
        x1 = pad + (index + 1) * col_w - int(1 * scale)
        inner_w = x1 - x0 - int(12 * scale)
        y = ev_top
        day_events = [x for x in week_events
                      if str(x.get("date") or "") == day.isoformat()][:3]
        for item in day_events:
            lines = _wrap_text(draw, str(item.get("title") or ""), f_body, inner_w)[:2]
            block_h = int(4 * scale) + len(lines) * int(10 * scale)
            if y + block_h > body_bottom:
                break
            outline = accent if colors >= 3 else fg
            # 只留细边框：彩色屏上画实心色条会压住文字首字，
            # 400px 宽度下 7 列太窄，留白比色块更重要。
            draw.rectangle([x0, y, x1, y + block_h], outline=outline, width=1)
            ty = y + int(3 * scale)
            for line in lines:
                draw.text((x0 + int(5 * scale), ty), line, fill=fg, font=f_body)
                ty += int(10 * scale)
            y += block_h + int(2 * scale)

    footer_y = h - footer_h
    draw.line([(pad, footer_y), (w - pad, footer_y)], fill=fg, width=1)
    draw.text((pad + int(2 * scale), footer_y + int(3 * scale)),
              f"本周 {len(week_events)} 项安排", fill=fg, font=f_meta)
    right_text = f"{_family_member_count(content)} 位家庭成员"
    draw.text((w - pad - int(2 * scale) - _text_w(draw, right_text, f_meta),
               footer_y + int(3 * scale)), right_text, fill=fg, font=f_meta)
    return img


def _draw_message_badge(img: Image.Image, unread: int, colors: int = 2) -> Image.Image:
    """在设备画面左下角叠加「未读留言」徽标。

    黑白屏：黑底白字；三色/四色屏：红底白字（更醒目）。
    白色外描边保证它叠在便签/课程表内容上依然清晰可辨。
    固件侧看到徽标即提示有留言，播放后（played_at 有值）徽标自动消失。
    """
    if unread <= 0:
        return img
    w, h = img.size
    scale = w / 400.0
    draw = ImageDraw.Draw(img)
    is_palette = img.mode == "P"
    bg = 3 if (is_palette and colors >= 3) else 0  # 索引 3=红，0=黑
    plate = 1  # 索引 1=白（mode "1" 下 1 也是白）
    text = f"留言 {unread}" if unread < 100 else "留言 99+"
    font = _load_cjk(max(11, int(13 * scale)))
    pad_x = max(4, int(7 * scale))
    bh = font.size + max(6, int(8 * scale))
    x0 = int(10 * scale)
    y0 = h - bh - int(8 * scale)
    x1 = x0 + _text_w(draw, text, font) + pad_x * 2
    y1 = y0 + bh
    outline = max(1, int(2 * scale))
    draw.rounded_rectangle([x0 - outline, y0 - outline, x1 + outline, y1 + outline],
                           radius=max(2, int(4 * scale)), fill=plate)
    draw.rounded_rectangle([x0, y0, x1, y1], radius=max(2, int(3 * scale)), fill=bg)
    draw.text((x0 + pad_x, y0 + max(2, int(4 * scale))), text, fill=plate, font=font)
    return img


# ── 传统文化 · 命理排盘（A 屏八字 / B 屏紫微） ─────────────────
# 排盘在 fate.py（lunar-python + iztro-py），这里只负责把结构化结果塞进
# 400x300。字号仍按 w/400 缩放，5.83 寸屏也能直接复用同一套版式。
def archive_fate_profile(mac: str) -> dict:
    """设备主人《基本档案》里的出生信息 —— 排盘的兜底来源。

    后台「个人信息 → 基本档案」存的是 user_profiles.archive.basic，
    和设备的 content_configs 是两张表：只填基本档案、没在内容管理里
    再点一次保存时，content 里没有 fateProfile，设备与后台预览都会显示
    「还没有在后台填写生日」。这里按 mac → 绑定账号 → 档案 兜底。
    """
    mac = str(mac or "").strip()
    if not mac or mac.upper() == "DEMO":
        return {}
    try:
        owner = store.device_owner(mac) or store.get_device_owner(mac)
        if not owner:
            return {}
        archive = store.get_user_profile(owner, "archive") or {}
        if not isinstance(archive, dict):
            return {}
        # 新结构 {basic:{...}, health:{...}, family:[...]}；旧扁平结构把出生字段放在顶层
        basic = archive.get("basic") if isinstance(archive.get("basic"), dict) else archive
        birth = str(basic.get("birth") or "").strip()
        if not birth:
            return {}
        gender_raw = str(basic.get("gender") or "").strip()
        gender = "female" if gender_raw in ("female", "女", "F", "f") else "male"
        return {
            "name": str(basic.get("name") or "").strip(),
            "gender": gender,
            "birth": birth,
            "birth_time": str(basic.get("birth_time") or "").strip() or "12:00",
        }
    except Exception:  # noqa: BLE001 - 排盘兜底失败不应拖垮整张图
        logger.warning("[FATE] archive fallback failed for %s", mac, exc_info=True)
        return {}


def _fate_profile(cfg_root: dict, mac: str = "") -> dict:
    fate_cfg = (cfg_root.get("config") or {}).get("fate") or {}
    profile = fate_cfg.get("profile") or (cfg_root.get("content") or {}).get("fateProfile")
    profile = dict(profile) if isinstance(profile, dict) else {}
    if not str(profile.get("birth") or "").strip():
        # 设备内容里没有填过生日 → 回落到基本档案；已填的称呼/性别优先
        fallback = archive_fate_profile(mac)
        if fallback:
            profile = {**fallback, **{k: v for k, v in profile.items() if v}}
    return profile


def _fate_focus_year(cfg_root: dict) -> Optional[int]:
    raw = (cfg_root.get("content") or {}).get("fateFocusYear") or \
        ((cfg_root.get("config") or {}).get("fate") or {}).get("focus_year")
    try:
        return int(raw) if raw else None
    except (TypeError, ValueError):
        return None


def _fate_data(cfg_root: dict, mac: str = "") -> dict:
    """每次都重新取（compute 内部有 30 秒缓存），保证后台改生日立刻生效。"""
    from . import fate as _fate
    return _fate.compute(_fate_profile(cfg_root, mac), _fate_focus_year(cfg_root))


def _fate_empty(draw, w: int, h: int, s: float, message: str) -> None:
    f_big = _load_cjk(max(13, int(15 * s)), bold=True)
    f_small = _load_cjk(max(9, int(11 * s)))
    title = "传统文化 · 命理排盘"
    draw.text((int(14 * s), int(16 * s)), title, fill=0, font=f_big)
    draw.text((int(14 * s), int(h * 0.44)),
              _ellipsis_text(draw, message, f_small, int((w - 28 * s))), fill=0,
              font=f_small)
    draw.text((int(14 * s), int(h - 26 * s)), "在后台「基本档案」填阳历生日即可排盘",
              fill=0, font=f_small)


def _render_fate_bazi(data: dict, w: int, h: int, colors: int = 2,
                      battery: Optional[int] = None, mac: str = "") -> Image.Image:
    """四柱八字盘 + 当前大运 + 目标流年解读。四色屏上会加黄底当前大运与红色十神。"""
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    s = scale_of(w)
    if not data.get("ok"):
        _fate_empty(draw, w, h, s, str(data.get("reason") or "排盘失败"))
        return img

    fg, red, yellow, on_dark = _fate_palette(colors)
    accent = red if colors >= 3 else fg
    f_title = _load_cjk(max(13, int(16 * s)), bold=True)
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_head = _load_cjk(max(8, int(10 * s)))
    f_ss = _load_cjk(max(8, int(10 * s)))
    f_gz = _load_cjk(max(15, int(21 * s)), bold=True)
    f_small = _load_cjk(max(7, int(9 * s)))
    f_mid = _load_cjk(max(9, int(12 * s)), bold=True)
    pad = int(12 * s)

    # 标题 + 右上角尾号/电量（与其它页面一致的排布习惯）
    draw.text((pad, int(7 * s)), "八字命盘", fill=fg, font=f_title)
    tail = mac.replace(":", "")[-4:] if mac else ""
    right = f"{tail} · " if tail else ""
    if battery is not None:
        right += f"{int(battery)}%"
    if right:
        draw.text((w - pad - _text_w(draw, right, f_meta), int(11 * s)), right,
                  fill=fg, font=f_meta)

    subtitle = (f"{data['birth']} · 属{data['zodiac']} · {data['sign']} · "
                f"日主{data['day_master_text']}")
    draw.text((pad, int(27 * s)),
              _ellipsis_text(draw, subtitle, f_meta, w - pad * 2), fill=fg, font=f_meta)
    draw.line([(pad, int(41 * s)), (w - pad, int(41 * s))], fill=fg, width=1)

    # 四柱表：年/月/日/时四列，列内依次是十神、干支、藏干、纳音、地势
    labels = [("年柱", "year"), ("月柱", "month"), ("日柱", "day"), ("时柱", "time")]
    col_w = (w - pad * 2) / 4
    y_head, y_ss, y_gz = int(46 * s), int(60 * s), int(73 * s)
    y_cang, y_nayin, y_dishi = int(101 * s), int(113 * s), int(125 * s)
    for i, (label, key) in enumerate(labels):
        p = data["pillars"][key]
        cx = pad + col_w * i + col_w / 2

        def center(text: str, y: int, font, fill=None, limit: float = col_w - 6 * s):
            t = _ellipsis_text(draw, text, font, int(limit))
            draw.text((cx - _text_w(draw, t, font) / 2, y), t,
                      fill=fg if fill is None else fill, font=font)

        # 十神（年/月/时）着色：四色屏用红，黑白屏自动回落黑
        shishen = p["shishen_gan"] or "日主"
        t_label = f"{label} "
        tw = _text_w(draw, t_label, f_head) + _text_w(draw, shishen, f_ss)
        x0 = cx - tw / 2
        draw.text((x0, y_head), t_label, fill=fg, font=f_head)
        draw.text((x0 + _text_w(draw, t_label, f_head), y_head), shishen,
                  fill=accent, font=f_ss)
        # 干支拆两字横排，比竖排更省高度，也更好认；日柱的天干（日主）标红
        gz = p["ganzhi"]
        if key == "day" and colors >= 3 and len(gz) == 2:
            gw = _text_w(draw, gz[0], f_gz) + _text_w(draw, gz[1], f_gz)
            gx = cx - gw / 2
            draw.text((gx, y_gz), gz[0], fill=accent, font=f_gz)
            draw.text((gx + _text_w(draw, gz[0], f_gz), y_gz), gz[1], fill=fg, font=f_gz)
        else:
            center(gz, y_gz, f_gz)
        center("/".join(p["canggan"]) or "-", y_cang, f_small)
        center(p["nayin"], y_nayin, f_small)
        center(p["dishi"], y_dishi, f_small)
        if i:  # 列分隔线，避免四柱黏在一起
            x = pad + col_w * i
            draw.line([(x, int(44 * s)), (x, int(138 * s))], fill=fg, width=1)

    draw.line([(pad, int(140 * s)), (w - pad, int(140 * s))], fill=fg, width=1)

    # 大运：一行九步，当前这一步用黄底（黑白屏反白），一眼看到"人在哪一运"
    cur = data.get("current_dayun") or {}
    dayun = data.get("dayun") or []
    head = f"大运 · {cur.get('ganzhi', '--')}（{cur.get('from', '')}–{cur.get('to', '')}）"
    draw.text((pad, int(145 * s)), head, fill=fg, font=f_mid)
    if cur.get("shishen"):
        hw = _text_w(draw, head, f_mid)
        draw.text((pad + hw + int(3 * s), int(145 * s)), cur.get("shishen", ""),
                  fill=accent, font=f_mid)
    if cur and cur.get("age_from") is not None:
        age_r = f"虚岁{cur.get('age_from')}–{cur.get('age_to')}"
        draw.text((w - pad - _text_w(draw, age_r, f_small), int(148 * s)), age_r,
                  fill=fg, font=f_small)

    box_y, box_h = int(162 * s), int(30 * s)
    gap = max(1, int(2 * s))
    box_w = (w - pad * 2) / max(1, len(dayun)) if dayun else 0
    for i, item in enumerate(dayun):
        x0 = pad + box_w * i
        x1 = x0 + box_w - gap
        y1 = box_y + box_h
        active = item is cur or (cur and item.get("index") == cur.get("index"))
        if active:
            if colors >= 4:
                fill_c, txt_c = yellow, 0
            elif colors >= 3:
                fill_c, txt_c = red, 1
            else:
                fill_c, txt_c = 0, 1
            draw.rectangle([x0, box_y, x1, y1], fill=fill_c)
        else:
            draw.rectangle([x0, box_y, x1, y1], outline=fg, width=1)
            txt_c = fg
        gz = item.get("ganzhi", "")
        g_font = _load_cjk(max(9, int(12 * s)), bold=bool(active))
        draw.text((x0 + (box_w - _text_w(draw, gz, g_font)) / 2, box_y + int(3 * s)),
                  gz, fill=txt_c, font=g_font)
        age = f"{item.get('age_from', '')}"
        a_font = _load_cjk(max(7, int(8 * s)))
        draw.text((x0 + (box_w - _text_w(draw, age, a_font)) / 2, box_y + int(19 * s)),
                  age, fill=txt_c, font=a_font)

    # 流年：目标年份（默认明年）的干支、虚岁、天干地支十神
    ft = data.get("fortune") or {}
    ln = data.get("liunian") or {}
    y_ln = int(197 * s)
    if ln:
        draw.text((pad, y_ln - int(1 * s)), "流年", fill=accent, font=f_mid)
        main_x = pad + int(28 * s)
        main_t = f"{ln['year']} {ln['ganzhi']}年 · 虚岁{ln['age']}"
        draw.text((main_x, y_ln - int(1 * s)), main_t, fill=fg, font=f_mid)
        detail = f"{ln.get('shishen', '')} · {ln.get('zhi_shishen', '')}"
        draw.text((w - pad - _text_w(draw, detail, f_meta), y_ln + int(1 * s)),
                  detail, fill=accent, font=f_meta)
    else:
        draw.text((pad, y_ln), f"{data.get('focus_year')} 年不在已排大运范围内",
                  fill=f_meta, font=f_meta)

    # 流年解读：一句话十神取象 + 一句冲合/健康提醒
    ln_lines = [str(x).strip() for x in (ft.get("liunian_lines") or []) if str(x).strip()]
    y_tip = int(214 * s)
    for line in ln_lines[:2]:
        draw.text((pad, y_tip), _ellipsis_text(draw, line, f_small, w - pad * 2),
                  fill=fg, font=f_small)
        y_tip += int(13 * s)

    # 命宫 / 胎元 / 紫微命宫主星：给语音追问留个抓手
    zw = data.get("ziwei") or {}
    soul = zw.get("soul_palace") or {}
    soul_stars = "/".join(x["name"] for x in soul.get("stars", [])) or "空宫"
    hint = "问细节喊「你好小悟」"
    hint_w = _text_w(draw, hint, f_small)
    draw.text((w - pad - hint_w, int(243 * s)), hint, fill=fg, font=f_small)
    extra = (f"命宫{data.get('minggong', '')} · 胎元{data.get('taiyuan', '')}"
             + (f" · 紫微命宫{soul_stars}" if zw else ""))
    draw.text((pad, int(243 * s)),
              _ellipsis_text(draw, extra, f_small, w - pad * 2 - hint_w - int(8 * s)),
              fill=fg, font=f_small)

    # 底部两行：起运时刻 + 免责声明（合规口径，别把命理说成预测）
    draw.line([(pad, int(h - 34 * s)), (w - pad, int(h - 34 * s))], fill=fg, width=1)
    draw.text((pad, int(h - 29 * s)),
              f"起运 {data['yun']['start_text']}（{data['yun']['start_solar']}）",
              fill=fg, font=f_small)
    draw.text((pad, int(h - 16 * s)), "传统民俗文化内容 · 仅供文化体验", fill=fg, font=f_small)
    return img


def _render_fate_ziwei(data: dict, w: int, h: int, colors: int = 4) -> Image.Image:
    """B 屏：紫微斗数十二宫（外圈 4x4，中间 2x2 留给摘要）。命宫用红框标出。"""
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    s = scale_of(w)
    zw = data.get("ziwei") or {}
    if not data.get("ok") or not zw:
        return _render_fate_sign(data, w, h, colors)

    margin = int(3 * s)
    cell_w, cell_h = (w - margin * 2) / 4, (h - margin * 2) / 4
    layout = zw.get("layout") or {}
    f_palace = _load_cjk(max(8, int(10 * s)))
    f_star = _load_cjk(max(9, int(12 * s)), bold=True)
    f_tiny = _load_cjk(max(7, int(8 * s)))
    fg, red, yellow, on_dark = _fate_palette(colors)
    accent = red if colors >= 3 else fg  # 四色/三色屏用红，黑白屏退回黑色描边
    inner = int(6 * s)

    for p in zw.get("palaces") or []:
        row, col = (layout.get(p["branch"]) or [0, 0])[:2]
        x0 = margin + col * cell_w
        y0 = margin + row * cell_h
        x1, y1 = x0 + cell_w, y0 + cell_h
        is_soul = p["name"] == "命宫"
        if is_soul and yellow is not None:
            # 四色屏：命宫整格铺黄，红框压边，一眼锁定「我」的位置
            draw.rectangle([x0, y0, x1 - 1, y1 - 1], fill=yellow, outline=accent,
                           width=max(2, int(3 * s)))
        else:
            draw.rectangle([x0, y0, x1 - 1, y1 - 1],
                           outline=accent if is_soul else fg,
                           width=max(2, int(3 * s)) if is_soul else 1)
        # 宫名（左）+ 干支（右）
        draw.text((x0 + inner, y0 + int(3 * s)), p["name"],
                  fill=accent if is_soul else fg, font=f_palace)
        gz = p["ganzhi"]
        draw.text((x1 - inner - _text_w(draw, gz, f_tiny),
                   y0 + int(4 * s)), gz, fill=fg, font=f_tiny)
        # 主星：最多两行，每行一颗，避免长名被截断
        stars = p.get("stars") or []
        if not stars:
            draw.text((x0 + inner, y0 + int(22 * s)), "空宫", fill=fg, font=f_tiny)
            continue
        for i, star in enumerate(stars[:2]):
            name = star["name"]
            sy = y0 + int(18 * s) + i * int(16 * s)
            draw.text((x0 + inner, sy),
                      _ellipsis_text(draw, name, f_star, int(cell_w - 22 * s)),
                      fill=fg, font=f_star)
            bright = star.get("brightness") or ""
            tx = x0 + inner + _text_w(draw, name, f_star) + int(2 * s)
            if bright:
                draw.text((tx, sy + int(3 * s)), bright, fill=fg, font=f_tiny)
                tx += _text_w(draw, bright, f_tiny) + int(2 * s)
            mut = str(star.get("mutagen") or "").strip()
            if mut and colors >= 3 and tx + int(11 * s) < x1 - inner:
                box = [tx, sy + int(2 * s), tx + int(11 * s), sy + int(13 * s)]
                if mut in ("禄", "权") and yellow is not None:
                    draw.rectangle(box, fill=yellow)
                    draw.text((tx + int(1.5 * s), sy + int(3 * s)), mut, fill=0, font=f_tiny)
                elif mut == "忌":
                    draw.rectangle(box, fill=red)
                    draw.text((tx + int(1.5 * s), sy + int(3 * s)), mut, fill=1, font=f_tiny)
                else:
                    draw.rectangle(box, outline=fg, width=1)
                    draw.text((tx + int(1.5 * s), sy + int(3 * s)), mut, fill=fg, font=f_tiny)

    # 中间 2x2 摘要区
    box = [margin + cell_w, margin + cell_h, margin + cell_w * 3, margin + cell_h * 3]
    draw.rectangle(box, outline=0, width=1)
    cx = (box[0] + box[2]) / 2
    f_name = _load_cjk(max(10, int(13 * s)), bold=True)
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_tiny2 = _load_cjk(max(7, int(9 * s)))

    def center(text: str, y: float, font, fill=0, limit: Optional[float] = None):
        t = _ellipsis_text(draw, text, font, int(limit or (box[2] - box[0] - 8 * s)))
        draw.text((cx - _text_w(draw, t, font) / 2, y), t, fill=fill, font=font)

    name = data.get("name") or "紫微命盘"
    soul = zw.get("soul_palace") or {}
    if yellow is not None:
        # 四色屏：称呼加黄签，中心区有暖色锚点
        nw = _text_w(draw, name, f_name)
        draw.rectangle([cx - nw / 2 - int(8 * s), box[1] + int(6 * s),
                        cx + nw / 2 + int(8 * s), box[1] + int(26 * s)], fill=yellow)
    center(name, box[1] + int(10 * s), f_name)
    center(f"{data['birth']} {data['gender']}命 · 属{data['zodiac']}",
           box[1] + int(30 * s), f_tiny2)
    center(f"{zw.get('five_elements', '')} · 命宫{soul.get('ganzhi', '')}",
           box[1] + int(48 * s), f_meta)
    center(soul_stars_text(data), box[1] + int(68 * s), f_meta)
    ln = data.get("liunian") or {}
    if ln:
        center(f"{ln['year']} {ln['ganzhi']} · 虚岁{ln['age']}",
               box[1] + int(90 * s), f_meta, fill=accent)
        center(f"{ln.get('shishen', '')} · {ln.get('zhi_shishen', '')}",
               box[1] + int(108 * s), f_tiny2)
    center("传统民俗文化 · 仅供文化体验", box[3] - int(16 * s), f_tiny2)
    return img


def soul_stars_text(data: dict) -> str:
    soul = (data.get("ziwei") or {}).get("soul_palace") or {}
    stars = "/".join(x["name"] for x in soul.get("stars", [])) or "空宫"
    return f"命宫主星 {stars}"


_FATE_DIM_KEYS = (("career", "事业"), ("love", "爱情"), ("health", "健康"),
                   ("family", "家庭"), ("study", "学业"))


def _catmull_rom(points: list[tuple[float, float]], steps: int = 14) -> list[tuple[float, float]]:
    """过控制点的平滑曲线（Catmull-Rom 样条 → 折线），给 5 维运势曲线用。"""
    if len(points) < 2:
        return list(points)
    pts = [points[0]] + list(points) + [points[-1]]
    out: list[tuple[float, float]] = []
    for i in range(1, len(pts) - 2):
        x0, y0 = pts[i - 1]
        x1, y1 = pts[i]
        x2, y2 = pts[i + 1]
        x3, y3 = pts[i + 2]
        for t in range(steps):
            u = t / steps
            u2, u3 = u * u, u * u * u
            x = 0.5 * ((2 * x1) + (-x0 + x2) * u
                       + (2 * x0 - 5 * x1 + 4 * x2 - x3) * u2
                       + (-x0 + 3 * x1 - 3 * x2 + x3) * u3)
            y = 0.5 * ((2 * y1) + (-y0 + y2) * u
                       + (2 * y0 - 5 * y1 + 4 * y2 - y3) * u2
                       + (-y0 + 3 * y1 - 3 * y2 + y3) * u3)
            out.append((x, y))
    out.append(points[-1])
    return out


def _render_fate_sign(data: dict, w: int, h: int, colors: int = 4,
                      battery: Optional[int] = None, mac: str = "") -> Image.Image:
    """A 屏（黑白为主）：星座属相 + 四柱/大运/流年摘要 + 目标流年五维运势曲线。"""
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    s = scale_of(w)
    pad = int(14 * s)
    accent = 3 if colors >= 3 else 0
    if not data.get("ok"):
        _fate_empty(draw, w, h, s, str(data.get("reason") or "排盘失败"))
        return img

    f_big = _load_cjk(max(15, int(19 * s)), bold=True)
    f_title = _load_cjk(max(11, int(12 * s)), bold=True)
    f_val = _load_cjk(max(9, int(11 * s)), bold=True)
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_small = _load_cjk(max(7, int(9 * s)))
    f_tiny = _load_cjk(max(6, int(8 * s)))

    # ── 标题：星座 + 属相 ──
    draw.text((pad, int(5 * s)), f"{data['sign']} · 属{data['zodiac']}", fill=accent, font=f_big)
    tail = mac.replace(":", "")[-4:] if mac else ""
    right = f"{tail} · " if tail else ""
    if battery is not None:
        right += f"{int(battery)}%"
    if right:
        draw.text((w - pad - _text_w(draw, right, f_small), int(11 * s)), right,
                  fill=0, font=f_small)
    draw.text((pad, int(28 * s)),
              f"{data['birth']} · {data['gender']}命 · 日主{data['day_master_text']}",
              fill=0, font=f_meta)
    draw.line([(pad, int(43 * s)), (w - pad, int(43 * s))], fill=0, width=1)

    ft = data.get("fortune") or {}
    scores = ft.get("scores") or {}
    year = ft.get("year") or data.get("focus_year") or ""
    label_x = pad
    val_x = pad + int(27 * s)

    # ── 四柱 + 命宫 ──
    p = data["pillars"]
    gz_text = "  ".join(p[k]["ganzhi"] for k in ("year", "month", "day", "time"))
    y = int(48 * s)
    draw.text((label_x, y + int(2 * s)), "四柱", fill=0, font=f_small)
    draw.text((val_x, y), gz_text, fill=0, font=f_val)
    mg = str(data.get("minggong") or "")
    if mg:
        mg_t = f"命宫 {mg}"
        draw.text((w - pad - _text_w(draw, mg_t, f_small), y + int(2 * s)), mg_t,
                  fill=0, font=f_small)

    # ── 日主 / 日柱一句话 ──
    dm_line = str(ft.get("day_master_line") or "").strip()
    if dm_line:
        draw.text((pad, int(64 * s)),
                  _ellipsis_text(draw, dm_line, f_small, w - pad * 2), fill=0, font=f_small)

    # ── 大运（走哪一运）+ 起运 ──
    cur = data.get("current_dayun") or {}
    y = int(79 * s)
    draw.text((label_x, y + int(2 * s)), "大运", fill=0, font=f_small)
    cur_t = (f"{cur.get('ganzhi', '--')} {cur.get('from', '')}–{cur.get('to', '')} "
             f"{cur.get('shishen', '')}").strip() if cur else "—"
    draw.text((val_x, y), cur_t, fill=0, font=f_val)
    yun = data.get("yun") or {}
    start_t = f"起运 {yun.get('start_text', '')}".strip()
    if yun:
        draw.text((w - pad - _text_w(draw, start_t, f_small), y + int(3 * s)), start_t,
                  fill=0, font=f_small)

    # ── 流年（目标年干支 / 虚岁 / 十神）──
    ln = data.get("liunian") or {}
    y = int(96 * s)
    draw.text((label_x, y + int(2 * s)), "流年", fill=0, font=f_small)
    ln_main = (f"{ln.get('year', year)} {ln.get('ganzhi', '')} · 虚岁{ln.get('age', '')}"
               f" · {ln.get('shishen', '')}坐{ln.get('zhi_shishen', '')}") if ln else f"{year} 流年"
    draw.text((val_x, y), _ellipsis_text(draw, ln_main, f_val, w - pad - val_x),
              fill=0, font=f_val)

    # ── 流年解读（两行）──
    tip_lines = [str(x).strip() for x in (ft.get("liunian_lines") or []) if str(x).strip()]
    y = int(113 * s)
    for line in tip_lines[:2]:
        draw.text((pad, y), _ellipsis_text(draw, line, f_small, w - pad * 2),
                  fill=0, font=f_small)
        y += int(13 * s)

    # ── 运势曲线 ──
    vals = [int(scores.get(k, 66)) for k, _lbl in _FATE_DIM_KEYS] if scores else []
    if vals:
        draw.line([(pad, int(141 * s)), (w - pad, int(141 * s))], fill=0, width=1)
        chart_y = int(145 * s)
        draw.text((pad, chart_y), f"{year} 运势曲线", fill=0, font=f_title)
        total = ft.get("total")
        if total is not None:
            badge_t = f"综合 {total} 分"
            bw = _text_w(draw, badge_t, f_val) + int(14 * s)
            bh = int(17 * s)
            bx1 = w - pad
            bx0 = bx1 - bw
            by = chart_y - int(2 * s)
            draw.rectangle([bx0, by, bx1, by + bh], fill=accent, outline=None)
            draw.text((bx0 + int(7 * s), by + int(2 * s)), badge_t, fill=1, font=f_val)
            level = str(ft.get("level") or "")
            if level:
                lw = _text_w(draw, level, f_small)
                lx = bx0 - int(8 * s) - lw
                if lx > pad + _text_w(draw, f"{year} 运势曲线", f_title) + int(6 * s):
                    draw.text((lx, chart_y + int(2 * s)), level, fill=0, font=f_small)

        plot_top = int(172 * s)
        plot_bottom = int(246 * s)
        axis_x = pad + int(21 * s)
        plot_left = axis_x + int(10 * s)
        plot_right = w - pad - int(4 * s)
        # 纵轴上下留白：max 上方至少再空 10 分，min 下方至少空 10 分，避免点贴边
        vmin = max(30, (min(vals) - 10) // 10 * 10)
        vmax = min(100, ((max(vals) + 10) // 10) * 10)
        if vmax - vmin < 30:
            vmax = min(100, vmin + 30)
            if vmax - vmin < 30:
                vmin = max(20, vmax - 30)
        span = max(1, vmax - vmin)

        def y_of(v: float) -> float:
            return plot_bottom - (v - vmin) / span * (plot_bottom - plot_top)

        def dotted_h(yy: float) -> None:
            x = axis_x + int(3 * s)
            step = max(3, int(6 * s))
            while x < plot_right:
                draw.line([(x, yy), (min(x + max(1, int(3 * s)), plot_right), yy)],
                          fill=0, width=1)
                x += step

        # 网格 + 纵轴刻度
        mid_v = vmin + span // 2
        for v in (vmax, mid_v):
            yy = round(y_of(v))
            dotted_h(yy)
            t = str(int(v))
            draw.text((axis_x - int(4 * s) - _text_w(draw, t, f_tiny), yy - int(4 * s)),
                      t, fill=0, font=f_tiny)
        t = str(int(vmin))
        draw.text((axis_x - int(4 * s) - _text_w(draw, t, f_tiny),
                   plot_bottom - int(5 * s)), t, fill=0, font=f_tiny)
        draw.line([(axis_x, plot_top - int(2 * s)), (axis_x, plot_bottom)], fill=0, width=1)
        draw.line([(axis_x, plot_bottom), (plot_right, plot_bottom)], fill=0, width=1)

        n = len(vals)
        xs = [plot_left + (i + 0.5) * (plot_right - plot_left) / n for i in range(n)]
        pts = [(xs[i], y_of(vals[i])) for i in range(n)]
        curve = [(round(x), round(y)) for x, y in _catmull_rom(pts)]
        draw.line(curve, fill=0, width=max(1, int(round(1.6 * s))))

        r = max(2, int(3 * s))
        for i, (px, py) in enumerate(pts):
            px, py = round(px), round(py)
            draw.ellipse([px - r, py - r, px + r, py + r], fill=accent)
            if r >= 3:
                draw.ellipse([px - 1, py - 1, px + 1, py + 1], fill=1)
            # 分值标在点上方
            vt = str(vals[i])
            vy = py - int(15 * s)
            if vy < int(163 * s):
                vy = py + int(6 * s)
            vw = _text_w(draw, vt, f_val)
            draw.text((px - vw / 2, vy), vt, fill=0, font=f_val)
            # 维度名标在横轴下方
            lbl = _FATE_DIM_KEYS[i][1]
            lw = _text_w(draw, lbl, f_small)
            draw.text((xs[i] - lw / 2, plot_bottom + int(4 * s)), lbl, fill=0, font=f_small)

    draw.text((pad, int(h - 14 * s)),
              "传统民俗文化 · 评分依十神生克规则推算，仅供文化体验",
              fill=0, font=f_tiny)
    return img


# ── 传统文化 · 八字流运 / 紫微流运（B 屏四色）─────────────────────
# A 屏放体（四柱 / 紫微十二宫），B 屏放同体系的运势轨道：八字→大运·流年·流月，
# 紫微→大限·流年·四化。两块屏读的是同一次 fate.compute()，体系不会串。
def _fate_palette(colors: int):
    """返回 (fg, red, yellow, on_dark)。三色没有黄色，黑白屏红也退化为黑。"""
    if colors >= 4:
        return 0, 3, 2, 1
    if colors == 3:
        return 0, 3, None, 1
    return 0, 0, None, 1


def _fate_highlight(colors: int, red: int, yellow: Optional[int], warm: bool = True):
    """高亮块的 (底色, 字色)。四色优先黄底黑字，三色红底白字，黑白反白。"""
    if warm and yellow is not None:
        return yellow, 0
    if colors >= 3:
        return red, 1
    return 0, 1


def _fate_chip(draw, x: float, y: float, text: str, font, fill: int, fg: int,
               outline: Optional[int] = None, pad_x: float = 4,
               box_h: Optional[float] = None):
    """画一枚小标签，返回右边界。"""
    tw = _text_w(draw, text, font)
    bh = box_h if box_h is not None else (font.size + 5)
    x1 = x + tw + pad_x * 2
    if fill is None:
        draw.rectangle([x, y, x1, y + bh], outline=outline if outline is not None else fg, width=1)
    else:
        draw.rectangle([x, y, x1, y + bh], fill=fill,
                       outline=outline, width=1 if outline is not None else 0)
    draw.text((x + pad_x, y + (bh - font.size) / 2 - 1), text, fill=fg, font=font)
    return x1


def _render_fate_bazi_yun(data: dict, w: int, h: int, colors: int = 4,
                          battery: Optional[int] = None, mac: str = "") -> Image.Image:
    """B 屏：八字流运 —— 大运九步 + 该大运十年流年 + 目标年十二流月（参考排盘 App 的流运页）。"""
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    s = scale_of(w)
    fg, red, yellow, on_dark = _fate_palette(colors)
    if not data.get("ok"):
        _fate_empty(draw, w, h, s, str(data.get("reason") or "排盘失败"))
        return img

    pad = int(12 * s)
    f_title = _load_cjk(max(13, int(16 * s)), bold=True)
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_label = _load_cjk(max(8, int(9 * s)), bold=True)
    f_gz = _load_cjk(max(10, int(12 * s)), bold=True)
    f_gz_b = _load_cjk(max(11, int(14 * s)), bold=True)
    f_tiny = _load_cjk(max(6, int(8 * s)))
    f_tiny_b = _load_cjk(max(6, int(8 * s)), bold=True)

    # 标题栏：色条 + 标题 + 右侧目标流年
    bar = yellow if yellow is not None else (red if colors >= 3 else fg)
    draw.rectangle([pad, int(9 * s), pad + int(4 * s), int(29 * s)], fill=bar)
    draw.text((pad + int(10 * s), int(7 * s)), "八字流运", fill=fg, font=f_title)
    ln = data.get("liunian") or {}
    if ln:
        right = f"{ln.get('year', '')} {ln.get('ganzhi', '')} · 虚岁{ln.get('age', '')}"
    else:
        right = f"{data.get('focus_year', '')} 流年"
    draw.text((w - pad - _text_w(draw, right, f_meta), int(11 * s)), right,
              fill=fg, font=f_meta)
    draw.line([(pad, int(36 * s)), (w - pad, int(36 * s))], fill=fg, width=1)

    def center_text(text: str, cx: float, y: float, font, fill: int = 0):
        draw.text((cx - _text_w(draw, text, font) / 2, y), text, fill=fill, font=font)

    def section_chip(y: float, text: str, warm: bool):
        if warm and yellow is not None:
            fill, fgc = yellow, 0
        elif colors >= 3:
            fill, fgc = red, 1
        else:
            fill, fgc = fg, 1
        _fate_chip(draw, pad, y, text, f_label, fill, fgc,
                   pad_x=int(4 * s), box_h=int(15 * s))

    # ── 大运：九步横排，当前大运黄底 ──
    section_chip(int(42 * s), "大运", True)
    cur_dy = data.get("current_dayun") or {}
    dayun = data.get("dayun") or []
    gap = max(1, int(2 * s))
    n = max(1, len(dayun))
    bw = (w - pad * 2 - gap * (n - 1)) / n
    by, bh = int(60 * s), int(38 * s)
    hi_fill, hi_fg = _fate_highlight(colors, red, yellow)
    for i, item in enumerate(dayun):
        x0 = pad + i * (bw + gap)
        x1 = x0 + bw
        active = cur_dy and item.get("index") == cur_dy.get("index")
        if active:
            draw.rectangle([x0, by, x1, by + bh], fill=hi_fill)
            tc = hi_fg
        else:
            draw.rectangle([x0, by, x1, by + bh], outline=fg, width=1)
            tc = fg
        cx = (x0 + x1) / 2
        center_text(item.get("ganzhi", ""), cx, by + int(4 * s),
                    f_gz_b if active else f_gz, tc)
        center_text(str(item.get("from", "")), cx, by + int(24 * s), f_tiny, tc)

    # ── 流年：当前大运十年，目标年红底 ──
    section_chip(int(106 * s), "流年", False)
    years = data.get("liunian_list") or []
    if not years and ln:
        years = [ln]
    gap_y = max(1, int(2 * s))
    ny = max(1, len(years))
    yw = (w - pad * 2 - gap_y * (ny - 1)) / ny
    yy, yh = int(124 * s), int(42 * s)
    sel_fill, sel_fg = _fate_highlight(colors, red, yellow, warm=False)
    for i, row in enumerate(years):
        x0 = pad + i * (yw + gap_y)
        x1 = x0 + yw
        sel = bool(row.get("year") == (ln.get("year") if ln else None))
        if sel:
            draw.rectangle([x0, yy, x1, yy + yh], fill=sel_fill)
            tc = sel_fg
        else:
            draw.rectangle([x0, yy, x1, yy + yh], outline=fg, width=1)
            tc = fg
        cx = (x0 + x1) / 2
        center_text(str(row.get("year", "")), cx, yy + int(2 * s), f_tiny, tc)
        center_text(row.get("ganzhi", ""), cx, yy + int(13 * s),
                    f_gz_b if sel else f_gz, tc)
        center_text(f"{row.get('age', '')}岁", cx, yy + int(30 * s), f_tiny, tc)

    # ── 流月：立春起十二个月，当前月黄底 ──
    section_chip(int(174 * s), "流月", True)
    months = data.get("liuyue") or []
    nm = max(1, len(months))
    mw = (w - pad * 2 - gap * (nm - 1)) / nm
    my, mh = int(192 * s), int(54 * s)
    for i, row in enumerate(months):
        x0 = pad + i * (mw + gap)
        x1 = x0 + mw
        cur = bool(row.get("current"))
        if cur:
            draw.rectangle([x0, my, x1, my + mh], fill=hi_fill)
            tc = hi_fg
        else:
            draw.rectangle([x0, my, x1, my + mh], outline=fg, width=1)
            tc = fg
        cx = (x0 + x1) / 2
        center_text(row.get("ganzhi", ""), cx, my + int(4 * s),
                    f_gz_b if cur else f_gz, tc)
        center_text(row.get("jie", ""), cx, my + int(25 * s), f_tiny, tc)
        center_text(row.get("start_label", ""), cx, my + int(37 * s), f_tiny, tc)

    # 页脚
    draw.line([(pad, int(260 * s)), (w - pad, int(260 * s))], fill=fg, width=1)
    yun = (data.get("yun") or {}).get("start_solar", "")
    left = f"起运 {yun} · 立春换年" if yun else "立春换年"
    draw.text((pad, int(266 * s)), left, fill=fg, font=f_tiny)
    note = "传统民俗文化 · 仅供文化体验"
    draw.text((w - pad - _text_w(draw, note, f_tiny), int(266 * s)), note,
              fill=fg, font=f_tiny)
    return img


def _render_fate_ziwei_yun(data: dict, w: int, h: int, colors: int = 4,
                           battery: Optional[int] = None, mac: str = "") -> Image.Image:
    """B 屏：紫微流运 —— 十二大限 + 十年流年 + 当前大限/流年四化。"""
    img = _new_canvas(w, h, colors)
    draw = ImageDraw.Draw(img)
    s = scale_of(w)
    fg, red, yellow, on_dark = _fate_palette(colors)
    zw = data.get("ziwei") or {}
    if not data.get("ok") or not zw or not zw.get("decadals"):
        return _render_fate_sign(data, w, h, colors)

    pad = int(12 * s)
    f_title = _load_cjk(max(13, int(16 * s)), bold=True)
    f_meta = _load_cjk(max(8, int(10 * s)))
    f_label = _load_cjk(max(8, int(9 * s)), bold=True)
    f_gz = _load_cjk(max(10, int(12 * s)), bold=True)
    f_gz_b = _load_cjk(max(11, int(14 * s)), bold=True)
    f_tiny = _load_cjk(max(6, int(8 * s)))
    f_chip = _load_cjk(max(7, int(9 * s)), bold=True)

    def center_text(text: str, cx: float, y: float, font, fill: int = 0):
        draw.text((cx - _text_w(draw, text, font) / 2, y), text, fill=fill, font=font)

    bar = yellow if yellow is not None else (red if colors >= 3 else fg)
    draw.rectangle([pad, int(9 * s), pad + int(4 * s), int(29 * s)], fill=bar)
    draw.text((pad + int(10 * s), int(7 * s)), "紫微流运", fill=fg, font=f_title)
    fy = zw.get("focus_yearly") or {}
    right = " · ".join(x for x in [
        str(zw.get("five_elements") or ""),
        f"{fy.get('year', '')} {fy.get('ganzhi', '')}" if fy else "",
        f"虚岁{fy.get('age', '')}" if fy else "",
    ] if x)
    draw.text((w - pad - _text_w(draw, right, f_meta), int(11 * s)), right,
              fill=fg, font=f_meta)
    draw.line([(pad, int(36 * s)), (w - pad, int(36 * s))], fill=fg, width=1)

    hi_fill, hi_fg = _fate_highlight(colors, red, yellow)
    sel_fill, sel_fg = _fate_highlight(colors, red, yellow, warm=False)

    def section_chip(y: float, text: str, warm: bool):
        if warm and yellow is not None:
            fill, fgc = yellow, 0
        elif colors >= 3:
            fill, fgc = red, 1
        else:
            fill, fgc = fg, 1
        _fate_chip(draw, pad, y, text, f_label, fill, fgc,
                   pad_x=int(4 * s), box_h=int(15 * s))

    # ── 大限：十步横排（取百岁内），当前大限黄底 ──
    section_chip(int(42 * s), "大限", True)
    decadals = [d for d in (zw.get("decadals") or []) if int(d.get("age_from", 0)) <= 100]
    gap = max(1, int(2 * s))
    nd = max(1, len(decadals))
    dw = (w - pad * 2 - gap * (nd - 1)) / nd
    dy, dh = int(60 * s), int(42 * s)
    for i, d in enumerate(decadals):
        x0 = pad + i * (dw + gap)
        x1 = x0 + dw
        active = bool(d.get("is_current"))
        if active:
            draw.rectangle([x0, dy, x1, dy + dh], fill=hi_fill)
            tc = hi_fg
        else:
            draw.rectangle([x0, dy, x1, dy + dh], outline=fg, width=1)
            tc = fg
        cx = (x0 + x1) / 2
        center_text(f"{d.get('age_from', '')}-{d.get('age_to', '')}", cx,
                    dy + int(2 * s), f_tiny, tc)
        center_text(d.get("ganzhi", ""), cx, dy + int(14 * s),
                    f_gz_b if active else f_gz, tc)
        center_text(d.get("palace", ""), cx, dy + int(31 * s), f_tiny, tc)

    # ── 流年：十年横排，目标年红底 ──
    section_chip(int(106 * s), "流年", False)
    years = zw.get("yearly_list") or []
    ny = max(1, len(years))
    yw = (w - pad * 2 - gap * (ny - 1)) / ny
    yy, yh = int(124 * s), int(42 * s)
    for i, row in enumerate(years):
        x0 = pad + i * (yw + gap)
        x1 = x0 + yw
        sel = bool(row.get("is_focus"))
        if sel:
            draw.rectangle([x0, yy, x1, yy + yh], fill=sel_fill)
            tc = sel_fg
        else:
            draw.rectangle([x0, yy, x1, yy + yh], outline=fg, width=1)
            tc = fg
        cx = (x0 + x1) / 2
        center_text(str(row.get("year", "")), cx, yy + int(2 * s), f_tiny, tc)
        center_text(row.get("ganzhi", ""), cx, yy + int(14 * s),
                    f_gz_b if sel else f_gz, tc)
        center_text(row.get("soul_palace", ""), cx, yy + int(31 * s), f_tiny, tc)

    # ── 摘要区：当前大限 / 流年命宫 / 流年四化 / 大限四化 ──
    box_y0, box_y1 = int(174 * s), int(252 * s)
    draw.rectangle([pad, box_y0, w - pad, box_y1], outline=fg, width=1)
    ip = int(8 * s)
    chip_h = int(15 * s)

    def mini_chip(x: float, y: float, fill: Optional[int], fg_c: int, text: str,
                  outline: Optional[int] = None) -> float:
        return _fate_chip(draw, x, y, text, f_chip, fill,
                          fg_c, outline=outline, pad_x=int(3 * s), box_h=chip_h)

    # 第一行：大限（黄） + 流年（红）
    y = box_y0 + int(6 * s)
    cur_d = zw.get("current_decadal") or {}
    x = pad + ip
    fill, fgc = (yellow, 0) if yellow is not None else ((red, 1) if colors >= 3 else (fg, 1))
    x = mini_chip(x, y, fill, fgc, "大限") + int(4 * s)
    d_txt = (f"{cur_d.get('ganzhi', '--')} {cur_d.get('palace', '')} "
             f"{cur_d.get('age_from', '')}-{cur_d.get('age_to', '')}岁") if cur_d else "暂无大限"
    draw.text((x, y + int(2 * s)), d_txt, fill=fg, font=f_meta)
    rx = w - pad - ip - int(150 * s)
    sel_f, sel_c = (red, 1) if colors >= 3 else (0, 1)
    x2 = mini_chip(rx, y, sel_f, sel_c, "流年") + int(4 * s)
    y_txt = f"{fy.get('ganzhi', '--')} {fy.get('soul_palace', '')}" if fy else "--"
    draw.text((x2, y + int(2 * s)), y_txt, fill=fg, font=f_meta)

    # 四化行：禄权黄、科黑框、忌红
    def mut_chips(y: float, label: str, names: list):
        nonlocal x
        x = pad + ip
        draw.text((x, y + int(3 * s)), label, fill=fg, font=f_tiny)
        x += _text_w(draw, label, f_tiny) + int(6 * s)
        tags = ["禄", "权", "科", "忌"]
        for i, star in enumerate((names or [])[:4]):
            tag = tags[i]
            text = f"{tag} {star}"
            if i == 3:
                if colors >= 3:
                    x = mini_chip(x, y, red, 1, text) + int(4 * s)
                else:
                    x = mini_chip(x, y, 0, 1, text) + int(4 * s)
            elif i in (0, 1) and yellow is not None:
                x = mini_chip(x, y, yellow, 0, text) + int(4 * s)
            elif i in (0, 1) and colors >= 3:
                x = mini_chip(x, y, red, 1, text) + int(4 * s)
            else:
                x = mini_chip(x, y, None, fg, text, outline=fg) + int(4 * s)

    mut_chips(box_y0 + int(27 * s), "流年四化", (fy.get("mutagens") or []))
    mut_chips(box_y0 + int(49 * s), "大限四化", (zw.get("decadal_mutagens") or []))

    note = "传统民俗文化 · 仅供文化体验"
    draw.text((w - pad - _text_w(draw, note, f_tiny), int(260 * s)), note,
              fill=fg, font=f_tiny)
    return img


def _fate_b_resolve(a_mode: str, b_mode: str) -> str:
    """按 A 屏所选体系归一化 B 屏版式。

    现默认配对：A「星座摘要 + 流年运势曲线」(fate-sign) → B「四柱八字命盘」(fate-bazi)。
    紫微体系仍是 A 紫微十二宫 → B 紫微流运 / 十二宫；A 选四柱八字时 B 仍可放
    八字流运或星座摘要。旧配对 A=四柱八字 + B=星座摘要 会在渲染入口先对调。
    """
    a = str(a_mode or "fate-sign")
    b = str(b_mode or "")
    if a in ("fate-ziwei", "ziwei"):
        if b == "fate-sign":
            return "fate-sign"
        if b == "ziwei":
            return "ziwei"
        return "fate-ziwei-yun"
    if a == "fate-sign":
        if b in ("fate-bazi-yun", "bazi-yun"):
            return "fate-bazi-yun"
        return "fate-bazi"
    if b == "fate-sign":
        return "fate-sign"
    if b in ("fate-bazi", "bazi"):
        return "fate-bazi"
    return "fate-bazi-yun"


def _render_fate_b_screen(data: dict, a_mode: str, b_mode: str, w: int, h: int,
                          colors: int = 4, battery: Optional[int] = None,
                          mac: str = "") -> Image.Image:
    resolved = _fate_b_resolve(a_mode, b_mode)
    if resolved == "fate-bazi":
        return _render_fate_bazi(data, w, h, colors, battery=battery, mac=mac)
    if resolved == "fate-sign":
        return _render_fate_sign(data, w, h, colors, battery=battery, mac=mac)
    if resolved == "ziwei":
        return _render_fate_ziwei(data, w, h, colors)
    if resolved == "fate-ziwei-yun":
        return _render_fate_ziwei_yun(data, w, h, colors, battery=battery, mac=mac)
    return _render_fate_bazi_yun(data, w, h, colors, battery=battery, mac=mac)


def _render_dual_screen_inner(mac: str, screen: str, w: int, h: int, colors: int,
                              dual_config: Optional[dict],
                              battery: Optional[int] = None) -> Image.Image:
    """统一入口：screen='A' 渲染便签/作业/阅读/相册/场景，screen='B' 渲染课程表/相册/场景。"""
    try:
        if screen == "A":
            cfg_root = dual_config or {}
            scene_key = str(cfg_root.get("sceneKey") or DEFAULT_SCENE_KEY)
            scene_cfg = (cfg_root.get("config") or {}).get(scene_key) or {}
            a_cfg = scene_cfg.get("a") or {}
            # 系统场景 A 屏默认「时钟」：大号 HH:MM + 日期星期 + 供电，设备每分钟
            # 整点拉图、分钟变化走差分快刷（见 render_api 的 X-Refresh-Minutes=1）。
            # 仍可在后台把 a.mode 改成 welcome / xiaowu-today 等换回引导页或今日首页。
            # B 屏默认仍是 weather（见下方 b_mode），天气不动。
            mode = str(a_cfg.get("mode") or ("clock" if scene_key == "system"
                                             else "fate-sign" if scene_key == "fate"
                                             else "notes"))
            # 番茄钟是跨场景的内置接入：任何场景（包括传统文化）只要 A 屏选了
            # mode=pomodoro 都直接出番茄钟版式，不能被 fate 等场景分支抢走。
            if mode == "pomodoro":
                return _render_pomodoro(mac, a_cfg, w, h, colors, screen="A")
            # 系统默认时钟：不依赖任何内容数据，只读服务端当前时间/电量。
            if mode == "clock":
                return _render_clock(w, h, colors, battery=battery, mac=mac)
            # 传统文化 · 命理：A 屏默认「星座摘要 + 流年运势曲线」，B 屏放四柱命盘；
            # 也保留 A 切紫微十二宫 / 四柱八字旧版式的入口。
            if scene_key == "fate" or mode in ("fate-bazi", "bazi", "fate-ziwei",
                                               "ziwei", "fate-sign", "fate-year"):
                fate_data = _fate_data(cfg_root, mac)
                # 12-15 内容对调：旧配对 A=四柱八字 + B=星座摘要 → 渲染为 A=摘要、B=命盘
                b_saved = str((scene_cfg.get("b") or {}).get("mode") or "")
                if scene_key == "fate" and mode in ("fate-bazi", "bazi") and b_saved == "fate-sign":
                    mode = "fate-sign"
                if mode in ("fate-ziwei", "ziwei"):
                    return _render_fate_ziwei(fate_data, w, h, colors)
                if mode in ("fate-sign",):
                    return _render_fate_sign(fate_data, w, h, colors,
                                             battery=battery, mac=mac)
                return _render_fate_bazi(fate_data, w, h, colors,
                                         battery=battery, mac=mac)
            # 系统场景 A 屏：欢迎页（品牌 + 唤醒方式 + 配置入口），不依赖任何内容数据。
            if mode == "welcome":
                return _render_welcome(w, h, colors, battery=battery, mac=mac)
            if mode in ("xiaowu-today", "today"):
                return _render_xiaowu_today(cfg_root, a_cfg, w, h, colors,
                                            battery=battery, mac=mac)
            if mode == "published-app":
                return _render_published_app(a_cfg, w, h, colors, screen="A")
            if mode == "pomodoro":
                return _render_pomodoro(mac, a_cfg, w, h, colors, screen="A")
            photos = _album_photos(dual_config)
            if scene_key == "family" and mode.startswith("family"):
                content = cfg_root.get("content") or {}
                modules = a_cfg.get("modules") or []
                express = [x for x in content.get("express", []) if isinstance(x, dict) and x.get("status") not in ("signed", "exception")]
                bills = [x for x in content.get("bills", []) if isinstance(x, dict) and not x.get("paid")]
                schedule = [x for x in content.get("familySchedule", []) if isinstance(x, dict)]
                schedule.sort(key=lambda x: (str(x.get("date") or "9999"), str(x.get("time") or "")))
                if mode == "family-express-bills":
                    return render_family_express_bills(express, bills, w, h, colors)
                if mode == "family-weather":
                    # 无天气数据源时降级为文字看板，保证出图
                    weather = cfg_root.get("_runtime_weather") or {}
                    rows = [f"{weather.get('city') or '本地'} · {weather.get('weather_str', '--')}",
                            str(weather.get("description") or "当前天气")]
                    return render_scene_modules("家庭天气" if mode == "family-weather" else "家庭提醒",
                                                rows, w, h, colors, str(weather.get("advice") or "实时天气"))
                if mode == "family-todos":
                    rows = [str(x.get('text') or '').strip() for x in content.get('homework', []) if isinstance(x, dict) and not x.get('done')]
                    rows += [str(x.get('text') or '').strip() for x in content.get('notes', []) if isinstance(x, dict) and str(x.get('text') or '').strip()]
                    rows = rows[:6] or ["暂无家庭待办"]
                    footer = f"待办 {len(rows)} 项"
                elif mode == "family-shopping":
                    rows = [str(x.get('text') or '') for x in content.get('familyShopping', []) if isinstance(x, dict) and not x.get('done')][:6]
                    rows = rows or ["采购清单为空"]
                    footer = ""
                elif mode == "family-anniversary":
                    events = [x for x in content.get('familyAnniversaries', []) if isinstance(x, dict)]
                    events.sort(key=lambda x: str(x.get('date') or '9999'))
                    rows = [f"{x.get('date', '')} {x.get('title', '')}" for x in events[:6]] or ["暂无纪念日"]
                    footer = f"共 {len(events)} 个纪念日"
                else:
                    if mode == "family":
                        # 与内容后台「双屏配置」页预览同版式：三栏家庭今日总览
                        # （左栏近期安排 / 右上今日待办 / 右下最新留言）。
                        return render_family_today(content, a_cfg, w, h, colors,
                                                   battery=battery)
                    rows = list(modules)
                    footer = "家庭共享提醒"
                return render_scene_modules(a_cfg.get("title") or "家庭提醒", rows, w, h, colors, footer)
            # 理财场景：A 屏自选行情 / 市场摘要（实时拉取东财公开接口，失败回落通用看板）
            if scene_key == "finance" and mode in ("finance-watch", "finance-summary", "finance-market"):
                try:
                    from . import finance as _finance
                    return _finance.render_a_screen(a_cfg, cfg_root, w, h, mac=mac,
                                                    colors=colors)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[FINANCE] A screen fallback: %s", exc)
            # 微信读书：A 屏阅读数据卡片（本周统计+在读进度+热门划线；失败自动降级）
            if mode == "weread":
                try:
                    from . import weread as _weread
                    return _weread.render_a_screen(a_cfg, cfg_root, w, h, mac=mac)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[WEREAD] A screen fallback: %s", exc)
            if scene_key in ("family", "health", "finance", "office", "custom") and mode not in ("notes", "homework", "reading", "album"):
                modules = a_cfg.get("modules") or []
                footer = ""
                if scene_key == "family":
                    content = cfg_root.get("content") or {}
                    express = [x for x in content.get("express", []) if isinstance(x, dict) and x.get("status") not in ("signed", "exception")]
                    bills = [x for x in content.get("bills", []) if isinstance(x, dict) and not x.get("paid")]
                    footer = f"未签收快递 {len(express)} · 待缴费 {len(bills)}"
                elif scene_key == "finance":
                    footer = "行情数据源未配置"
                elif scene_key == "health":
                    footer = "请按个人情况安排健康计划"
                return render_scene_modules(a_cfg.get("title") or "家庭提醒", modules, w, h, colors, footer)
            if mode != "album" and not _a_mode_has_data(mode, dual_config) and photos:
                return render_album(mac, w, h, colors, dual_config)
            if mode == "homework":
                return render_homework(mac, w, h, dual_config, battery=battery, colors=colors)
            if mode == "reading":
                return render_reading(mac, w, h, dual_config, battery=battery, colors=colors)
            if mode == "album":
                return render_album(mac, w, h, colors, dual_config)
            return render_notes(mac, w, h, dual_config, battery=battery, colors=colors)
        # B 屏
        cfg_root = dual_config or {}
        scene_key = str(cfg_root.get("sceneKey") or DEFAULT_SCENE_KEY)
        scene_cfg = (cfg_root.get("config") or {}).get(scene_key) or {}
        b_cfg = scene_cfg.get("b") or {}
        # 未配置设备的出厂默认：系统场景 B 屏展示天气（A 屏是欢迎页引导去后台配置）。
        b_mode = str(b_cfg.get("mode") or ("weather" if scene_key in ("system", "study") else "family" if scene_key == "family" else "health-plan" if scene_key == "health" else "finance-trend" if scene_key == "finance" else "fate-bazi" if scene_key == "fate" else "office"))
        # 番茄钟跨场景接入：先于 fate / 家庭等场景分支判断。
        if b_mode == "pomodoro":
            return _render_pomodoro(mac, b_cfg, w, h, colors, screen="B")
        # 传统文化 · 命理：B 屏与 A 屏同一体系、内容对调 —— A 摘要+曲线 → B 四柱命盘，
        # A 紫微斗数 → B 大限/流年/四化，A 四柱 → B 八字流运（旧版式）。
        if scene_key == "fate":
            fate_data = _fate_data(cfg_root, mac)
            a_mode = str((scene_cfg.get("a") or {}).get("mode") or "fate-sign")
            b_saved = str(b_cfg.get("mode") or "")
            if b_saved:
                b_eff = b_saved
            else:
                b_eff = "fate-bazi" if a_mode in ("fate-sign",) else "fate-bazi-yun"
            # 旧配对 A=四柱八字 + B=星座摘要 → 对调成 A=摘要、B=命盘
            if a_mode in ("fate-bazi", "bazi") and b_eff == "fate-sign":
                a_mode, b_eff = "fate-sign", "fate-bazi"
            return _render_fate_b_screen(fate_data, a_mode, b_eff, w, h, colors,
                                         battery=battery, mac=mac)
        if b_mode == "published-app":
            return _render_published_app(b_cfg, w, h, colors, screen="B")
        if b_mode == "pomodoro":
            return _render_pomodoro(mac, b_cfg, w, h, colors, screen="B")
        if b_mode == "album-tf":
            # TF 卡相册由固件本地读卡刷屏（图片在设备上，后端拿不到）。
            # 这里只做兜底：新固件会抢先渲染，旧固件/预览时给一张后台上传的相册图，
            # 避免后台切到该模式看到空白。
            return render_album(mac, w, h, colors, dual_config)
        if b_mode == "album":
            return render_album(mac, w, h, colors, dual_config)
        if scene_key == "family" and b_mode in ("calendar", "family"):
            # 与内容后台「双屏配置」页预览同版式：本周 7 天列 + 每天事件块。
            # 旧实现把 b_cfg.modules（"月/周视图""成员标记"…）当正文画出来，
            # 与后台预览的周历完全对不上。
            return render_family_week(cfg_root.get("content") or {}, w, h, colors)
        # 理财场景：B 屏行情趋势 → 首只自选的日 K 蜡烛图（失败回落通用看板）
        if scene_key == "finance" and b_mode in ("finance-trend", "finance-kline", "finance-sectors"):
            try:
                from . import finance as _finance
                return _finance.render_b_screen(b_cfg, cfg_root, w, h, colors, mac=mac)
            except Exception as exc:  # noqa: BLE001
                logger.warning("[FINANCE] B screen fallback: %s", exc)
        # 天气场景：B 屏默认（未配置设备）展示天气，城市默认成都，可在 b_cfg.city 覆盖
        if b_mode == "weather":
            try:
                from . import console_api as _console
                city = str(b_cfg.get("city") or "成都")
                weather = _console._weather_payload(city)
                return render_weather(weather, w, h, colors)
            except Exception as exc:  # noqa: BLE001
                logger.warning("[WEATHER] B screen fallback: %s", exc)
        if scene_key != "study" or b_mode != "course":
            footer = ""
            if scene_key == "finance":
                footer = "行情数据源未配置"
            elif scene_key == "health":
                footer = "计划仅供日常提醒"
            modules = b_cfg.get("modules") or []
            return render_scene_modules(b_cfg.get("title") or "场景看板", modules, w, h, colors, footer)
        rows, _ = _collect_today_courses(dual_config, datetime.now())
        if not rows and _album_photos(dual_config):
            return render_album(mac, w, h, colors, dual_config)
        return render_course(mac, w, h, colors, dual_config)
    except Exception as exc:  # noqa: BLE001
        logger.error("[DUAL-RENDER] screen=%s failed: %s", screen, exc, exc_info=True)
        scale = w / 400.0
        img = _palette_p_image(w, h, colors) if colors >= 3 else Image.new("1", (w, h), 1)
        draw = ImageDraw.Draw(img)
        draw.text((int(14 * scale), int(70 * scale)),
                  "课程表/便签渲染失败", fill=0, font=_load_cjk(max(13, int(16 * scale))))
        return img


def _wrap_text(draw: ImageDraw.ImageDraw, text: str, font, max_w: int) -> list[str]:
    """按像素宽度换行，支持显式换行符。"""
    lines: list[str] = []
    for paragraph in str(text).split("\n"):
        cur = ""
        for ch in paragraph:
            test = cur + ch
            if _text_w(draw, test, font) > max_w and cur:
                lines.append(cur)
                cur = ch
            else:
                cur = test
        lines.append(cur)
    return lines


# ── 轨2：数据接口卡片（ISV 端点实时取数，后端渲染成 e-ink 卡片）──────────
_DATA_CACHE: dict[tuple[str, str], tuple[float, dict]] = {}
_DATA_TTL = 60.0


def _fetch_live_data(app_id: str, endpoint: str, token: str, screen: str) -> Optional[dict]:
    """带 60s 内存缓存的实时取数；成功时顺手回写样本，失败返回 None。"""
    key = (app_id, "B" if str(screen).upper() == "B" else "A")
    now = time.time()
    cached = _DATA_CACHE.get(key)
    if cached and now - cached[0] < _DATA_TTL:
        return cached[1]
    try:
        payload = data_api.fetch_card(endpoint, token, screen)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[DATA-API] %s 取数失败：%s", app_id, exc)
        return None
    normalized = data_api.normalize_card(payload)
    _DATA_CACHE[key] = (now, normalized)
    try:
        store.update_data_source_sample(app_id, normalized)
    except Exception:  # noqa: BLE001
        pass
    return normalized


def _resolve_data_payload(app_id: str, ds: dict, screen: str) -> Optional[dict]:
    """实时优先、样本兜底；两者皆无则返回 None（上层回落海报卡）。"""
    endpoint = str(ds.get("endpoint") or "").strip()
    if endpoint:
        live = _fetch_live_data(app_id, endpoint, str(ds.get("token") or ""), screen)
        if live:
            return live
    sample = ds.get("sample")
    if isinstance(sample, dict) and (sample.get("title") or sample.get("items")):
        return data_api.normalize_card(sample)
    return None


def _render_data_card(payload: dict, w: int, h: int, colors: int) -> Image.Image:
    """按数据接口契约渲染一张 e-ink 卡片：标题/副标题/键值项/进度条/页脚/二维码。"""
    scale = w / 400.0
    is_color = colors >= 3
    if is_color:
        img = _palette_p_image(w, h, colors)
        fg, red, yellow = 0, 3, 2
    else:
        img = Image.new("1", (w, h), 1)
        fg = red = yellow = 0
    draw = ImageDraw.Draw(img)
    margin = int(16 * scale)

    title = payload.get("title") or "数据卡片"
    subtitle = payload.get("subtitle") or ""
    items = payload.get("items") or []
    footer = payload.get("footer") or ""
    qr = payload.get("qr") or ""

    font_title = _load_cjk(max(18, int(22 * scale)), bold=True)
    font_sub = _load_cjk(max(11, int(13 * scale)))
    font_label = _load_cjk(max(12, int(15 * scale)))
    font_value = _load_cjk(max(12, int(15 * scale)), bold=True)
    font_footer = _load_cjk(max(10, int(12 * scale)))

    y = int(12 * scale)
    draw.text((margin, y), _ellipsis_text(draw, title, font_title, w - 2 * margin - int(64 * scale)),
              fill=fg, font=font_title)
    hy = y + int(font_title.size * 1.28)
    if subtitle:
        draw.text((margin, hy), _ellipsis_text(draw, subtitle, font_sub, w - 2 * margin), fill=fg, font=font_sub)
        hy += int(font_sub.size * 1.4)
    draw.line([(margin, hy), (w - margin, hy)], fill=fg, width=max(1, int(1.5 * scale)))
    body_top = hy + int(10 * scale)

    footer_h = int(20 * scale) if footer else 0
    qr_size = int(60 * scale) if qr else 0
    body_bottom = h - margin - footer_h - (qr_size + int(6 * scale) if qr_size else 0)
    count = max(1, len(items))
    row_h = max(int(24 * scale), (body_bottom - body_top) // count)

    for i, item in enumerate(items):
        ry = body_top + i * row_h
        label = str(item.get("label") or "")
        value = str(item.get("value") or "")
        emphasis = str(item.get("emphasis") or "none")
        vcolor = fg
        if emphasis == "red" and is_color:
            vcolor = red
        elif emphasis == "yellow" and colors >= 4:
            vcolor = yellow
        draw.text((margin, ry), _ellipsis_text(draw, label, font_label, int(w * 0.5)), fill=fg, font=font_label)
        vw = _text_w(draw, value, font_value)
        draw.text((w - margin - vw, ry), value, fill=vcolor, font=font_value)
        prog = item.get("progress")
        if prog is not None:
            bar_y = ry + int(font_label.size * 1.5)
            bh = max(3, int(5 * scale))
            draw.rectangle([margin, bar_y, w - margin, bar_y + bh], outline=fg, width=1)
            fill_w = int((w - 2 * margin) * max(0, min(100, int(prog))) / 100)
            if fill_w > 0:
                draw.rectangle([margin, bar_y, margin + fill_w, bar_y + bh], fill=vcolor)
        elif i < len(items) - 1:
            sy = ry + row_h - int(4 * scale)
            draw.line([(margin, sy), (w - margin, sy)], fill=fg, width=1)

    if footer:
        draw.text((margin, h - margin - int(font_footer.size * 1.15)),
                  _ellipsis_text(draw, footer, font_footer,
                                 w - 2 * margin - (qr_size + int(8 * scale) if qr_size else 0)),
                  fill=fg, font=font_footer)
    if qr and str(qr).lower().startswith(("http://", "https://")):
        try:
            import qrcode  # 可选依赖：未安装时跳过
            ql = qrcode.QRCode(box_size=2, border=1, error_correction=qrcode.constants.ERROR_CORRECT_M)
            ql.add_data(qr)
            ql.make(fit=True)
            qimg = ql.make_image(fill_color="black", back_color="white").convert("L")
            qimg = qimg.resize((qr_size, qr_size)).point(lambda p: 255 if p > 128 else 0)
            # 彩色屏是 P 模式、调色板 index 0 才是黑，直接 paste 灰度图会被
            # 按索引映射成白色（表现为「给了 qr 却没二维码」）。改成「用灰度图当
            # 蒙版贴一个黑块」，1 位图与 P 模式都能正确落墨。
            box = (w - margin - qr_size, h - margin - qr_size,
                   w - margin, h - margin)
            img.paste(0, box, qimg)
        except Exception:  # noqa: BLE001
            pass
    return img


def _render_pomodoro(mac: str, cfg: dict, w: int, h: int, colors: int, screen: str = "A") -> Image.Image:
    """番茄钟双屏出图。

    A 屏（黑白）：阶段 + 超大字号剩余分钟 + 轮次 + 起止时刻。信息量刻意压到最小，
    因为这张图每分钟才需要变一次数字。
    B 屏（四色）：今日番茄数 / 累计专注时长 / 当前轮次进度条 + 下一步提示。

    会话状态从 `pomodoro_sessions` 读，剩余时间用 `pomodoro.view()` 现算——
    设备离线半小时再上线，画出来的仍是此刻正确的剩余时间。
    """
    from . import pomodoro as _pm

    scale = w / 400.0
    is_color = colors >= 3
    if is_color:
        img = _palette_p_image(w, h, colors)
        fg, accent, yellow = 0, 3, 2
    else:
        img = Image.new("1", (w, h), 1)
        fg = accent = yellow = 0
    draw = ImageDraw.Draw(img)
    margin = int(16 * scale)

    session = None
    # 配置表单的「实时预览」只按当前表单预设画「空闲待开始」画面：
    # 不能被设备里残留的旧会话（例如上次 25/5 跑到 over 的「专注结束 00:00」）顶掉，
    # 否则后台改了 45 分钟预览还是旧值。
    preview_only = bool(cfg.get("preview"))
    if not preview_only:
        try:
            session = store.get_pomodoro_session(mac)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[POMODORO] 读取会话失败 %s: %s", mac, exc)
    if preview_only or session is None:
        # 没跑过任何会话（或配置预览）时，用后台配置的预设兜底展示
        preset = _pm.preset_from_config(cfg)
        view = _pm.view(_pm.stop(mac, preset))
    else:
        view = _pm.view(session)

    if screen.upper() == "B":
        stats = {"focus_count": 0, "focus_seconds": 0}
        try:
            stats = store.get_pomodoro_daily(mac, datetime.now().strftime("%Y-%m-%d"))
        except Exception as exc:  # noqa: BLE001
            logger.warning("[POMODORO] 读取统计失败 %s: %s", mac, exc)
        # 四色屏（黑白红黄）才有黄色：阶段标签黄底、进度条黄轨道。
        yellow_idx = 2 if colors >= 4 else None
        return _draw_pomodoro_b(draw, img, _pm.screen_b(view, stats), w, h, scale, fg, accent,
                                yellow=yellow_idx)
    return _draw_pomodoro_a(draw, img, _pm.screen_a(view), w, h, scale, fg, accent)


def _draw_pomodoro_a(draw, img, data: dict, w: int, h: int, scale: float,
                     fg: int, accent: int) -> Image.Image:
    """A 屏三条横带：页眉 / 巨型时钟 / 页脚。用 anchor 排版，杜绝压线。"""
    margin = int(16 * scale)
    font_kicker = _load_cjk(max(12, int(15 * scale)))
    font_name = _load_cjk(max(12, int(15 * scale)), bold=True)
    font_meta = _load_cjk(max(10, int(13 * scale)))
    font_hint = _load_cjk(max(11, int(15 * scale)), bold=True)

    # 页眉：左侧色条 + 阶段，右侧预设名
    bar_top, bar_bottom = int(17 * scale), int(41 * scale)
    draw.rectangle([margin, bar_top, margin + max(2, int(5 * scale)), bar_bottom], fill=accent)
    draw.text((margin + int(12 * scale), (bar_top + bar_bottom) // 2), data["kicker"],
              fill=fg, font=font_kicker, anchor="lm")
    name = _ellipsis_text(draw, data["title"], font_name, int(w * 0.38))
    draw.text((w - margin, (bar_top + bar_bottom) // 2), name, fill=accent, font=font_name, anchor="rm")

    # 巨型时钟：字号按短边推、再按可用宽度回落，最后用 anchor="mm" 精确居中
    clock = data["clock"]
    available = w - 2 * margin
    size = int(min(w * 0.25, h * 0.34))
    while size > 20:
        font_clock = _load_cjk(max(20, size), bold=True)
        if _text_w(draw, clock, font_clock) <= available:
            break
        size -= 4
    draw.text((w / 2, h * 0.45), clock, fill=fg, font=font_clock, anchor="mm")

    # 分隔线放在时钟下方，不与字形重叠
    ly = int(h * 0.72)
    draw.line([(margin, ly), (w - margin, ly)], fill=fg, width=max(1, int(1.5 * scale)))

    # 页脚：轮次在左；未结束时右侧写起止时刻，结束时改为强调色的下一步提示
    row_y = ly + int(16 * scale)
    draw.text((margin, row_y), data["cycle"], fill=fg, font=font_meta, anchor="lm")
    ended = data["kicker"] in ("专注结束", "休息结束")
    hint = data["hint"]
    if ended:
        draw.text((w - margin, row_y), _ellipsis_text(draw, hint, font_hint, int(w * 0.56)),
                  fill=accent, font=font_hint, anchor="rm")
    else:
        draw.text((w - margin, row_y), _ellipsis_text(draw, hint, font_meta, int(w * 0.52)),
                  fill=fg, font=font_meta, anchor="rm")
    return img


def _draw_pomodoro_b(draw, img, data: dict, w: int, h: int, scale: float,
                     fg: int, accent: int, yellow: Optional[int] = None) -> Image.Image:
    """B 屏四条横带：标题 / 两个大数字 / 进度条 / 下一步。全部按带宽排，不叠字。

    四色屏（yellow 有值）时阶段标签用黄底黑字、进度条用黄色轨道，
    把黑白红黄四种颜色都用上；三色 / 黑白屏自动退化为描边标签。
    """
    margin = int(16 * scale)
    font_title = _load_cjk(max(15, int(21 * scale)), bold=True)
    font_big = _load_cjk(max(18, int(31 * scale)), bold=True)
    font_meta = _load_cjk(max(10, int(13 * scale)))
    font_hint = _load_cjk(max(11, int(15 * scale)), bold=True)

    # 带 1：标题 + 阶段标签（四色屏黄底黑字，其余描边）
    title_y = int(17 * scale)
    draw.text((margin, title_y), data["title"], fill=fg, font=font_title, anchor="lm")
    phase = str(data.get("footer") or "")
    if phase:
        pad = int(7 * scale)
        chip_h = max(14, int(21 * scale))
        tw = _text_w(draw, phase, font_meta)
        cx2 = w - margin
        cx1 = cx2 - tw - pad * 2
        box = [cx1, title_y - chip_h // 2, cx2, title_y + chip_h // 2]
        if yellow is not None:
            draw.rounded_rectangle(box, radius=max(2, int(4 * scale)), fill=yellow)
            draw.text(((cx1 + cx2) / 2, title_y), phase, fill=fg, font=font_meta, anchor="mm")
        else:
            draw.rounded_rectangle(box, radius=max(2, int(4 * scale)), outline=accent,
                                   width=max(1, int(1.5 * scale)))
            draw.text(((cx1 + cx2) / 2, title_y), phase, fill=accent, font=font_meta, anchor="mm")
    draw.line([(margin, int(34 * scale)), (w - margin, int(34 * scale))], fill=fg,
              width=max(1, int(1.5 * scale)))

    # 带 2：番茄数（强调色）/ 累计时长，共用一条基线
    big_baseline = int(h * 0.30)
    count = _ellipsis_text(draw, data["count_text"], font_big, int(w * 0.46))
    draw.text((margin, big_baseline), count, fill=accent, font=font_big, anchor="lm")
    draw.text((w - margin, big_baseline), _ellipsis_text(draw, data["time_text"], font_big, int(w * 0.42)),
              fill=fg, font=font_big, anchor="rm")

    # 带 3：轮次进度条 + 标签（四色屏黄轨红条，其余白轨红条）
    bar_y = int(h * 0.53)
    bar_h = max(6, int(10 * scale))
    if yellow is not None:
        draw.rectangle([margin, bar_y, w - margin, bar_y + bar_h], fill=yellow)
    draw.rectangle([margin, bar_y, w - margin, bar_y + bar_h], outline=fg, width=max(1, int(1.5 * scale)))
    fill_w = int((w - 2 * margin) * max(0, min(100, int(data["progress"]))) / 100)
    if fill_w > 0:
        draw.rectangle([margin + 1, bar_y + 1, margin + max(1, fill_w - 1), bar_y + bar_h - 1], fill=accent)
    draw.text((margin, bar_y + bar_h + int(12 * scale)), data["bar_text"], fill=fg, font=font_meta, anchor="lm")

    # 带 4：下一步
    sep_y = int(h * 0.74)
    draw.line([(margin, sep_y), (w - margin, sep_y)], fill=fg, width=1)
    draw.text((margin, sep_y + int(18 * scale)), _ellipsis_text(draw, data["next"], font_hint, w - 2 * margin),
              fill=fg, font=font_hint, anchor="lm")
    return img


def _render_published_app(cfg: dict, w: int, h: int, colors: int, screen: str = "A") -> Image.Image:
    """开发者已上线应用：服务端出图（黑白 / 彩色自适应）。

    - 若该应用配置了「数据接口」（轨2），优先实时取数并渲染数据卡片；失败时用样本兜底。
    - 否则渲染海报卡：应用名 + 场景标签 + 简介 + 入口地址；入口为绝对地址时附二维码，
      便于手机扫码打开完整交互应用；相对地址（如 /sandbox/...）则直接显示路径。
    """
    scale = w / 400.0
    is_color = colors >= 3
    if is_color:
        img = _palette_p_image(w, h, colors)
        fg = 0
        accent = 3  # 红
    else:
        img = Image.new("1", (w, h), 1)
        fg = 0
        accent = 0
    draw = ImageDraw.Draw(img)
    margin = int(16 * scale)

    app_id = cfg.get("appId") or ""
    app = None
    if app_id:
        try:
            app = store.get_published_app(app_id)
        except Exception:  # noqa: BLE001
            app = None

    # 轨2：应用配置了数据接口 → 实时取数渲染数据卡片（失败用样本兜底）
    if app_id:
        try:
            ds = store.get_app_data_source(app_id)
        except Exception:  # noqa: BLE001
            ds = None
        if ds:
            payload = _resolve_data_payload(app_id, ds, screen)
            if payload:
                return _render_data_card(payload, w, h, colors)

    name = cfg.get("title") or (app["name"] if app else "已上线应用")
    scene = app["scene"] if app else (cfg.get("scene") or cfg.get("source") or "")
    desc = (app.get("description") or "") if app else (cfg.get("description") or "")
    preview_url = (app.get("preview_url") or "") if app else (cfg.get("source") or "")

    font_title = _load_cjk(max(18, int(26 * scale)), bold=True)
    font_meta = _load_cjk(max(12, int(15 * scale)))
    font_body = _load_cjk(max(12, int(15 * scale)))

    title_y = int(16 * scale)
    draw.text((margin, title_y), _ellipsis_text(draw, name, font_title, w - 2 * margin), fill=fg, font=font_title)

    tag_y = title_y + int(font_title.size * 1.35)
    if scene:
        draw.text((margin, tag_y), f"#{scene}", fill=accent, font=font_meta)

    body_y = tag_y + int(font_meta.size * 1.7)
    if desc:
        for i, ln in enumerate(_wrap_text(draw, desc, font_body, w - 2 * margin)[:5]):
            draw.text((margin, body_y + i * int(font_body.size * 1.4)), ln, fill=fg, font=font_body)

    footer_y = h - int(44 * scale)
    if preview_url and str(preview_url).lower().startswith("http"):
        try:
            import qrcode  # 可选依赖：未安装时降级为文字
            qr_l = qrcode.QRCode(box_size=2, border=1, error_correction=qrcode.constants.ERROR_CORRECT_M)
            qr_l.add_data(preview_url)
            qr_l.make(fit=True)
            qr_img = qr_l.make_image(fill_color="black", back_color="white").convert("L")
            qsize = int(64 * scale)
            qr_img = qr_img.resize((qsize, qsize)).point(lambda p: 255 if p > 128 else 0)
            qr_x = w - margin - qsize
            draw.text((margin, footer_y - int(6 * scale)), "手机扫码打开", fill=fg, font=font_meta)
            img.paste(qr_img, (qr_x, int(footer_y - 12 * scale)), qr_img)
        except Exception:  # noqa: BLE001
            draw.text((margin, footer_y), _ellipsis_text(draw, f"打开：{preview_url}", font_meta, w - 2 * margin), fill=fg, font=font_meta)
    else:
        label = "开发者已上线应用" if not preview_url else f"入口：{preview_url}"
        draw.text((margin, footer_y), _ellipsis_text(draw, label, font_meta, w - 2 * margin), fill=fg, font=font_meta)
    return img


def render_dual_screen(mac: str, screen: str, w: int, h: int, colors: int,
                       dual_config: Optional[dict],
                       battery: Optional[int] = None,
                       unread_messages: int = 0) -> Image.Image:
    """渲染双屏画面，并在有未读留言时叠加提醒徽标。"""
    img = _render_dual_screen_inner(mac, screen, w, h, colors, dual_config, battery=battery)
    try:
        return _draw_message_badge(img, int(unread_messages or 0), colors)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[DUAL-RENDER] message badge failed: %s", exc)
        return img


def render_error(mac: str, screen_w: int, screen_h: int,
                 colors: int = 2) -> Image.Image:
    img = _new_canvas(screen_w, screen_h, colors)
    draw = ImageDraw.Draw(img)
    font = _load_cjk(max(14, int(18 * scale_of(screen_w))))
    text = "渲染失败"
    draw.text((max(0, (screen_w - _text_w(draw, text, font)) // 2),
               int(screen_h * 0.42)), text, fill=0, font=font)
    return img


def render_unbound(mac: str, screen_w: int, screen_h: int, pair_code: str,
                   colors: int = 2) -> Image.Image:
    """设备未绑定：欢迎 + 配对码引导页（居中排版，黑白屏与彩色屏同一套版式）。

    A 屏（1bit BMP）和 B 屏（2bpp 裸帧）共用本函数，画布必须按目标屏选择：
    colors>=3 时走调色板图，否则白底会被打包成红色（见 _new_canvas）。
    """
    scale = scale_of(screen_w)
    img = _new_canvas(screen_w, screen_h, colors)
    draw = ImageDraw.Draw(img)

    font_title = _load_serif(max(18, int(23 * scale)))
    font_code = _load_serif(max(20, int(26 * scale)), bold=True)
    font_hint = _load_serif(max(12, int(14 * scale)))

    title = "欢迎使用 XiaoWuAI"
    code_line = f"配对码：{pair_code}" if pair_code else "正在生成配对码…"
    hint = "请在设备配置页输入配对码完成绑定"

    # (文本, 字体, 纵向位置比例)：三行垂直居中，保持与黑白屏一致的分层。
    rows = (
        (title, font_title, 0.30),
        (code_line, font_code, 0.45),
        (hint, font_hint, 0.64),
    )
    for text, font, ratio in rows:
        text_w = _text_w(draw, text, font)
        draw.text((max(0, (screen_w - text_w) // 2), int(screen_h * ratio)),
                  text, fill=0, font=font)
    return img


def render_unregistered(screen_w: int, screen_h: int,
                        colors: int = 2) -> Image.Image:
    """无 MAC（未配网/未注册）：展示重新配网引导。"""
    scale = scale_of(screen_w)
    img = _new_canvas(screen_w, screen_h, colors)
    draw = ImageDraw.Draw(img)
    font_title = _load_serif(max(16, int(22 * scale)))
    font_body = _load_serif(max(12, int(16 * scale)))
    rows = (
        ("设备未注册", font_title, 0.34),
        ("请先完成配网与注册", font_body, 0.54),
    )
    for text, font, ratio in rows:
        text_w = _text_w(draw, text, font)
        draw.text((max(0, (screen_w - text_w) // 2), int(screen_h * ratio)),
                  text, fill=0, font=font)
    return img


def scale_of(w: int) -> float:
    return w / 400.0
