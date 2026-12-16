"""设备取图 / 浏览器预览接口。

- GET /api/render   固件拉取双屏画面（DUAL_A=黑白 BMP，DUAL_B=彩色 2bpp 原始帧）。
- GET /api/preview  浏览器快照预览（返回 PNG），供内容后台「预览」按钮使用。

固件契约（firmware-dual 双屏板）：
- A 屏：GET /api/render?w=400&h=300&v=3.2[&persona=…][&screen=A]  + X-Device-Token → 1-bit BMP
- B 屏：GET /api/render?w=400&h=300&v=3.2&bpp=2&colors=3|4[&screen=B] → raw 2bpp
  裸帧判定以「请求里显式带了 bpp / colors」或 screen=B 为准，不再依赖 persona 命名：
  persona 只是看板模式（WEATHER / MY_ADAPTIVE …），默认空串；早先以 persona==DUAL_B
  判断裸帧，导致空 persona 的彩色屏拿到 BMP 被当裸帧解析（表现为屏幕一片红 +
  固件报 stream end early got=15662/30000）。
- 未绑定：返回带配对码的引导图，并置 X-Device-Unbound: 1
- 未注册（无 MAC）：返回重新配网引导图，并置 X-Device-Unregistered: no-mac
"""
import base64
import json
from datetime import UTC, datetime
from typing import Annotated, Optional

from fastapi import APIRouter, Body, Header, Query, Response
from fastapi.responses import JSONResponse

from .data_api import validate_card
from .render import (
    _render_data_card,
    _render_fate_bazi,
    _render_fate_bazi_yun,
    _render_fate_sign,
    _render_fate_ziwei,
    _render_fate_ziwei_yun,
    archive_fate_profile,
    image_to_bmp_bytes,
    image_to_png_bytes,
    image_to_raw_2bpp,
    image_to_raw_4bpp,
    refresh_minutes_from_config,
    render_dual_screen,
    render_error,
    render_unbound,
    render_unregistered,
    resolve_dual_colors,
)
from .settings import settings
from .store import Store

store = Store(settings.database_path)

# 屏模式 → 中文标题。预览时前端只传模式 key（aMode/bMode），以前直接把 key 当
# 标题塞进渲染配置，于是「小悟今日」的品牌行被渲染成 "xiaowu-today"（渲染器按
# 8 字截断 → "xiaowu-t"），看起来像乱码。这里给已知模式一个正经名字。
_MODE_TITLES = {
    "clock": "时钟",
    "xiaowu-today": "小悟今日",
    "welcome": "产品引导",
    "notes": "便签",
    "album": "相册",
    "album-tf": "TF 卡相册",
    "weather": "本地天气",
    "homework": "今日作业",
    "reading": "阅读任务",
    "course": "课程表",
    "calendar": "家庭日程",
    "family": "家庭提醒",
    "family-weather": "天气",
    "family-express-bills": "快递与缴费",
    "family-todos": "家庭待办",
    "family-shopping": "采购清单",
    "family-anniversary": "纪念日",
    "finance-watch": "自选股行情",
    "finance-market": "大盘全景",
    "finance-reco": "推荐股",
    "finance-portfolio": "资金管理看板",
    "finance-gold": "黄金/期货",
    "finance-trend": "行情趋势",
    "finance-sectors": "板块动向",
    "health": "今日健康提醒",
    "health-medication": "用药与饮水",
    "health-plan": "养生计划",
    "health-sleep": "作息与睡眠",
    "office": "工作信息",
    "pomodoro": "专注番茄",
    "dashboard": "总览",
    "fate-bazi": "四柱八字命盘",
    "fate-ziwei": "紫微十二宫",
    "fate-bazi-yun": "八字流运",
    "fate-ziwei-yun": "紫微流运",
    "fate-sign": "流年运势",
    "ziwei": "紫微十二宫（四色）",
}
router = APIRouter(tags=["render"])


def _dual_a_mode(dual_cfg: Optional[dict]) -> str:
    if not isinstance(dual_cfg, dict):
        return ""
    scene_key = str(dual_cfg.get("sceneKey") or "")
    scene = (dual_cfg.get("config") or {}).get(scene_key) or {}
    mode = str((scene.get("a") or {}).get("mode") or "")
    # 与 render.py 一致：系统场景 A 屏未显式配置时默认时钟。
    if not mode and (scene_key or "system") == "system":
        return "clock"
    return mode


def _clock_mode(dual_cfg: Optional[dict], screen: str = "A") -> bool:
    """系统默认时钟版式：只对 A 屏生效，需要每分钟整点拉图换分钟数字。"""
    if str(screen).upper() != "A":
        return False
    return _dual_a_mode(dual_cfg) == "clock"


