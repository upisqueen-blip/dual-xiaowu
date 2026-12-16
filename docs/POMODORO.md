# 专注番茄（Pomodoro）

平台内置场景，**不依赖任何第三方代码**，Apache-2.0。可作为第三方 ISV 接入的参考实现。

- 场景 key：`office` 下的 `pomodoro` 模式（也可在"自由组合"里选）
- 渲染：服务端 PIL 出整图，A/B 双屏各一套版式
- 计时：**绝对时间戳 + 时长**，不存递减秒数

---

## 一、为什么当前按分钟走字

上游 Arduino 工程靠 0.3s 局部刷新实现秒级走字，那是单屏、有线供电的玩法。我们的设备是
双屏 + 电池，且双屏刷新耦合在一起（B 屏四色全刷实测约 20~30 s），所以先按分钟走字：

> 固件事实（2026-12-16 对照 `firmware-dual/main/boards/custom/ssd2683za-s3-epd42/`）：
> A 屏（FPC2 座 CS=GPIO9 / BUSY=GPIO12）实际是 **SSD2683 私有命令集**，不是 SSD1619/1683；
> 驱动文件名 `ssd1619_display.cc` 只是历史命名。它**已经支持差分快刷**：
> 写完整帧 2bpp 时按 `(旧像素<<1)|新像素` 交织，配 `0x50=0x77` + `0xE0=0x00` + `0xA5`
> 快刷波形，实测约 1~2 s；双屏首帧全刷之后 `RefreshDualScreens()` 每轮都传 `partial=true`。
> 但参考代码里的窗口级局刷 `0x83`（只写子区域）**尚未实现**，目前仍每次下发完整
> 400×300 2bpp（30,000 B），靠差分波形只驱动变化像素。
> 真正的节拍瓶颈是固件 `ColorRefreshTask` 的 60 s tick、按 B 屏 `clr_ref_min` 决定整对
> 刷新间隔，以及 A/B 同轮绑定。**2026-12-16 14:50 已把 A/B 刷新解耦**：`EffectiveARefreshMinutes()`
> 读 `a_ref_min`（DUAL_A 响应头 `X-Refresh-Minutes` 回写），`EffectiveRefreshMinutes()` 读 B 屏
> `clr_ref_min`；`RefreshDualAOnly()` / `RefreshDualBOnly()` 各按自己的计时器到点才刷，
> 番茄钟运行中只让 A 屏每分钟快刷，B 屏四色全刷仍按自身周期（默认 30 分钟）。要秒级，仍需
> 把 tick 缩短并实现 0x83 窗口局刷，当前仍按分钟走字。

| | 做法 |
|---|---|
| A 屏显示 | `23:41` 这种**剩余分钟**，不是 `23:41.7` |
| 时间锚点 | 底部的 `09:30 → 09:55`，用户不看表也知道几点结束 |
| 刷新触发 | 分钟数变化才推；阶段切换才整屏刷新 |
| 一天 8 个番茄 | 约 40 次推送，与"每 15 分钟刷一次天气"同一量级 |

## 二、状态模型

会话只存四样东西，其余全部现算：

```
started_at        绝对时间戳（UTC）
duration_s        本段总时长
paused_at         暂停时刻（可空）
paused_total_s    累计暂停秒数
```

由此可推导，且**断电、重启、离线一圈回来都不会走偏**：

```
end_at   = started_at + duration_s + paused_total_s
remaining = end_at - now
```

关键设计：**暂停不改锚点**。暂停只记 `paused_at`，恢复时把这段时长累加进
`paused_total_s`，`started_at` 始终不动。这样"什么时候结束"永远只有一个推导路径，
不会出现两处状态互相打架。

## 三、双屏版式

**A 屏**（黑白，每分钟变一个数字）

```
专注中 · Coding
      23:41          ← 大字号，垂直居中
──────────────────
第 2 / 4 轮         09:30 → 09:55
```

结束后会把提示换成 `按 OK 进入休息`（休息结束为 `按 OK 回到专注`）；在设备上按 OK 会跳过当前超时阶段，进入下一阶段。

