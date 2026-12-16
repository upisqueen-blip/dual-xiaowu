"""平台内置的「已上线接入」目录。

这些接入与开发者提交审核通过的 ISV 应用一起出现在内容后台「已上线应用」，
但设备出图不走 _render_published_app 的二维码卡片，而是直接映射到内置模式
（例如 pomodoro）：既能在「已上线应用 / 场景中心」一键设为 A/B 屏，也能在
「双屏配置 → 模式」下拉里直接选。

以后新增内置接入只需往 BUILTIN_APPS 追加一条：
    app_id / name / description / mode
    titles: {"a": A 屏标题, "b": B 屏标题}
    modules: {"a": [A 屏模块], "b": [B 屏模块]}
    refresh: 建议刷新文案（可选）
"""

from __future__ import annotations

from typing import Any

BUILTIN_APPS: list[dict[str, Any]] = [
    {
        "app_id": "builtin-pomodoro",
        "name": "番茄钟",
        "description": "内置专注计时接入：A 屏大字倒计时与阶段，B 屏今日专注统计；设备 OK / 长按 OK / + - 可直接控制。",
        "scene": "通用",
        "preview_url": "",
        "mode": "pomodoro",
        "builtin": True,
        "titles": {"a": "专注番茄", "b": "今日专注统计"},
        "modules": {
            "a": ["阶段", "倒计时", "第几轮", "起止时刻"],
            "b": ["今日番茄数", "专注时长", "进度条", "下一步提示"],
        },
        "refresh": "每 1 分钟",
        "refresh_b": "每 30 分钟",
    },
]


def builtin_apps() -> list[dict[str, Any]]:
    """返回内置接入的副本，避免调用方修改模块级常量。"""
    return [
        {
            **app,
            "titles": dict(app.get("titles") or {}),
            "modules": {k: list(v) for k, v in (app.get("modules") or {}).items()},
        }
        for app in BUILTIN_APPS
    ]


def find_builtin_app(app_id: str) -> dict[str, Any] | None:
    for app in builtin_apps():
        if app.get("app_id") == app_id:
            return app
    return None