def _pomodoro_render_headers(mac: str, dual_cfg: Optional[dict]) -> dict[str, str]:
    """给固件的渲染提示头：当前 A 屏版式 + 番茄钟状态/预设。

    固件只在 A 屏版式为 ``pomodoro`` 时把 OK / +/- 映射到番茄钟操作；
    其它场景完全按下发头为空走原来的首页/看板按键逻辑，不会误抢按键。
    """
    headers: dict[str, str] = {}
    a_mode = _dual_a_mode(dual_cfg)
    if a_mode:
        headers["X-A-Mode"] = a_mode
    if a_mode != "pomodoro":
        return headers

    from . import pomodoro as _pm

    scene_key = str((dual_cfg or {}).get("sceneKey") or "")
    scene = ((dual_cfg or {}).get("config") or {}).get(scene_key) or {}
    a_cfg = scene.get("a") or {}
    session = store.get_pomodoro_session(mac)
    preset_key = ""
    status = "idle"
    if session:
        view = _pm.view(session)
        raw_status = str(session.get("status") or _pm.IDLE)
        if raw_status == _pm.PAUSED:
            status = "paused"
        elif raw_status == _pm.RUNNING:
            status = "over" if view.get("over") else "running"
        else:
            status = "idle"
        preset_key = str(session.get("preset_key") or "")
    if not preset_key:
        preset_key = _pm.preset_from_config(a_cfg).key
    headers["X-Pomodoro-Status"] = status
    headers["X-Pomodoro-Preset"] = preset_key
    headers["X-Pomodoro-Presets"] = ",".join(_pm.PRESETS.keys())
    return headers


def _pomodoro_ticking(mac: str, dual_cfg: Optional[dict], screen: str = "A") -> bool:
    """A 屏（黑白快刷）在番茄钟正在计时时需要每分钟刷新，让倒计时数字跳动。

    只对 **A 屏** 生效：B 屏（四色全刷耗时长）只展示今日统计，按自己的刷新周期
    （默认 30 分钟，可由后台「刷新频率」配置）更新，不跟着 A 屏每分钟全刷。
    暂停 / 达标超时 / 停止后返回 False，A 屏也自动回到后台配置的刷新周期。
    """
    if str(screen).upper() != "A":
        return False
    if not isinstance(dual_cfg, dict):
        return False
    try:
        from . import pomodoro as _pm
        scene_key = dual_cfg.get("sceneKey")
        scene = (dual_cfg.get("config") or {}).get(scene_key) or {}
        modes = {str((scene.get(k) or {}).get("mode") or "") for k in ("a", "b")}
        if "pomodoro" not in modes:
            return False
        session = store.get_pomodoro_session(mac)
        if not session or session.get("status") != _pm.RUNNING:
            return False
        return not _pm.view(session)["over"]
    except Exception:  # noqa: BLE001
        return False


def _scene_uses_pomodoro(dual_cfg: Optional[dict]) -> bool:
    if not isinstance(dual_cfg, dict):
        return False
    scene_key = dual_cfg.get("sceneKey")
    scene = (dual_cfg.get("config") or {}).get(scene_key) or {}
    return any(str((scene.get(k) or {}).get("mode") or "") == "pomodoro"
               for k in ("a", "b"))


def _pack_raw(img, colors: int, bpp: int) -> bytes:
    """按面板色数打包原始帧：六色 + bpp>=4 走 4bpp，其余 2bpp。"""
    if bpp >= 4 and colors >= 6:
        return image_to_raw_4bpp(img)
    return image_to_raw_2bpp(img)