![A 屏实际出图](assets/pomodoro-a.png)

**B 屏**（四色，变化更慢）

```
今日专注                    4/4
4 个番茄          1h 40m
──────────────────
▓▓▓▓▓▓░░░░░  2/4
下一轮休息 5 分钟
```

![B 屏实际出图](assets/pomodoro-b.png)

## 四、接口

设备侧（需设备凭证）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/devices/{device_id}/pomodoro/start` | 开始，body 可带 `preset` |
| POST | `.../pause` `.../resume` `.../skip` `.../stop` | 控制 |
| GET | `/api/v1/devices/{device_id}/pomodoro` | 当前状态 + 今日统计 |

手机侧（需用户 Token，校验设备归属）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/mobile/pomodoro/{device_id}` | 查状态 |
| POST | `/api/v1/mobile/pomodoro/{device_id}/{action}` | 同上五个动作 |
| GET | `/api/v1/pomodoro/presets` | 预设列表（公开，无需鉴权） |

内容后台侧（需用户 Token，设备所有者或管理员；内容管理 → 「番茄钟」tab 用的就是这套）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/device/{mac}/pomodoro` | 查状态（含 `state.ticking`、今日统计、预设） |
| POST | `/api/device/{mac}/pomodoro/{action}` | start / pause / resume / skip / stop；body 可带 `preset`（内置 key 或自定义时长 dict） |

开始 / 暂停 / 跳过 / 停止时，后端把会话的 `updated_at` 作为 `pomodoro_rev`
放进 `GET /api/device/{mac}/dual-config` 顶层返回（不碰配置版本 `updated_at`）。
固件每分钟比对版本号：只有 `pomodoro_rev` 变化时只快刷 A 屏（设备按键自己已即时刷过 A，
这条负责手机/网页点开始等远端操作最迟 1 分钟内跟上）；**配置版本** 变了才刷 A/B 双屏。
这样每次按 OK 都不会误触发 B 屏四色全刷。

刷新节奏（A/B 各自独立）：
- `/api/render` 只对 **A 屏** 在会话运行中（未超时）返回 `X-Refresh-Minutes: 1`
  （`X-Refresh-Source: pomodoro`），A 屏黑白快刷的 `MM:SS` 数字每分钟跳一次；暂停 / 达标超时 / 停止后
  A 屏回落到后台配置的刷新周期。
- **B 屏** 不跟随 A 屏每分钟刷新：按自己屏的「刷新频率」走（番茄钟默认「每 30 分钟」，`X-Refresh-Source: pomodoro-b`）；
  旧配置若把 B 存成「每 1 分钟」（解析为 2 分钟），后端会强制回落到 30 分钟，避免四色屏每分钟全刷。
- 固件侧 `ColorRefreshTask` 用 `last_a_refresh_us_` / `last_b_refresh_us_` 分别计时：
  A 到点只走 `RefreshDualAOnly()`（黑白快刷），B 到点只走 `RefreshDualBOnly()`（四色全刷），
  配置版本变化 / 两屏同时到点才走 `RefreshDualScreens()` 一起刷；`pomodoro_rev` 变化只走
  `RefreshDualAOnly()`（若正撞上 B 屏全刷则挂到 `dual_a_pending_`，等 B 结束只补刷 A）。
  这样 A 屏每分钟读秒时，B 屏保持不动，不会出现每分钟 20~30 秒的全刷。
  B 屏是非局刷的四色全刷，严格保持自己的慢周期，不随 A 屏局刷而动。

### 设备端按键（A 屏为番茄钟时生效）

固件在拉取 `DUAL_A` 时从响应头读取当前 A 屏版式与番茄钟状态：
`X-A-Mode`（`pomodoro` 时接管按键）、`X-Pomodoro-Status`（`idle/running/paused/over`）、
`X-Pomodoro-Preset`、`X-Pomodoro-Presets`。设备通过 `X-Device-Token` 调用
`/api/device/{mac}/pomodoro/{action}`（该接口已允许设备令牌，与 dual-config 一致）。

| 按键 | 空闲 idle | 专注 running | 暂停 paused | 时间到 over |
|---|---|---|---|---|
| **OK 短按** | 开始专注（用当前选中预设） | 暂停 | 继续 | 进入休息 / 回到专注（`skip`） |
| **OK 长按** | 返回首页 | 结束本轮专注（`stop`）并返回首页 | 同左 | 结束并返回首页 |
| **+ / -** | 上一个 / 下一个预设（循环 `focus → coding → email`） | 不响应（按键被吃掉，不会误进首页菜单） | 不响应 | 不响应 |

- A 屏空闲/暂停/结束文案已改成按键引导：`按 OK 开始专注`、`按 OK 继续`、`按 OK 进入休息` / `按 OK 回到专注`。
- 按 OK 后固件先 `POST .../pomodoro/{action}`，再只拉一次 `DUAL_A` 做差分快刷（约 1~2 s 就有反馈）；
  B 屏是四色全刷（非局刷），耗时长，严格按自身周期（默认 30 分钟）刷新，不随 A 屏局刷或按键刷新。
- A 屏空闲时用 `stop` + `preset` 把选中预设写回服务端会话（`status=idle`），刷新后标题立即显示新预设名；
  下一次 OK 开始会把当前 `X-Pomodoro-Preset` 放进 `start` 请求体，保证与屏上一致。
- 固件实现在 `firmware-dual/main/boards/custom/ssd2683za-s3-epd42/`：`inksight_client.cc` 的
  `RenderHints` / `PomodoroAction`，`ssd2683za_s3_board.cc` 的 `HandlePomodoroOk` /
  `HandlePomodoroPreset` / `HandleKeyLongOk`。
- 非番茄钟场景不返回这些头（或 `X-A-Mode != pomodoro`），按键保持原有首页/看板行为。

### 配置引导（内容管理 → 番茄钟）

内容管理「番茄钟」tab 顶部已放「怎么用（设备三键）」引导卡片，写清第一次配置步骤：
把 A 屏选「专注番茄」、B 屏选「今日专注统计」（或直接点「把 A/B 双屏切到番茄钟并下发」），
保存后「应用到设备」；下发后设备最迟 1 分钟内刷新。卡片同时说明按键映射、专注中 +/- 不响应、
倒计时为分钟级节拍（不是秒表）。

### 配置预览与空闲态（避免被设备旧会话顶掉）

- 「双屏配置」里的实时预览在 `pomodoro` 模式下会带上当前表单的预设参数
  （`pomoPreview=1`、`pomoKey/pomoName/pomoFocus/pomoShort/pomoLong/pomoAfter`）请求 `/api/preview`；
  后端把预设写进 A/B 的临时配置，并在 `_render_pomodoro` 里按 `preview` 标记**只画空闲待开始画面**，
  不读取设备里可能残留的旧会话（否则上次 25/5 跑到超时的会话会让预览永远是「专注结束 00:00」）。
- 空闲态 A 屏时钟显示设定的专注时长（如 `45:00`），不是 `--:--`；B 屏轮次/下一步提示跟预设走
  （如 `第 1/2 轮`、`休息 15 分钟`），阶段标签为「未开始」。
- B 屏的 `N 个番茄 / N 分钟` 是**今日已完成统计**（`pomodoro_daily`），尚未完成任何一轮时就是 0，
  与设置的专注分钟数无关；设置的时长体现在 A 屏时长、轮次与休息提示上。
- 「已上线应用」里番茄钟卡片的预览也带 `pomoPreview=1`，按已保存配置预览空闲态；
  「内容管理 → 番茄钟」里的「屏幕上此刻的样子」仍按设备实时会话出图（就是设备此刻的画面）。

### 平台内置接入（已上线应用 / 模式下拉）

番茄钟已登记为开放平台的**平台内置接入**，与开发者审核通过的 ISV 应用放在同一份「已上线应用」目录里：

- 后端 `xiaowu_platform/builtin_apps.py` 定义 `BUILTIN_APPS`（`app_id=builtin-pomodoro`、`mode=pomodoro`、
  `titles`/`modules` 按 A/B 屏给出、`refresh=每 1 分钟`、`refresh_b=每 30 分钟`）。`/api/published-apps`
  把内置接入排在最前返回，开发者应用仍带 `mode=published-app`。
- 内容后台「已上线应用」页出现「番茄钟」卡片（标记「平台内置」）：双屏配套接入点一次「设到 A/B 双屏」
  会同时把 A 屏设成「专注番茄」（刷新每 1 分钟）、B 屏设成「今日专注统计」（刷新每 30 分钟），
  避免只设 A 屏后 B 屏还停在旧内容；卡片另有「预览」按钮，可立即看 A/B 屏真实出图
  （`/api/preview` 带 `aMode/bMode=pomodoro`，开发者应用带 `appId`）。
- 「场景中心」对任意预设场景都会列出平台内置接入，双屏配套内置接入同样只给一个「设到 A/B 双屏」按钮；
  「双屏配置 → 模式」下拉也会自动追加内置接入项（场景固有列表已有 `pomodoro` 的办公/自由组合不重复添加）。
- 渲染入口 `render.py` 已把 `mode == "pomodoro"` 的 A/B 判断提到 fate 等场景分支之前，因此任何场景选到番茄钟
  都能正确出图；`/api/preview` 同样即时出图。档案校验里双屏都是番茄钟时不再要求命理/家庭/健康档案。

返回体统一为：

```json
{
  "state": {
    "phase": "focus", "phase_label": "专注中",
    "clock": "23:41", "window": "09:30 → 09:55",
    "progress": 42, "cycle_index": 2, "cycle_total": 4,
    "next_label": "休息 5 分钟", "over": false
  },
  "stats": { "focus_count": 4, "focus_seconds": 6000 }
}
```

## 五、数据契约（给第三方开发者抄）

第三方做同类应用时，不必重复设计状态模型，按下面的契约交数据即可，平台负责渲染：

```json
{
  "title": "专注中 · Coding",
  "items": [
    { "label": "剩余", "value": "23:41", "emphasis": true },
    { "label": "轮次", "value": "第 2 / 4 轮" }
  ],
  "subtitle": "09:30 → 09:55",
  "progress": 42,
  "footer": "下一轮休息 5 分钟",
  "refresh_minutes": 1
}
```

校验规则与完整字段见 [`ISV_DATA_API.md`](./ISV_DATA_API.md)。`refresh_minutes: 1` 是
这个场景的关键——第三方如果把它设成 0（每次请求都刷新），平台会按最省电策略降到 1。

## 六、代码位置

| 文件 | 作用 |
|---|---|
| `xiaowu_platform/pomodoro.py` | 状态机、预设、A/B 视图模型（纯函数，无 IO） |
| `xiaowu_platform/builtin_apps.py` | 平台内置「已上线接入」目录（番茄钟条目） |
| `xiaowu_platform/store.py` | `pomodoro_sessions` / `pomodoro_daily` 两表 + `pomodoro-card` 模板 |
| `xiaowu_platform/console_api.py` | `/api/published-apps` 合并内置接入与开发者应用；番茄钟设备接口 |
| `xiaowu_platform/render.py` | `_render_pomodoro` + `_draw_pomodoro_a/b`（跨场景优先判断） |
| `xiaowu_platform/main.py` | 上面两张表的全部路由 |
| `apps/content-console-cn/app/page.tsx` | 已上线应用 / 场景中心 / 模式下拉 / 番茄钟面板与配置引导 |

## 七、与上游开源项目的关系

产品形态参考了 GitHub 上的 [Rukenshia/pomodoro](https://github.com/Rukenshia/pomodoro)
（ESP32 单屏固件），但**没有任何代码复用**，仅采用「番茄工作法」这一公开方法。

该仓库无 LICENSE（默认保留所有权利），我们向它提交了改进分支作为社区贡献，
该分支与本场景**完全独立**。授权边界见 [`08-community/pomodoro-dual/NOTICE.md`](./08-community/pomodoro-dual/NOTICE.md)。
