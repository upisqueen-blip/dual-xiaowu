"""
传统文化场景 · 命理排盘
=======================

给「传统文化」场景提供确定性的排盘数据：四柱八字（含十神、藏干、纳音、
地势、胎元命宫身宫、起运、大运、流年）与紫微斗数（十二宫、主星、亮度、
四化），以及按生日得到的生肖与星座。

计算全部在服务端完成，墨水屏固件只负责拉图；语音侧（小悟对话）可以直接
拿 ``summary_text()`` 的口径念，或让大模型基于结构化字段自由组织措辞。

选型（均为 MIT，可闭源商用、纯 Python、无外部服务）：
  - 八字/历法：lunar-python（6tail）
  - 紫微斗数：iztro-py

口径固定写死在返回值里（``engine``）：年柱按立春换年、起运按分钟折算
（sect=2）、日界 00:00。同一生日在任何设备上都排出同一张盘。

声明：结果为传统民俗文化内容，仅供文化体验与娱乐，不构成任何决策建议。
"""
from __future__ import annotations

import json
import logging
import time
from datetime import datetime
from typing import Any, Optional

logger = logging.getLogger(__name__)

_CACHE: dict[Any, tuple[float, dict]] = {}

ENGINE = "lunar-python/1.4 + iztro-py/0.5（立春换年，sect=2 起运）"

_GAN_WUXING = {
    "甲": "木", "乙": "木", "丙": "火", "丁": "火", "戊": "土",
    "己": "土", "庚": "金", "辛": "金", "壬": "水", "癸": "水",
}
_ZHI_SHENGXIAO = {
    "子": "鼠", "丑": "牛", "寅": "虎", "卯": "兔", "辰": "龙", "巳": "蛇",
    "午": "马", "未": "羊", "申": "猴", "酉": "鸡", "戌": "狗", "亥": "猪",
}
# 地支本气（用于把流年/大运的地支换算成十神；LunarUtil.SHI_SHEN 只收天干对天干）
_ZHI_BENQI = {
    "子": "癸", "丑": "己", "寅": "甲", "卯": "乙", "辰": "戊", "巳": "丙",
    "午": "丁", "未": "己", "申": "庚", "酉": "辛", "戌": "戊", "亥": "壬",
}
# 传统紫微盘布局：外圈自左上角顺时针为 巳午未申 / 酉戌 / 亥子丑寅 / 卯辰
# 这里用「4 列 × 4 行 + 中间 2×2 空出」的坐标表，(row, col) -> 地支。
_ZIWEI_LAYOUT = {
    "巳": (0, 0), "午": (0, 1), "未": (0, 2), "申": (0, 3),
    "酉": (1, 3), "戌": (2, 3),
    "亥": (3, 3), "子": (3, 2), "丑": (3, 1), "寅": (3, 0),
    "卯": (2, 0), "辰": (1, 0),
}

# 五虎遁：年干 -> 寅月天干（流月排盘）。甲己之年丙作首，乙庚之岁戊为头……
_YIN_MONTH_STEM = {
    "甲": "丙", "己": "丙", "乙": "戊", "庚": "戊", "丙": "庚",
    "辛": "庚", "丁": "壬", "壬": "壬", "戊": "甲", "癸": "甲",
}
_MONTH_BRANCHES = "寅卯辰巳午未申酉戌亥子丑"
_JIE_NAMES = ["立春", "惊蛰", "清明", "立夏", "芒种", "小暑",
              "立秋", "白露", "寒露", "立冬", "大雪", "小寒"]
# lunar-python 的节气表里跨年节气用拼音键，这里统一成中文名再按年份挑
_JIE_ALIAS = {
    "LI_CHUN": "立春", "JING_ZHE": "惊蛰", "QING_MING": "清明", "LI_XIA": "立夏",
    "MANG_ZHONG": "芒种", "XIAO_SHU": "小暑", "LI_QIU": "立秋", "BAI_LU": "白露",
    "HAN_LU": "寒露", "LI_DONG": "立冬", "DA_XUE": "大雪", "XIAO_HAN": "小寒",
    "DA_HAN": "大寒", "YU_SHUI": "雨水", "CHUN_FEN": "春分", "GU_YU": "谷雨",
    "XIAO_MAN": "小满", "XIA_ZHI": "夏至", "DA_SHU": "大暑", "CHU_SHU": "处暑",
    "QIU_FEN": "秋分", "SHUANG_JIANG": "霜降", "XIAO_XUE": "小雪", "DONG_ZHI": "冬至",
}
_STEM_CN = {
    "jiaHeavenly": "甲", "yiHeavenly": "乙", "bingHeavenly": "丙",
    "dingHeavenly": "丁", "wuHeavenly": "戊", "jiHeavenly": "己",
    "gengHeavenly": "庚", "xinHeavenly": "辛", "renHeavenly": "壬",
    "guiHeavenly": "癸",
}
_BRANCH_CN = {
    "ziEarthly": "子", "chouEarthly": "丑", "yinEarthly": "寅",
    "maoEarthly": "卯", "chenEarthly": "辰", "siEarthly": "巳",
    "wuEarthly": "午", "weiEarthly": "未", "shenEarthly": "申",
    "youEarthly": "酉", "xuEarthly": "戌", "haiEarthly": "亥",
}