@router.post("/api/try/render")
def try_render(
    payload: dict = Body(default_factory=dict),
    w: int = Query(default=400, ge=200, le=800),
    h: int = Query(default=300, ge=150, le=600),
):
    """零注册试出图：贴一段契约 JSON，直接返回 A / B 双屏的真实渲染 PNG。

    这是给「还没决定要不要接入的人」准备的漏斗口：不注册、不发 token、不涉及任何
    设备，只跑一次纯函数渲染。校验结论和出图一起返回，看到的效果与设备一致
    （同一套 `_render_data_card`，不是前端画的示意图）。

    有意不做的两件事：不接受 URL（避免变成任何人可用的 SSRF 跳板），
    也不读设备配置（不泄漏别人的数据）。
    """
    # 契约本身很小（标题 + 最多 6 项），超过这个量级只可能是有人在灌请求体。
    # 这是软防线：真正的大包在网关层掐，这里只挡明显异常的调用。
    if len(json.dumps(payload, ensure_ascii=False)) > 20000:
        return JSONResponse({"verdict": "fail", "error": "内容过长：请只保留屏上要显示的文字"},
                            status_code=413)
    report = validate_card(payload)
    norm = report["normalized"]
    try:
        img_a = _render_data_card(norm, w, h, 2)
        img_b = _render_data_card(norm, w, h, 4)
        images = {
            "a": "data:image/png;base64," + base64.b64encode(image_to_png_bytes(img_a)).decode(),
            "b": "data:image/png;base64," + base64.b64encode(image_to_png_bytes(img_b)).decode(),
        }
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            {"verdict": "fail", "error": f"渲染失败：{exc}", "checks": report["checks"]},
            status_code=422,
        )
    return JSONResponse({
        "verdict": report["verdict"],
        "summary": report["summary"],
        "checks": report["checks"],
        "normalized": norm,
        "images": images,
        "note": "A 屏黑白局部刷新（高频），B 屏三色/四色全刷（低频）；同一份数据两屏共用。",
    })


@router.get("/api/public/apps")
def public_apps() -> JSONResponse:
    """公开作品列表：只暴露上架必需字段，不带 developer_id / 审核备注。

    给「作品墙」用 —— 让还没接入的人先看到别人已经在真机上跑什么，
    比讲十句平台能力有用。
    """
    rows = store.list_published_apps(enabled_only=True)
    keep = ("app_id", "name", "description", "scene", "preview_url", "entry", "published_at")
    apps = [{k: row.get(k) for k in keep} for row in rows]
    return JSONResponse({"count": len(apps), "apps": apps})


@router.get("/api/render")
def render(
    mac: Optional[str] = Query(default=None),
    persona: Optional[str] = Query(default=None),
    w: int = Query(default=400, ge=100, le=1600),
    h: int = Query(default=300, ge=100, le=1200),
    colors: Optional[int] = Query(default=None, ge=2, le=6),
    bpp: Optional[int] = Query(default=None, ge=1, le=4),
    screen: Optional[str] = Query(default=None),
    v: Optional[float] = Query(default=None),
    rssi: Optional[int] = Query(default=None),
    battery: Optional[int] = Query(default=None),
    # 固件 A 屏请求历史上发的是 bat=（见 inksight_client.cc 的 Load），
    # 后端只认 battery，导致黑白屏右上角电量一直画不出来。两个名字都收。
    bat: Optional[int] = Query(default=None),
    x_device_token: Optional[str] = Header(default=None),
):
    # 裸帧（raw）判定：固件走原始帧时会显式带 bpp/colors（见 Load2bpp 与 7.3 寸
    # raw 路径），网页/单色屏预览都不带。screen 参数是显式声明，优先级最高。
    want_raw = bpp is not None or colors is not None
    requested_screen = str(screen or "").strip().upper()
    if requested_screen in ("A", "B"):
        screen = requested_screen
    elif str(persona or "").upper() == "DUAL_B" or want_raw:
        screen = "B"
    else:
        screen = "A"
    if battery is None and bat is not None:
        battery = bat
    # A 屏只有显式带 bpp/colors 时才走裸帧（A 座换成三色/四色屏之后的新固件会带），
    # 老固件的 A 屏请求不带这两个参数，继续返回 1bpp BMP，无需同步升级固件。
    is_raw = screen == "B" or want_raw
    default_colors = 4 if screen == "B" else 2
    bpp = bpp or 2
    colors = colors if colors is not None else default_colors
    start_time = datetime.now(UTC)

    # 1) 无 MAC：未注册引导图
    if not mac:
        guide = render_unregistered(w, h, colors if is_raw else 2)
        if is_raw:
            return Response(content=_pack_raw(guide, colors, bpp), media_type="application/octet-stream",
                            headers={"X-Device-Unregistered": "no-mac",
                                     "X-Panel-Colors": str(colors)})
        return Response(content=image_to_bmp_bytes(guide), media_type="image/bmp",
                        headers={"X-Device-Unregistered": "no-mac", "X-Panel-Colors": "2"})

    mac = mac.strip().upper()
    # 2) 设备未注册（无令牌可领）→ 重新配网引导
    if not store.device_exists(mac):
        guide = render_unregistered(w, h, colors if is_raw else 2)
        if is_raw:
            return Response(content=_pack_raw(guide, colors, bpp), media_type="application/octet-stream",
                            headers={"X-Device-Unregistered": "no-mac",
                                     "X-Panel-Colors": str(colors)})
        return Response(content=image_to_bmp_bytes(guide), media_type="image/bmp",
                        headers={"X-Device-Unregistered": "no-mac", "X-Panel-Colors": "2"})

    # 3) 令牌校验
    if not (x_device_token and store.verify_device_token(mac, x_device_token)):
        return Response(content=b"", status_code=401, media_type="application/octet-stream",
                        headers={"X-Error": "invalid-device-token"})

    # 顺手记一条心跳（固件只拉图、不 POST /heartbeat，避免网页显示离线）
    try:
        store.heartbeat(mac, {"firmware_version": "render", "battery_voltage": v, "rssi": rssi,
                              "runtime_mode": "active"})
    except Exception:  # noqa: BLE001
        pass

    owner = store.get_device_owner(mac)
    # 配置先读出来：引导图也要跟着后台选的那块屏色数走（三色板不该出现黄色）。
    cfg_row = store.get_content_config(mac)
    dual_cfg = cfg_row["config"] if cfg_row else None
    if is_raw:
        # A/B 各自读自己的色数：A 读 screen.aColors，B 读 screen.colors。
        eff_colors, colors_source = resolve_dual_colors(
            dual_cfg, colors, default_colors, screen)
    else:
        eff_colors, colors_source = 2, "mono"
    # 4) 未绑定 → 带配对码引导图
    if owner is None:
        pair_code = store.ensure_claim_code(mac)
        guide = render_unbound(mac, w, h, pair_code, eff_colors)
        # X-Pair-Code 供固件打日志 / 排障用（屏幕上是图，日志里要能读到码）
        headers = {"X-Device-Unbound": "1", "X-Pair-Code": pair_code,
                   "X-Panel-Colors": str(eff_colors),
                   "X-Colors-Source": colors_source}
        if is_raw:
            return Response(content=_pack_raw(guide, eff_colors, bpp), media_type="application/octet-stream", headers=headers)
        return Response(content=image_to_bmp_bytes(guide), media_type="image/bmp", headers=headers)

    # 5) 已绑定 → 渲染双屏内容
    # 未读留言数：设备画面据此叠加「留言 N」徽标，播放后自动消失
    try:
        unread_messages = store.count_unread_messages(mac)
    except Exception:  # noqa: BLE001
        unread_messages = 0

    try:
        img = render_dual_screen(mac, screen, w, h, eff_colors, dual_cfg,
                                 battery=battery if screen == "A" else None,
                                 unread_messages=unread_messages)
        if is_raw:
            out_bytes = _pack_raw(img, eff_colors, bpp)
            out_media = "application/octet-stream"
        else:
            out_bytes = image_to_bmp_bytes(img)
            out_media = "image/bmp"
    except Exception as exc:  # noqa: BLE001
        img = render_error(mac, w, h, eff_colors)
        if is_raw:
            out_bytes = _pack_raw(img, eff_colors, bpp)
            out_media = "application/octet-stream"
        else:
            out_bytes = image_to_bmp_bytes(img)
            out_media = "image/bmp"

    elapsed_ms = int((datetime.now(UTC) - start_time).total_seconds() * 1000)
    # 刷新周期读后台当前场景里该屏的「刷新频率」，不再写死 5 / 30 分钟。
    # 拿不到（老配置没这个字段 / 文案是「随双屏刷新」）就按默认值兜底。
    refresh_minutes, refresh_source = refresh_minutes_from_config(
        dual_cfg, screen, default=5 if screen == "A" else 30)
    # 番茄钟运行中：只把 A 屏（黑白快刷）压到 1 分钟，倒计时数字每分钟跳一次。
    # B 屏四色全刷很慢，按自己的刷新周期（默认 30 分钟）走，不跟着 A 屏全刷。
    if _pomodoro_ticking(mac, dual_cfg, screen):
        refresh_minutes, refresh_source = 1, "pomodoro"
    elif _clock_mode(dual_cfg, screen):
        # 时钟模式：A 屏每分钟整点拉图，分钟变化走差分快刷；B 屏照常按自身周期全刷。
        refresh_minutes, refresh_source = 1, "clock"
    elif screen == "B" and _scene_uses_pomodoro(dual_cfg) and refresh_minutes < 5:
        # 旧配置里 B 屏刷新频率被存成「每 1 分钟」（解析后最小是 2）：
        # 番茄钟场景下强制回落到 30 分钟，避免四色屏每分钟全刷一次。
        refresh_minutes, refresh_source = 30, "pomodoro-b"
    headers = {
        "X-Render-Time-Ms": str(elapsed_ms),
        "X-Mode-Id": str(persona or ""),
        "X-Refresh-Minutes": str(refresh_minutes),
        "X-Refresh-Source": refresh_source,
        # A 屏换了彩色座之后这里不再是固定 2，固件据此打日志核对实际出图色数。
        "X-Panel-Colors": str(eff_colors),
        "X-Colors-Source": colors_source,
    }
    try:
        headers.update(_pomodoro_render_headers(mac, dual_cfg))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[POMODORO] 响应头生成失败 %s: %s", mac, exc)
    if store.consume_pending_refresh(mac):
        headers["X-Pending-Refresh"] = "1"
    return Response(content=out_bytes, media_type=out_media, headers=headers)