def _stem_cn(raw: Any) -> str:
    return _STEM_CN.get(str(raw), str(raw or "")[:1])


def _branch_cn(raw: Any) -> str:
    return _BRANCH_CN.get(str(raw), str(raw or "")[-1:])


def _year_ganzhi(year: int) -> str:
    """公历年对应的干支（取 7 月，已过立春，不受农历新年边界影响）。"""
    from lunar_python import Solar
    return Solar.fromYmd(int(year), 7, 1).getLunar().getYearInGanZhi()


def _jie_dates(year: int) -> dict[str, tuple[str, str]]:
    """目标公历年的 12 个「节」：返回 {节名: (M/D, YYYY-MM-DD)}，小寒取次年 1 月。"""
    from lunar_python import Solar
    try:
        tbl = Solar.fromYmd(year, 6, 1).getLunar().getJieQiTable()
    except Exception:  # noqa: BLE001
        return {}
    buckets: dict[str, list] = {}
    for key, value in tbl.items():
        name = _JIE_ALIAS.get(key, key)
        if name in _JIE_NAMES:
            buckets.setdefault(name, []).append(value)
    out: dict[str, tuple[str, str]] = {}
    for name in _JIE_NAMES:
        want = year + 1 if name == "小寒" else year
        cand = [v for v in buckets.get(name, []) if v.getYear() == want]
        if cand:
            v = cand[0]
            out[name] = (f"{v.getMonth()}/{v.getDay()}",
                         f"{v.getYear():04d}-{v.getMonth():02d}-{v.getDay():02d}")
    return out


def _liuyue_list(year_gan: str, day_gan: str, focus_year: int) -> list[dict]:
    """目标流年的 12 个流月（立春起寅月，至次年小寒丑月），标出当前所在月。"""
    from lunar_python.util import LunarUtil

    start_stem = _YIN_MONTH_STEM.get(year_gan, "丙")
    base = "甲乙丙丁戊己庚辛壬癸".index(start_stem)
    jie = _jie_dates(focus_year)
    today = datetime.now().strftime("%Y-%m-%d")
    rows: list[dict] = []
    for i, branch in enumerate(_MONTH_BRANCHES):
        stem = "甲乙丙丁戊己庚辛壬癸"[(base + i) % 10]
        gz = stem + branch
        jie_name = _JIE_NAMES[i]
        label, iso = jie.get(jie_name, ("", ""))
        rows.append({
            "ganzhi": gz,
            "jie": jie_name,
            "start": iso,
            "start_label": label,
            "shishen": LunarUtil.SHI_SHEN.get(day_gan + stem, ""),
            "zhi_shishen": LunarUtil.SHI_SHEN.get(
                day_gan + _ZHI_BENQI.get(branch, ""), ""),
            "current": False,
        })
    # 当前月：今天落在 [本月节令, 下月节令) 内
    cur_idx = -1
    for i, row in enumerate(rows):
        if row["start"] and row["start"] <= today:
            cur_idx = i
    if cur_idx >= 0:
        nxt = rows[cur_idx + 1]["start"] if cur_idx + 1 < len(rows) else ""
        if not nxt or today < nxt:
            rows[cur_idx]["current"] = True
    return rows


def _pillar(ec, key: str, index_shishen: bool = True) -> dict:
    """取一柱的天干地支、十神、藏干、纳音、地势。"""
    gan = getattr(ec, f"get{key}Gan")()
    zhi = getattr(ec, f"get{key}Zhi")()
    return {
        "gan": gan,
        "zhi": zhi,
        "ganzhi": gan + zhi,
        "wuxing": _GAN_WUXING.get(gan, ""),
        "shishen_gan": getattr(ec, f"get{key}ShiShenGan")() if index_shishen else "",
        "shishen_zhi": list(getattr(ec, f"get{key}ShiShenZhi")() or []),
        "canggan": list(getattr(ec, f"get{key}HideGan")() or []),
        "nayin": getattr(ec, f"get{key}NaYin")(),
        "dishi": getattr(ec, f"get{key}DiShi")(),
    }