@router.get("/api/preview")
def preview(
    mac: Optional[str] = Query(default=None),
    persona: Optional[str] = Query(default=None),
    w: int = Query(default=400, ge=100, le=1600),
    h: int = Query(default=300, ge=100, le=1200),
    colors: int = Query(default=4, ge=2, le=6),
    bpp: int = Query(default=2, ge=1, le=4),
    sceneKey: Optional[str] = Query(default=None),
    aMode: Optional[str] = Query(default=None),
    bMode: Optional[str] = Query(default=None),
    appId: Optional[str] = Query(default=None),
    forceColors: Optional[int] = Query(default=None, ge=2, le=4),
    # 番茄钟配置预览：pomoPreview=1 画「空闲待开始」，pomo* 是当前表单里的预设参数
    # （未保存也立即生效），避免后台改了时长预览却被设备旧会话/旧配置顶掉。
    pomoPreview: int = Query(default=0, ge=0, le=1),
    pomoKey: Optional[str] = Query(default=None),
    pomoName: Optional[str] = Query(default=None),
    pomoFocus: Optional[int] = Query(default=None, ge=1, le=600),
    pomoShort: Optional[int] = Query(default=None, ge=1, le=600),
    pomoLong: Optional[int] = Query(default=None, ge=1, le=600),
    pomoAfter: Optional[int] = Query(default=None, ge=1, le=24),
    x_device_token: Optional[str] = Header(default=None),
):
    """浏览器快照预览：返回 PNG，便于在内容后台/小程序直接核对设备将显示的内容。

    支持即时预览覆盖参数 aMode/bMode/sceneKey：无需保存设备配置，直接按所选屏模式渲染，
    供内容后台「双屏配置」下拉切换模式时即时预览（与设备渲染同源，所见即所得）。

    支持 appId：开发者提交前 / 运营审核前，按「已上线应用 / 沙箱应用」解析出名称、简介、
    场景与入口，渲染该应用在海报卡模式下的真实出图（A 黑白 / B 四色），提前核对设备显示。
    """
    screen = "B" if str(persona or "").upper() == "DUAL_B" else "A"

    # 应用出图预览：按 appId 渲染「已上线应用」海报卡（与固件同源）
    if appId:
        info = store.get_published_app(appId) or store.sandbox_app_raw(appId)
        if not info:
            img = render_error("DEMO", w, h)
            return Response(content=image_to_png_bytes(img), media_type="image/png",
                            headers={"X-Preview-App": "not-found"})
        name = info.get("name") or "已上线应用"
        desc = info.get("description") or ""
        scene = info.get("scene") or "office"
        preview_url = info.get("preview_url") or ""
        if not preview_url:
            build = store.get_sandbox_build(appId)
            preview_url = (build or {}).get("preview_url") or f"/sandbox/{appId}/"
        sk = (sceneKey or scene).strip() or "office"
        override_cfg = {
            "version": 1,
            "sceneKey": sk,
            "screen": {"size": "4.2", "colors": colors, "aColors": colors},
            "config": {
                sk: {
                    "a": {"mode": "published-app", "appId": appId, "title": name, "description": desc,
                          "scene": scene, "source": preview_url},
                    "b": {"mode": "published-app", "appId": appId, "title": name, "description": desc,
                          "scene": scene, "source": preview_url},
                }
            },
        }
        try:
            if screen == "B":
                img = render_dual_screen("DEMO", "B", w, h, colors, override_cfg)
            else:
                img = render_dual_screen("DEMO", "A", w, h, colors, override_cfg)
        except Exception:  # noqa: BLE001
            img = render_error("DEMO", w, h)
        return Response(content=image_to_png_bytes(img), media_type="image/png",
                        headers={"X-Preview-App": appId, "X-Cache-Hit": "0",
                                 "X-Panel-Colors": str(colors)})

    # 即时预览覆盖：按所选模式直接出图（不依赖已保存的设备配置）
    if aMode or bMode or sceneKey:
        sk = (sceneKey or "system").strip() or "system"
        # 系统场景（默认场景）的 A/B 兜底：A 小悟今日首页、B 天气。
        default_a = ("clock" if sk == "system"
                     else "fate-sign" if sk == "fate" else "finance-watch")
        default_b = ("weather" if sk == "system"
                     else "fate-bazi" if sk == "fate" else "finance-trend")
        # 传统文化：现默认 A=星座摘要+流年曲线、B=四柱命盘；只传一侧时按同一体系补齐。
        if sk == "fate":
            if aMode and not bMode:
                if aMode in ("fate-ziwei", "ziwei"):
                    default_b = "fate-ziwei-yun"
                elif aMode in ("fate-sign",):
                    default_b = "fate-bazi"
                else:  # A=四柱八字旧版式 → 配八字流运
                    default_b = "fate-bazi-yun"
            if bMode and not aMode:
                if bMode in ("fate-ziwei-yun", "ziwei", "ziwei-yun"):
                    default_a = "fate-ziwei"
                elif bMode in ("fate-bazi", "bazi"):
                    default_a = "fate-sign"
                elif bMode == "fate-bazi-yun":
                    default_a = "fate-bazi"
                else:
                    default_a = "fate-sign"
        # 用真实 mac 而非 "DEMO"：番茄钟等「按设备状态出图」的模式要读到该设备的会话，
        # 否则后台切到 pomodoro 只会看到一张「未开始」的空卡。
        mac_code = (mac or "DEMO").strip().upper()
        override_cfg = {
            "version": 1,
            "sceneKey": sk,
            # A/B 各自带自己的色数，下游 resolve 才不会互相顶掉。
            "screen": {"size": "4.2", "colors": colors, "aColors": colors},
            "config": {
                sk: {
                    "a": {"mode": (aMode or default_a)},
                    "b": {"mode": (bMode or default_b)},
                }
            },
        }
        # 覆盖只换「版式」（场景 + A/B 模式），设备里已有的内容数据要沿用：
        # 否则后台切到「家庭」预览，日程/待办/购物清单全是空的，看起来像坏了。
        if mac:
            cfg_row = store.get_content_config(mac_code)
            base = ((cfg_row or {}).get("config") or {}) if isinstance(cfg_row, dict) else {}
            if isinstance(base, dict):
                if isinstance(base.get("content"), dict):
                    override_cfg["content"] = base["content"]
                base_scene = base.get("config", {}).get(sk) if isinstance(base.get("config"), dict) else None
                if isinstance(base_scene, dict):
                    for kind, chosen in (("a", aMode), ("b", bMode)):
                        src = base_scene.get(kind)
                        # 只沿用模块/城市/标题这类数据字段，mode 必须听覆盖参数。
                        if chosen and isinstance(src, dict):
                            same_mode = str(src.get("mode") or "") == chosen
                            for key, value in src.items():
                                if key == "mode":
                                    continue
                                # 标题只在「预览的正是该屏已保存模式」时沿用，
                                # 否则切到便签预览也会顶着「小悟今日」的标题。
                                if key == "title" and not same_mode:
                                    continue
                                override_cfg["config"][sk][kind].setdefault(key, value)
        # 番茄钟：把表单当前预设写进 A/B 的 pomodoro 配置；pomoPreview=1 时只画空闲态，
        # 不读设备里可能残留的旧会话（旧会话会让预览永远是「专注结束 00:00」）。
        pomo_override: dict[str, Any] = {}
        if pomoKey:
            pomo_override["key"] = pomoKey
        if pomoName:
            pomo_override["name"] = pomoName
        if pomoFocus is not None:
            pomo_override["focus_minutes"] = pomoFocus
        if pomoShort is not None:
            pomo_override["short_break_minutes"] = pomoShort
        if pomoLong is not None:
            pomo_override["long_break_minutes"] = pomoLong
        if pomoAfter is not None:
            pomo_override["long_break_after"] = pomoAfter
        for kind in ("a", "b"):
            entry = override_cfg["config"][sk][kind]
            if str(entry.get("mode") or "") != "pomodoro":
                continue
            if pomo_override:
                base_p = entry.get("preset") if isinstance(entry.get("preset"), dict) else {}
                entry["preset"] = {**base_p, **pomo_override}
            if pomoPreview:
                entry["preview"] = True
        # 兜底标题：已知模式给中文名，未知模式再退回模式 key（至少不再是截断的乱码）。
        for kind in ("a", "b"):
            entry = override_cfg["config"][sk][kind]
            mode_key = str(entry.get("mode") or "")
            entry.setdefault("title", _MODE_TITLES.get(mode_key, mode_key))
        try:
            if screen == "B":
                img = render_dual_screen(mac_code, "B", w, h, colors, override_cfg)
            else:
                img = render_dual_screen(mac_code, "A", w, h, colors, override_cfg)
        except Exception:  # noqa: BLE001
            img = render_error("DEMO", w, h)
        return Response(content=image_to_png_bytes(img), media_type="image/png",
                        headers={"X-Mode-Id": str(persona or ""), "X-Cache-Hit": "0", "X-Preview-Override": "1",
                                 "X-Panel-Colors": str(colors)})
    if mac:
        mac = mac.strip().upper()
        dual_cfg = None
        unread_messages = 0
        cfg_row = store.get_content_config(mac)
        if cfg_row:
            dual_cfg = cfg_row["config"]
        try:
            unread_messages = store.count_unread_messages(mac)
        except Exception:  # noqa: BLE001
            unread_messages = 0
        # 未绑定也允许预览（展示空态/相册兜底），无需设备令牌
        # 色数与设备取图同源：A 屏读 screen.aColors、B 屏读 screen.colors，
        # 后台各选几色就预览几色。requested 传 None，避免 query 默认的 4 把
        # A 屏压成彩色。
        # forceColors 供后台「切色数即时看效果」用：在配置尚未下发时也能按新色数出图。
        eff_colors, colors_source = resolve_dual_colors(
            dual_cfg, None, 2 if screen == "A" else 4, screen)
        if forceColors is not None:
            eff_colors, colors_source = forceColors, "preview"
        img = render_dual_screen(mac, screen, w, h, eff_colors, dual_cfg,
                                 unread_messages=unread_messages)
        return Response(content=image_to_png_bytes(img), media_type="image/png",
                        headers={"X-Mode-Id": str(persona or ""), "X-Cache-Hit": "0",
                                 "X-Panel-Colors": str(eff_colors),
                                 "X-Colors-Source": colors_source})
    # 无 mac：渲染一张演示图（默认学习场景）
    demo_cfg = _demo_config()
    img = render_dual_screen("DEMO", screen, w, h, colors, demo_cfg)
    return Response(content=image_to_png_bytes(img), media_type="image/png",
                    headers={"X-Mode-Id": str(persona or ""), "X-Cache-Hit": "0",
                             "X-Panel-Colors": str(colors)})


def _demo_config() -> dict:
    """无设备时的演示双屏配置，方便打开预览即有内容。"""
    return {
        "version": 1,
        "sceneKey": "system",
        "screen": {"size": "4.2", "colors": 4, "aColors": 3},
        "config": {
            # 演示默认落在系统场景：与「设备开箱、还没配内容」看到的一致。
            "system": {
                "a": {"mode": "clock", "title": "时钟"},
                "b": {"mode": "weather", "title": "天气"},
            },
            "study": {
                "a": {"mode": "notes", "title": "便签"},
                "b": {"mode": "course", "title": "课程表"},
            }
        },
        "content": {
            "notes": [
                {"text": "今天记得带跳绳", "sender": "家长", "sender_type": "parent", "date": _today()},
                {"text": "数学作业订正第 3 页", "sender": "老师", "sender_type": "teacher", "date": _today()},
            ],
            "courseTable": {
                "enabled": True, "school": "森穹小学", "class_name": "三年级二班",
                "periods": [
                    {"start_hour": 8, "start_minute": 0, "end_hour": 8, "end_minute": 40},
                    {"start_hour": 8, "start_minute": 50, "end_hour": 9, "end_minute": 30},
                    {"start_hour": 10, "start_minute": 0, "end_hour": 10, "end_minute": 40},
                    {"start_hour": 14, "start_minute": 0, "end_hour": 14, "end_minute": 40},
                ],
                "grid": [_weekday_grid()],
            },
        },
    }