def _time_index(hour: int) -> int:
    """小时 -> iztro 时辰序号（0 早子 00-01，1 丑 01-03，2 寅 03-05 …）。"""
    return ((int(hour) + 1) // 2) % 12


def _parse_birth(profile: dict) -> tuple[datetime, str, int]:
    """解析出生信息，返回 (datetime, 性别中文, 性别数值)。"""
    raw_date = str(profile.get("birth") or "").strip()
    raw_time = str(profile.get("birth_time") or "").strip()
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%Y%m%d"):
        try:
            day = datetime.strptime(raw_date, fmt)
            break
        except ValueError:
            continue
    else:
        raise ValueError(f"生日格式看不懂：{raw_date!r}（要 1998-03-21 这种）")
    hour, minute = 12, 0
    if raw_time:
        for fmt in ("%H:%M", "%H:%M:%S"):
            try:
                t = datetime.strptime(raw_time, fmt)
                hour, minute = t.hour, t.minute
                break
            except ValueError:
                continue
    gender_raw = str(profile.get("gender") or "").strip().lower()
    male = gender_raw not in ("female", "f", "女", "0")
    return (day.replace(hour=hour, minute=minute),
            "男" if male else "女",
            1 if male else 0)


def _compute_bazi(birth: datetime, gender_num: int, focus_year: int) -> dict:
    from lunar_python import Solar
    from lunar_python.util import LunarUtil

    solar = Solar.fromYmdHms(birth.year, birth.month, birth.day,
                             birth.hour, birth.minute, 0)
    lunar = solar.getLunar()
    ec = lunar.getEightChar()
    ec.setSect(2)  # 起运按分钟差折算，不用整岁近似

    pillars = {
        "year": _pillar(ec, "Year"),
        "month": _pillar(ec, "Month"),
        "day": _pillar(ec, "Day"),
        "time": _pillar(ec, "Time"),
    }
    day_gan = pillars["day"]["gan"]
    yun = ec.getYun(gender_num, 2)

    dayun: list[dict] = []
    liunian: Optional[dict] = None
    liunian_list: list[dict] = []
    current: Optional[dict] = None

    def _ln_row(year: int, lgz: str, age: int) -> dict:
        return {
            "year": year,
            "ganzhi": lgz,
            "age": age,
            "shishen": LunarUtil.SHI_SHEN.get(day_gan + lgz[:1], ""),
            "zhi_shishen": LunarUtil.SHI_SHEN.get(
                day_gan + _ZHI_BENQI.get(lgz[1:], ""), ""),
        }

    for dy in yun.getDaYun():
        if dy.getIndex() < 1:
            continue
        gz = dy.getGanZhi()
        item = {
            "index": dy.getIndex(),
            "ganzhi": gz,
            "from": dy.getStartYear(),
            "to": dy.getEndYear(),
            "age_from": dy.getStartAge(),
            "age_to": dy.getEndAge(),
            "shishen": LunarUtil.SHI_SHEN.get(day_gan + gz[:1], "") if gz else "",
        }
        dayun.append(item)
        rows = []
        for ln in dy.getLiuNian():
            lgz = ln.getGanZhi()
            row = _ln_row(ln.getYear(), lgz, ln.getAge())
            rows.append(row)
            if row["year"] == focus_year:
                liunian = row
        if item["from"] <= focus_year <= item["to"]:
            current = item
            if rows:
                liunian_list = rows

    # 目标年份落在已排大运之外（如起运前 / 超出排盘范围）时的兜底：
    # 直接用公历年干支顺推十年，保证 B 屏流年仍有内容。
    if liunian is None:
        lz = _year_ganzhi(focus_year)
        liunian = _ln_row(focus_year, lz, focus_year - birth.year + 1)
    if not liunian_list:
        stems = "甲乙丙丁戊己庚辛壬癸"
        branches = "子丑寅卯辰巳午未申酉戌亥"
        base_gz = liunian["ganzhi"]
        si = stems.index(base_gz[0]) if base_gz and base_gz[0] in stems else 0
        bi = branches.index(base_gz[1]) if len(base_gz) > 1 and base_gz[1] in branches else 0
        for offset in range(-4, 6):
            yr = focus_year + offset
            gz = stems[(si + offset) % 10] + branches[(bi + offset) % 12]
            liunian_list.append(_ln_row(yr, gz, yr - birth.year + 1))
        liunian_list.sort(key=lambda x: x["year"])

    liuyue = _liuyue_list(
        (liunian.get("ganzhi") or _year_ganzhi(focus_year))[:1],
        day_gan, focus_year,
    )

    return {
        "solar": solar.toYmd(),
        "lunar": lunar.toString(),
        "lunar_year": lunar.getYearInChinese() + "年",
        "zodiac": lunar.getYearShengXiao(),
        "sign": solar.getXingZuo() + "座",
        "pillars": pillars,
        "day_master": day_gan,
        "day_master_wuxing": _GAN_WUXING.get(day_gan, ""),
        "day_master_text": f"{day_gan}{_GAN_WUXING.get(day_gan, '')}",
        "taiyuan": ec.getTaiYuan(),
        "minggong": ec.getMingGong(),
        "shengong": ec.getShenGong(),
        "yun": {
            "start_text": f"{yun.getStartYear()}年{yun.getStartMonth()}个月"
                          f"{yun.getStartDay()}天",
            "start_solar": yun.getStartSolar().toYmd(),
        },
        "dayun": dayun,
        "current_dayun": current,
        "liunian": liunian,
        "liunian_list": liunian_list,
        "liuyue": liuyue,
        "focus_year": focus_year,
    }


def _zw_mutagen_names(chart, item: Any) -> list[str]:
    names = []
    for mid in (getattr(item, "mutagen", None) or []):
        try:
            names.append(chart.star(mid).translate_name())
        except Exception:  # noqa: BLE001
            names.append(str(mid))
    return names


def _compute_ziwei(birth: datetime, gender_cn: str,
                   focus_year: Optional[int] = None) -> Optional[dict]:
    try:
        from iztro_py import astro

        chart = astro.by_solar(
            f"{birth.year}-{birth.month}-{birth.day}",
            _time_index(birth.hour),
            gender_cn,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[fate] 紫微排盘失败（B 屏将降级为星座页）: %s", exc)
        return None

    palaces: list[dict] = []
    for p in chart.palaces:
        branch = p.translate_earthly_branch()
        stars = []
        for s in list(p.major_stars or []):
            stars.append({
                "name": s.translate_name(),
                "brightness": s.translate_brightness() or "",
                "mutagen": getattr(s, "mutagen", "") or "",
            })
        palaces.append({
            "name": p.translate_name(),
            "ganzhi": p.translate_heavenly_stem() + branch,
            "branch": branch,
            "stars": stars,
            "is_soul": bool(getattr(p, "is_soul_palace", False)),
        })
    soul = next((p for p in palaces if p["name"] == "命宫"), None)

    # ── 大限与流年（B 屏「紫微流运」用）────────────────────────────
    now_year = int(focus_year or (datetime.now().year + 1))
    # 大限：每个宫位带 decadal.range = (起岁, 止岁)，按年龄升序排
    decadals: list[dict] = []
    for p in chart.palaces:
        try:
            d = p.decadal
            age_from, age_to = int(d.range[0]), int(d.range[1])
            gz = _stem_cn(d.heavenly_stem) + _branch_cn(d.earthly_branch)
        except Exception:  # noqa: BLE001
            continue
        decadal_stars = [s.translate_name() for s in list(p.major_stars or [])]
        decadals.append({
            "palace": p.translate_name(),
            "ganzhi": gz,
            "age_from": age_from,
            "age_to": age_to,
            "stars": decadal_stars[:2],
            "is_current": False,
        })
    decadals.sort(key=lambda x: x["age_from"])

    def _year_item(yr: int) -> Optional[dict]:
        try:
            h = chart.horoscope(f"{yr}-06-01")
        except Exception:  # noqa: BLE001
            return None
        y = h.yearly
        idx = int(getattr(y, "index", 0) or 0)
        palace = chart.palaces[idx].translate_name() if 0 <= idx < len(chart.palaces) else ""
        return {
            "year": yr,
            "ganzhi": _stem_cn(y.heavenly_stem) + _branch_cn(y.earthly_branch),
            "age": int(getattr(h, "nominal_age", yr - birth.year + 1)),
            "soul_palace": palace,
            "mutagens": _zw_mutagen_names(chart, y),
        }

    focus_item = _year_item(now_year)
    nominal_age = (focus_item or {}).get("age") or (now_year - birth.year + 1)
    for d in decadals:
        if d["age_from"] <= nominal_age <= d["age_to"]:
            d["is_current"] = True
    cur_decadal = next((d for d in decadals if d["is_current"]), None)

    # 当前大限对应的流年命宫 / 四化（同一年度项的 decadal 信息）
    decadal_mutagens: list[str] = []
    try:
        hd = chart.horoscope(f"{now_year}-06-01").decadal
        decadal_gz = _stem_cn(hd.heavenly_stem) + _branch_cn(hd.earthly_branch)
        decadal_mutagens = _zw_mutagen_names(chart, hd)
        decadal_idx = int(getattr(hd, "index", 0) or 0)
        if cur_decadal is None and 0 <= decadal_idx < len(chart.palaces):
            pd = chart.palaces[decadal_idx]
            d = pd.decadal
            cur_decadal = {
                "palace": pd.translate_name(),
                "ganzhi": decadal_gz,
                "age_from": int(d.range[0]),
                "age_to": int(d.range[1]),
                "stars": [s.translate_name() for s in list(pd.major_stars or [])][:2],
                "is_current": True,
            }
            for row in decadals:
                if row["age_from"] == cur_decadal["age_from"] and row["age_to"] == cur_decadal["age_to"]:
                    row["is_current"] = True
    except Exception:  # noqa: BLE001
        decadal_gz = ""

    yearly_list: list[dict] = []
    for yr in range(now_year - 4, now_year + 6):
        row = _year_item(yr)
        if row:
            row["is_focus"] = yr == now_year
            yearly_list.append(row)

    return {
        "five_elements": getattr(chart, "five_elements_class", ""),
        "soul_palace": soul,
        "palaces": palaces,
        "layout": {p["branch"]: list(_ZIWEI_LAYOUT.get(p["branch"], (0, 0)))
                   for p in palaces},
        "decadals": decadals,
        "current_decadal": cur_decadal,
        "decadal_mutagens": decadal_mutagens,
        "yearly_list": yearly_list,
        "focus_yearly": focus_item,
    }


# ── 流年运势评分（规则化 · 仅供文化体验）──────────────────────────
# 口径：以日主强弱定喜忌，把流年/大运的天干地支十神按「角色 × 维度」加减，
# 再叠加流年地支与四柱、大运的冲/合/刑/害。全程确定性，同一份排盘在任何
# 设备上得到同一组分数；不接任何外部模型，也不做吉凶断言。
_DIM_KEYS = ("career", "love", "health", "family", "study")
_DIM_LABELS = {"career": "事业", "love": "爱情", "health": "健康",
               "family": "家庭", "study": "学业"}
_DIM_WEIGHTS = {"career": 0.25, "love": 0.20, "health": 0.20,
                "family": 0.15, "study": 0.20}
_SS_ROLE = {
    "比肩": "peer", "劫财": "peer", "食神": "output", "伤官": "output",
    "正财": "wealth", "偏财": "wealth", "正官": "officer", "七杀": "officer",
    "正印": "resource", "偏印": "resource",
}
# 各角色在「喜用」时的基准加分；为忌神时反向 ×0.7（不是简单取负）。
_ROLE_EFFECT = {
    "peer":     {"career": 4, "love": -3, "health": 2, "family": 3, "study": 2},
    "output":   {"career": 2, "love": 3, "health": -2, "family": 1, "study": 6},
    "wealth":   {"career": 4, "love": 4, "health": -1, "family": 2, "study": 0},
    "officer":  {"career": 6, "love": 5, "health": -2, "family": -1, "study": 3},
    "resource": {"career": 3, "love": 2, "health": 4, "family": 4, "study": 7},
}
_WUXING_SHENG = {"木": "火", "火": "土", "土": "金", "金": "水", "水": "木"}
_WUXING_KE = {"木": "土", "土": "水", "水": "火", "火": "金", "金": "木"}
_CHONG = {frozenset(p) for p in ("子午", "丑未", "寅申", "卯酉", "辰戌", "巳亥")}
_HE = {frozenset(p) for p in ("子丑", "寅亥", "卯戌", "辰酉", "巳申", "午未")}
_XING = {frozenset(p) for p in ("寅巳", "巳申", "申寅", "丑戌", "戌未", "未丑", "子卯")}
_HAI = {frozenset(p) for p in ("子未", "丑午", "寅巳", "卯辰", "申亥", "酉戌")}
_BRANCH_REL = {
    "year": {"冲": {"family": -3, "health": -2}, "合": {"family": 2},
             "刑": {"family": -1}, "害": {"family": -1}},
    "month": {"冲": {"career": -4, "family": -3}, "合": {"career": 3},
              "刑": {"career": -2}, "害": {"career": -1}, "伏吟": {"career": -1}},
    "day": {"冲": {"love": -6, "family": -5, "health": -4},
            "合": {"love": 5, "family": 4},
            "刑": {"love": -3, "health": -2},
            "害": {"love": -2, "family": -2},
            "伏吟": {"love": -3, "family": -2}},
    "time": {"冲": {"family": -3, "study": -2}, "合": {"family": 2},
             "刑": {"family": -1}, "害": {"family": -1}, "伏吟": {"family": -2, "study": -1}},
}
_DAYUN_REL = {"冲": {"career": -2, "health": -1}, "合": {"career": 2},
              "伏吟": {"health": -2, "family": -2}, "刑": {"health": -1}}
# 十神一句话（流年解读用，取常见文化口径，不下吉凶断语）
_SS_PHRASE = {
    "比肩": "同辈助力、宜合作进修", "劫财": "竞争增多、理财宜谨慎",
    "食神": "才思舒展、利进修创作", "伤官": "表达欲强、注意口舌",
    "偏财": "机缘活络、外快可期", "正财": "务实进财、稳扎稳打",
    "七杀": "压力与机会并存、宜果断", "正官": "规矩有序、利考核升迁",
    "偏印": "思虑偏多、利钻研", "正印": "贵人提携、利文书学业",
}
_DISHI_PHRASE = {
    "长生": "生机足、心态开放", "沐浴": "感受敏锐、重形象", "冠带": "重仪表、渐入佳境",
    "临官": "自立性强、能担事", "帝旺": "主见强、冲劲足", "衰": "处事求稳、量力而行",
    "病": "细心敏感、善察觉", "死": "专注内敛、不喜张扬", "墓": "内敛守成、重情顾家",
    "绝": "思变求新、善转向", "胎": "好奇心强、富有想象", "养": "重滋养、以人为本",
}
_LEVELS = ((85, "顺风顺水"), (78, "稳中有进"), (70, "平稳向好"),
           (62, "稳中求变"), (0, "宜静守成"))


def _role_elements(dm_wx: str) -> dict[str, str]:
    resource = next((k for k, v in _WUXING_SHENG.items() if v == dm_wx), "木")
    officer = next((k for k, v in _WUXING_KE.items() if v == dm_wx), "水")
    return {"peer": dm_wx, "resource": resource,
            "output": _WUXING_SHENG.get(dm_wx, "土"),
            "wealth": _WUXING_KE.get(dm_wx, "金"), "officer": officer}


def _wuxing_weights(data: dict) -> dict[str, float]:
    """天干各计 1 分；地支藏干按本气 0.8 / 中气 0.4 / 余气 0.2 计。"""
    w = {k: 0.0 for k in "木火土金水"}
    for key in ("year", "month", "day", "time"):
        p = data["pillars"][key]
        wx = _GAN_WUXING.get(p.get("gan") or "", "")
        if wx:
            w[wx] += 1.0
        for i, g in enumerate(p.get("canggan") or []):
            sw = _GAN_WUXING.get(g, "")
            if sw:
                w[sw] += 0.8 if i == 0 else (0.4 if i == 1 else 0.2)
    return w


def _strength_profile(data: dict) -> dict:
    dm = data.get("day_master") or "甲"
    dm_wx = _GAN_WUXING.get(dm, "木")
    rel = _role_elements(dm_wx)
    w = _wuxing_weights(data)
    support = w.get(rel["peer"], 0.0) + w.get(rel["resource"], 0.0)
    drain = w.get(rel["output"], 0.0) + w.get(rel["wealth"], 0.0) + w.get(rel["officer"], 0.0)
    ratio = support / (support + drain) if (support + drain) else 0.5
    if ratio < 0.44:
        state, strength = "weak", "身弱"
    elif ratio > 0.58:
        state, strength = "strong", "身强"
    else:
        state, strength = "balanced", "中和"
    if state == "weak":
        fav = [rel["resource"], rel["peer"]]
    elif state == "strong":
        fav = [rel["wealth"], rel["officer"], rel["output"]]
    else:
        fav = list("木火土金水")
    return {"dm": dm, "dm_wx": dm_wx, "rel": rel, "w": w, "state": state,
            "strength": strength, "fav": fav, "ratio": ratio}


def _branch_relation(a: str, b: str) -> str:
    if not a or not b:
        return ""
    if a == b:
        return "伏吟"
    pair = frozenset((a, b))
    if pair in _CHONG:
        return "冲"
    if pair in _HE:
        return "合"
    if pair in _XING:
        return "刑"
    if pair in _HAI:
        return "害"
    return ""


def fortune_report(data: dict) -> dict:
    """按喜忌 + 十神 + 刑冲合害，给出目标流年五维评分、综合分与两句解读。"""
    year = data.get("focus_year")
    base = {"year": year, "scores": {k: 66 for k in _DIM_KEYS},
            "total": 66, "level": "平稳向好", "strength": "", "favorable": [],
            "day_master_line": "", "liunian_lines": [],
            "relations": []}
    if not data.get("ok"):
        return base

    st = _strength_profile(data)
    gender = str(data.get("gender") or "男")
    ln = data.get("liunian") or {}
    cur = data.get("current_dayun") or {}
    ln_zhi = (ln.get("ganzhi") or "")[1:2]
    day_key = "day"
    scores = {k: 68.0 for k in _DIM_KEYS}

    def apply_role(shishen: str, mult: float) -> None:
        role = _SS_ROLE.get(str(shishen or ""))
        if not role:
            return
        fav = st["rel"][role] in st["fav"]
        for k in _DIM_KEYS:
            pts = _ROLE_EFFECT.get(role, {}).get(k, 0)
            if k == "love":
                if gender == "女" and role == "officer":
                    pts += 4
                elif gender == "男" and role == "wealth":
                    pts += 4
                elif role == "peer":
                    pts -= 1
            if not fav:
                pts = -pts * 0.7
            scores[k] += pts * mult

    apply_role(ln.get("shishen"), 1.0)
    apply_role(ln.get("zhi_shishen"), 0.75)
    if cur:
        apply_role(cur.get("shishen"), 0.45)

    relations: list[tuple[str, str, str]] = []
    for key in ("year", "month", "day", "time"):
        zhi = data["pillars"][key].get("zhi") or ""
        rel = _branch_relation(ln_zhi, zhi)
        if rel and rel in _BRANCH_REL[key]:
            for k, dv in _BRANCH_REL[key][rel].items():
                scores[k] += dv
            relations.append((key, rel, zhi))
    dayun_rel = ""
    if cur and ln_zhi:
        dy_zhi = (cur.get("ganzhi") or "")[1:2]
        dayun_rel = _branch_relation(ln_zhi, dy_zhi)
        if dayun_rel in _DAYUN_REL:
            for k, dv in _DAYUN_REL[dayun_rel].items():
                scores[k] += dv

    w = st["w"]
    missing = [wx for wx in "木火土金水" if w.get(wx, 0.0) < 0.5]
    scores["health"] -= min(4.0, 2.0 * len(missing))
    if max(w.values() or [0.0]) >= 3.2:
        scores["health"] -= 2.0

    rounded = {k: int(round(max(42.0, min(95.0, v)))) for k, v in scores.items()}
    total = int(round(sum(rounded[k] * _DIM_WEIGHTS[k] for k in _DIM_KEYS)))
    level = next(word for th, word in _LEVELS if total >= th)

    # 日主/日柱一句话
    cur_day = data["pillars"]["day"]
    month_zhi = data["pillars"]["month"].get("zhi") or ""
    if st["state"] == "balanced":
        fav_text = "五行流通、喜用平和"
    else:
        fav_text = f"喜{''.join(st['fav'][:2])}"
    dishi = cur_day.get("dishi") or ""
    dm_line = (f"日主{st['dm']}{st['dm_wx']}生{month_zhi}月{st['strength']}，{fav_text}；"
               f"日柱{cur_day.get('ganzhi', '')}坐{dishi}"
               f"{('，' + _DISHI_PHRASE[dishi]) if dishi in _DISHI_PHRASE else ''}")

    # 流年两句解读：十神取象 + 冲合提示
    ss = str(ln.get("shishen") or "")
    zs = str(ln.get("zhi_shishen") or "")
    phrase_ss = _SS_PHRASE.get(ss, "")
    phrase_zs = _SS_PHRASE.get(zs, "")
    if ss and zs:
        taken = f"：{phrase_ss}，{phrase_zs}" if phrase_ss and phrase_zs else ""
        ln_line1 = f"{ss}坐{zs}{taken}"
    elif phrase_ss:
        ln_line1 = f"{ss}：{phrase_ss}"
    else:
        ln_line1 = ""
    ln_line1 = (ln_line1 + "。") if ln_line1 else ""

    day_rel = next((rel for key, rel, _ in relations if key == "day"), "")
    month_rel = next((rel for key, rel, _ in relations if key == "month"), "")
    day_zhi = data["pillars"]["day"].get("zhi") or ""
    month_zhi = data["pillars"]["month"].get("zhi") or ""
    if day_rel == "冲":
        tip = f"{ln_zhi}冲日支{day_zhi}：感情家庭易起波动，宜多沟通、少争执"
    elif day_rel == "合":
        tip = f"{ln_zhi}合日支{day_zhi}：人缘与合作运佳，利感情与家庭"
    elif day_rel == "伏吟":
        tip = f"流年与日支{day_zhi}伏吟：家事宜多包容，守成为上"
    elif month_rel == "冲":
        tip = f"{ln_zhi}冲月支{month_zhi}：工作节奏易变动，宜稳中求进"
    elif month_rel == "合":
        tip = f"{ln_zhi}合月支{month_zhi}：事业合作顺畅，利团队协作"
    elif relations:
        tip = "与四柱略有刑害：细节易多变，凡事留余地为宜"
    else:
        tip = "与四柱无冲无合：运势平顺，宜按部就班推进"
    if w.get("土", 0.0) >= 3.0:
        health_tip = "注意脾胃与作息"
    elif w.get("水", 0.0) >= 2.4:
        health_tip = "注意保暖与睡眠"
    elif w.get(st["dm_wx"], 0.0) < 1.5:
        health_tip = "少熬夜、多晒太阳"
    else:
        health_tip = "保持运动与规律作息"
    ln_line2 = f"{tip}；{health_tip}。"

    base.update({
        "scores": rounded, "total": total, "level": level,
        "strength": st["strength"], "favorable": list(st["fav"]),
        "day_master_line": dm_line, "liunian_lines": [ln_line1, ln_line2],
        "relations": relations,
    })
    return base


def compute(profile: Optional[dict], focus_year: Optional[int] = None) -> dict:
    """排盘入口。profile 为空或生日缺失时返回 {"ok": False, "reason": ...}。

    同一份生日在 30 秒内重复渲染（A/B 两屏各拉一次、后台预览再拉一次）直接
    命中内存缓存，紫微那一步不用反复算。
    """
    profile = profile or {}
    if not str(profile.get("birth") or "").strip():
        return {"ok": False, "reason": "还没有在后台填写生日"}
    year = int(focus_year or profile.get("focus_year") or (datetime.now().year + 1))
    cache_key = (json.dumps(profile, sort_keys=True, ensure_ascii=False, default=str),
                 year)
    now = time.time()
    hit = _CACHE.get(cache_key)
    if hit and now - hit[0] < 30:
        return hit[1]
    data = _compute_cached(profile, year)
    _CACHE[cache_key] = (now, data)
    if len(_CACHE) > 32:
        for stale in sorted(_CACHE, key=lambda k: _CACHE[k][0])[:8]:
            _CACHE.pop(stale, None)
    return data


def _compute_cached(profile: dict, year: int) -> dict:
    try:
        birth, gender_cn, gender_num = _parse_birth(profile)
    except ValueError as exc:
        return {"ok": False, "reason": str(exc)}

    try:
        data = _compute_bazi(birth, gender_num, year)
    except Exception as exc:  # noqa: BLE001
        logger.exception("[fate] 八字排盘失败: %s", exc)
        return {"ok": False, "reason": f"八字排盘失败：{exc}"}

    data.update({
        "ok": True,
        "name": str(profile.get("name") or "").strip(),
        "gender": gender_cn,
        "birth": birth.strftime("%Y-%m-%d %H:%M"),
        "engine": ENGINE,
        "ziwei": _compute_ziwei(birth, gender_cn, year),
        "disclaimer": "传统民俗文化内容，仅供文化体验",
    })
    try:
        data["fortune"] = fortune_report(data)
    except Exception as exc:  # noqa: BLE001 - 评分只是增强信息，失败不拖垮排盘
        logger.warning("[fate] 流年评分失败: %s", exc)
        data["fortune"] = fortune_report({"ok": False, "focus_year": year})
    return data


def summary_text(data: dict) -> str:
    """给语音/大模型的一段白话口径，避免模型自己编排盘参数。"""
    if not data.get("ok"):
        return str(data.get("reason") or "还没法排盘")
    p = data["pillars"]
    birth_dt = str(data.get("birth") or "")
    parts = [
        f"{data.get('name') or '这位朋友'}，{birth_dt[:4]}年{birth_dt[5:7]}月"
        f"{birth_dt[8:10]}日 {birth_dt[11:]} 生，属{data['zodiac']}，{data['sign']}。",
        f"四柱是 {p['year']['ganzhi']} 年、{p['month']['ganzhi']} 月、"
        f"{p['day']['ganzhi']} 日、{p['time']['ganzhi']} 时，日主{data['day_master_text']}。",
        f"{data['yun']['start_text']}起运（{data['yun']['start_solar']}）。",
    ]
    cur = data.get("current_dayun")
    if cur:
        parts.append(f"{cur['from']}–{cur['to']} 年走 {cur['ganzhi']} 大运"
                     f"（{cur['shishen']}），虚岁 {cur['age_from']}–{cur['age_to']}。")
    ln = data.get("liunian")
    if ln:
        parts.append(f"{ln['year']} 年流年 {ln['ganzhi']}，虚岁 {ln['age']}，"
                     f"天干{ln['shishen']}、地支{ln['zhi_shishen']}。")
    zw = data.get("ziwei")
    if zw:
        soul = zw.get("soul_palace") or {}
        stars = "、".join(s["name"] for s in soul.get("stars", [])) or "空宫"
        parts.append(f"紫微盘{zw['five_elements']}，命宫{soul.get('ganzhi', '')}，主星{stars}。")
    ft = data.get("fortune") or {}
    if ft.get("scores"):
        dims = "、".join(f"{_DIM_LABELS[k]}{ft['scores'].get(k, '-')}"
                        for k in _DIM_KEYS)
        parts.append(f"{ft.get('year')} 年按民俗规则打分：综合 {ft.get('total')} 分"
                     f"（{dims}），{ft.get('level', '')}。评分仅供文化体验。")
    return "".join(parts)