def _today() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _weekday_grid() -> list[dict]:
    sample = ["语文", "数学", "英语", "体育"]
    return [{"name": sample[i % len(sample)], "teacher": "王老师", "room": f"{i+1}01"} for i in range(4)]


# ── 传统文化 · 命理排盘 ────────────────────────────────────────
def _fate_profile_of(payload: dict) -> dict:
    """从设备 payload 里取出生信息：优先场景配置，其次内容管理。"""
    fate_cfg = ((payload.get("config") or {}).get("fate") or {})
    profile = fate_cfg.get("profile") or (payload.get("content") or {}).get("fateProfile")
    return profile if isinstance(profile, dict) else {}


@router.get("/api/fate/preview")
def fate_preview(
    screen: str = Query(default="A", description="A=八字四柱盘，B=同体系流运版式"),
    mode: str = Query(default="", description="B 屏版式：fate-bazi-yun / fate-ziwei-yun / ziwei / fate-sign"),
    name: str = Query(default=""),
    gender: str = Query(default="male", description="male / female / 男 / 女"),
    birth: str = Query(default="", description="阳历生日 YYYY-MM-DD"),
    birth_time: str = Query(default="12:00", description="出生钟点 HH:MM，缺省按午时"),
    year: Optional[int] = Query(default=None, description="要看流年的年份，默认明年"),
    colors: int = Query(default=2, ge=2, le=4),
    w: int = Query(default=400, ge=200, le=1200),
    h: int = Query(default=300, ge=150, le=900),
    mac: Optional[str] = Query(default=None, description="带 mac 时用后台已存的档案"),
):
    """命理屏出图（后台表单实时预览 / 语音侧核对）。不读别人的数据，只按传入档案算。"""
    from . import fate as _fate

    profile = {"name": name, "gender": gender, "birth": birth,
               "birth_time": birth_time}
    focus = year
    if mac and not birth:
        row = store.get_content_config(mac.strip().upper())
        payload = (row or {}).get("config") or {}
        profile = _fate_profile_of(payload) or profile
        focus = focus or (payload.get("content") or {}).get("fateFocusYear")
    if mac and not str((profile or {}).get("birth") or "").strip():
        # 设备内容里没存过命理档案 → 用绑定账号的《基本档案》兜底
        fallback = archive_fate_profile(mac)
        if fallback:
            profile = fallback

    data = _fate.compute(profile, focus)
    mac_clean = (mac or "").strip().upper()
    screen_u = str(screen).upper()
    b_mode = str(mode or "").strip().lower()
    if screen_u == "B":
        # B 屏默认与 A 屏「四柱八字」配套：八字流运（大运/流年/流月）；
        # A 屏切到紫微斗数时前端传 mode=fate-ziwei-yun，出紫微流运（大限/流年/四化）。
        if b_mode in ("fate-ziwei-yun", "ziwei-yun"):
            img = _render_fate_ziwei_yun(data, w, h, colors, mac=mac_clean)
        elif b_mode == "ziwei":
            img = _render_fate_ziwei(data, w, h, colors)
        elif b_mode in ("fate-bazi", "bazi"):
            img = _render_fate_bazi(data, w, h, colors, mac=mac_clean)
        elif b_mode == "fate-sign":
            img = _render_fate_sign(data, w, h, colors, mac=mac_clean)
        else:
            img = _render_fate_bazi_yun(data, w, h, colors, mac=mac_clean)
    elif screen_u == "SIGN":
        img = _render_fate_sign(data, w, h, colors, mac=mac_clean)
    elif screen_u == "ZIWEI":
        img = _render_fate_ziwei(data, w, h, colors)
    else:
        img = _render_fate_bazi(data, w, h, colors, mac=mac or "")
    return Response(content=image_to_png_bytes(img), media_type="image/png",
                    headers={"X-Fate-Ok": "1" if data.get("ok") else "0",
                             # header 只能是 latin-1，中文口径不能塞这里
                             "X-Fate-Engine": "lunar-python+iztro-py"})


@router.get("/api/fate/summary")
def fate_summary(
    mac: Optional[str] = Query(default=None),
    year: Optional[int] = Query(default=None),
    birth: str = Query(default=""),
    birth_time: str = Query(default="12:00"),
    gender: str = Query(default="male"),
    name: str = Query(default=""),
):
    """给小悟对话用：一段已经排好盘、口径统一的白话摘要，模型照着念即可。"""
    from . import fate as _fate

    profile = {"name": name, "gender": gender, "birth": birth,
               "birth_time": birth_time}
    focus = year
    if mac:
        row = store.get_content_config(mac.strip().upper())
        payload = (row or {}).get("config") or {}
        stored = _fate_profile_of(payload)
        if stored:
            profile = stored
            focus = focus or (payload.get("content") or {}).get("fateFocusYear")
        if not str((profile or {}).get("birth") or "").strip():
            fallback = archive_fate_profile(mac)
            if fallback:
                profile = fallback

    data = _fate.compute(profile, focus)
    return JSONResponse({
        "ok": bool(data.get("ok")),
        "text": _fate.summary_text(data),
        "engine": data.get("engine", ""),
        "disclaimer": data.get("disclaimer", ""),
        "data": data if data.get("ok") else None,
    })
