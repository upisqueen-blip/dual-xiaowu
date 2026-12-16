"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell, BookOpen, Boxes, CalendarDays, Check, ChevronDown, CircleUserRound, Cloud, CloudRain, CloudSnow, CloudSun, Sun, Code2, Cpu,   Home,
  AudioLines, History, KeyRound, LayoutDashboard, Link2, ListChecks, LoaderCircle, LogOut, MessageSquare, Mic, MonitorCog, MoreHorizontal,
  NotebookPen, Pause, Play, Plus, RefreshCw, Save, ScanText, Settings2, ShieldCheck, SkipForward, Sparkles, Square, StickyNote, Timer, Trash2, UserCog, Users,
  Image as ImageIcon,
  WalletCards, Truck, Wifi, X, Compass, Lock, LogIn,
  Coins, TrendingUp,
} from "lucide-react";
import { api, authHeaders, BASE_PATH, clearToken, getToken, setToken } from "@/lib/api";
import { formatCapacity, resolveTfCapacity, tfStatusNote } from "@/lib/tf-capacity";

type SceneKey = string;
type NavKey = "dashboard" | "scenes" | "screens" | "content" | "apps" | "financeStocks" | "devices" | "members" | "profile" | "settings" | "guide";
// 番茄钟参数：与后端 pomodoro.Preset 字段一一对应，缺省项由后端回落到内置预设。
type PomodoroPreset = { key?: string; name?: string; focus_minutes?: number; short_break_minutes?: number; long_break_minutes?: number; long_break_after?: number };
type ScreenConfig = { title: string; source: string; refresh: string; modules: string[]; mode?: string; appId?: string; preset?: PomodoroPreset };
// 「已上线应用」目录条目：开发者 ISV 应用（mode=published-app）与平台内置接入
// （builtin=true，mode 直接是双屏模式如 pomodoro）共用一套列表。
type PublishedApp = {
  app_id: string; name: string; description: string; scene: string; preview_url: string;
  mode?: string; builtin?: boolean;
  titles?: { a?: string; b?: string };
  modules?: { a?: string[]; b?: string[] };
  refresh?: string; refresh_b?: string;
};
// 屏幕规格：两块屏尺寸一致（同一块 PCB 的两个座），但面板色数各自独立——
// 允许 A 黑白 + B 四色、A 三色 + B 三色这类组合。色数只影响后端出图版式。
type ScreenSpec = { size: "4.2" | "5.83"; aColors: 2 | 3 | 4; bColors: 2 | 3 | 4 };
const PANEL_COLOR_OPTIONS = [
  { value: 2, label: "黑白（2 色）" },
  { value: 3, label: "黑白红（3 色）" },
  { value: 4, label: "黑白红黄（4 色）" },
] as const;
const panelColorName = (c: number) => (c === 2 ? "黑白" : c === 3 ? "黑白红" : "黑白红黄");

// 兼容历史配置：旧版只有一个 colors（语义固定是 B 屏 FPC2），A 屏当年恒为黑白。
function normalizeScreenSpec(raw: unknown): ScreenSpec | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as { size?: string; colors?: number; aColors?: number; bColors?: number };
  if (s.size !== "4.2" && s.size !== "5.83") return null;
  const pick = (v: unknown, fallback: 2 | 3 | 4): 2 | 3 | 4 => (v === 2 || v === 3 || v === 4 ? v : fallback);
  return {
    size: s.size,
    aColors: pick(s.aColors, 2),
    bColors: pick(s.bColors ?? s.colors, 3),
  };
}
type DualWeatherPreview = { city: string; today_temp: string; current_temp?: string; today_desc: string; today_code?: number; today_low: string; today_high: string; today_humidity?: string; today_wind_dir?: string; today_wind_level?: string; sunrise?: string; sunset?: string; advice?: string; forecast?: { day: string; date: string; temp_range: string; desc: string; code?: number }[]; feels_like?: string | number | null; city_pinyin?: string; solar_term?: string; solar_term_day?: string; updated_at?: string; lunar_date?: string; lunar_year?: string; lunar_zodiac?: string; plate_limit?: string };
type Scene = { name: string; eyebrow: string; desc: string; icon: string; a: ScreenConfig; b: ScreenConfig };
type User = { user_id: number; username: string };
type Device = { mac: string; nickname?: string; role?: string; status?: string; is_online?: boolean; last_seen?: string; owner?: string | null };

const presetScenes: Record<string, Scene> = {
  // 出厂默认场景：设备还没配任何内容时，A 屏时钟（大号时间，每分钟整点局刷）+ B 屏本地天气。
  // 放在第一位，场景中心第一张卡片就是它。
  system: {
    name: "系统", eyebrow: "默认场景", icon: "系", desc: "开箱即用：A 屏时钟（大号时间每分钟局刷）、B 屏本地天气，也能播 TF 卡相册",
    a: { title: "时钟", source: "设备时钟", refresh: "每 1 分钟", mode: "clock", modules: ["时间", "日期星期", "供电/电量"] },
    b: { title: "本地天气", source: "实时天气（按城市）", refresh: "每 30 分钟", mode: "weather", modules: ["实时天气", "三日预报", "日出日落", "生活提示"] },
  },
  family: {
    name: "家庭", eyebrow: "家庭与日程", icon: "家", desc: "让每个人都看见今天的重要安排",
    a: { title: "今日家庭提醒", source: "家庭内容管理", refresh: "每 10 分钟", mode: "family", modules: ["天气", "快递与缴费", "家庭待办", "采购清单", "纪念日"] },
    b: { title: "共享日程", source: "家庭日程（内容管理）", refresh: "每 30 分钟", mode: "family", modules: ["月/周视图", "成员标记", "今日重点", "节假日", "下一项安排"] },
  },
  study: {
    name: "学习", eyebrow: "学生与家庭", icon: "学", desc: "课程、作业和目标始终在视线里",
    a: { title: "作业与便签", source: "后台作业/便签", refresh: "每 5 分钟", modules: ["今日作业", "老师便签", "背词任务", "阅读任务", "完成进度"] },
    b: { title: "课程与目标", source: "课程表/倒计时", refresh: "每 15 分钟", mode: "course", modules: ["课程表", "考试倒计时", "当前课程", "下一节课", "自动切换", "相册"] },
  },
  finance: {
    name: "理财", eyebrow: "行情关注", icon: "财", desc: "快速价格与低频趋势各司其职",
    a: { title: "实时行情", source: "行情数据源", refresh: "每 5 分钟", mode: "finance-watch", modules: ["股票自选", "黄金/期货", "当前价格", "涨跌幅", "交易状态"] },
    b: { title: "行情趋势", source: "趋势聚合", refresh: "每 10 分钟", mode: "finance-trend", modules: ["日内趋势", "日 K 简图", "涨跌排行", "资产概览", "市场摘要"] },
  },
  health: {
    name: "养生", eyebrow: "健康管理", icon: "养", desc: "把日常作息、饮水与运动提醒放在眼前",
    a: { title: "今日健康提醒", source: "后台手动配置", refresh: "每 30 分钟", mode: "health", modules: ["饮水提醒", "用药提醒", "作息建议", "今日步数", "舒展活动"] },
    b: { title: "养生计划", source: "后台手动配置", refresh: "每 12 小时", mode: "health-plan", modules: ["今日饮食", "运动安排", "睡眠目标", "健康小贴士"] },
  },
  office: {
    name: "办公", eyebrow: "专注工作", icon: "办", desc: "工作状态与氛围展示的双屏组合",
    a: { title: "工作信息", source: "后台模块组合", refresh: "每 10 分钟", mode: "office", modules: ["Token 余额", "今日调用", "本月费用", "服务状态", "每日资讯"] },
    b: { title: "办公展示", source: "后台相册/TF 卡", refresh: "每 30 分钟", mode: "album", modules: ["团队照片", "企业海报", "产品宣传", "二维码", "会议室状态"] },
  },
  // 传统文化场景：按后台填的生日现算命盘。A 屏放「星座摘要 + 流年运势曲线」
  // （四柱/大运/流年解读 + 事业/爱情/健康/家庭/学业五维评分与综合分），
  // B 屏放四柱八字命盘主体（四柱/十神/大运/流年解读，四色屏加黄红强调）。
  // 两屏读同一次 fate.compute()；细节追问交给语音（小悟对话）。
  fate: {
    name: "传统文化", eyebrow: "命理排盘", icon: "命", desc: "按生日排盘：A 屏星座摘要与流年运势曲线，B 屏四柱八字命盘",
    a: { title: "流年运势", source: "出生信息（内容管理）", refresh: "每天", mode: "fate-sign", modules: ["星座属相", "四柱摘要", "流年解读", "运势曲线", "综合得分"] },
    b: { title: "四柱八字", source: "出生信息（内容管理）", refresh: "每天", mode: "fate-bazi", modules: ["四柱干支", "十神藏干", "大运", "流年解读"] },
  },
  custom: {
    name: "自由组合", eyebrow: "空白画布", icon: "自", desc: "自由编排的双屏画布：可搭建模块，也能直接编排已上线的应用",
    a: { title: "自由组合 A 屏", source: "用户配置", refresh: "自定义", mode: "custom", modules: ["待办", "天气", "便签"] },
    b: { title: "自由组合 B 屏", source: "用户配置", refresh: "自定义", mode: "calendar", modules: ["日程", "相册", "倒计时"] },
  },
};

// 预设场景为不可变基线；scenes 为「预设 + 用户自定义」合并后的可变映射（运行时由后端自定义场景覆盖/补充）。
let scenes: Record<string, Scene> = { ...presetScenes };

// 传统文化场景的 A/B 体系联动：两块屏必须用同一套解命方法，不能 A 四柱 + B 紫微。
// A 选四柱八字 → B 用八字流运（大运/流年/流月）；
// A 选紫微斗数 → B 用紫微流运（大限/流年/四化），也允许同体系的十二宫四色盘。
const FATE_B_FOR_A: Record<string, string[]> = {
  "fate-bazi": ["fate-bazi-yun", "fate-bazi", "fate-sign"],
  "fate-ziwei": ["fate-ziwei-yun", "ziwei", "fate-sign"],
  // A 摘要 + 曲线：B 默认放命盘主体，也可改八字流运
  "fate-sign": ["fate-bazi", "fate-bazi-yun"],
};
const FATE_B_DEFAULT: Record<string, string> = {
  "fate-bazi": "fate-bazi-yun",
  "fate-ziwei": "fate-ziwei-yun",
  "fate-sign": "fate-bazi",
};
const FATE_B_TITLES: Record<string, string> = {
  "fate-bazi": "四柱八字",
  "fate-bazi-yun": "八字流运",
  "fate-ziwei-yun": "紫微流运",
  ziwei: "紫微命盘",
  "fate-sign": "星座摘要",
};
function fateAKey(aMode: string): string {
  if (aMode === "fate-ziwei" || aMode === "ziwei") return "fate-ziwei";
  if (aMode === "fate-sign") return "fate-sign";
  return "fate-bazi";
}
function fateBCompatible(aMode: string, bMode: string): boolean {
  return (FATE_B_FOR_A[fateAKey(aMode)] || FATE_B_FOR_A["fate-bazi"]).includes(bMode);
}
function fateBModeForA(aMode: string): string {
  return FATE_B_DEFAULT[fateAKey(aMode)] || "fate-bazi-yun";
}

// 场景默认的 A/B 屏 mode，作为兜底避免两侧回落不一致。
function defaultMode(k: SceneKey, kind: "a" | "b"): string {
  const m = kind === "a" ? scenes[k].a.mode : scenes[k].b.mode;
  return m || (kind === "a" ? "notes" : "course");
}

// 用场景默认配置兜底合并已保存的 config：保证每个场景的 A/B 屏都带合法 mode，
// 避免「双屏配置」页回落成「自选行情」而「内容管理」页回落成「便签」的不一致。
function normalizeConfig(saved?: Partial<Record<string, { a?: Partial<ScreenConfig>; b?: Partial<ScreenConfig> }>>): Record<string, { a: ScreenConfig; b: ScreenConfig }> {
  const out: Record<string, { a: ScreenConfig; b: ScreenConfig }> = {};
  // 预设场景用基线兜底合并
  (Object.keys(presetScenes) as string[]).forEach((k) => {
    const base = presetScenes[k];
    const s = (saved?.[k] || {}) as { a?: Partial<ScreenConfig>; b?: Partial<ScreenConfig> };
    out[k] = {
      a: { ...base.a, ...(s.a || {}), mode: s.a?.mode || base.a.mode },
      b: { ...base.b, ...(s.b || {}), mode: s.b?.mode || base.b.mode },
    };
  });
  // 传统文化：B 屏版式必须与 A 屏同体系；旧配置（A 四柱 + B 紫微十二宫）自动归一
  if (out.fate && !fateBCompatible(out.fate.a.mode || "fate-sign", out.fate.b.mode || "")) {
    const bMode = fateBModeForA(out.fate.a.mode || "fate-sign");
    out.fate.b = { ...out.fate.b, mode: bMode, title: FATE_B_TITLES[bMode] || out.fate.b.title };
  }
  // 12-15 内容对调：旧配对 A=四柱八字 + B=星座摘要 → A=流年运势（摘要+曲线）、B=四柱八字命盘
  if (out.fate && (out.fate.a.mode === "fate-bazi" || out.fate.a.mode === "bazi")
      && out.fate.b.mode === "fate-sign") {
    out.fate = {
      a: { ...out.fate.a, mode: "fate-sign", title: "流年运势" },
      b: { ...out.fate.b, mode: "fate-bazi", title: FATE_B_TITLES["fate-bazi"] },
    };
  }
  // 自定义场景：saved 中存在的键也保留（避免刷新后丢配置），缺省用当前 scenes 映射兜底
  (Object.keys(saved || {}) as string[]).forEach((k) => {
    if (out[k]) return;
    const base = scenes[k] || { a: { title: k, source: "", refresh: "", modules: [] }, b: { title: k, source: "", refresh: "", modules: [] } };
    const s = (saved?.[k] || {}) as { a?: Partial<ScreenConfig>; b?: Partial<ScreenConfig> };
    out[k] = {
      a: { ...base.a, ...(s.a || {}), mode: s.a?.mode || base.a.mode },
      b: { ...base.b, ...(s.b || {}), mode: s.b?.mode || base.b.mode },
    };
  });
  return out;
}

// auth: true 表示「必须有账号才有意义」的菜单。未登录时一律不渲染，
// 避免访客看到一整列点进去全是空态的入口。
const navItems: { key: NavKey; label: string; icon: typeof Home; auth?: boolean }[] = [
  { key: "dashboard", label: "总览", icon: LayoutDashboard },
  { key: "scenes", label: "场景中心", icon: Sparkles },
  { key: "screens", label: "双屏配置", icon: MonitorCog },
  { key: "content", label: "内容管理", icon: NotebookPen },
  { key: "apps", label: "已上线应用", icon: Boxes },
  { key: "devices", label: "设备管理", icon: Cpu, auth: true },
  { key: "profile", label: "个人信息", icon: UserCog, auth: true },
  { key: "settings", label: "系统配置", icon: Settings2, auth: true },
  { key: "guide", label: "配置引导", icon: Compass },
];

const developerCenterUrl = process.env.NEXT_PUBLIC_DEVELOPER_CENTER_URL || "/";

export default function DualConsole() {
  const [nav, setNav] = useState<NavKey>("dashboard");
  const [sceneKey, setSceneKey] = useState<SceneKey>("system");
  const [deviceMac, setDeviceMac] = useState("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authOpen, setAuthOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [toast, setToast] = useState("");
  const [savedAt, setSavedAt] = useState("");
  // 新手引导用的两个真实信号：用户是否主动换过场景、是否真的下发过。
  // 存 localStorage 是为了刷新页面后不倒退（后端没有「是否下发过」的字段）。
  // 初始值必须与服务端渲染一致（false / 空），进 useEffect 再回填，避免水合不一致。
  const [scenePicked, setScenePicked] = useState(false);
  const [appliedAt, setAppliedAt] = useState("");
  const [sceneTick, setSceneTick] = useState(0);
  const [customSceneKeys, setCustomSceneKeys] = useState<string[]>([]);
  const [config, setConfig] = useState<Record<SceneKey, { a: ScreenConfig; b: ScreenConfig }>>(() =>
    Object.fromEntries(Object.entries(scenes).map(([k, v]) => [k, { a: v.a, b: v.b }])) as Record<SceneKey, { a: ScreenConfig; b: ScreenConfig }>,
  );
  const [content, setContent] = useState<ContentState>(() => makeDefaultContent());
  // 屏幕规格（A/B 尺寸一致，色彩各自独立）：
  // size = 4.2" / 5.83"；aColors/bColors = 2(黑白) / 3(黑白红) / 4(黑白红黄)。
  // 后台按各自色数出图，与固件编译期宏解耦——换屏只需改这里。
  const [screen, setScreen] = useState<ScreenSpec>({ size: "4.2", aColors: 3, bColors: 3 });
  // 三份档案（基本 / 家庭 / 健康）放到顶层：场景中心、双屏配置、内容管理选到相关模式时，
  // 先判断对应档案是否就绪，缺了就直接引导到「个人信息」展开对应卡片填写。
  const [archive, setArchive] = useState<UserArchive>(EMPTY_ARCHIVE);
  const [archiveFocus, setArchiveFocus] = useState<{ section: ArchiveSection; tick: number } | null>(null);
  useEffect(() => {
    if (!user) { setArchive(EMPTY_ARCHIVE); return; }
    let alive = true;
    api<{ archive?: unknown }>("/api/user/archive")
      .then((r) => { if (alive) setArchive(normalizeClientArchive(r.archive)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [user]);
  function fixArchive(section: ArchiveSection) {
    setArchiveFocus({ section, tick: Date.now() });
    setNav("profile");
  }

  const scene = scenes[sceneKey];
  const selectedDevice = devices.find((d) => d.mac === deviceMac) || devices[0];

  // 未登录 → 只留「能看、能配、能预览」的菜单，账号级入口全部收起。
  const visibleNav = useMemo(() => navItems.filter((i) => !i.auth || !!user), [user]);
  const hiddenNavCount = navItems.length - visibleNav.length;
  // 退出登录或会话失效时，若正停在受保护页面，退回总览，避免路由停在空态上。
  useEffect(() => {
    if (user) return;
    if (navItems.some((i) => i.key === nav && i.auth)) setNav("dashboard");
  }, [user, nav]);

  // 后台（或本地草稿）里保存过的 content 只覆盖它实际带了字段，未带字段沿用
  // 当前值——避免旧版本配置把新增字段清空。
  function applySavedContent(saved: Record<string, unknown> | undefined | null) {
    if (!saved || typeof saved !== "object") return;
    setContent((prev) => ({
      courseTable: saved.courseTable && typeof saved.courseTable === "object"
        ? { ...prev.courseTable, ...(saved.courseTable as CourseTable) }
        : prev.courseTable,
      notes: Array.isArray(saved.notes) ? (saved.notes as ContentState["notes"]) : prev.notes,
      homework: Array.isArray(saved.homework) ? (saved.homework as ContentState["homework"]) : prev.homework,
      reading: Array.isArray(saved.reading) ? (saved.reading as ContentState["reading"]) : prev.reading,
      album: saved.album && Array.isArray((saved.album as { photos?: unknown[] }).photos)
        ? (saved.album as ContentState["album"])
        : prev.album,
      bills: Array.isArray(saved.bills) ? (saved.bills as ContentState["bills"]) : prev.bills,
      express: Array.isArray(saved.express) ? (saved.express as ContentState["express"]) : prev.express,
      familySchedule: Array.isArray(saved.familySchedule) ? (saved.familySchedule as ContentState["familySchedule"]) : prev.familySchedule,
      familyShopping: Array.isArray(saved.familyShopping) ? (saved.familyShopping as ContentState["familyShopping"]) : prev.familyShopping,
      familyAnniversaries: Array.isArray(saved.familyAnniversaries) ? (saved.familyAnniversaries as ContentState["familyAnniversaries"]) : prev.familyAnniversaries,
      familyMembers: Array.isArray(saved.familyMembers)
        ? (saved.familyMembers as (string | FamilyMember)[])
            .map((member) => typeof member === "string"
              ? ({ name: member, role: "member" as const })
              : ({ name: member.name, role: member.role === "admin" ? "admin" as const : "member" as const }))
            .filter((member) => !!member.name)
        : prev.familyMembers,
      weatherCity: typeof saved.weatherCity === "string" ? (saved.weatherCity as string) : prev.weatherCity,
    }));
  }

  useEffect(() => {
    const raw = localStorage.getItem("xiaowu_dual_config");
    setScenePicked(localStorage.getItem("xiaowu_scene_picked") === "1");
    setAppliedAt(localStorage.getItem("xiaowu_applied_at") || "");
    if (raw) {
      try {
        const saved = JSON.parse(raw);
        if (saved.sceneKey && scenes[saved.sceneKey as SceneKey]) setSceneKey(saved.sceneKey);
        if (saved.config) setConfig(() => normalizeConfig(saved.config));
        if (saved.deviceMac) setDeviceMac(saved.deviceMac);
        if (saved.content) applySavedContent(saved.content);
        if (saved.screen) {
          const spec = normalizeScreenSpec(saved.screen);
          if (spec) setScreen(spec);
        }
      } catch { /* ignore damaged local draft */ }
    }
    void bootstrap();
  }, []);

  async function bootstrap() {
    if (!getToken()) { setLoading(false); return; }
    try {
      const me = await api<User>("/api/auth/me");
      setUser(me);
      await loadDevices();
      await loadUserScenes();
    } catch {
      clearToken();
    } finally { setLoading(false); }
  }

  // 选中设备后回填服务器上已保存的整份配置（场景 / A·B 屏内容 / 共享内容 /
  // 屏幕规格）。旧实现只回填 screen，于是换浏览器或清掉 localStorage 后，
  // 页面会退回默认场景并显示「尚未配置」，而设备其实按后台旧配置在出图。
  useEffect(() => {
    const mac = selectedDevice?.mac;
    if (!mac || !getToken()) return;
    let cancelled = false;
    void (async () => {
      try {
        const r = await api<{
          config?: {
            sceneKey?: string;
            config?: Record<string, { a?: Partial<ScreenConfig>; b?: Partial<ScreenConfig> }>;
            content?: Record<string, unknown>;
            screen?: { size?: string; colors?: number; aColors?: number; bColors?: number };
          } | null;
        }>(`/api/device/${encodeURIComponent(mac)}/dual-config`);
        const saved = r?.config;
        if (cancelled || !saved) return;
        if (saved.sceneKey && scenes[saved.sceneKey as SceneKey]) {
          setSceneKey(saved.sceneKey as SceneKey);
          // 服务器上存的不是出厂默认场景，说明用户确实选过（换浏览器也认）。
          if (saved.sceneKey !== "system") {
            setScenePicked(true);
            localStorage.setItem("xiaowu_scene_picked", "1");
          }
        }
        if (saved.config) setConfig(() => normalizeConfig(saved.config));
        if (saved.content) applySavedContent(saved.content);
        const spec = normalizeScreenSpec(saved.screen);
        if (spec) setScreen(spec);
      } catch { /* 离线或未登录时继续用本地草稿 */ }
    })();
    return () => { cancelled = true; };
  }, [selectedDevice?.mac]);

  async function loadDevices() {
    try {
      const result = await api<{ devices?: Device[] }>("/api/user/devices");
      const list = result.devices || [];
      setDevices(list);
      setDeviceMac((current) => current || list[0]?.mac || "");
    } catch (error) { notify((error as Error).message); }
  }

  // 加载当前用户的「自定义场景」（后端持久化），合并进 scenes 映射并补齐 config 条目。
  async function loadUserScenes() {
    if (!getToken()) return;
    try {
      const r = await api<{ scenes: { scene_key: string; name: string; eyebrow: string; desc: string; icon: string }[] }>("/api/scenes");
      const map: Record<string, Scene> = {};
      for (const s of r.scenes || []) {
        const base: Scene = {
          name: s.name, eyebrow: s.eyebrow || "自定义场景", icon: s.icon || "自", desc: s.desc || "",
          a: { title: `${s.name} · A 屏`, source: "用户配置", refresh: "自定义", mode: "custom", modules: [] },
          b: { title: `${s.name} · B 屏`, source: "用户配置", refresh: "自定义", mode: "calendar", modules: [] },
        };
        map[s.scene_key] = base;
      }
      scenes = { ...presetScenes, ...map };
      setCustomSceneKeys(Object.keys(map));
      setConfig((prev) => {
        const next: Record<string, { a: ScreenConfig; b: ScreenConfig }> = { ...prev };
        for (const k of Object.keys(map)) if (!next[k]) next[k] = { a: { ...map[k].a }, b: { ...map[k].b } };
        return next;
      });
      setSceneTick((t) => t + 1);
    } catch (error) { notify((error as Error).message); }
  }

  async function createUserScene(data: { name: string; eyebrow?: string; desc?: string; icon?: string }) {
    const r = await api<{ scene: { scene_key: string; name: string } }>("/api/scenes", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: data.name, eyebrow: data.eyebrow || "", desc: data.desc || "", icon: data.icon || "自" }),
    });
    await loadUserScenes();
    notify(`已创建场景「${r.scene.name}」`);
  }

  async function deleteUserScene(key: string) {
    await api(`/api/scenes/${encodeURIComponent(key)}`, { method: "DELETE" });
    await loadUserScenes();
    notify("已删除自定义场景");
  }


  function notify(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(""), 2600);
  }

  function chooseScene(key: SceneKey) {
    setSceneKey(key);
    setScenePicked(true);
    localStorage.setItem("xiaowu_scene_picked", "1");
    const need = archiveSectionFor(key);
    if (need && !archiveReady(archive, need)) {
      notify(`已切到${scenes[key].name}场景：还需要先完善《${ARCHIVE_SECTION_LABEL[need]}》（${ARCHIVE_REQUIREMENT[need].need}）`);
    } else {
      notify(`已切换到${scenes[key].name}场景，保存后同步到设备`);
    }
  }

  function markApplied() {
    const label = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    setAppliedAt(label);
    localStorage.setItem("xiaowu_applied_at", label);
  }

  function updateScreen(screen: "a" | "b", patch: Partial<ScreenConfig>) {
    setConfig((all) => {
      const cur = all[sceneKey];
      const next: { a: ScreenConfig; b: ScreenConfig } = {
        ...cur,
        [screen]: { ...cur[screen], ...patch },
      };
      // 传统文化：A 屏切到另一套体系（或切到「流年运势」而 B 还是纯摘要）时，
      // B 屏自动跟着切到配套版式
      if (sceneKey === "fate" && screen === "a" && patch.mode && patch.mode !== cur.a.mode) {
        if (!fateBCompatible(patch.mode, next.b.mode || "")
            || (patch.mode === "fate-sign" && next.b.mode === "fate-sign")) {
          const bMode = fateBModeForA(patch.mode);
          next.b = { ...next.b, mode: bMode, title: FATE_B_TITLES[bMode] || next.b.title };
        }
      }
      return { ...all, [sceneKey]: next };
    });
  }

  function buildPayload(configOverride: Record<string, { a: ScreenConfig; b: ScreenConfig }> = config) {
    // `colors` 继续写 B 屏色数：旧后端/小程序/第三方只认这个字段，必须保持语义不变；
    // aColors/bColors 是新字段，供后端分别决定 A/B 两块屏的版式。
    const screenPayload = {
      size: screen.size,
      colors: screen.bColors,
      aColors: screen.aColors,
      bColors: screen.bColors,
    };
    // 传统文化：基本档案是最新来源；内容里的命理档案还没填生日时用基本档案补齐
    const basicBirth = (archive.basic?.birth || "").trim();
    const effectiveContent = sceneKey === "fate" && basicBirth && !(content.fateProfile || {}).birth
      ? { ...content, fateProfile: fateProfileFromBasic(archive.basic) }
      : content;
    return { version: 1, sceneKey, config: configOverride, content: effectiveContent, screen: screenPayload, deviceMac: selectedDevice?.mac || "", savedAt: new Date().toISOString() };
  }
  async function saveConfiguration() {
    const payload = buildPayload();
    localStorage.setItem("xiaowu_dual_config", JSON.stringify(payload));
    setSavedAt(new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }));
    // 关键：「保存」必须落库。旧实现只写 localStorage，于是页面预览是新场景、
    // 后台库还是上一次的配置，设备自然按旧配置出图（表现为"后台改了设备没变"）。
    if (!selectedDevice || !getToken()) {
      notify(selectedDevice
        ? `已保存 ${selectedDevice.nickname || selectedDevice.mac} 的双屏模式（本地，登录后才同步后台）`
        : "双屏模式已保存为本地模式");
      return;
    }
    try {
      await api(`/api/device/${encodeURIComponent(selectedDevice.mac)}/dual-config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      notify(`已保存到后台：${selectedDevice.nickname || selectedDevice.mac}（设备将自动刷新）`);
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "网络错误";
      notify(`已保存到本地，但同步后台失败：${msg}`);
    }
  }
  async function applyToDevice() {
    if (!selectedDevice) { notify("请先在设备管理绑定并选择一台设备"); return; }
    // 按当前场景 + A/B 屏模式判断所需档案；没填就不让下发，先把对应档案补上
    const need = archiveSectionFor(sceneKey, [config[sceneKey]?.a?.mode, config[sceneKey]?.b?.mode]);
    if (need && !archiveReady(archive, need)) {
      notify(`当前「${scenes[sceneKey]?.name || sceneKey}」场景需要先完善《${ARCHIVE_SECTION_LABEL[need]}》（${ARCHIVE_REQUIREMENT[need].need}）`);
      fixArchive(need);
      return;
    }
    const payload = buildPayload();
    localStorage.setItem("xiaowu_dual_config", JSON.stringify(payload));
    setSavedAt(new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }));
    try {
      await api(`/api/device/${encodeURIComponent(selectedDevice.mac)}/dual-config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const colorLabel = `A 屏${panelColorName(screen.aColors)} / B 屏${panelColorName(screen.bColors)}`;
      markApplied();
      notify(`已保存并下发：${colorLabel}渲染（${selectedDevice.nickname || selectedDevice.mac}），设备最迟 1 分钟内刷新，先 A 屏再 B 屏`);
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "网络错误";
      notify(`下发失败：${msg}（本地模式已保存）`);
    }
  }

  // 内容管理「番茄钟」tab：把当前场景的 A/B 双屏都切到番茄钟并下发。
  // 直接用本地拼好的 nextConfig 落库，避免 setConfig 异步导致保存到旧配置。
  async function showPomodoroOnScreen() {
    const cur = config[sceneKey];
    const nextScene: { a: ScreenConfig; b: ScreenConfig } = {
      a: { ...cur.a, mode: "pomodoro", title: "专注番茄", source: "番茄钟（内容管理）", refresh: "每 1 分钟",
           modules: ["阶段", "倒计时", "第几轮", "起止时刻"] },
      b: { ...cur.b, mode: "pomodoro", title: "今日专注统计", source: "番茄钟（内容管理）", refresh: "每 30 分钟",
           modules: ["今日番茄数", "专注时长", "进度条", "下一步提示"] },
    };
    const nextConfig = { ...config, [sceneKey]: nextScene };
    setConfig(nextConfig);
    const payload = buildPayload(nextConfig);
    localStorage.setItem("xiaowu_dual_config", JSON.stringify(payload));
    setSavedAt(new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }));
    if (!selectedDevice || !getToken()) {
      notify("已把双屏切到番茄钟（本地预览），登录并选择设备后才会下发到屏幕");
      return;
    }
    try {
      await api(`/api/device/${encodeURIComponent(selectedDevice.mac)}/dual-config`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      markApplied();
      notify("已把双屏切到番茄钟并下发：A 屏大字倒计时（每分钟快刷），B 屏今日专注统计（四色全刷，按自身周期 30 分钟）");
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "网络错误";
      notify(`双屏切换失败：${msg}`);
    }
  }

  async function assignPublishedApp(screen: "a" | "b", app: PublishedApp) {
    const cur = config[sceneKey];
    // 平台内置接入（如番茄钟）：直接映射成内置模式，而不是 published-app 卡片。
    const isBuiltinMode = !!app.builtin && !!app.mode && app.mode !== "published-app";
    // 番茄钟这类双屏配套内置接入：A/B 标题都有，点一次要同时把两块屏都切过去，
    // 否则只设 A 屏会出现「A 番茄钟、B 还是旧命盘」的错配。
    const isPair = isBuiltinMode && !!app.titles?.a && !!app.titles?.b;
    const patchFor = (s: "a" | "b"): Partial<ScreenConfig> => isBuiltinMode ? {
      mode: app.mode,
      appId: undefined,
      title: app.titles?.[s] || app.name,
      source: `${app.name}（平台内置）`,
      refresh: (s === "b" ? (app.refresh_b || app.refresh) : app.refresh) || "每 30 分钟",
      modules: app.modules?.[s] || [],
    } : {
      mode: "published-app",
      appId: app.app_id,
      title: app.name,
      source: app.preview_url,
      refresh: "每次唤醒",
      modules: [],
    };
    const nextScene: { a: ScreenConfig; b: ScreenConfig } = isPair
      ? { a: { ...cur.a, ...patchFor("a") }, b: { ...cur.b, ...patchFor("b") } }
      : { ...cur, [screen]: { ...cur[screen], ...patchFor(screen) } };
    const nextConfig = { ...config, [sceneKey]: nextScene };
    setConfig(nextConfig);
    // 用 nextConfig 同步拼 payload，避免旧实现 setState 还没生效就保存/下发上一版配置。
    const payload = buildPayload(nextConfig);
    localStorage.setItem("xiaowu_dual_config", JSON.stringify(payload));
    setSavedAt(new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }));
    const label = isPair ? "A/B 双屏" : screen.toUpperCase();
    if (!selectedDevice || !getToken()) {
      notify(isBuiltinMode
        ? `已在本地将「${app.name}」设为 ${label}（登录并选择设备后才会下发到屏幕）`
        : `已在本地将「${app.name}」配置到 ${label} 屏（登录并选择设备后才会下发）`);
      return;
    }
    try {
      await api(`/api/device/${encodeURIComponent(selectedDevice.mac)}/dual-config`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      markApplied();
      notify(isBuiltinMode
        ? (isPair
          ? `已将「${app.name}」设到 A/B 双屏并下发（A 屏 ${app.titles?.a || app.name} / B 屏 ${app.titles?.b || app.name}），设备最迟 1 分钟内刷新`
          : `已将「${app.name}」设为 ${label} 并下发（${app.titles?.[screen] || app.name}），设备最迟 1 分钟内刷新`)
        : `已将「${app.name}」配置到 ${label} 屏，已下发到设备`);
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "网络错误";
      notify(`「${app.name}」已保存到本地，但下发失败：${msg}`);
    }
  }

  function logout() {
    clearToken(); setUser(null); setDevices([]); setDeviceMac(""); notify("已退出登录");
  }

  function handleGuideStep(i: number) {
    if (i === 0) { window.open(developerCenterUrl, "_blank"); }
    else if (i === 1) { setNav("apps"); }
    else if (i === 2) { setNav("scenes"); }
  }

  const title = { dashboard: "设备总览", scenes: "场景中心", screens: "双屏配置", content: "内容管理", apps: "已上线应用", financeStocks: "理财自选", devices: "设备管理", members: "设备管理", profile: "个人信息", settings: "系统配置", guide: "配置引导" }[nav];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand"><img className="brand-mark xw-header-logo" src={`${BASE_PATH}/xiaowuai-logo-horizontal.svg`} alt="小悟 AI"/></div>
        <div className="nav-label">工作台</div>
        <nav>
          {visibleNav.map((item) => <button key={item.key} className={nav === item.key ? "active" : ""} onClick={() => setNav(item.key)}><item.icon size={18}/>{item.label}{item.key === "devices" && devices.length > 0 ? <em>{devices.length}</em> : null}</button>)}
          {!user && hiddenNavCount > 0 ? <button className="nav-note" onClick={() => setAuthOpen(true)}><Lock size={13}/><span>设备管理、系统配置等 {hiddenNavCount} 项<br/>登录后可用</span></button> : null}
          <a className="developer-link" href={developerCenterUrl}><Code2 size={18}/>开发者中心</a>
        </nav>
        <div className="sidebar-foot">
          <div className="hardware-map"><span><i className="dot-a"/>A 屏 · FPC1</span><small>黑白 / 三色 / 四色</small></div>
          <div className="hardware-map"><span><i className="dot-b"/>B 屏 · FPC2</span><small>黑白 / 三色 / 四色</small></div>
          <div className="profile">
            <CircleUserRound size={28}/><div><b>{user?.username || "未登录"}</b><span>{user ? "设备管理员" : "登录后管理设备"}</span></div>
            {user ? <button className="profile-exit" aria-label="退出登录" title="退出登录" onClick={logout}><LogOut size={15}/><span>退出</span></button> : <button className="profile-exit" onClick={() => setAuthOpen(true)}><LogIn size={15}/><span>登录</span></button>}
          </div>
        </div>
      </aside>

      <main>
        <header className="topbar">
          <div><span className="crumb">双屏后台 / {title}</span><h1>{title}</h1></div>
          <div className="top-actions">
            {selectedDevice ? <div className="device-select"><span className={selectedDevice.is_online ? "online" : "offline"}/><select value={selectedDevice.mac} onChange={(e) => setDeviceMac(e.target.value)}>{devices.map((d) => <option key={d.mac} value={d.mac}>{d.nickname || "双屏设备"} · {d.mac.slice(-5)}</option>)}</select><ChevronDown size={14}/></div> : null}
            <button className="icon-button" aria-label="通知"><Bell size={18}/></button>
            {user ? <button className="button soft" onClick={() => setPairOpen(true)}><Plus size={16}/>绑定设备</button> : <button className="button primary" onClick={() => setAuthOpen(true)}>登录后台</button>}
          </div>
        </header>

        <div className="content">
          {loading ? <div className="loading"><LoaderCircle className="spin"/>正在连接 小悟AI…</div> : null}
          {!loading && nav === "dashboard" ? <Dashboard user={user} devices={devices} sceneKey={sceneKey} selectedDevice={selectedDevice} setNav={setNav} openAuth={() => setAuthOpen(true)} openPair={() => setPairOpen(true)} scenePicked={scenePicked} appliedAt={appliedAt} aRefresh={config[sceneKey]?.a?.refresh || ""} bRefresh={config[sceneKey]?.b?.refresh || ""} /> : null}
          {!loading && nav === "scenes" ? <SceneCenter selected={sceneKey} choose={chooseScene} openConfig={() => setNav("screens")} onAssign={assignPublishedApp} hasDevice={!!selectedDevice} notify={notify} customSceneKeys={customSceneKeys} onCreate={createUserScene} onDelete={deleteUserScene} loggedIn={!!user} archive={archive} onFixArchive={fixArchive} /> : null}
          {!loading && nav === "screens" ? <ScreenEditor scene={scene} sceneKey={sceneKey} value={config[sceneKey]} update={updateScreen} save={saveConfiguration} savedAt={savedAt} content={content} apply={applyToDevice} hasDevice={!!selectedDevice} deviceMac={selectedDevice?.mac || ""} screen={screen} setScreen={setScreen} archive={archive} onFixArchive={fixArchive} /> : null}
          {!loading && nav === "content" ? <ContentStudio content={content} setContent={setContent} save={saveConfiguration} savedAt={savedAt} notify={notify} apply={applyToDevice} hasDevice={!!selectedDevice} deviceMac={selectedDevice?.mac || ""} screen={screen} sceneKey={sceneKey} aMode={config[sceneKey].a.mode || defaultMode(sceneKey, "a")} bMode={config[sceneKey].b.mode || defaultMode(sceneKey, "b")} user={user} device={selectedDevice} archive={archive} onFixArchive={fixArchive} showPomodoroOnScreen={showPomodoroOnScreen} /> : null}
          {!loading && nav === "apps" ? <PublishedApps onAssign={assignPublishedApp} hasDevice={!!selectedDevice} notify={notify} screen={screen} deviceMac={selectedDevice?.mac || ""} sceneKey={sceneKey} /> : null}
          {!loading && nav === "guide" ? <ConfigGuide onStep={handleGuideStep} /> : null}
          {!loading && nav === "financeStocks" ? <FinanceWatchlist user={user} notify={notify} device={selectedDevice} /> : null}
          {!loading && nav === "devices" ? <DeviceManager devices={devices} user={user} refresh={loadDevices} openAuth={() => setAuthOpen(true)} openPair={() => setPairOpen(true)} notify={notify} choose={(mac) => { setDeviceMac(mac); setNav("screens"); }} /> : null}
          {!loading && nav === "members" ? <DeviceManager devices={devices} user={user} refresh={loadDevices} openAuth={() => setAuthOpen(true)} openPair={() => setPairOpen(true)} notify={notify} choose={(mac) => { setDeviceMac(mac); setNav("screens"); }} /> : null}
          {!loading && nav === "profile" ? <ProfilePanel user={user} notify={notify} content={content} setContent={setContent} save={saveConfiguration} apply={applyToDevice} hasDevice={!!selectedDevice} archive={archive} setArchive={setArchive} focus={archiveFocus} /> : null}
          {!loading && nav === "settings" ? <ServiceConfigPanel user={user} notify={notify} /> : null}
        </div>
      </main>

      {authOpen ? <AuthModal onClose={() => setAuthOpen(false)} onSuccess={async (nextUser) => { setUser(nextUser); setAuthOpen(false); await loadDevices(); notify(`欢迎回来，${nextUser.username}`); }} /> : null}
      {pairOpen ? <PairModal onClose={() => setPairOpen(false)} onSuccess={async () => { setPairOpen(false); await loadDevices(); notify("设备绑定成功"); }} /> : null}
      {toast ? <div className="toast"><Check size={16}/>{toast}</div> : null}
    </div>
  );
}

// 「刷新频率」下拉里只有带数字+周期的文案才会被后端解析成分钟数（见后端
// parse_refresh_minutes）。「随双屏刷新 / 每次唤醒 / 自定义」都不带周期，
// 新手引导据此判断用户到底设没设过。
function isScheduledRefresh(text?: string) {
  return !!text && /\d+\s*(秒钟|秒|分钟|分|小时|钟头|天)/.test(text);
}

function Dashboard({ user, devices, sceneKey, selectedDevice, setNav, openAuth, openPair, scenePicked, appliedAt, aRefresh, bRefresh }: { user: User | null; devices: Device[]; sceneKey: SceneKey; selectedDevice?: Device; setNav: (v: NavKey) => void; openAuth: () => void; openPair: () => void; scenePicked: boolean; appliedAt: string; aRefresh: string; bRefresh: string }) {
  const activeScene = scenes[sceneKey];
  // 「随双屏刷新」表示 A 屏跟随 B 屏周期，算已设置；其余非周期文案（每次唤醒 /
  // 自定义）后端拿不到分钟数，只能走默认值，所以在新手引导里算未设置。
  const refreshReady = (isScheduledRefresh(aRefresh) || aRefresh.includes("随双屏")) && isScheduledRefresh(bRefresh);
  const steps = [
    { key: "device", title: "绑定设备", hint: "配对码或机身 MAC", done: devices.length > 0, cta: "去绑定", act: openPair },
    { key: "scene", title: "选一个场景", hint: `${Object.keys(presetScenes).length} 套模板，A/B 屏可再微调`, done: scenePicked, cta: "去选择", act: () => setNav("scenes") },
    { key: "refresh", title: "刷新频率", hint: `A ${aRefresh || "未设置"} · B ${bRefresh || "未设置"}`, done: refreshReady, cta: "去设置", act: () => setNav("screens") },
    { key: "apply", title: "下发到屏幕", hint: appliedAt ? `最近下发 ${appliedAt}` : "点「应用到设备」即出图", done: !!appliedAt, cta: "去下发", act: () => setNav("screens") },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  return <>
    <section className="welcome">
      <div><span className="kicker">GOOD AFTERNOON</span><h2>{user ? `${user.username}，今天想让双屏显示什么？` : "把重要的信息，安静地放在眼前。"}</h2><p>{user ? "场景模板负责开始，A/B 屏仍可独立微调。" : "登录现有 小悟AI 账号，继续管理设备、绑定关系与双屏场景。"}</p></div>
      <div className="welcome-actions">{user ? <><button className="button primary" onClick={() => setNav("scenes")}><Sparkles size={16}/>选择场景</button><button className="button light" onClick={openPair}><Link2 size={16}/>绑定新设备</button></> : <button className="button primary" onClick={openAuth}>登录 小悟AI 账号</button>}</div>
    </section>
    {/* 未登录只给登录入口，不抛任务清单——否则访客看到的是「1/4 已完成」这种无从下手的进度 */}
    {user && doneCount < steps.length ? <section className="onboard">
      <div className="onboard-head">
        <div><span className="kicker">首次配置</span><h3>{doneCount === 0 ? "四步把内容送上双屏" : `还差 ${steps.length - doneCount} 步就出图了`}</h3><p>按顺序走完，屏幕会自动刷新，不需要改固件或连线。</p></div>
        <div className="onboard-count"><b>{doneCount}</b><span>/ {steps.length}</span></div>
      </div>
      <ol className="onboard-steps">
        {steps.map((s, i) => <li key={s.key} className={s.done ? "done" : ""}>
          <span className="onboard-idx">{s.done ? <Check size={13}/> : i + 1}</span>
          <div><b>{s.title}</b><small>{s.hint}</small></div>
          {s.done ? <em>已完成</em> : <button className="button sm ghost" onClick={s.act}>{s.cta}</button>}
        </li>)}
      </ol>
    </section> : null}
    <section className="stats">
      <Stat icon={<Cpu/>} label={devices.some((d)=>d.role==="admin")?"全部设备":"我的设备"} value={String(devices.length)} note={devices.length ? (devices.some((d)=>d.role==="admin") ? "全平台设备" : "已接入当前账号") : "等待绑定"}/>
      <Stat icon={<Wifi/>} label="当前状态" value={selectedDevice?.is_online ? "在线" : "离线"} note={selectedDevice ? selectedDevice.mac : "尚未选择设备"}/>
      <Stat icon={<Sparkles/>} label="当前场景" value={activeScene.name} note={`${activeScene.a.title} + ${activeScene.b.title}`}/>
      <Stat icon={<Cloud/>} label="配置同步" value={selectedDevice?.is_online ? "可同步" : "待上线"} note="配置草稿安全保留"/>
    </section>
    <div className="section-heading"><div><span>当前方案</span><h3>{activeScene.name}场景</h3></div><button className="text-button" onClick={() => setNav("scenes")}>更换场景 →</button></div>
    <div className="dual-overview"><ScreenSummary kind="a" config={activeScene.a}/><div className="flow"><span>场景协同</span><i/><span>独立刷新</span></div><ScreenSummary kind="b" config={activeScene.b}/></div>
  </>;
}

function Stat({ icon, label, value, note }: { icon: React.ReactNode; label: string; value: string; note: string }) {
  return <div className="stat"><div className="stat-icon">{icon}</div><div><span>{label}</span><strong>{value}</strong><small>{note}</small></div></div>;
}

type WatchItem = { code: string; name: string };
type FinanceQuote = { code: string; name: string; price: number | null; pct: number | null; chg: number | null };

function FinanceWatchlist({ user, notify, device, embedded }: { user: User | null; notify: (m: string) => void; device?: Device; embedded?: boolean }) {
  const [items, setItems] = useState<WatchItem[]>([]);
  const [input, setInput] = useState("");
  const [quotes, setQuotes] = useState<FinanceQuote[]>([]);
  const [busy, setBusy] = useState(false);
  const [klineCode, setKlineCode] = useState("");
  const [klineTs, setKlineTs] = useState(0);
  const [klineErr, setKlineErr] = useState("");

  useEffect(() => { if (user) void reload(); }, [user]);

  async function reload() {
    try {
      const r = await api<{ watchlist: WatchItem[] }>("/api/finance/watchlist");
      const list = r.watchlist || [];
      setItems(list);
      if (list.length) await loadQuotes(list.map((x) => x.code));
      else setQuotes([]);
      setKlineCode((cur) => (list.some((x) => x.code === cur) ? cur : list[0]?.code || ""));
    } catch (e) { notify((e as Error).message); }
  }

  async function loadQuotes(codes: string[]) {
    try {
      const r = await api<{ quotes: FinanceQuote[] }>(`/api/finance/quote?codes=${encodeURIComponent(codes.join(","))}`);
      setQuotes(r.quotes || []);
    } catch { setQuotes([]); }
  }

  async function save() {
    const codes = input.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
    if (!codes.length) { notify("请输入股票代码，如 600519 000001"); return; }
    setBusy(true);
    try {
      await api("/api/finance/watchlist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes }) });
      setInput("");
      await reload();
      notify("自选股已保存（可点击代码查看 K 线预览）");
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }

  async function removeItem(code: string) {
    try {
      await api(`/api/finance/watchlist/${encodeURIComponent(code)}`, { method: "DELETE" });
      await reload();
      notify(`已移除 ${code}`);
    } catch (e) { notify((e as Error).message); }
  }

  async function applyToDevice() {
    if (!device) { notify("请先在右上角选择已绑定的设备"); return; }
    try {
      const r = await api<{ count?: number; message?: string }>("/api/finance/watchlist/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mac: device.mac }) });
      notify(r.message || `已写入设备（${r.count || 0} 只自选）`);
    } catch (e) { notify((e as Error).message); }
  }

  function showKline(code: string) {
    setKlineCode(code);
    setKlineErr("");
    setKlineTs(Date.now());
  }

  const quoteByName = new Map(quotes.map((q) => [q.code, q]));
  // 图片走原生 <img src>，Next 不会自动补 basePath，必须手动拼 BASE_PATH（线上挂在 /admin 下）
  const klineSrc = klineCode ? `${BASE_PATH}/api/finance/kline/image?code=${encodeURIComponent(klineCode)}&days=60&w=400&h=300&colors=4&t=${klineTs}` : "";

  if (!user) return <EmptyState icon={<TrendingUp />} title="登录后管理理财自选" text="自选股按账号保存，可一键写入设备双屏。" action="请先登录" onAction={() => notify("请从右上角登录")} />;
  return <>
    {embedded ? null : <div className="page-intro row"><div><span className="kicker">FINANCE WATCHLIST</span><h2>理财自选 · 从看盘到墨水屏</h2><p>把同花顺等看盘软件里的自选股代码粘贴进来，行情与日 K 由平台数据链路渲染后投屏。最多 8 只。</p></div>
      <div className="save-state">{device ? <>设备：{device.nickname || device.mac}</> : "未选择设备"}</div></div>}

    <div className="section-heading"><div><span>第一步</span><h3>添加自选股</h3></div></div>
    <div className="fin-input-row">
      <textarea className="fin-textarea" rows={2} placeholder="输入 6 位证券代码，支持批量与 sh/sz 前缀：600519 000001 300750 sh000001" value={input} onChange={(e) => setInput(e.target.value)} />
      <div className="fin-input-actions">
        <button className="button primary" disabled={busy} onClick={save}><Plus size={16}/>保存自选</button>
        <button className="button light" onClick={() => loadQuotes(items.map((x) => x.code))}><RefreshCw size={16}/>刷新行情</button>
      </div>
    </div>

    <div className="section-heading"><div><span>第二步</span><h3>行情与 K 线预览</h3></div><button className="button primary" disabled={!items.length} onClick={applyToDevice}><Check size={16}/>应用到设备（{device ? device.nickname || device.mac : "未选设备"}）</button></div>
    {!items.length ? <EmptyState icon={<TrendingUp />} title="还没有自选股" text="粘贴代码保存后，这里会显示实时行情与日 K 预览。" action="" onAction={() => {}} /> : (
      <div className="fin-grid">
        <table className="fin-table">
          <thead><tr><th>股票</th><th>现价</th><th>涨跌幅</th><th>K线</th><th></th></tr></thead>
          <tbody>
            {items.map((it) => {
              const q = quoteByName.get(it.code.slice(-6));
              return <tr key={it.code} className={klineCode === it.code ? "active" : ""}>
                <td><b>{it.name || it.code}</b><small>{it.code}</small></td>
                <td>{q?.price != null ? q.price.toFixed(2) : "--"}</td>
                <td className={q?.pct != null ? (q.pct >= 0 ? "up" : "down") : ""}>{q?.pct != null ? `${q.pct >= 0 ? "▲" : "▼"}${Math.abs(q.pct).toFixed(2)}%` : "--"}</td>
                <td><button className="text-button" onClick={() => showKline(it.code)}>查看</button></td>
                <td><button aria-label={`移除 ${it.code}`} onClick={() => removeItem(it.code)}><X size={14}/></button></td>
              </tr>;
            })}
          </tbody>
        </table>
        <div className="fin-kline">
          {klineSrc ? <img src={klineSrc} alt={`${klineCode} 日 K 预览`} onError={() => setKlineErr("K 线获取失败，请稍后重试")} /> : <div className="fin-kline-empty">点击左侧「查看」预览日 K</div>}
          {klineErr ? <p className="fin-kline-err">{klineErr}</p> : null}
          {klineCode ? <small>日 K · 近 60 交易日 · {quoteByName.get(klineCode.slice(-6))?.name || klineCode} · 与 B 屏渲染同源</small> : null}
        </div>
      </div>
    )}
    <p className="tt-hint">数据源：腾讯公开行情接口（原型）。墨水屏为低频刷新介质：A 屏显示自选价格与涨跌幅，B 屏渲染首只自选的日 K 蜡烛图（红涨黑跌，黑白屏空心/实心）。商用化将切换持牌数据商。</p>
  </>;
}

type RecoItem = { code: string; name: string; price: number | null; pct: number | null; reason: string };

const GOLD_NAME_MAP: Record<string, string> = { aum: "沪金主连", agm: "沪银主连", GC00Y: "COMEX黄金", AUTD: "黄金T+D", jm: "焦炭主连" };

function GoldFuturesPanel({ notify }: { notify: (m: string) => void }) {
  const [items, setItems] = useState<Array<{ code: string; name: string; price: number | null; pct: number | null; chg: number | null }>>([]);
  const [updatedAt, setUpdatedAt] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const r = await api<{ items: typeof items; updated_at?: string }>("/api/finance/gold");
      setItems((r.items || []).map((x) => ({ ...x, name: x.name || GOLD_NAME_MAP[x.code] || x.code })));
      setUpdatedAt(r.updated_at || "");
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }, [notify]);

  useEffect(() => { void load(); }, [load]);

  return <>
    <div className="page-intro row"><div><span className="kicker">GOLD &amp; FUTURES</span><h2>黄金 / 期货 · 避险与商品行情</h2><p>贵金属与商品期货主连合约实时快照，红涨绿跌。可作为 A 屏「黄金/期货」模式的设备数据源。</p></div>
      <div className="save-state">{updatedAt ? `更新于 ${new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}` : "未加载"}</div></div>
    <div className="fin-input-actions" style={{ marginBottom: 12 }}>
      <button className="button light" disabled={busy} onClick={() => void load()}><RefreshCw size={16} />刷新行情</button>
    </div>
    {!items.length ? <div className="tt-empty">暂无行情数据，点击「刷新行情」重试。</div> : (
      <table className="fin-table">
        <thead><tr><th>品种</th><th>最新价</th><th>涨跌额</th><th>涨跌幅</th></tr></thead>
        <tbody>
          {items.map((q) => <tr key={q.code}>
            <td><b>{q.name}</b><small>{q.code}</small></td>
            <td>{q.price != null ? q.price.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "--"}</td>
            <td className={q.chg != null ? (q.chg > 0 ? "up" : (q.chg < 0 ? "down" : "")) : ""}>{q.chg != null ? `${q.chg > 0 ? "+" : ""}${q.chg}` : "--"}</td>
            <td className={q.pct != null ? (q.pct > 0 ? "up" : (q.pct < 0 ? "down" : "")) : ""}>{q.pct != null ? `${q.pct > 0 ? "▲" : "▼"} ${Math.abs(q.pct)}%` : "--"}</td>
          </tr>)}
        </tbody>
      </table>
    )}
    <p className="tt-hint">期货主连合约为连续主力数据，仅供行情参考，不构成投资建议；夜盘时段价格可能停滞。</p>
  </>;
}

function FinanceReco({ notify }: { notify: (m: string) => void; device?: Device }) {
  const [items, setItems] = useState<RecoItem[]>([]);
  const [disclaimer, setDisclaimer] = useState("");
  const [updatedAt, setUpdatedAt] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const r = await api<{ items: RecoItem[]; disclaimer?: string; updated_at?: string }>("/api/finance/recommend");
      setItems(r.items || []);
      setDisclaimer(r.disclaimer || "");
      setUpdatedAt(r.updated_at || "");
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }, [notify]);

  useEffect(() => { void load(); }, [load]);

  async function addToWatch(code: string) {
    try {
      const r = await api<{ watchlist: { code: string }[] }>("/api/finance/watchlist");
      const codes = (r.watchlist || []).map((x) => x.code).concat([code]);
      await api("/api/finance/watchlist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes }) });
      notify(`已把 ${code} 加入自选`);
    } catch (e) { notify((e as Error).message); }
  }

  return <>
    <div className="section-heading"><div><span>智能推荐</span><h3>按当日动量排序的候选池</h3></div>
      <button className="button light" disabled={busy} onClick={() => void load()}>{busy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}刷新推荐</button></div>
    {items.length === 0 ? <div className="tt-empty">暂无推荐结果，点击刷新重试。</div> : (
      <table className="fin-table">
        <thead><tr><th>股票</th><th>现价</th><th>涨跌幅</th><th>推荐理由</th><th></th></tr></thead>
        <tbody>
          {items.map((it) => <tr key={it.code}>
            <td><b>{it.name}</b><small>{it.code}</small></td>
            <td>{it.price != null ? it.price.toFixed(2) : "--"}</td>
            <td className={it.pct != null ? (it.pct >= 0 ? "up" : "down") : ""}>{it.pct != null ? `${it.pct >= 0 ? "+" : ""}${it.pct.toFixed(2)}%` : "--"}</td>
            <td>{it.reason}</td>
            <td><button className="text-button" onClick={() => void addToWatch(it.code)}>加入自选</button></td>
          </tr>)}
        </tbody>
      </table>
    )}
    <p className="tt-hint">{disclaimer || "推荐结果为公开行情的规则化排序，仅供参考，不构成投资建议。"}{updatedAt ? ` · 更新于 ${updatedAt.slice(11, 19)}` : ""}</p>
  </>;
}

type PortfolioPosition = { code: string; name?: string; shares: number; cost: number; price?: number | null; value?: number | null; pnl?: number | null; pnl_pct?: number | null; weight?: number | null; advice?: string };
type PortfolioSummary = { market_value: number; cost_value: number; pnl: number; pnl_pct: number | null; cash: number; count: number };
type PortfolioView = { positions: PortfolioPosition[]; summary?: PortfolioSummary; notes?: string[]; disclaimer?: string; cash?: number };

function FinancePortfolio({ notify, device }: { notify: (m: string) => void; device?: Device }) {
  const [view, setView] = useState<PortfolioView | null>(null);
  const [cash, setCash] = useState("");
  const [code, setCode] = useState("");
  const [shares, setShares] = useState("");
  const [cost, setCost] = useState("");
  const [busy, setBusy] = useState(false);
  const [watch, setWatch] = useState<WatchItem[]>([]);
  const [watchPx, setWatchPx] = useState<Record<string, { name?: string; price?: number | null }>>({});
  // 导入行：code → { shares, cost }（默认 100 股 / 现价）
  const [imp, setImp] = useState<Record<string, { shares: string; cost: string }>>({});

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [r, w] = await Promise.all([
        api<PortfolioView>("/api/finance/portfolio"),
        api<{ watchlist: WatchItem[] }>("/api/finance/watchlist").catch(() => ({ watchlist: [] as WatchItem[] })),
      ]);
      setView(r);
      setCash(r.cash != null ? String(r.cash) : "");
      const list = w.watchlist || [];
      setWatch(list);
      if (list.length) {
        try {
          const qs = await api<{ quotes: Array<{ code: string; name?: string; price?: number | null }> }>(`/api/finance/quote?codes=${list.map((x) => x.code).join(",")}`);
          const px: Record<string, { name?: string; price?: number | null }> = {};
          for (const q of qs.quotes || []) px[q.code] = { name: q.name, price: q.price };
          setWatchPx(px);
          setImp((cur) => {
            const next = { ...cur };
            for (const item of list) {
              if (next[item.code]) continue;
              const p = px[item.code]?.price;
              next[item.code] = { shares: "100", cost: p != null ? String(p) : "" };
            }
            return next;
          });
        } catch { /* 行情失败不影响主视图 */ }
      } else { setWatchPx({}); }
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }, [notify]);

  useEffect(() => { void load(); }, [load]);

  const save = useCallback(async (positions: PortfolioPosition[]) => {
    setBusy(true);
    try {
      await api("/api/finance/portfolio", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cash: Number(cash) || 0, positions: positions.map((p) => ({ code: p.code, name: p.name || "", shares: p.shares, cost: p.cost })) }),
      });
      await load();
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }, [cash, load, notify]);

  async function addPosition() {
    let target = code.trim();
    let resolvedName = "";
    if (!/^\d{6}$/.test(target)) {
      // 名称/拼音 → 自动反查代码
      if (!target) { notify("请输入股票名称或 6 位证券代码"); return; }
      try {
        const r = await api<{ items: Array<{ code: string; name: string }> }>(`/api/finance/search?q=${encodeURIComponent(target)}`);
        if (!r.items?.length) { notify(`未找到「${target}」，请确认名称或直接输入 6 位代码`); return; }
        target = r.items[0].code;
        resolvedName = r.items[0].name || "";
        if (r.items.length > 1) notify(`已匹配：${resolvedName || target}（${target}）`);
      } catch (e) { notify((e as Error).message); return; }
    }
    const sh = Number(shares), cs = Number(cost);
    if (!(sh > 0) || !(cs > 0)) { notify("请填写股数与成本价"); return; }
    const existing = (view?.positions || []).map((p) => ({ ...p }));
    if (existing.some((p) => p.code === target)) { notify(`${resolvedName || target} 已在持仓中，如需调整请先移除`); return; }
    existing.push({ code: target, name: resolvedName, shares: sh, cost: cs });
    if (existing.length > 10) { notify("持仓最多 10 只"); return; }
    await save(existing);
    setCode(""); setShares(""); setCost("");
    notify(`已录入持仓：${resolvedName || target}`);
  }

  async function removePosition(target: string) {
    await save((view?.positions || []).filter((p) => p.code !== target));
    notify(`已移除 ${target}`);
  }

  async function applyToDevice() {
    if (!device) { notify("请先在右上角选择已绑定的设备"); return; }
    if (!view?.summary?.count) { notify("请先录入持仓"); return; }
    try {
      const r = await api<{ message?: string }>("/api/finance/portfolio/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mac: device.mac }) });
      notify(r.message || "已写入设备");
    } catch (e) { notify((e as Error).message); }
  }

  const s = view?.summary;
  const money = (v?: number | null) => (v == null ? "--" : `¥${v.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`);
  const pctText = (v?: number | null) => (v == null ? "--" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);

  return <>
    <div className="section-heading"><div><span>资金管理</span><h3>钱分配到了哪些股 · 赚了还是亏了</h3></div>
      <button className="button primary" disabled={busy} onClick={() => void applyToDevice()}><Check size={16} />应用到设备（{device ? device.nickname || device.mac : "未选设备"}）</button></div>

    {s ? <div className="pf-summary">
      <div><span>总市值</span><b>{money(s.market_value)}</b></div>
      <div><span>持仓成本</span><b>{money(s.cost_value)}</b></div>
      <div><span>总盈亏</span><b className={s.pnl > 0 ? "up" : (s.pnl < 0 ? "down" : "")}>{s.pnl > 0 ? "+" : ""}{money(s.pnl)}（{pctText(s.pnl_pct)}）</b></div>
      <div><span>现金</span><b>{money(s.cash)}</b></div>
    </div> : null}
    {(view?.notes || []).map((n) => <p className="tt-hint" key={n}>· {n}</p>)}

    <div className="section-heading"><div><span>录入</span><h3>新增持仓</h3></div></div>
    <div className="fin-input-row">
      <div className="pf-form">
        <input placeholder="股票名称或代码，如 乐鑫科技 / 688018" value={code} onChange={(e) => setCode(e.target.value)} />
        <input placeholder="股数" value={shares} onChange={(e) => setShares(e.target.value)} />
        <input placeholder="成本价" value={cost} onChange={(e) => setCost(e.target.value)} />
        <input placeholder="现金（元）" value={cash} onChange={(e) => setCash(e.target.value)} />
        <button className="button primary" disabled={busy} onClick={() => void addPosition()}><Plus size={16} />录入持仓</button>
        <button className="button light" disabled={busy} onClick={() => void save(view?.positions || [])}>保存现金</button>
      </div>
    </div>

    {(() => {
      const held = new Set((view?.positions || []).map((p) => p.code));
      const importable = watch.filter((w) => !held.has(w.code));
      if (!importable.length) return null;
      const importOne = async (item: WatchItem) => {
        const row = imp[item.code] || { shares: "100", cost: watchPx[item.code]?.price != null ? String(watchPx[item.code].price) : "" };
        const sh = Number(row.shares), cs = Number(row.cost);
        if (!(sh > 0)) { notify("请填写导入股数"); return; }
        if (!(cs > 0)) { notify("暂无该股现价，请手填成本价"); return; }
        const existing = (view?.positions || []).map((p) => ({ ...p }));
        existing.push({ code: item.code, name: item.name || watchPx[item.code]?.name || "", shares: sh, cost: cs });
        if (existing.length > 10) { notify("持仓最多 10 只"); return; }
        await save(existing);
        notify(`已从自选股导入：${item.name || item.code}`);
      };
      const importAll = async () => {
        const existing = (view?.positions || []).map((p) => ({ ...p }));
        let added = 0;
        for (const item of importable) {
          if (existing.length >= 10) { notify("持仓已达 10 只上限，剩余未导入"); break; }
          const row = imp[item.code] || { shares: "100", cost: watchPx[item.code]?.price != null ? String(watchPx[item.code].price) : "" };
          const sh = Number(row.shares), cs = Number(row.cost);
          if (!(sh > 0) || !(cs > 0)) continue;
          existing.push({ code: item.code, name: item.name || watchPx[item.code]?.name || "", shares: sh, cost: cs });
          added += 1;
        }
        if (!added) { notify("没有可导入的自选股（缺现价或股数）"); return; }
        await save(existing);
        notify(`已从自选股导入 ${added} 只，成本默认为现价`);
      };
      return <>
        <div className="section-heading"><div><span>快捷导入</span><h3>从自选股导入 <span className="sc-badge">{importable.length}</span></h3></div>
          <button className="button primary" disabled={busy} onClick={() => void importAll()}><Plus size={16} />全部导入</button></div>
        <div className="pf-import">
          {importable.map((w) => {
            const px = watchPx[w.code];
            const row = imp[w.code] || { shares: "100", cost: px?.price != null ? String(px.price) : "" };
            return <div className="pf-import-row" key={w.code}>
              <span className="pf-import-name"><b>{w.name || px?.name || w.code}</b><small>{w.code}</small></span>
              <span className="pf-import-px">{px?.price != null ? `现价 ${px.price.toFixed(2)}` : "无行情"}</span>
              <input aria-label="股数" value={row.shares} onChange={(e) => setImp({ ...imp, [w.code]: { ...row, shares: e.target.value } })} />
              <input aria-label="成本价" value={row.cost} onChange={(e) => setImp({ ...imp, [w.code]: { ...row, cost: e.target.value } })} />
              <button className="button light" disabled={busy} onClick={() => void importOne(w)}><Plus size={14} />导入</button>
            </div>;
          })}
          <p className="tt-hint">成本价默认填当前行情价，可在输入框改成真实成本后再导入。</p>
        </div>
      </>;
    })()}

    {!view?.positions.length ? <div className="tt-empty">还没有持仓。录入代码、股数与成本价，平台会用实时行情算出盈亏与仓位。</div> : (
      <table className="fin-table">
        <thead><tr><th>股票</th><th>股数</th><th>成本</th><th>现价</th><th>市值</th><th>盈亏</th><th>仓位</th><th>参考</th><th></th></tr></thead>
        <tbody>
          {view.positions.map((p) => <tr key={p.code}>
            <td><b>{p.name || p.code}</b><small>{p.code}</small></td>
            <td>{p.shares}</td>
            <td>{p.cost}</td>
            <td>{p.price != null ? p.price.toFixed(2) : "--"}</td>
            <td>{money(p.value)}</td>
            <td className={p.pnl != null ? (p.pnl > 0 ? "up" : (p.pnl < 0 ? "down" : "")) : ""}>{p.pnl != null ? `${p.pnl > 0 ? "+" : ""}${p.pnl.toFixed(0)}（${pctText(p.pnl_pct)}）` : "--"}</td>
            <td>{p.weight != null ? `${p.weight}%` : "--"}</td>
            <td>{p.advice || "--"}</td>
            <td><button aria-label={`移除 ${p.code}`} onClick={() => void removePosition(p.code)}><X size={14} /></button></td>
          </tr>)}
        </tbody>
      </table>
    )}
    <p className="tt-hint">{view?.disclaimer || "调仓参考为规则化提示，不构成投资建议"}；红涨绿跌，盈亏正负代表上涨/下跌。B 屏展示资金看板，A 屏展示自选行情。</p>
  </>;
}

function SceneCenter({ selected, choose, openConfig, onAssign, hasDevice, notify, customSceneKeys, onCreate, onDelete, loggedIn, archive, onFixArchive }: {
  selected: SceneKey; choose: (k: SceneKey) => void; openConfig: () => void;
  onAssign: (s: "a" | "b", app: PublishedApp) => Promise<void>;
  hasDevice: boolean; notify: (m: string) => void; customSceneKeys: string[];
  onCreate: (data: { name: string; eyebrow?: string; desc?: string; icon?: string }) => Promise<void>;
  onDelete: (key: string) => Promise<void>; loggedIn: boolean;
  archive: UserArchive; onFixArchive: (s: ArchiveSection) => void;
}) {
  const [apps, setApps] = useState<PublishedApp[]>([]);
  const [appErr, setAppErr] = useState("");
  const [busy, setBusy] = useState("");
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: "", eyebrow: "", desc: "", icon: "自" });
  useEffect(() => {
    api<{ apps: PublishedApp[] }>("/api/published-apps")
      .then((r) => setApps(r.apps || []))
      .catch((e) => setAppErr((e as Error).message));
  }, []);
  const current = scenes[selected];
  const needSection = archiveSectionFor(selected);
  const isCustom = customSceneKeys.includes(selected);
  // 用户自定义场景与预设「自由组合」(custom) 画布都展示全部已上线应用，供手动编排；
  // 平台内置接入（如番茄钟）对任意场景可用；其余预设场景按应用提交时的 scene 过滤。
  const showAllApps = isCustom || selected === "custom";
  const sceneApps = showAllApps ? apps : apps.filter((a) => a.builtin || a.scene === selected);
  const assign = (s: "a" | "b", app: PublishedApp) => {
    setBusy(app.app_id + s);
    onAssign(s, app).finally(() => setBusy(""));
  };
  return <>
    <div className="page-intro"><div><span className="kicker">SCENE LIBRARY</span><h2>先选生活，再配屏幕</h2><p>每个场景都是一套可修改的双屏起点，切换不会删除你的自定义内容。已上线的应用可按场景归类并配置到 A/B 屏。</p></div></div>
    <ArchiveNeedBanner section={needSection} archive={archive} onFix={onFixArchive} />
    <div className="scene-grid">
      {(Object.entries(scenes) as [SceneKey, Scene][]).map(([key, item]) => (
        <div key={key} className={`scene-cell ${selected === key ? "selected" : ""}`}>
          <button onClick={() => choose(key)} className="scene-card">
            <div className="scene-top"><span className="scene-icon">{item.icon}</span><span className="scene-eyebrow">{item.eyebrow}</span>{selected === key ? <i><Check size={13}/></i> : null}</div>
            <h3>{item.name}场景</h3><p>{item.desc}</p>
            <div className="scene-screens"><span><b>A</b>{item.a.title}</span><span><b>B</b>{item.b.title}</span></div>
          </button>
          {isCustom && key === selected && loggedIn ? (
            <button className="scene-del" title="删除该自定义场景" onClick={() => { if (window.confirm(`确定删除自定义场景「${item.name}」？已配置的内容会一并失效。`)) onDelete(key); }}><Trash2 size={14}/></button>
          ) : null}
        </div>
      ))}
      {loggedIn ? (
        <button className="scene-card scene-add" onClick={() => setCreating(true)}>
          <div className="scene-top"><span className="scene-icon"><Plus size={18}/></span><span className="scene-eyebrow">新建</span></div>
          <h3>自定义场景</h3><p>创建属于你自己的双屏场景，并在其中编排已上线应用。</p>
        </button>
      ) : null}
    </div>

    {creating ? (
      <div className="card-pad" style={{ marginTop: 16 }}>
        <div className="section-heading"><span>NEW SCENE</span><h3>新建自定义场景</h3></div>
        <div className="scene-form">
          <label>场景名称<input className="cs-input" value={form.name} maxLength={40} placeholder="如：晨间仪式" onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label>副标题<input className="cs-input" value={form.eyebrow} maxLength={20} placeholder="如：我的专注空间" onChange={(e) => setForm({ ...form, eyebrow: e.target.value })} /></label>
          <label>图标<input className="cs-input" value={form.icon} maxLength={4} placeholder="自" onChange={(e) => setForm({ ...form, icon: e.target.value })} /></label>
          <label className="full">描述<input className="cs-input" value={form.desc} maxLength={120} placeholder="这个场景用来做什么" onChange={(e) => setForm({ ...form, desc: e.target.value })} /></label>
        </div>
        <div className="save-actions">
          <button className="button primary" disabled={!form.name.trim()} onClick={() => { onCreate({ name: form.name.trim(), eyebrow: form.eyebrow.trim(), desc: form.desc.trim(), icon: form.icon.trim() }).then(() => { setCreating(false); setForm({ name: "", eyebrow: "", desc: "", icon: "自" }); }); }}>创建并启用</button>
          <button className="button soft" onClick={() => setCreating(false)}>取消</button>
        </div>
      </div>
    ) : null}

    {current ? (
      <div className="card-pad" style={{ marginTop: 16 }}>
        <div className="section-heading"><span>PUBLISHED APPS · {current.name}</span><h3>为「{current.name}」场景配置已上线应用</h3></div>
        <p className="muted" style={{ fontSize: 12, lineHeight: 1.6, margin: "0 0 14px" }}>
          {showAllApps
            ? "本场景可手动编排任意已上线应用：点击下方按钮即可把应用配置到 A/B 屏，设备下次唤醒会渲染该应用的 e-ink 卡片（扫码在手机打开完整交互）。"
            : `仅显示属于「${current.name}」场景的已上线应用（应用提交时归属的 scene=${selected}），以及任意场景可用的平台内置接入（如番茄钟）。点击即可配置到 A/B 屏。`}
        </p>
        {appErr ? <p className="form-error">{appErr}</p> :
          sceneApps.length === 0 ? (
            <div className="empty"><div><Boxes size={24} /></div><h2>本场景暂无匹配的已上线应用</h2><p>{showAllApps ? "去「已上线应用」确认有应用已审核通过并启用。" : "该预设场景当前没有归属此分类的已上线应用；如需在此放置应用，可改用「自由组合」或自定义场景（可放置任意应用）。"}</p></div>
          ) : (
            <div className="app-list">
              {sceneApps.map((a) => (
                <article key={a.app_id} className="app-card">
                  <div className="app-card-main">
                    <span className="app-badge">已上线</span><span className="app-badge isv">{a.builtin ? "平台内置" : "ISV提供"}</span>
                    <h3>{a.name}</h3>
                    <code>{a.app_id} · {a.scene}</code>
                    <p>{a.description || "暂无说明"}</p>
                  </div>
                  <div className="app-actions">
                    {a.builtin && a.titles?.a && a.titles?.b ? (
                      <button className="button sm primary" disabled={!hasDevice || busy === a.app_id + "both"} onClick={() => assign("a", a)}>设到 A/B 双屏</button>
                    ) : (
                      <>
                        <button className="button sm" disabled={!hasDevice || busy === a.app_id + "a"} onClick={() => assign("a", a)}>设为 A 屏</button>
                        <button className="button sm soft" disabled={!hasDevice || busy === a.app_id + "b"} onClick={() => assign("b", a)}>设为 B 屏</button>
                      </>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
      </div>
    ) : null}

    {current ? (
      <div className="selection-bar"><div><Check size={18}/><span>已选择 <b>{current.name}场景</b><small>A 屏：{current.a.title} · B 屏：{current.b.title}</small></span></div><button className="button primary" onClick={openConfig}>继续配置双屏</button></div>
    ) : null}
  </>;
}

function useDualWeatherPreview(enabled: boolean, deviceMac: string, city: string) {
  const [weatherPreview, setWeatherPreview] = useState<DualWeatherPreview | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState("");
  useEffect(() => {
    if (!enabled) { setWeatherPreview(null); setWeatherError(""); setWeatherLoading(false); return; }
    let active = true;
    setWeatherLoading(true);
    setWeatherError("");
    const cityParam = city.trim() ? `?city=${encodeURIComponent(city.trim())}` : "";
    // 天气预览与设备无关：未绑定设备时直接走设备无关接口，仍能预览效果
    const path = deviceMac ? `/api/device/${encodeURIComponent(deviceMac)}/dual-weather${cityParam}` : `/api/weather${cityParam}`;
    api<DualWeatherPreview>(path)
      .then(data => { if (active) setWeatherPreview(data); })
      .catch(error => { if (active) { setWeatherPreview(null); setWeatherError((error as Error).message || "天气数据读取失败"); } })
      .finally(() => { if (active) setWeatherLoading(false); });
    return () => { active = false; };
  }, [enabled, deviceMac, city]);
  return { weatherPreview, weatherLoading, weatherError };
}

function PublishedApps({ onAssign, hasDevice, notify, screen, deviceMac, sceneKey }: {
  onAssign: (s: "a" | "b", app: PublishedApp) => Promise<void>;
  hasDevice: boolean; notify: (m: string) => void;
  screen: ScreenSpec; deviceMac: string; sceneKey: SceneKey;
}) {
  const [apps, setApps] = useState<PublishedApp[]>([]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState("");
  const [previewTick, setPreviewTick] = useState(0);
  useEffect(() => {
    api<{ apps: PublishedApp[] }>("/api/published-apps")
      .then((r) => setApps(r.apps || []))
      .catch((e) => setErr((e as Error).message));
  }, []);
  const previewUrl = (a: PublishedApp, kind: "a" | "b") => {
    const persona = kind === "a" ? "DUAL_A" : "DUAL_B";
    const colors = kind === "a" ? screen.aColors : screen.bColors;
    const nonce = `&v=${previewTick}`;
    if (a.builtin && a.mode && a.mode !== "published-app") {
      const mode = encodeURIComponent(a.mode);
      // 番茄钟按「已保存配置 + 空闲态」预览，避免设备上残留的旧会话把预览变成「专注结束 00:00」。
      const idle = a.mode === "pomodoro" ? "&pomoPreview=1" : "";
      return `${BASE_PATH}/api/preview?persona=${persona}&w=400&h=300&colors=${colors}&sceneKey=${encodeURIComponent(sceneKey)}&aMode=${mode}&bMode=${mode}${idle}&mac=${encodeURIComponent(deviceMac || "")}${nonce}`;
    }
    return `${BASE_PATH}/api/preview?persona=${persona}&w=400&h=300&colors=${colors}&appId=${encodeURIComponent(a.app_id)}${nonce}`;
  };
  const assign = (s: "a" | "b", a: PublishedApp) => {
    setBusy(a.app_id + (a.builtin && a.titles?.a && a.titles?.b ? "both" : s));
    onAssign(s, a).finally(() => setBusy(""));
  };
  return (
    <div className="card-pad">
      <div className="section-heading"><span>PUBLISHED APPS</span><h3>已上线应用</h3></div>
      <p className="muted" style={{ fontSize: 12, lineHeight: 1.6, margin: "0 0 16px" }}>
        把已上线接入配置到 A/B 屏：平台内置接入（如番茄钟）直接映射成双屏模式，设备出实时内容；开发者 ISV 应用由后端生成 e-ink 卡片（应用名 + 简介 + 入口二维码），扫码即可在手机打开完整交互应用。点「预览」可先看 A/B 屏真实出图效果。
      </p>
      {err ? <p className="form-error">{err}</p> :
        apps.length === 0 ? (
          <div className="empty"><div><Boxes size={24} /></div><h2>暂无已上线应用</h2><p>开发者在「创作者中心」提交、管理员在「平台运营后台 → 贡献应用」审核通过后，会出现在这里。</p></div>
        ) : (
          <div className="app-list">
            {apps.map((a) => {
              const isPair = !!a.builtin && !!a.titles?.a && !!a.titles?.b;
              return (
              <article key={a.app_id} className="app-card">
                <div className="app-card-main">
                  <span className="app-badge">已上线</span><span className="app-badge isv">{a.builtin ? "平台内置" : "ISV提供"}</span>
                  <h3>{a.name}</h3>
                  <code>{a.app_id} · {a.scene}</code>
                  <p>{a.description || "暂无说明"}</p>
                </div>
                {preview === a.app_id ? (
                  <div className="app-preview">
                    <figure>
                      <img src={previewUrl(a, "a")} alt={`${a.name} A 屏预览`} />
                      <figcaption>A 屏 · {panelColorName(screen.aColors)}</figcaption>
                    </figure>
                    <figure>
                      <img src={previewUrl(a, "b")} alt={`${a.name} B 屏预览`} />
                      <figcaption>B 屏 · {panelColorName(screen.bColors)}</figcaption>
                    </figure>
                  </div>
                ) : null}
                <div className="app-actions">
                  <button className="button sm soft" onClick={() => { if (preview === a.app_id) { setPreview(""); } else { setPreviewTick(Date.now()); setPreview(a.app_id); } }}>{preview === a.app_id ? "收起预览" : "预览"}</button>
                  {isPair ? (
                    <button className="button sm primary" disabled={!hasDevice || busy === a.app_id + "both"} onClick={() => assign("a", a)}>设到 A/B 双屏</button>
                  ) : (
                    <>
                      <button className="button sm" disabled={!hasDevice || busy === a.app_id + "a"} onClick={() => assign("a", a)}>设为 A 屏</button>
                      <button className="button sm soft" disabled={!hasDevice || busy === a.app_id + "b"} onClick={() => assign("b", a)}>设为 B 屏</button>
                    </>
                  )}
                </div>
              </article>
              );
            })}
          </div>
        )}
    </div>
  );
}

const GUIDE_STEPS: { n: string; title: string; color: string; desc: string[]; action: string | null }[] = [
  {
    n: "01", title: "提交与审核上线", color: "#2b6cb0",
    desc: ["开发者在「创作者中心」创建沙箱应用、从 GitHub 导入，", "提交审核；运营后台审核通过后自动登记到", "「已上线应用」内容库。"],
    action: "去创建 / 提交",
  },
  {
    n: "02", title: "已上线应用（内容源）", color: "#2f855a",
    desc: ["审核通过的应用进入内容库，每个应用带 scene", "标签（如 office）。内容配置后台按场景分类", "展示已上线应用。"],
    action: "去审核 / 已上线",
  },
  {
    n: "03", title: "场景中心配置 A/B 屏", color: "#975a16",
    desc: ["在本后台选场景，把已上线应用", "「设为 A 屏 / B 屏」。保存即下发，", "设备下次唤醒自动拉取。"],
    action: "去场景中心配置",
  },
  {
    n: "04", title: "设备出图", color: "#6b46c1",
    desc: ["设备唤醒后从后端拉取双屏图，墨水屏显示", "应用卡片（应用名 + 简介 + 二维码，扫码在", "手机打开完整交互）。"],
    action: null,
  },
];

function ConfigGuide({ onStep }: { onStep: (i: number) => void }) {
  const cardX = 60, cardW = 520, cardH = 150, startY = 96, gap = 40;
  const arrows = ["审核通过自动登记", "按 scene 标签筛选", "保存即下发"];
  return (
    <div className="config-guide">
      <svg viewBox="0 0 640 858" width="100%" role="img" aria-label="配置引导流程图">
        <text x={320} y={46} textAnchor="middle" fontSize={22} fontWeight={700} fill="#1f2933">小悟双屏 · 配置引导</text>
        <text x={320} y={72} textAnchor="middle" fontSize={13} fill="#6b7280">从提交应用到墨水屏出图，四步完成</text>
        {GUIDE_STEPS.map((s, i) => {
          const y = startY + i * (cardH + gap);
          const clickable = !!s.action;
          return (
            <g key={i} className={clickable ? "cg-step cg-click" : "cg-step"} onClick={clickable ? () => onStep(i) : undefined}>
              <rect x={cardX} y={y} width={cardW} height={cardH} rx={16} fill="#ffffff" stroke="#e3e8ee" strokeWidth={1.5} />
              <circle cx={cardX + 40} cy={y + 44} r={26} fill={s.color} />
              <text x={cardX + 40} y={y + 51} textAnchor="middle" fontSize={18} fontWeight={700} fill="#fff">{s.n}</text>
              <text x={cardX + 86} y={y + 40} fontSize={18} fontWeight={700} fill="#1f2933">{s.title}</text>
              {s.desc.map((line, j) => (
                <text key={j} x={cardX + 86} y={y + 70 + j * 23} fontSize={13.5} fill="#55606b">{line}</text>
              ))}
              {s.action && <text x={cardX + cardW - 18} y={y + cardH - 18} textAnchor="end" fontSize={13} fontWeight={600} fill={s.color}>▶ {s.action}</text>}
            </g>
          );
        })}
        {arrows.map((label, i) => {
          const top = startY + i * (cardH + gap) + cardH;
          const bottom = startY + (i + 1) * (cardH + gap);
          const mid = (top + bottom) / 2;
          return (
            <g key={i}>
              <line x1={320} y1={top + 4} x2={320} y2={bottom - 10} stroke="#9aa5b1" strokeWidth={2} />
              <polygon points={`${320 - 6},${bottom - 18} ${320 + 6},${bottom - 18} 320,${bottom - 6}`} fill="#9aa5b1" />
              <rect x={320 - 74} y={mid - 12} width={148} height={22} rx={11} fill="#ffffff" stroke="#e3e8ee" />
              <text x={320} y={mid + 3} textAnchor="middle" fontSize={12} fill="#6b7280">{label}</text>
            </g>
          );
        })}
        <text x={320} y={842} textAnchor="middle" fontSize={12} fill="#9aa5b1">提示：第三方接入 / API 统一走开放平台（开发者中心）；场景中心从「已上线应用」按场景筛选内容。</text>
      </svg>
    </div>
  );
}

function ScreenEditor({ scene, sceneKey, value, update, save, savedAt, content, apply, hasDevice, deviceMac, screen, setScreen, archive, onFixArchive }: { scene: Scene; sceneKey: SceneKey; value: { a: ScreenConfig; b: ScreenConfig }; update: (s: "a"|"b", p: Partial<ScreenConfig>) => void; save: () => void; savedAt: string; content: ContentState; apply: () => void; hasDevice: boolean; deviceMac: string; screen: ScreenSpec; setScreen: (s: ScreenSpec) => void; archive: UserArchive; onFixArchive: (s: ArchiveSection) => void }) {
  const { weatherPreview, weatherLoading, weatherError } = useDualWeatherPreview(sceneKey === "family" && value.a.mode === "family-weather", deviceMac, content.weatherCity);
  return <>
    <div className="page-intro row"><div><span className="kicker">{scene.name.toUpperCase()} SCENE</span><h2>{scene.name}场景 · 双屏配置</h2><p>A 屏负责快速文字信息，B 屏负责彩色结构与图像。</p></div><div className="save-state"><ShieldCheck size={17}/>{savedAt ? `模式保存于 ${savedAt}` : "配置尚未保存"}</div></div>
    <ScreenSettings value={screen} onChange={setScreen} sceneKey={sceneKey} aMode={value.a.mode || defaultMode(sceneKey, "a")} bMode={value.b.mode || defaultMode(sceneKey, "b")} aPreset={value.a.preset} bPreset={value.b.preset} deviceMac={deviceMac} />
    <ArchiveNeedBanner section={archiveSectionFor(sceneKey, [value.a.mode || defaultMode(sceneKey, "a"), value.b.mode || defaultMode(sceneKey, "b")])} archive={archive} onFix={onFixArchive} />
    <div className="editor-grid">
      <ScreenForm kind="a" sceneKey={sceneKey} value={value.a} onChange={(p) => update("a", p)} archive={archive} onFixArchive={onFixArchive}/>
      <ScreenPreview kind="a" sceneKey={sceneKey} scene={scene.name} config={value.a} content={content} screen={screen} deviceMac={deviceMac} weatherPreview={weatherPreview} weatherLoading={weatherLoading} weatherError={weatherError}/>
      <ScreenForm kind="b" sceneKey={sceneKey} value={value.b} onChange={(p) => update("b", p)} archive={archive} onFixArchive={onFixArchive} aMode={value.a.mode || defaultMode(sceneKey, "a")}/>
      <ScreenPreview kind="b" sceneKey={sceneKey} scene={scene.name} config={value.b} content={content} screen={screen} deviceMac={deviceMac}/>
    </div>
    {scene.name === "学习" ? <DualPreview content={content} screen={screen} sceneKey={sceneKey} aMode={value.a.mode || "notes"} /> : sceneKey === "family" ? <DualPreview content={content} screen={screen} sceneKey={sceneKey} aMode={value.a.mode || "family"} bMode={value.b.mode || "family"} weatherPreview={weatherPreview} weatherLoading={weatherLoading} weatherError={weatherError} /> : null}
    <div className="sticky-save"><div><b>保存双屏模式</b><span>分别写入 A/B 屏通道；旧版单屏配置不受影响。</span></div><div className="save-actions"><button className="button primary" onClick={save}><Save size={16}/>保存模式</button><button className="button soft" onClick={apply} disabled={!hasDevice} title={hasDevice ? "下发到所选设备" : "请先在设备管理绑定设备"}><Cloud size={16}/>应用到设备</button></div></div>
  </>;
}

function ScreenSettings({ value, onChange, sceneKey, aMode, bMode, aPreset, bPreset, deviceMac }: { value: ScreenSpec; onChange: (s: ScreenSpec) => void; sceneKey: SceneKey; aMode: string; bMode: string; aPreset?: PomodoroPreset; bPreset?: PomodoroPreset; deviceMac: string }) {
  const colorNote = (colors: number) => colors === 2
    ? "黑白双色：无彩色强调，全部信息用黑/白网点表达。"
    : colors === 3
      ? "三色版式：黑白红。红色是唯一强调色，不输出任何黄色像素。"
      : "四色版式：黑白红黄。黄色用于标题条/节气/日期等版式强调，红色留给涨幅与警示。";
  // 后端真实出图（与设备取图同一套渲染代码）：切换色数/场景/模式都能立即看到效果。
  // 已选设备时也带上 sceneKey/bMode（后端按覆盖参数优先），否则切到「家庭」页，
  // 预览仍会按设备里残留的 sceneKey 出图（例如上次停在理财，B 屏一直是板块动向）；
  // mac 只用于取该设备的真实内容数据（日程/待办/自选股），不决定版式。
  // 两块屏各按自己的色数渲染：A 读 aColors、B 读 bColors。
  // 番茄钟：按当前表单预设画「空闲待开始」，不能读设备残留旧会话（否则永远显示「专注结束 00:00」）。
  const pomoQuery = (preset?: PomodoroPreset) => {
    const p = preset || {};
    const q = [
      "pomoPreview=1",
      `pomoKey=${encodeURIComponent(p.key || "focus")}`,
      `pomoName=${encodeURIComponent(p.name || "专注")}`,
      `pomoFocus=${typeof p.focus_minutes === "number" ? p.focus_minutes : 25}`,
      `pomoShort=${typeof p.short_break_minutes === "number" ? p.short_break_minutes : 5}`,
      `pomoLong=${typeof p.long_break_minutes === "number" ? p.long_break_minutes : 20}`,
      `pomoAfter=${typeof p.long_break_after === "number" ? p.long_break_after : 4}`,
    ].join("&");
    return `&${q}&v=${encodeURIComponent(`${p.key || "focus"}-${p.focus_minutes || 25}-${p.short_break_minutes || 5}-${p.long_break_minutes || 20}-${p.long_break_after || 4}`)}`;
  };
  const liveQuery = (persona: "DUAL_A" | "DUAL_B", colors: number, mode: string) => {
    const base = [
      `persona=${persona}&w=400&h=300&colors=${colors}&forceColors=${colors}`,
      `sceneKey=${encodeURIComponent(sceneKey)}`,
      `${persona === "DUAL_A" ? "aMode" : "bMode"}=${encodeURIComponent(mode)}`,
      deviceMac ? `mac=${encodeURIComponent(deviceMac)}` : "",
      `v=${colors}-${encodeURIComponent(sceneKey)}-${encodeURIComponent(mode)}`,
    ].filter(Boolean).join("&");
    return mode === "pomodoro" ? base + pomoQuery(persona === "DUAL_A" ? aPreset : bPreset) : base;
  };
  const aSrc = `${BASE_PATH}/api/preview?${liveQuery("DUAL_A", value.aColors, aMode)}`;
  const bSrc = `${BASE_PATH}/api/preview?${liveQuery("DUAL_B", value.bColors, bMode)}`;
  const aName = panelColorName(value.aColors);
  const bName = panelColorName(value.bColors);
  // 模式用中文标签展示，别把内部 key（welcome / album-tf）暴露到界面上
  const modeLabel = (kind: "a" | "b", key: string) =>
    SCENE_MODES[sceneKey]?.[kind].find((m) => m.key === key)?.label || key;
  const colorSelect = (kind: "a" | "b") => {
    const key = kind === "a" ? "aColors" : "bColors";
    return <select className="cs-input" value={String(value[key])}
      onChange={(e) => onChange({ ...value, [key]: parseInt(e.target.value, 10) as 2 | 3 | 4 })}>
      {PANEL_COLOR_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>;
  };
  return <div className="card-pad screen-settings">
    <div className="tt-grid-head"><span>屏幕规格</span><span className="tt-hint">A/B 两块屏各自选色数，需与设备实际面板一致（三色板选四色时，黄色会按红色出）</span></div>
    <div className="ss-row">
      <label>屏幕尺寸<select className="cs-input" value={value.size} onChange={(e) => onChange({ ...value, size: e.target.value as "4.2" | "5.83" })}>
        <option value="4.2">4.2 寸（400 × 300）</option>
        <option value="5.83">5.83 寸（648 × 480）</option>
      </select></label>
      <label>A 屏面板色彩（FPC1）{colorSelect("a")}</label>
      <label>B 屏面板色彩（FPC2）{colorSelect("b")}</label>
    </div>
    <p className="ss-note">A 屏{colorNote(value.aColors)}　B 屏{colorNote(value.bColors)}　两块屏可自由组合（例如 A 黑白 + B 四色）。切换后点「应用到设备」生效，设备按此色数出图，不再依赖固件编译期配置。</p>
    <div className="ss-live">
      <div className="ss-live-item">
        <img src={aSrc} alt="A 屏后端渲染效果"/>
        <div>
          <b>A 屏 · {aName}</b>
          <span>400 × 300 · {modeLabel("a", aMode)}{deviceMac ? ` · 按${aName}渲染` : " · 演示模板"}</span>
          <a href={aSrc} target="_blank" rel="noreferrer">新窗口打开</a>
        </div>
      </div>
      <div className="ss-live-item">
        <img src={bSrc} alt="B 屏后端渲染效果"/>
        <div>
          <b>B 屏 · {bName}</b>
          <span>400 × 300 · {modeLabel("b", bMode)}{deviceMac ? ` · 按${bName}渲染` : " · 演示模板"}</span>
          <a href={bSrc} target="_blank" rel="noreferrer">新窗口打开</a>
        </div>
      </div>
    </div>
  </div>;
}

const SCENE_MODES: Record<SceneKey, { a: { key: string; label: string }[]; b: { key: string; label: string }[] }> = {
  // 系统场景：出厂默认。A 屏时钟（每分钟局刷）/ 小悟今日首页 / 欢迎页（配网引导），B 屏天气或相册。
  system: {
    a: [
      { key: "clock", label: "时钟（大号时间，每分钟局刷）" },
      { key: "xiaowu-today", label: "小悟今日（日期 + 今日安排 + 电量）" },
      { key: "welcome", label: "产品引导（一体双屏介绍）" },
      { key: "notes", label: "便签" },
      { key: "album", label: "相册" },
    ],
    b: [
      { key: "weather", label: "本地天气" },
      { key: "album-tf", label: "TF 卡相册（设备本地读取）" },
      { key: "album", label: "相册（后台上传）" },
    ],
  },
  family: {
    a: [
      { key: "family", label: "家庭提醒（总览含日程）" },
      { key: "family-weather", label: "天气" },
      { key: "family-express-bills", label: "快递与缴费" },
      { key: "family-todos", label: "家庭待办" },
      { key: "family-shopping", label: "采购清单" },
      { key: "family-anniversary", label: "纪念日" },
      { key: "notes", label: "便签" },
      { key: "album", label: "相册" },
    ],
    b: [{ key: "family", label: "家庭共享看板（总览含日程）" }, { key: "calendar", label: "家庭日程（日历视图）" }, { key: "album", label: "相册" }],
  },
  study: {
    a: [{ key: "notes", label: "老师便签" }, { key: "homework", label: "每日作业" }, { key: "reading", label: "阅读任务" }, { key: "weread", label: "微信读书" }, { key: "album", label: "相册" }],
    b: [{ key: "course", label: "课程表" }, { key: "album", label: "相册" }],
  },
  finance: {
    a: [
      { key: "finance-watch", label: "自选股行情" },
      { key: "finance-market", label: "大盘全景" },
      { key: "finance-reco", label: "推荐股" },
      { key: "finance-portfolio", label: "资金管理看板" },
      { key: "finance-gold", label: "黄金/期货" },
      { key: "notes", label: "便签" },
    ],
    b: [
      { key: "finance-trend", label: "行情趋势（日K）" },
      { key: "finance-sectors", label: "板块动向" },
      { key: "finance-watch", label: "自选股行情" },
      { key: "finance-gold", label: "黄金/期货" },
    ],
  },
  health: {
    a: [{ key: "health", label: "今日健康提醒" }, { key: "health-medication", label: "用药与饮水" }],
    b: [{ key: "health-plan", label: "养生计划" }, { key: "health-sleep", label: "作息与睡眠" }],
  },
  office: {
    a: [{ key: "office", label: "工作信息" }, { key: "pomodoro", label: "专注番茄" }, { key: "notes", label: "便签" }],
    b: [{ key: "album", label: "展示相册" }, { key: "pomodoro", label: "今日专注统计" }, { key: "office", label: "办公看板" }],
  },
  custom: {
    a: [{ key: "notes", label: "便签" }, { key: "homework", label: "待办" }, { key: "reading", label: "阅读" }, { key: "album", label: "相册" }, { key: "pomodoro", label: "专注番茄" }, { key: "published-app", label: "已上线应用" }],
    b: [{ key: "course", label: "课程表" }, { key: "calendar", label: "日历" }, { key: "album", label: "相册" }, { key: "pomodoro", label: "今日专注统计" }, { key: "published-app", label: "已上线应用" }],
  },
  // 传统文化：两块屏读同一份出生信息、同一套命理体系 —— A 排盘、B 流运
  fate: {
    a: [
      { key: "fate-sign", label: "流年运势（星座摘要 + 五维运势曲线）" },
      { key: "fate-bazi", label: "四柱八字（十神 + 大运 + 流年）" },
      { key: "fate-ziwei", label: "紫微斗数十二宫" },
    ],
    b: [
      { key: "fate-bazi", label: "四柱八字命盘（十神 + 大运 + 流年解读）" },
      { key: "fate-bazi-yun", label: "八字流运（大运 + 流年 + 流月）" },
      { key: "fate-ziwei-yun", label: "紫微流运（大限 + 流年 + 四化）" },
      { key: "ziwei", label: "紫微斗数十二宫（四色）" },
      { key: "fate-sign", label: "星座摘要（纯摘要）" },
    ],
  },
};

const POMODORO_PRESETS = [
  { key: "focus", label: "经典 25/5", name: "专注", focus: 25, short: 5, long: 20, after: 4 },
  { key: "coding", label: "长时段 45/15", name: "写代码", focus: 45, short: 15, long: 30, after: 2 },
  { key: "email", label: "短时段 15/5", name: "处理邮件", focus: 15, short: 5, long: 15, after: 4 },
];

// 番茄钟参数编辑：点预设一键填满，再按需微调；写回 a.preset，后端 pomodoro.preset_from_config 读取。
function PomodoroConfig({ value, onChange }: { value?: PomodoroPreset; onChange: (p: PomodoroPreset) => void }) {
  const cur = value || {};
  const active = cur.key || "focus";
  const num = (k: keyof PomodoroPreset, fallback: number) => (typeof cur[k] === "number" ? (cur[k] as number) : fallback);
  const setNum = (k: keyof PomodoroPreset, raw: string) => {
    const n = Number(raw);
    onChange({ ...cur, [k]: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined });
  };
  return <div className="pomo-config">
    <div className="pomo-chips">
      {POMODORO_PRESETS.map((p) => <button key={p.key} type="button" className={`pomo-chip${active === p.key ? " on" : ""}`}
        onClick={() => onChange({ key: p.key, name: p.name, focus_minutes: p.focus, short_break_minutes: p.short, long_break_minutes: p.long, long_break_after: p.after })}>
        {p.label}
      </button>)}
    </div>
    <div className="field-row">
      <label>专注分钟<input type="number" min={1} max={180} value={num("focus_minutes", 25)} onChange={(e) => setNum("focus_minutes", e.target.value)}/></label>
      <label>短休分钟<input type="number" min={1} max={60} value={num("short_break_minutes", 5)} onChange={(e) => setNum("short_break_minutes", e.target.value)}/></label>
    </div>
    <div className="field-row">
      <label>长休分钟<input type="number" min={1} max={120} value={num("long_break_minutes", 20)} onChange={(e) => setNum("long_break_minutes", e.target.value)}/></label>
      <label>几轮后长休<input type="number" min={1} max={12} value={num("long_break_after", 4)} onChange={(e) => setNum("long_break_after", e.target.value)}/></label>
    </div>
    <p className="tt-hint">A 屏出阶段与倒计时（黑白快刷每分钟跳一次数字），B 屏出今日已完成番茄数与累计时长（还没完成过就是 0，设置的专注分钟数体现在 A 屏与轮次/休息提示上）。在内容管理「番茄钟」、手机端，或设备上按 OK 都能开始 / 暂停 / 继续；长按 OK 结束本轮并返回首页；空闲时按 +/- 切换预设。</p>
  </div>;
}

// ===== 番茄钟（内容管理 tab）：启动 / 暂停 / 跳过 / 停止 + 实时倒计时 =====
// 会话只有绝对时间戳，剩余时间由「拉取时刻 + 本地流逝」推算，每 15 秒向
// /api/device/{mac}/pomodoro 对齐一次，多端同时开着也不会各走各的。
type PomodoroView = {
  status: "idle" | "running" | "paused";
  phase: "focus" | "short_break" | "long_break";
  phase_label: string;
  preset_name: string;
  remaining_s: number;
  duration_s: number;
  clock: string;
  elapsed_s: number;
  progress: number;
  over: boolean;
  cycle_index: number;
  cycle_total: number;
  started_at?: string | null;
  end_at?: string | null;
  window: string;
  next_label: string;
  over_hint: string;
};
type PomodoroPayload = {
  device_id: string;
  state: PomodoroView;
  stats: { focus_count?: number; focus_seconds?: number };
  presets: { key: string; name: string; focus_minutes: number; short_break_minutes: number; long_break_minutes: number; long_break_after: number; hint?: string }[];
};
type PomodoroDraft = { key: string; name: string; focus_minutes: number; short_break_minutes: number; long_break_minutes: number; long_break_after: number };
const POMODORO_DEFAULT_DRAFT: PomodoroDraft = { key: "focus", name: "专注", focus_minutes: 25, short_break_minutes: 5, long_break_minutes: 20, long_break_after: 4 };
function fmtFocusDuration(seconds: number) {
  const s = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m} 分钟`;
}

function PomodoroStudio({ deviceMac, hasDevice, aMode, bMode, screen, sceneKey, notify, showOnScreen }: {
  deviceMac: string; hasDevice: boolean; aMode: string; bMode: string; screen: ScreenSpec; sceneKey: SceneKey;
  notify: (m: string) => void; showOnScreen: () => Promise<void>;
}) {
  const [data, setData] = useState<PomodoroPayload | null>(null);
  const [loadError, setLoadError] = useState("");
  const [syncedAt, setSyncedAt] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState("");
  const [switching, setSwitching] = useState(false);
  const [draft, setDraft] = useState<PomodoroDraft>(POMODORO_DEFAULT_DRAFT);
  const [previewKey, setPreviewKey] = useState(0);
  const loggedIn = !!getToken();
  const canTalk = !!deviceMac && loggedIn;

  const load = useCallback(async () => {
    if (!canTalk) return;
    try {
      const r = await api<PomodoroPayload>(`/api/device/${encodeURIComponent(deviceMac)}/pomodoro`);
      setData(r); setSyncedAt(Date.now()); setLoadError("");
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "读取番茄钟失败");
    }
  }, [canTalk, deviceMac]);

  useEffect(() => { setData(null); setLoadError(""); load(); }, [load]);
  useEffect(() => {
    if (!canTalk) return;
    const tick = window.setInterval(() => setNowMs(Date.now()), 500);
    const poll = window.setInterval(() => { if (!document.hidden) load(); }, 15000);
    return () => { window.clearInterval(tick); window.clearInterval(poll); };
  }, [canTalk, load]);

  const view = data?.state;
  const running = view?.status === "running" && !view.over;
  const idle = !view || view.status === "idle";
  const onScreen = aMode === "pomodoro" && bMode === "pomodoro";
  const duration = view?.duration_s || draft.focus_minutes * 60;
  let remaining = view ? view.remaining_s : draft.focus_minutes * 60;
  if (view && running && syncedAt > 0) {
    const drift = Math.max(0, Math.floor((nowMs - syncedAt) / 1000));
    remaining = Math.max(0, (view.remaining_s || 0) - drift);
  }
  const clock = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  const pct = Math.max(0, Math.min(100, Math.round((1 - remaining / Math.max(1, duration)) * 100)));
  const cycleIndex = view?.cycle_index || 1;
  const cycleTotal = view?.cycle_total || draft.long_break_after;

  async function act(action: "start" | "pause" | "resume" | "skip" | "stop") {
    if (!canTalk) { notify("请先登录并选择一台设备"); return; }
    setBusy(action);
    try {
      const body = action === "start" ? JSON.stringify({ preset: draft }) : "{}";
      const r = await api<PomodoroPayload>(`/api/device/${encodeURIComponent(deviceMac)}/pomodoro/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      });
      setData(r); setSyncedAt(Date.now()); setLoadError("");
      const tips: Record<string, string> = {
        start: `已开始专注 ${draft.focus_minutes} 分钟，屏幕最迟 1 分钟内切到倒计时`,
        pause: "已暂停，倒计时冻结",
        resume: "已继续计时",
        skip: "已跳到下一阶段",
        stop: "已停止本轮，屏幕回到未开始状态",
      };
      notify(tips[action]);
      setPreviewKey((k) => k + 1);
    } catch (e) {
      notify(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy("");
    }
  }

  async function switchScreen() {
    setSwitching(true);
    try { await showOnScreen(); setPreviewKey((k) => k + 1); }
    finally { setSwitching(false); }
  }

  function pickPreset(key: string) {
    const p = POMODORO_PRESETS.find((x) => x.key === key);
    if (p) setDraft({ key: p.key, name: p.name, focus_minutes: p.focus, short_break_minutes: p.short, long_break_minutes: p.long, long_break_after: p.after });
  }
  function setNum(k: "focus_minutes" | "short_break_minutes" | "long_break_minutes" | "long_break_after", raw: string) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return;
    setDraft((prev) => ({ ...prev, [k]: Math.round(n), key: "custom", name: "自定义" }));
  }
  const previewUrl = (kind: "a" | "b") => {
    const colors = kind === "b" ? screen.bColors : screen.aColors;
    // 分钟级时间戳做缓存键：同一分钟内不重复拉图，跨分钟自动换一张新的倒计时。
    const stamp = syncedAt > 0 ? Math.max(0, Math.floor((nowMs - syncedAt) / 60000)) : 0;
    const params = [
      `persona=${kind === "a" ? "DUAL_A" : "DUAL_B"}`,
      "w=400", "h=300",
      `colors=${colors}`, `forceColors=${colors}`,
      `sceneKey=${encodeURIComponent(sceneKey)}`,
      "aMode=pomodoro", "bMode=pomodoro",
      deviceMac ? `mac=${encodeURIComponent(deviceMac)}` : "",
      `v=${previewKey}-${stamp}`,
    ].filter(Boolean).join("&");
    return `${BASE_PATH}/api/preview?${params}`;
  };

  return <div className="pomo-studio">
    {!loggedIn || !hasDevice ? <div className="pomo-banner warn"><Lock size={15}/>登录并选择一台设备后，才能在这里启动番茄钟并把倒计时投到屏幕上。</div> : null}
    {loadError ? <div className="pomo-banner warn"><X size={15}/>{loadError}</div> : null}
    <section className="pomo-card pomo-guide">
      <div className="pomo-side-title"><Timer size={15}/>怎么用（设备三键）<small>只在双屏切到番茄钟时生效</small></div>
      <div className="pomo-guide-grid">
        <div><kbd>OK</kbd><b>开始 / 暂停 / 继续</b><span>空闲按 OK 开始专注；专注中按 OK 暂停；暂停按 OK 继续；时间到后按 OK 进入休息或回到专注。</span></div>
        <div><kbd>长按 OK</kbd><b>结束本轮并返回</b><span>专注中长按 OK 会结束本轮并回到首页；空闲时只返回，不产生记录。</span></div>
        <div><kbd>+ / -</kbd><b>空闲时换预设</b><span>按顺序循环切换「经典 25/5」「长时段 45/15」「短时段 15/5」；专注进行中不响应，避免误触。</span></div>
      </div>
      <p className="tt-hint">第一次用：在「已上线应用」里对番茄钟点「设到 A/B 双屏」（或在「场景配置」里 A 屏选「专注番茄」、B 屏选「今日专注统计」后保存并应用到设备）。下发后设备最迟 1 分钟内刷新；专注运行中 A 屏走黑白快刷每分钟跳一次数字，B 屏四色全刷按自己的周期（默认 30 分钟）更新，不会跟着 A 屏每分钟刷新。倒计时是分钟级节拍，不是秒表。</p>
    </section>
    <div className="pomo-grid">
      <section className="pomo-card pomo-timer">
        <div className="pomo-timer-head">
          <span className="pomo-phase">{view ? view.phase_label : "番茄钟"}</span>
          <span className="pomo-preset-name">{view?.preset_name || draft.name}</span>
        </div>
        <div className={`pomo-clock${running ? " running" : ""}${view?.over ? " over" : ""}`}>{clock}</div>
        <div className="pomo-progress" aria-hidden><i style={{ width: `${pct}%` }} /></div>
        <div className="pomo-timer-meta">
          <span>第 {cycleIndex}/{cycleTotal} 轮</span>
          <span>{view?.window || `${draft.focus_minutes} 分钟一组`}</span>
        </div>
        <div className={`pomo-hint-line${view?.over ? " over" : ""}`}>
          {view?.over ? view.over_hint : view?.status === "paused" ? "已暂停 · 点「继续」接着走" : (view?.next_label || "点「开始专注」，屏幕上会出现大字倒计时")}
        </div>
        <div className="pomo-actions">
          {idle ? <button className="button primary" disabled={!!busy || !canTalk} onClick={() => act("start")}><Play size={16}/>{busy === "start" ? "正在开始…" : "开始专注"}</button> : null}
          {running ? <button className="button soft" disabled={!!busy} onClick={() => act("pause")}><Pause size={16}/>暂停</button> : null}
          {view?.status === "paused" ? <button className="button primary" disabled={!!busy} onClick={() => act("resume")}><Play size={16}/>继续</button> : null}
          {view?.over ? <button className="button primary" disabled={!!busy} onClick={() => act("skip")}><SkipForward size={16}/>{view.phase === "focus" ? "进入休息" : "回到专注"}</button> : null}
          {!idle && !view?.over ? <button className="button soft" disabled={!!busy} onClick={() => act("skip")}><SkipForward size={16}/>跳过</button> : null}
          {!idle ? <button className="button soft" disabled={!!busy} onClick={() => act("stop")}><Square size={16}/>停止</button> : null}
        </div>
      </section>
      <div className="pomo-side">
        <section className="pomo-card">
          <div className="pomo-side-title">今日专注</div>
          <div className="pomo-stats">
            <div><b>{data?.stats?.focus_count ?? 0}</b><span>个番茄</span></div>
            <div><b>{fmtFocusDuration(data?.stats?.focus_seconds ?? 0)}</b><span>累计专注</span></div>
          </div>
        </section>
        <section className={`pomo-card pomo-screen-card${onScreen ? " ok" : ""}`}>
          <div className="pomo-side-title">{onScreen ? <><ShieldCheck size={15}/>双屏已是番茄钟</> : <><RefreshCw size={15}/>屏幕还没切到番茄钟</>}</div>
          <p>{onScreen
            ? "A 屏（黑白快刷）显示大字倒计时，B 屏（四色）显示今日专注统计与进度条。"
            : `当前场景的 A 屏是「${aMode}」，B 屏是「${bMode}」——启动计时后屏幕上也不会有倒计时。`}</p>
          {!onScreen ? <button className="button soft" disabled={!hasDevice || switching} onClick={switchScreen}><RefreshCw size={15}/>{switching ? "正在切换…" : "把 A/B 双屏切到番茄钟并下发"}</button> : null}
        </section>
      </div>
    </div>
    {deviceMac ? <section className="pomo-card pomo-preview-card">
      <div className="pomo-side-title">屏幕上此刻的样子 <small>与设备同一套出图</small></div>
      <div className="pomo-preview-imgs">
        <figure><img alt="A 屏番茄钟预览" src={previewUrl("a")} /><figcaption>A 屏 · {panelColorName(screen.aColors)} · 大字倒计时</figcaption></figure>
        <figure><img alt="B 屏今日专注统计预览" src={previewUrl("b")} /><figcaption>B 屏 · {panelColorName(screen.bColors)} · 今日专注统计</figcaption></figure>
      </div>
      <p className="tt-hint">墨水屏不是秒级刷新：A 屏走黑白局刷快刷波形，倒计时数字每分钟跳一次；B 屏是四色全刷，随每分钟刷新更新进度条。真正按秒跳动要改固件做短周期轮询，彩屏每分钟全刷既耗电又留残影，不划算。</p>
    </section> : null}
    <section className="pomo-card pomo-setup">
      <div className="pomo-side-title">计时参数 <small>点「开始专注」时随请求下发，不改动已保存的场景配置</small></div>
      <div className="pomo-chips">
        {POMODORO_PRESETS.map((p) => <button key={p.key} type="button" className={`pomo-chip${draft.key === p.key ? " on" : ""}`} onClick={() => pickPreset(p.key)}>{p.label}</button>)}
      </div>
      <div className="field-row">
        <label>专注分钟<input type="number" min={1} max={180} value={draft.focus_minutes} onChange={(e) => setNum("focus_minutes", e.target.value)}/></label>
        <label>短休分钟<input type="number" min={1} max={60} value={draft.short_break_minutes} onChange={(e) => setNum("short_break_minutes", e.target.value)}/></label>
      </div>
      <div className="field-row">
        <label>长休分钟<input type="number" min={1} max={120} value={draft.long_break_minutes} onChange={(e) => setNum("long_break_minutes", e.target.value)}/></label>
        <label>几轮后长休<input type="number" min={1} max={12} value={draft.long_break_after} onChange={(e) => setNum("long_break_after", e.target.value)}/></label>
      </div>
    </section>
  </div>;
}

function ScreenForm({ kind, sceneKey, value, onChange, archive, onFixArchive, aMode }: { kind: "a"|"b"; sceneKey: SceneKey; value: ScreenConfig; onChange: (p: Partial<ScreenConfig>) => void; archive: UserArchive; onFixArchive?: (s: ArchiveSection) => void; aMode?: string }) {
  const [pubApps, setPubApps] = useState<PublishedApp[]>([]);
  const [pubErr, setPubErr] = useState("");
  useEffect(() => {
    api<{ apps: PublishedApp[] }>("/api/published-apps")
      .then((r) => setPubApps(r.apps || []))
      .catch((e) => setPubErr((e as Error).message));
  }, []);
  const allModes = (SCENE_MODES[sceneKey] || SCENE_MODES.custom)[kind] || [];
  // 传统文化：B 屏只能选与 A 屏同一命理体系的版式（八字流运 / 紫微流运），不给出会串体系的选项
  const baseModes = sceneKey === "fate" && kind === "b"
    ? allModes.filter((m) => fateBCompatible(aMode || "fate-bazi", m.key))
    : allModes;
  // 平台内置接入（来自「已上线应用」目录的 builtin 条目，如番茄钟）自动进入模式
  // 下拉，任意场景都能选；若该场景固有列表已有同名模式则不重复添加。
  const builtinApps = pubApps.filter((a) => a.builtin && a.mode && a.mode !== "published-app");
  const builtinModes = builtinApps
    .filter((a) => !baseModes.some((m) => m.key === a.mode))
    .map((a) => ({ key: a.mode as string, label: a.titles?.[kind] || a.name }));
  const mergedModes = [...baseModes, ...builtinModes];
  const modes = value.mode === "published-app" && !mergedModes.some((m) => m.key === "published-app")
    ? [...mergedModes, { key: "published-app", label: "已上线应用" }]
    : mergedModes;
  const activeMode = modes.some((m) => m.key === value.mode) ? value.mode : (modes[0]?.key || value.mode);
  // 「已上线应用」模式下的 ISV 选择只列开发者应用；内置接入已作为模式本身可选。
  const developerApps = pubApps.filter((a) => !a.builtin);
  const familySource = (mode: string) => kind === "b"
    ? mode === "album" ? "后台相册（内容管理）" : "后台家庭日程（内容管理）"
    : ({ family: "家庭内容管理（天气、快递缴费、待办、日程、采购、纪念日）", "family-weather": "实时天气 API（设备城市）", "family-express-bills": "家庭内容管理（快递与缴费）", "family-todos": "家庭内容管理（待办与便签）", "family-shopping": "家庭内容管理（采购清单）", "family-anniversary": "家庭内容管理（纪念日）", notes: "后台便签", album: "后台相册（内容管理）" } as Record<string, string>)[mode] || "家庭内容管理";
  // 切换模式时同步「内容来源」文案：家庭与系统场景的 source 有明确归属，
  // 其它场景沿用用户手填值（不覆写）。
  const autoSource = (mode: string): string | null => {
    if (sceneKey === "system") {
      if (kind === "b") {
        if (mode === "album-tf") return "TF 卡（/xiaowu/images）";
        if (mode === "album") return "后台相册（内容管理）";
        return "实时天气（按城市）";
      }
      return mode === "album" ? "后台相册（内容管理）" : "设备内置";
    }
    if (sceneKey === "family") return familySource(mode);
    return null;
  };
  const sourceOptions = sceneKey === "finance"
    ? ["行情数据源"]
    : [
        ...(kind === "b" ? ["课程表", "天气", "每日作业"] : []),
        "后台手动配置", "相册（后台上传）", "飞书日历", "TF 卡", "行情数据源",
      ];
  const refreshOptions = ["每 5 分钟", "每 10 分钟", "每 15 分钟", "每 30 分钟", "每 12 小时", "每 24 小时"];
  return <div className={`screen-form ${kind}`}>
    <div className="screen-form-head"><div><span>{kind.toUpperCase()} 屏</span><h3>{kind === "a" ? "FPC1 · 色彩可选" : "FPC2 · 色彩可选"}</h3></div><span className="screen-status"><i/>已启用</span></div>
    <label>屏幕内容名称<input value={value.title} onChange={(e) => onChange({ title: e.target.value })}/></label>
    <label>{kind.toUpperCase()} 屏模式<select value={activeMode} onChange={(e) => {
      const next = e.target.value;
      if (next === "clock") {
        // 系统默认时钟：刷新节拍由后端按 1 分钟强制下发，这里同步标题/来源/模块文案。
        onChange({
          mode: "clock", appId: undefined, title: "时钟", source: "设备时钟",
          refresh: "每 1 分钟", modules: ["时间", "日期星期", "供电/电量"],
        });
        return;
      }
      const builtin = builtinApps.find((a) => a.mode === next);
      if (builtin) {
        // 选平台内置接入（如番茄钟）：直接写内置模式 + 对应屏的标题/模块/刷新节拍。
        onChange({
          mode: next,
          appId: undefined,
          title: builtin.titles?.[kind] || builtin.name,
          source: `${builtin.name}（平台内置）`,
          refresh: builtin.refresh || "每次唤醒",
          modules: builtin.modules?.[kind] || [],
        });
        return;
      }
      const src = autoSource(next);
      onChange({ mode: next, ...(src ? { source: src } : {}) });
    }}>{modes.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}</select></label>
    <ArchiveNeedBanner compact section={archiveSectionFor(sceneKey, [activeMode])} archive={archive} onFix={onFixArchive} />
    {value.mode === "published-app" ? (
      <div className="pub-app-pick">
        <label>ISV 应用
          {developerApps.length === 0 ? (
            <span className="pub-app-empty">暂无已上线应用，请先在「已上线应用」确认开发者提交的应用已审核通过并启用。</span>
          ) : (
            <select value={value.appId || ""} onChange={(e) => { const a = developerApps.find((x) => x.app_id === e.target.value); if (a) onChange({ mode: "published-app", appId: a.app_id, title: a.name, source: a.preview_url, refresh: "每次唤醒" }); }}>
              <option value="">请选择要展示的 ISV 应用…</option>
              {developerApps.map((a) => <option key={a.app_id} value={a.app_id}>{a.name}（ISV提供）</option>)}
            </select>
          )}
        </label>
        {pubErr ? <p className="form-error">{pubErr}</p> : null}
        {value.appId ? (
          <p className="tt-hint">当前展示：<b>{value.title}</b> · ISV提供。设备拉图时由后端生成该应用的 e-ink 卡片（应用名 + 简介 + 入口二维码），扫码在手机打开完整交互。</p>
        ) : (
          <p className="tt-hint">选择「已上线应用」模式后，请从上方选择一款已审核上线的 ISV 应用，保存即下发到本屏。</p>
        )}
      </div>
    ) : null}
    {value.mode === "pomodoro" ? <PomodoroConfig value={value.preset} onChange={(preset) => onChange({ preset })}/> : null}
    {value.mode === "album-tf" ? <p className="tt-hint">TF 卡相册：把 JPG 放进卡的 <b>/xiaowu/images</b> 目录，设备每次刷新轮换下一张。图片不经过服务器，断网也能播；卡没插或目录为空时自动回落到后台相册。</p> : null}
    {value.mode === "welcome" ? <p className="tt-hint">欢迎页由服务端出图（品牌 + 唤醒引导 + 底部电量），不依赖任何内容数据；后台改标题不会影响版式。</p> : null}
    {value.mode === "clock" ? <p className="tt-hint">时钟模式由服务端按当前时间出图：大号 HH:MM + 底部分隔线与「日期 星期 · USB 供电/电量」，不依赖内容数据。A 屏每分钟整点自动拉图，分钟变化走黑白差分快刷（不是秒表），跨小时后的首帧自动全刷清残影。</p> : null}
    {value.mode === "xiaowu-today" ? <p className="tt-hint">小悟今日取「家庭日程（今天）+ 未完成作业 + 便签」，按 日程 → 作业 → 便签 排前 4 条；日期、电量、尾号由服务端按设备实时状态出图。</p> : null}
    {sceneKey === "family" && <p className="tt-hint">家庭提醒由所选模式决定读取的内容，来源标签自动对应「内容管理」中的相应数据，不能手动选成其他来源；家庭日程在「内容管理 → 家庭日程」维护。{value.mode === "family-weather" ? "城市在 dual「个人中心 → 家庭与设备位置」设置；此处会请求实时天气，设备刷新时也使用同一城市。" : ""}</p>}
    <div className="field-row"><label>数据来源{sceneKey === "family" ? <input value={familySource(value.mode || modes[0].key)} readOnly /> : <select value={value.source} onChange={(e) => onChange({ source: e.target.value })}>{[value.source, ...sourceOptions.filter((source) => source !== value.source)].map((source) => <option key={source} value={source}>{source}</option>)}</select>}</label><label>刷新频率<select value={value.refresh} onChange={(e) => onChange({ refresh: e.target.value })}>{[value.refresh, ...refreshOptions.filter((refresh) => refresh !== value.refresh)].map((refresh) => <option key={refresh} value={refresh}>{refresh}</option>)}</select></label></div>
    <div className="module-label"><span>内容模块</span><button onClick={() => { const preset = ["相册", "天气", "倒计时"].find((m) => !value.modules.includes(m)) || "新模块"; onChange({ modules: [...value.modules, preset] }); }}><Plus size={14}/>添加</button></div>
    <div className="modules">{value.modules.map((module, index) => <div key={`${module}-${index}`}><span className="drag">⋮⋮</span><input value={module} onChange={(e) => { const next = [...value.modules]; next[index] = e.target.value; onChange({ modules: next }); }}/><button aria-label="删除模块" onClick={() => onChange({ modules: value.modules.filter((_, i) => i !== index) })}><X size={14}/></button></div>)}</div>
  </div>;
}

function ScreenPreview({ kind, sceneKey, scene, config, content, screen, deviceMac, weatherPreview, weatherLoading, weatherError }: { kind: "a"|"b"; sceneKey: SceneKey; scene: string; config: ScreenConfig; content: ContentState; screen: ScreenSpec; deviceMac?: string; weatherPreview?: DualWeatherPreview | null; weatherLoading?: boolean; weatherError?: string }) {
  const dims = screen.size === "5.83" ? "648 × 480" : "400 × 300";
  let body: React.ReactNode;
  if (config.mode === "pomodoro") {
    // 番茄钟配置预览：按当前表单里的预设画「空闲待开始」画面（不读设备旧会话），
    // 改时长/轮次立刻反映到预览：A 屏显示设定的专注时长（如 45:00），B 屏轮次与休息提示同步。
    const persona = kind === "a" ? "DUAL_A" : "DUAL_B";
    const colors = kind === "b" ? screen.bColors : screen.aColors;
    const p = config.preset || {};
    const pomoParams = [
      `persona=${persona}`, "w=400", "h=300", `colors=${colors}`, `forceColors=${colors}`,
      `sceneKey=${encodeURIComponent(sceneKey)}`, "aMode=pomodoro", "bMode=pomodoro",
      "pomoPreview=1",
      `pomoKey=${encodeURIComponent(p.key || "focus")}`,
      `pomoName=${encodeURIComponent(p.name || "专注")}`,
      `pomoFocus=${typeof p.focus_minutes === "number" ? p.focus_minutes : 25}`,
      `pomoShort=${typeof p.short_break_minutes === "number" ? p.short_break_minutes : 5}`,
      `pomoLong=${typeof p.long_break_minutes === "number" ? p.long_break_minutes : 20}`,
      `pomoAfter=${typeof p.long_break_after === "number" ? p.long_break_after : 4}`,
      deviceMac ? `mac=${encodeURIComponent(deviceMac)}` : "",
    ].filter(Boolean).join("&");
    body = <div className="kline-full"><img className="kline-full-img" alt="专注番茄"
      src={`${BASE_PATH}/api/preview?${pomoParams}`} /></div>;
  } else if (sceneKey === "study" && kind === "a") {
    body = aModePreview(config.mode || "notes", content);
  } else if (sceneKey === "study" && kind === "b") {
    // 与后端 render_dual_screen 一致：今日无课且相册有照片 → 相册兜底
    const todayIdx = (new Date().getDay() + 6) % 7; // 周一=0
    const hasCourse = (content.courseTable.periods || []).some((_, p) => !!content.courseTable.grid?.[todayIdx]?.[p]?.name);
    body = !hasCourse && (content.album?.photos?.length || 0) > 0
      ? <AlbumPreview album={content.album} />
      : <CoursePreview ct={content.courseTable} colors={screen.bColors} />;
  } else if (sceneKey === "health") {
    body = <SceneModePreview title={config.title} modules={config.modules} note="提醒内容可在内容管理中维护" />;
  } else if (sceneKey === "finance") {
    const mode = config.mode || (kind === "b" ? "finance-trend" : "finance-watch");
    body = kind === "a" && mode === "notes"
      ? <NotesPreview notes={content.notes} />
      : <FinanceModePreview kind={kind} mode={mode} />;
  } else if (sceneKey === "system") {
    // 系统场景（出厂默认）：A 时钟/欢迎页/便签/相册，B 天气/相册，全部走后端真实出图，
    // 前端不复刻版式——设备取图与后台看到的是同一份 render.py 输出。
    const persona = kind === "a" ? "DUAL_A" : "DUAL_B";
    const colors = kind === "b" ? screen.bColors : screen.aColors;
    const mode = config.mode || (kind === "a" ? "clock" : "weather");
    const liveParams = [
      `persona=${persona}`,
      "w=400",
      "h=300",
      `colors=${colors}`,
      `forceColors=${colors}`,
      "sceneKey=system",
      `${kind === "a" ? "aMode" : "bMode"}=${encodeURIComponent(mode)}`,
      deviceMac ? `mac=${encodeURIComponent(deviceMac)}` : "",
      `v=${colors}-${encodeURIComponent(mode)}`,
    ].filter(Boolean).join("&");
    body = <div className="kline-full"><img className="kline-full-img" alt={kind === "a" ? "A 屏欢迎页" : "B 屏天气或相册"} src={`${BASE_PATH}/api/preview?${liveParams}`} /></div>;
  } else if (sceneKey === "family") {
    // 家庭看板一律用后端真实出图：与设备取图是同一套 render.py，
    // 后台看到的版式就是屏上会显示的版式（旧实现是前端手绘三栏卡片，
    // 与设备实际出图完全不同，用户没法把两边对上）。
    // 注意：内容改动需要点「保存模式」后预览才会刷新。
    const persona = kind === "a" ? "DUAL_A" : "DUAL_B";
    const colors = kind === "b" ? screen.bColors : screen.aColors;
    const familyMode = config.mode || "family";
    const liveParams = [
      `persona=${persona}`,
      "w=400",
      "h=300",
      `colors=${colors}`,
      `forceColors=${colors}`,
      "sceneKey=family",
      kind === "a" ? `aMode=${encodeURIComponent(familyMode)}` : `bMode=${encodeURIComponent(familyMode)}`,
      deviceMac ? `mac=${encodeURIComponent(deviceMac)}` : "",
      `v=${colors}-${encodeURIComponent(familyMode)}`,
    ].filter(Boolean).join("&");
    body = <div className="kline-full"><img className="kline-full-img" alt={kind === "a" ? "A 屏家庭今日总览" : "B 屏家庭周历"} src={`${BASE_PATH}/api/preview?${liveParams}`} /></div>;
  } else if (sceneKey === "fate") {
    // 传统文化：与设备同一套 render.py 出图（A 排盘 / B 同体系流运），不再用静态占位
    const persona = kind === "a" ? "DUAL_A" : "DUAL_B";
    const colors = kind === "b" ? screen.bColors : screen.aColors;
    const mode = config.mode || (kind === "a" ? "fate-bazi" : "fate-bazi-yun");
    const liveParams = [
      `persona=${persona}`,
      "w=400",
      "h=300",
      `colors=${colors}`,
      `forceColors=${colors}`,
      "sceneKey=fate",
      `${kind === "a" ? "aMode" : "bMode"}=${encodeURIComponent(mode)}`,
      deviceMac ? `mac=${encodeURIComponent(deviceMac)}` : "",
      `v=${colors}-${encodeURIComponent(mode)}`,
    ].filter(Boolean).join("&");
    body = <div className="kline-full"><img className="kline-full-img" alt={kind === "a" ? "A 屏命理排盘" : "B 屏命理流运"} src={`${BASE_PATH}/api/preview?${liveParams}`} /></div>;
  } else if (sceneKey === "office") {
    body = <SceneModePreview title={config.title} modules={config.modules} note="办公场景" />;
  } else {
    body = <SceneModePreview title={config.title} modules={config.modules} note="自定义场景" />;
  }
  const colorBadge = panelColorName(kind === "b" ? screen.bColors : screen.aColors);
  return <div className={`preview-card ${kind}`}><div className="preview-meta"><span>实时预览</span><small>{dims}` · ${colorBadge}`</small></div>{body}</div>;
}

function CalendarPreview() { return <div className="calendar-preview"><div className="week">{["一","二","三","四","五","六","日"].map(v=><b key={v}>{v}</b>)}</div><div className="days">{Array.from({length:28},(_,i)=><span key={i} className={i===15?"today":i===17?"event":""}>{i+1}</span>)}</div><p><i/>今天 · 家庭日晚餐</p></div>; }
function WeatherBoard({ data, loading, error, city }: { data?: DualWeatherPreview | null; loading: boolean; error: string; city: string }) {
  if (!data) return <div className="eink-screen weather-board"><div className="weather-board-head"><b>{city}</b><span>{loading ? "正在获取天气…" : "实时天气"}</span></div><div className="weather-board-empty">{error || (loading ? "正在读取天气预报" : "暂无天气数据，请先在「个人信息 → 家庭与设备位置」设置城市")}</div></div>;
  const currentTemp = data.current_temp || data.today_temp || "--";
  const now = new Date();
  const weekLabel = "日一二三四五六"[now.getDay()];
  const term = data.solar_term ? `${data.solar_term} · 第${data.solar_term_day || "1"}天` : "";
  return <div className="eink-screen weather-board">
    <div className="wb-head">
      <div className="wb-head-city"><b>{data.city || city}</b><small>{data.city_pinyin}</small>{term ? <i className="wb-term">{term}</i> : null}</div>
      <div className="wb-head-right"><b>天气</b></div>
    </div>
    <div className="wb-mid">
      <div className="wb-now">
        <div className="wb-temp"><strong>{currentTemp.replace("°", "")}</strong><i>°</i></div>
        <div className="wb-now-mid">
          <b>{data.today_desc}</b>
          <small>体感 {data.feels_like || "--"}</small>
          <small>湿度 {data.today_humidity || "--"}</small>
          <small>风力 {data.today_wind_dir || ""} {data.today_wind_level || ""}</small>
        </div>
        <div className="wb-now-icon"><WeatherIcon code={data.today_code} description={data.today_desc}/></div>
      </div>
      <div className="wb-cal">
        <div className="wb-cal-top"><b>{now.getFullYear()}年{now.getMonth() + 1}月</b><span>第{Math.ceil(now.getDate() / 7)}周</span></div>
        <div className="wb-cal-day"><strong>{now.getDate()}</strong><div><b>星期{weekLabel}</b><small>{data.lunar_date || "--"}</small></div></div>
        <div className="wb-cal-lunar"><span>{data.lunar_year || ""}</span><span>{data.lunar_zodiac ? `${data.lunar_zodiac}年` : ""}</span>{term ? <i>{term}</i> : null}</div>
        <div className="wb-plate"><b>限行</b><span>{data.plate_limit || "--"}</span><small>尾号</small></div>
      </div>
    </div>
    <div className="wb-divider"><span>三日天气 · 最高 / 最低 / ℃</span></div>
    <div className="wb-forecast">{(data.forecast || []).slice(0, 3).map((day, i) => <div className="wb-day" key={`${day.date}-${i}`}>
      <small className="wb-day-date">{day.date}</small>
      <WeatherIcon code={day.code} description={day.desc}/>
      <span className="wb-day-desc">{day.desc}</span>
      <b className="wb-day-temp">{day.temp_range.replace("°~", "° / ")}</b>
    </div>)}</div>
    <div className="wb-tip"><b>温馨提示</b><span>{data.advice || "根据天气变化，注意添减衣物。"}</span><small>日出 {data.sunrise} · 日落 {data.sunset}</small></div>
    <div className="weather-board-footer"><span><Cloud size={13}/> 天气预报 · {data.updated_at || ""}</span><span>小悟 AI · 实时</span></div>
  </div>;
}
function WeatherIcon({ code, description }: { code?: number; description: string }) { const d = description || ""; const props = { size: 25, strokeWidth: 1.8 }; if (/雨|雷|阵雨/.test(d) || (code !== undefined && [51,53,55,61,63,65,80,81,82,95,96,99].includes(code))) return <CloudRain {...props}/>; if (/雪/.test(d) || (code !== undefined && [71,73,75,77,85,86].includes(code))) return <CloudSnow {...props}/>; if (/晴/.test(d) || code === 0) return <Sun {...props}/>; if (/多云/.test(d) || code === 1 || code === 2) return <CloudSun {...props}/>; return <Cloud {...props}/>; }
function SceneModePreview({ title, modules, note }: { title: string; modules: string[]; note: string }) { return <div className="eink-screen"><div className="eink-title"><b>{title}</b><span>场景专属</span></div><div className="eink-list">{modules.slice(0, 5).map((m, i) => <div key={`${m}-${i}`}><span>{i === 0 ? "●" : "○"} {m}</span><b>{i === 0 ? "今日" : ""}</b></div>)}</div><small className="eink-sub">{note}</small></div>; }

// 理财 A/B 屏预览：拉真实行情按设备版式渲染（自选/推荐/持仓/黄金）
type FinanceRow = { code: string; name?: string; price?: number | null; pct?: number | null; reason?: string; advice?: string };
function FinanceModePreview({ kind, mode }: { kind: "a" | "b"; mode: string }) {
  const [rows, setRows] = useState<FinanceRow[]>([]);
  const [summary, setSummary] = useState<{ pnl?: number | null; pnl_pct?: number | null; market_value?: number | null } | null>(null);
  const [watch, setWatch] = useState<WatchItem[]>([]);
  const [klineIdx, setKlineIdx] = useState(0);
  const [autoPlay, setAutoPlay] = useState(true);
  const [err, setErr] = useState("");
  const rotate = mode === "finance-trend" && kind === "b" && watch.length > 1;
  const cur = watch[Math.min(klineIdx, Math.max(0, watch.length - 1))];
  // 新增大盘全景(A) / 板块动向(B)：直接渲染后端真实墨水屏画面，所见即所得
  const isLiveRender = (kind === "a" && mode === "finance-market") || (kind === "b" && mode === "finance-sectors");

  useEffect(() => {
    if (isLiveRender) return; // 这两种模式由后端实时出图，无需前端拉取列表
    let alive = true;
    (async () => {
      try {
        setErr(""); setSummary(null); setWatch([]); setKlineIdx(0);
        if (mode === "finance-gold") {
          const r = await api<{ items: FinanceRow[] }>("/api/finance/gold");
          if (alive) setRows(r.items || []);
        } else if (mode === "finance-reco") {
          const r = await api<{ items: FinanceRow[] }>("/api/finance/recommend");
          if (alive) setRows(r.items || []);
        } else if (mode === "finance-portfolio") {
          const r = await api<{ positions: FinanceRow[]; summary: typeof summary }>("/api/finance/portfolio");
          if (alive) { setRows((r.positions || []).slice(0, 5)); setSummary(r.summary || null); }
        } else {
          // finance-watch / finance-trend：自选股 × 实时行情
          const w = await api<{ watchlist: WatchItem[] }>("/api/finance/watchlist").catch(() => ({ watchlist: [] }));
          const list = w.watchlist || [];
          const codes = list.slice(0, 5).map((x) => x.code);
          if (!list.length) { if (alive) setErr("自选股为空 · 请在「内容管理 → 自选股」添加"); return; }
          const q = await api<{ quotes: FinanceRow[] }>(`/api/finance/quote?codes=${encodeURIComponent(codes.join(","))}`);
          if (!alive) return;
          setRows((q.quotes || []).map((x, i) => ({ ...x, name: list[i]?.name || x.name })));
          if (kind === "b" && mode === "finance-trend") setWatch(list);
        }
      } catch (e) { if (alive) setErr((e as Error).message); }
    })();
    return () => { alive = false; };
  }, [kind, mode]);

  // 自动轮播：8 秒切下一只自选
  useEffect(() => {
    if (!rotate || !autoPlay) return;
    const t = setInterval(() => setKlineIdx((i) => (i + 1) % watch.length), 8000);
    return () => clearInterval(t);
  }, [rotate, autoPlay, watch.length]);

  // 大盘全景(A) / 板块动向(B)：展示后端实时渲染的墨水屏画面（与设备一致）
  if (kind === "a" && mode === "finance-market") {
    return <div className="kline-full"><img className="kline-full-img" alt="大盘全景" src={`${BASE_PATH}/api/preview?persona=DUAL_A&w=400&h=300&sceneKey=finance&aMode=finance-market`} /></div>;
  }
  if (kind === "b" && mode === "finance-sectors") {
    return <div className="kline-full"><img className="kline-full-img" alt="板块动向" src={`${BASE_PATH}/api/preview?persona=DUAL_B&w=400&h=300&colors=4&sceneKey=finance&bMode=finance-sectors`} /></div>;
  }
  if (err) return <div className="eink-screen"><div className="eink-title"><b>实时行情</b></div><div className="eink-list">{[0, 1, 2].map((i) => <div key={i}><span>○ 暂无数据</span></div>)}</div><small className="eink-sub">{err}</small></div>;
  if (kind === "b" && rotate) return (
    <div className="kline-full" onClick={() => { setAutoPlay(false); setKlineIdx((i) => (i + 1) % watch.length); }} title="点击切换下一只自选股">
      {cur ? <img className="kline-full-img" src={`${BASE_PATH}/api/finance/kline/image?code=${encodeURIComponent(cur.code)}&days=60&w=800&h=600&colors=4&t=${klineIdx}`} alt={`${cur.name || cur.code} 日 K`} /> : null}
      <div className="kline-full-bar" onClick={(e) => { e.stopPropagation(); setAutoPlay((v) => !v); }}>
        <span>{cur ? `${cur.name || cur.code} · 第 ${klineIdx + 1}/${watch.length} 只` : "加载中…"}</span>
        <button aria-label="轮播开关">{autoPlay ? "轮播中 · 点击暂停" : "已暂停 · 点击轮播"}</button>
      </div>
    </div>
  );
  const title = mode === "finance-reco" ? "推荐股" : mode === "finance-portfolio" ? "资金看板" : mode === "finance-gold" ? "黄金/期货" : "实时行情";
  return <div className="eink-screen">
    <div className="eink-title"><b>{title}</b><span>{summary ? (summary.pnl != null ? `${summary.pnl > 0 ? "+" : ""}${summary.pnl.toFixed(0)}` : `${summary.pnl}`) : new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}</span></div>
    <div className="eink-list">
      {rows.length ? rows.map((r) => <div key={r.code} className="eink-quote-row">
        <span className="eink-quote-name">{r.name || r.code}<small>{r.reason || r.advice || ""}</small></span>
        <b className={`eink-quote-px ${r.pct != null ? (r.pct > 0 ? "up" : (r.pct < 0 ? "down" : "")) : ""}`}>
          {r.price != null ? r.price.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "--"}
          <small>{r.pct != null ? `${r.pct > 0 ? "▲" : "▼"}${Math.abs(r.pct)}%` : ""}</small>
        </b>
      </div>) : <div><span>○ 暂无数据</span></div>}
    </div>
    <small className="eink-sub">{mode === "finance-portfolio" ? `总盈亏 ${summary?.pnl_pct != null ? `${summary.pnl_pct > 0 ? "+" : ""}${summary.pnl_pct}%` : "--"} · 持仓明细见「资金管理」` : `数据源 · 行情数据源 · 每 5 分钟`}</small>
  </div>;
}
function BarsPreview({ photo }: { photo?: boolean }) { return photo ? <div className="photo-preview"><span>照片 / 海报预览</span><div/><p>来自后台相册 · 3 张</p></div> : <div className="bars-preview"><div>{[28,42,35,58,51,67,62,79,70,86].map((v,i)=><i key={i} style={{height:`${v}%`}}/>)}</div><p><span>黄金 AU</span><b>▲ 0.84%</b></p><p><span>沪深 300</span><b>▼ 0.26%</b></p></div>; }

function ScreenSummary({ kind, config }: { kind: "a"|"b"; config: ScreenConfig }) { return <div className={`screen-summary ${kind}`}><div className="summary-head"><span>{kind.toUpperCase()} 屏</span><div><b>{config.title}</b><small>{kind === "a" ? "FPC1 · 色彩可选" : "FPC2 · 色彩可选"}</small></div><i>已启用</i></div><div className="summary-body">{config.modules.slice(0,4).map(m=><span key={m}><Check size={13}/>{m}</span>)}</div><div className="summary-foot"><span><RefreshCw size={13}/>{config.refresh}</span><span><Cloud size={13}/>{config.source}</span></div></div>; }

function DeviceManager({ devices, user, refresh, openAuth, openPair, notify, choose }: { devices: Device[]; user: User|null; refresh:()=>Promise<void>; openAuth:()=>void; openPair:()=>void; notify:(m:string)=>void; choose:(m:string)=>void }) {
  async function unbind(device: Device) { if (!confirm(`确认解绑 ${device.nickname || device.mac}？`)) return; try { await api(`/api/user/devices/${encodeURIComponent(device.mac)}`, { method: "DELETE" }); await refresh(); notify("设备已解绑"); } catch (e) { notify((e as Error).message); } }
  if (!user) return <EmptyState icon={<ShieldCheck/>} title="登录后管理你的设备" text="这里复用 小悟AI 的账号、设备绑定和所有权体系。" action="登录账号" onAction={openAuth}/>;
  // 平台管理员登录时后端返回全平台设备（role="admin"），页面切到「全平台」视角。
  const adminView = devices.some((d) => d.role === "admin");
  const [selectedMac, setSelectedMac] = useState<string>("");
  useEffect(() => { if (!selectedMac && devices[0]) setSelectedMac(devices[0].mac); }, [devices, selectedMac]);
  return <><div className="page-intro row"><div><span className="kicker">DEVICE FLEET</span><h2>设备与绑定</h2><p>{adminView ? "平台管理员视角：展示全平台设备，可直接配置任意设备的内容。" : "绑定关系与原 小悟AI 后台共享，不会创建重复设备。"}</p></div><button className="button primary" onClick={openPair}><Plus size={16}/>绑定设备</button></div>
    {devices.length === 0 ? <EmptyState icon={<Cpu/>} title="还没有绑定设备" text="输入设备屏幕上的配对码，或使用设备 MAC 地址绑定。" action="绑定第一台设备" onAction={openPair}/> : <div className="device-table"><div className="table-head"><span>设备</span><span>连接状态</span><span>{adminView ? "归属账号" : "角色"}</span><span>最后活动</span><span/></div>{devices.map(d=><div className={"device-row" + (d.mac === selectedMac ? " active" : "")} key={d.mac} onClick={()=>setSelectedMac(d.mac)}><div className="device-name"><i><Cpu size={19}/></i><span><b>{d.nickname || "双屏墨水屏"}</b><small>{d.mac}</small></span></div><span className={`status-pill ${d.is_online?"on":""}`}><i/>{d.is_online?"在线":"离线"}</span><span>{adminView ? (d.owner || "未绑定") : (d.role === "owner" ? "所有者" : "共享成员")}</span><span>{d.last_seen || "暂无记录"}</span><div className="row-actions" onClick={(e)=>e.stopPropagation()}><button onClick={()=>choose(d.mac)}>配置</button>{adminView ? null : <button className="danger" aria-label="解绑" onClick={()=>void unbind(d)}><Trash2 size={15}/></button>}</div></div>)}    </div>}
    {selectedMac ? <DeviceTfCard mac={selectedMac} /> : null}
    {!adminView && selectedMac ? (() => {
      const dev = devices.find((d) => d.mac === selectedMac);
      return dev ? <section className="shared-members-section">
        <div className="page-intro row"><div><span className="kicker">COLLABORATION</span><h2>{dev.nickname || "双屏设备"} · 共享成员</h2><p>成员体系复用 小悟AI。所有者可以邀请、审批和移除成员。</p></div></div>
        <SharedMembersBlock device={dev} user={user} notify={notify} />
      </section> : null;
    })() : null}
  </>;
}

function DeviceTfCard({ mac }: { mac: string }) {
  const [storage, setStorage] = useState<{
    mounted?: boolean; status?: string; total_mb?: number; free_mb?: number;
    categories?: Record<string, string[]>;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const refresh = useCallback(async () => {
    if (!mac) return;
    setLoading(true); setErr("");
    try {
      const r = await api<{ storage: any }>(`/api/device/${encodeURIComponent(mac)}/storage`);
      setStorage(r.storage || null);
    } catch (e) { setErr((e as Error).message); }
    finally { setLoading(false); }
  }, [mac]);
  useEffect(() => { void refresh(); }, [refresh]);
  const cats = storage?.categories || {};
  // 容量优先用设备上报的数字字段；老固件只有文本（且可能是 total=lu 这种
  // nano-printf 残留），交给 tf-capacity 解析/丢弃，界面不再直接渲染 status。
  const capacity = resolveTfCapacity(storage);
  const tfNote = tfStatusNote(storage);
  const meta: { label: string; key: string }[] = [
    { label: "照片", key: "images" },
    { label: "音频", key: "audio" },
    { label: "小说", key: "books" },
    { label: "录音", key: "recordings" },
  ];
  return (
    <div className="tf-card-panel">
      <div className="page-intro row">
        <div><span className="kicker">LOCAL TF CARD</span><h2>{mac} · 本地 TF 卡</h2>
          <p>设备在 <code>/xiaowu</code> 下自动建目录：images（照片）、audio（音频）、books（小说 md/txt）、recordings（本地录音）。</p></div>
        <button className="button soft" disabled={loading} onClick={() => void refresh()}>{loading ? "刷新中…" : "刷新"}</button>
      </div>
      {err ? <p className="tt-empty">{err}</p> : null}
      {!loading && !storage ? <div className="tt-empty">暂无 TF 卡上报数据。设备插卡并联网后会自动上报；若长期为空，请确认已插入 FAT32 格式 TF 卡（暂不支持 exFAT）。</div> : null}
      {storage ? (
        <>
          <div className="tf-status">
            <span className={`status-pill ${storage.mounted ? "on" : ""}`}><i/>{storage.mounted ? "已挂载" : "未挂载"}</span>
            {capacity.totalMb != null ? (
              <span>总容量 {formatCapacity(capacity.totalMb)} · 可用 {formatCapacity(capacity.freeMb, "未知")}</span>
            ) : storage.mounted ? (
              <span>容量待设备上报（若是一直不显示，请升级设备固件后点「刷新」）</span>
            ) : null}
            {tfNote ? <small>{tfNote}</small> : null}
          </div>
          {storage.mounted ? (
            <div className="tf-grid">
            {meta.map((m) => {
              const files = cats[m.key] || [];
              return (
                <div className="tf-cell" key={m.key}>
                  <h4>{m.label} <span>{files.length}</span></h4>
                  {files.length ? <ul>{files.slice(0, 30).map((f, i) => <li key={i}>{f}</li>)}</ul>
                    : <p className="muted">空</p>}
                </div>
              );
            })}
            </div>
          ) : (
            <p className="tt-empty">设备已上报：TF 卡未挂载。按上面的原因处理后重新插卡，再点「刷新」（设备下次联网会自动重新上报）。</p>
          )}
        </>
      ) : null}
    </div>
  );
}

function SharedMembersBlock({ device, user, notify }: { device?: Device; user: User|null; notify:(m:string)=>void }) {
  const [members, setMembers] = useState<Array<{user_id:number;username:string;role?:string}>>([]); const [name,setName]=useState(""); const [busy,setBusy]=useState(false);
  const load = useCallback(async () => {
    if (!device || !user) { setMembers([]); return; }
    try { const r = await api<{members?:typeof members}>(`/api/user/devices/${encodeURIComponent(device.mac)}/members`); setMembers(r.members||[]); }
    catch { setMembers([]); }
  }, [device, user]);
  useEffect(()=>{ void load(); },[load]);
  async function share(){ if(!device||!name.trim())return;setBusy(true);try{await api(`/api/user/devices/${encodeURIComponent(device.mac)}/share`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:name.trim()})});setName("");notify("共享邀请已发送");await load();}catch(e){notify((e as Error).message)}finally{setBusy(false)}}
  if(!user||!device)return null;
  return <div className="member-layout">
    <div className="member-card"><h3>邀请成员</h3><p>输入对方的 小悟AI 用户名。</p><div className="inline-form"><input placeholder="用户名" value={name} onChange={e=>setName(e.target.value)}/><button className="button primary" disabled={busy} onClick={()=>void share()}>{busy?<LoaderCircle className="spin" size={16}/>:<Plus size={16}/>}发送邀请</button></div></div>
    <div className="member-card"><h3>当前成员 <span>{members.length}</span></h3>{members.length?members.map(m=><div className="member" key={m.user_id}><CircleUserRound/><span><b>{m.username}</b><small>{m.role==="owner"?"所有者":"共享成员"}</small></span></div>):<p className="muted">暂未读取到共享成员。</p>}</div>
  </div>;
}

type TeacherAuth = { id:number;auth_code:string;auth_name:string;permission:string;expire_time:string|null;is_frozen:boolean;created_at?:string;expired?:boolean };
function TeacherAuthPanel({ device, user, notify, setNav }: { device?: Device; user: User|null; notify:(m:string)=>void; setNav:(v:NavKey)=>void }) {
  const [items, setItems] = useState<TeacherAuth[]>([]);
  const [name, setName] = useState("");
  const [days, setDays] = useState<string>("30");
  const [perm, setPerm] = useState<"only_note"|"note_and_homework">("only_note");
  const [busy, setBusy] = useState(false);
  const [generated, setGenerated] = useState<{auth_code:string;expire_time:string|null;qr_text:string}|null>(null);

  async function refresh() {
    if (!device) return;
    try {
      const r = await api<{items: TeacherAuth[]}>(`/api/teacher-auth/list?mac=${encodeURIComponent(device.mac)}`);
      setItems(r.items || []);
    } catch (e) { notify((e as Error).message); }
  }
  useEffect(() => { if (device && user) { void refresh(); } else { setItems([]); } }, [device, user]);

  async function generate() {
    if (!device) return;
    setBusy(true);
    try {
      const r = await api<{auth_code:string;expire_time:string|null;qr_text:string}>("/api/teacher-auth/generate", {
        method: "POST", headers: {"Content-Type":"application/json"},
        body: JSON.stringify({ device_mac: device.mac, auth_name: name.trim() || "老师", validity_days: Number(days), permission: perm }),
      });
      setGenerated({ auth_code: r.auth_code, expire_time: r.expire_time, qr_text: r.qr_text });
      setName("");
      notify("授权码已生成，请发给老师");
      await refresh();
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }

  async function toggleFreeze(it: TeacherAuth) {
    if (!device) return;
    try {
      await api("/api/teacher-auth/freeze", { method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ device_mac: device.mac, auth_code: it.auth_code, frozen: it.is_frozen ? 0 : 1 }) });
      notify(it.is_frozen ? "已解冻" : "已冻结");
      await refresh();
    } catch (e) { notify((e as Error).message); }
  }

  if (!user) return <EmptyState icon={<KeyRound/>} title="登录后管理老师授权" text="家长登录后才能为设备生成老师授权码。" action="请先登录" onAction={()=>notify("请从右上角登录")}/>;
  if (!device) return <EmptyState icon={<Cpu/>} title="请先绑定设备" text="绑定设备后即可为老师生成推送授权码。" action="前往设备管理" onAction={()=>notify("请在设备管理中绑定设备")}/>;

  return <>
    <div className="page-intro"><span className="kicker">TEACHER INVITE · STUDY ONLY</span><h2>{device.nickname||"双屏设备"} · 邀请老师</h2><p>仅用于学习场景：由家长发起邀请，生成 6 位授权码发给老师。老师免注册，凭码在微信小程序推送便签或作业；授权码可冻结、可设有效期，过期自动失效。</p><button className="text-button intro-back" onClick={()=>setNav("members")}>← 返回共享成员</button></div>
    <div className="member-layout">
      <div className="member-card">
        <h3>生成授权码</h3>
        <p>填写老师称呼、有效期与权限。</p>
        {generated ? <div className="auth-code-box"><span className="kicker">NEW CODE</span><b>{generated.auth_code}</b><small>{generated.expire_time ? `有效期至 ${generated.expire_time}` : "长期有效"}</small><code>{generated.qr_text}</code><button className="button soft" onClick={()=>{ navigator.clipboard?.writeText(generated.auth_code); notify("已复制授权码"); }}>复制授权码</button></div> : null}
        <div className="inline-form col">
          <input className="cs-input" placeholder="老师称呼（默认：老师）" value={name} onChange={e=>setName(e.target.value)}/>
          <div className="row">
            <select className="cs-input" value={days} onChange={e=>setDays(e.target.value)}>
              <option value="7">7 天</option>
              <option value="30">30 天</option>
              <option value="0">长期</option>
            </select>
            <select className="cs-input" value={perm} onChange={e=>setPerm(e.target.value as "only_note"|"note_and_homework")}>
              <option value="only_note">仅便签</option>
              <option value="note_and_homework">便签 + 作业</option>
            </select>
          </div>
          <button className="button primary" disabled={busy} onClick={()=>void generate()}>{busy?<LoaderCircle className="spin" size={16}/>:<Plus size={16}/>}生成授权码</button>
        </div>
      </div>
      <div className="member-card">
        <h3>授权码列表 <span>{items.length}</span></h3>
        {items.length ? items.map(it => (
          <div className={`member auth-row${it.is_frozen?" frozen":""}${it.expired?" expired":""}`} key={it.id}>
            <KeyRound/>
            <span><b>{it.auth_name}</b><small>{it.permission==="note_and_homework"?"便签+作业":"仅便签"} · {it.auth_code}{it.expire_time?` · ${it.expire_time}`:""}</small></span>
            <span className="auth-tag">{it.is_frozen?"已冻结":it.expired?"已过期":"有效"}</span>
            <button className="button soft sm" onClick={()=>void toggleFreeze(it)}>{it.is_frozen?"解冻":"冻结"}</button>
          </div>
        )) : <p className="muted">还没有生成授权码。</p>}
      </div>
    </div>
  </>;
}

type LLMConfig = {
  llm_access_mode?: string; provider?: string; model?: string; base_url?: string;
  image_provider?: string; image_model?: string; image_base_url?: string;
  llm_api_key_set?: boolean; image_api_key_set?: boolean;
};
type ChildProfile = {
  name?: string; birth?: string; gender?: string; school?: string; grade_override?: string;
  grade?: { grade_text?: string; stage?: string; age?: number; note?: string };
};
// 档案拆三份：基本（排盘/基础信息）、家庭（成员）、健康（养生/慢病），各自独立保存
type ArchiveSection = "basic" | "family" | "health";
type ArchiveBasic = {
  name?: string; gender?: string; birth?: string; birth_time?: string; birth_place?: string;
};
type ArchiveHealth = {
  blood_type?: string; height?: string; weight?: string; conditions?: string; allergies?: string; notes?: string;
};
type ArchiveFamilyMember = {
  id?: string; relation?: string; name?: string; gender?: string; birth?: string; birth_time?: string;
  school?: string; grade?: string; notes?: string;
};
type UserArchive = { basic: ArchiveBasic; health: ArchiveHealth; family: ArchiveFamilyMember[] };
const EMPTY_ARCHIVE: UserArchive = { basic: {}, health: {}, family: [] };
const ARCHIVE_SECTION_LABEL: Record<ArchiveSection, string> = { basic: "基本档案", family: "家庭档案", health: "健康档案" };
const ARCHIVE_REQUIREMENT: Record<ArchiveSection, { need: string; hint: string }> = {
  basic: { need: "出生年月日", hint: "传统文化排盘（四柱八字 / 紫微斗数）要先在《基本档案》填阳历生日；出生钟点选填，不填按午时排。" },
  family: { need: "至少一位家庭成员", hint: "家庭场景先要在《家庭档案》登记家庭成员（本人、爱人、儿子、女儿、父母等）；孩子成员还可填学校和年级，学习场景的年级推算与课程表直接用这里的资料。" },
  health: { need: "身高体重 / 血型 / 慢病 / 过敏史任意一项", hint: "养生保健场景先要在《健康档案》填一项健康信息（身高体重、血型、慢性病或过敏史）。" },
};
// 关系：孩子可直接选「儿子 / 女儿」（旧数据里的 child 保留兼容）
const ARCHIVE_RELATIONS: { key: string; label: string; legacy?: boolean }[] = [
  { key: "self", label: "本人" }, { key: "spouse", label: "爱人" },
  { key: "son", label: "儿子" }, { key: "daughter", label: "女儿" },
  { key: "father", label: "父亲" }, { key: "mother", label: "母亲" },
  { key: "sibling", label: "兄弟姐妹" }, { key: "grandparent", label: "祖辈" },
  { key: "child", label: "孩子", legacy: true }, { key: "other", label: "其他" },
];
function relationLabel(key?: string): string {
  return ARCHIVE_RELATIONS.find((o) => o.key === key)?.label || key || "成员";
}
function relationOptions(current?: string) {
  return ARCHIVE_RELATIONS.filter((r) => !r.legacy || r.key === current);
}
function isChildRelation(relation?: string): boolean {
  return relation === "son" || relation === "daughter" || relation === "child";
}
function normalizeClientArchive(raw: unknown): UserArchive {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const basic = (src.basic && typeof src.basic === "object" ? src.basic : {}) as ArchiveBasic;
  const health = (src.health && typeof src.health === "object" ? src.health : {}) as ArchiveHealth;
  const family = Array.isArray(src.family)
    ? (src.family as ArchiveFamilyMember[]).map((m, i) => ({ ...m, id: m.id || `m-${i}-${Date.now()}` }))
    : [];
  return { basic: { ...basic }, health: { ...health }, family };
}
// 场景 / 模式 → 需要哪份档案：传统文化→基本，家庭→家庭，养生→健康
function archiveSectionFor(sceneKey: string, modes: Array<string | undefined> = []): ArchiveSection | null {
  const list = modes.filter(Boolean) as string[];
  // 番茄钟是跨场景内置接入，不依赖任何档案；整台双屏都只跑番茄钟时放行。
  if (list.length > 0 && list.every((m) => m === "pomodoro")) return null;
  if (sceneKey === "fate" || list.some((m) => m === "fate-bazi" || m === "fate-ziwei" || m === "fate-sign" || m === "ziwei")) return "basic";
  if (sceneKey === "family" || list.some((m) => m.startsWith("family"))) return "family";
  if (sceneKey === "health" || list.some((m) => m === "health" || m.startsWith("health-"))) return "health";
  return null;
}
function archiveReady(archive: UserArchive | undefined, section: ArchiveSection): boolean {
  if (!archive) return false;
  if (section === "basic") return !!String(archive.basic?.birth || "").trim();
  if (section === "family") return (archive.family || []).some((m) => !!(m.name || "").trim());
  const h = (archive.health || {}) as Record<string, string | undefined>;
  return ["blood_type", "height", "weight", "conditions", "allergies"].some((k) => !!(h[k] || "").trim());
}
function fateProfileFromBasic(basic: ArchiveBasic): FateProfile {
  return {
    name: basic.name || "",
    gender: basic.gender === "female" ? "female" : "male",
    birth: basic.birth || "",
    birth_time: basic.birth_time || "12:00",
  };
}

// 星座分界日（按月取「该月起始日」，未命中则回退到上一个星座）
const CONSTELLATION_BOUNDS: Array<[number, number, string]> = [
  [1, 20, "水瓶"], [2, 19, "双鱼"], [3, 21, "白羊"], [4, 20, "金牛"],
  [5, 21, "双子"], [6, 22, "巨蟹"], [7, 23, "狮子"], [8, 23, "处女"],
  [9, 23, "天秤"], [10, 24, "天蝎"], [11, 23, "射手"], [12, 22, "摩羯"],
];

function constellationOf(birth: string): string {
  if (!birth) return "";
  const d = new Date(birth + "T00:00:00");
  if (isNaN(d.getTime())) return "";
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const hit = CONSTELLATION_BOUNDS.find(([mm, dd]) => mm === m && day >= dd);
  if (hit) return hit[2];
  return CONSTELLATION_BOUNDS[m - 2 < 0 ? 11 : m - 2][2];
}

function ageOf(birth: string): number {
  if (!birth) return 0;
  const b = new Date(birth + "T00:00:00");
  if (isNaN(b.getTime())) return 0;
  const now = new Date();
  let age = now.getFullYear() - b.getFullYear();
  if (now.getMonth() < b.getMonth() || (now.getMonth() === b.getMonth() && now.getDate() < b.getDate())) age--;
  return age;
}

// 依据出生日期推算中国学制年级（9 月 1 日为入学年龄 cutoff，6 周岁入小学一年级）
function computeChildStage(birth: string): { age: number; grade_text: string; stage: string } {
  if (!birth) return { age: 0, grade_text: "—", stage: "—" };
  const b = new Date(birth + "T00:00:00");
  if (isNaN(b.getTime())) return { age: 0, grade_text: "日期无效", stage: "—" };
  const now = new Date();
  let age = now.getFullYear() - b.getFullYear();
  if (now.getMonth() < b.getMonth() || (now.getMonth() === b.getMonth() && now.getDate() < b.getDate())) age--;
  const schoolYearStart = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1;
  const bornAfterAug31 = b.getMonth() > 7;
  const entryYear1 = b.getFullYear() + 6 + (bornAfterAug31 ? 1 : 0);
  let g = (schoolYearStart - entryYear1) + 1;
  if (g <= 0) return { age, grade_text: age >= 3 ? "幼儿园" : "未到入园年龄", stage: age >= 3 ? "幼儿园" : "学龄前" };
  if (g <= 6) return { age, grade_text: `小学 ${g} 年级`, stage: "小学" };
  if (g <= 9) return { age, grade_text: `初中 ${g - 6} 年级`, stage: "初中" };
  if (g <= 12) return { age, grade_text: `高中 ${g - 9} 年级`, stage: "高中" };
  return { age, grade_text: "已高中毕业", stage: "毕业" };
}

// 大模型配置：原来挂在「个人信息」下，属于服务级密钥，移到「系统配置」与快递100 等并列
function LLMConfigCard({ user, notify }: { user: User | null; notify: (m: string) => void }) {
  const [llm, setLlm] = useState<LLMConfig>({});
  const [apiKey, setApiKey] = useState("");
  const [imgApiKey, setImgApiKey] = useState("");
  const [llmBusy, setLlmBusy] = useState(false);

  async function load() {
    if (!user) return;
    try {
      const p = await api<{ llm_config?: LLMConfig }>("/api/user/profile");
      setLlm(p.llm_config || {});
    } catch (e) { notify((e as Error).message); }
  }
  useEffect(() => { if (user) { void load(); } else { setLlm({}); } }, [user]);

  async function saveLlm() {
    setLlmBusy(true);
    try {
      const body: Record<string, unknown> = {
        llm_access_mode: llm.llm_access_mode || "preset",
        provider: llm.provider || "deepseek",
        model: llm.model || "",
        base_url: llm.base_url || "",
        image_provider: llm.image_provider || "aliyun",
        image_model: llm.image_model || "qwen-vl-max",
        image_base_url: llm.image_base_url || "",
      };
      if (apiKey) body.api_key = apiKey;            // 空 = 保留已有 Key
      if (imgApiKey) body.image_api_key = imgApiKey;
      await api("/api/user/profile/llm", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      setApiKey(""); setImgApiKey("");
      notify("大模型配置已保存");
      await load();
    } catch (e) { notify((e as Error).message); } finally { setLlmBusy(false); }
  }

  return <div className="member-card">
    <h3>大模型配置 <span>语音对话 / 作业图片识别共用</span></h3>
    <p className="tt-hint">按账号保存，设备与小程序的对话、作业识别都读这份配置。Key 只写不读，留空表示保持原值。</p>
    <label className="mini">接入方式</label>
    <select className="cs-input" value={llm.llm_access_mode || "preset"} onChange={(e) => setLlm({ ...llm, llm_access_mode: e.target.value })}>
      <option value="platform">平台额度（免费，无需 Key）</option>
      <option value="preset">自带 Key（预设厂商）</option>
      <option value="custom_openai">自定义 OpenAI 兼容端点</option>
    </select>
    {llm.llm_access_mode !== "platform" ? <>
      <label className="mini">文本模型厂商</label>
      <select className="cs-input" value={llm.provider || "deepseek"} onChange={(e) => setLlm({ ...llm, provider: e.target.value })}>
        <option value="deepseek">DeepSeek</option>
        <option value="aliyun">阿里云通义</option>
        <option value="moonshot">Kimi（月之暗面）</option>
        <option value="siliconflow">硅基流动 SiliconFlow</option>
        <option value="openai">OpenAI</option>
      </select>
      <label className="mini">文本模型</label>
      <input className="cs-input" placeholder={llm.provider === "siliconflow" ? "如 deepseek-ai/DeepSeek-V3.2" : "如 deepseek-chat"} value={llm.model || ""} onChange={(e) => setLlm({ ...llm, model: e.target.value })} />
      {llm.llm_access_mode === "custom_openai" ? <>
        <label className="mini">自定义端点 base_url</label>
        <input className="cs-input" placeholder="https://..." value={llm.base_url || ""} onChange={(e) => setLlm({ ...llm, base_url: e.target.value })} />
      </> : null}
      <label className="mini">API Key {llm.llm_api_key_set ? "（已保存，留空保持不变）" : ""}</label>
      <input className="cs-input" type="password" placeholder={llm.llm_api_key_set ? "已保存，重新输入可覆盖" : "sk-..."} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
    </> : null}
    <label className="mini">视觉模型厂商（作业图片识别 OCR 使用）</label>
    <div className="row">
      <select className="cs-input" value={llm.image_provider || "aliyun"} onChange={(e) => setLlm({ ...llm, image_provider: e.target.value })}>
        <option value="aliyun">阿里云通义</option>
        <option value="siliconflow">硅基流动 SiliconFlow</option>
        <option value="openai">OpenAI</option>
      </select>
      <input className="cs-input" placeholder={llm.image_provider === "siliconflow" ? "如 Qwen/Qwen2.5-VL-32B-Instruct" : "如 qwen-vl-max"} value={llm.image_model || ""} onChange={(e) => setLlm({ ...llm, image_model: e.target.value })} />
    </div>
    {llm.llm_access_mode !== "platform" ? <>
      <label className="mini">视觉 API Key {llm.image_api_key_set ? "（已保存，留空保持不变）" : ""}</label>
      <input className="cs-input" type="password" placeholder={llm.image_api_key_set ? "已保存，重新输入可覆盖" : "sk-..."} value={imgApiKey} onChange={(e) => setImgApiKey(e.target.value)} />
    </> : null}
    <button className="button primary" disabled={llmBusy} onClick={() => void saveLlm()}>{llmBusy ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}保存大模型配置</button>
  </div>;
}

// 模式选到需要档案的场景/屏幕模式时，先判断对应档案是否就绪；缺什么就引导去填什么
function ArchiveNeedBanner({ section, archive, onFix, compact }: { section: ArchiveSection | null; archive: UserArchive; onFix?: (s: ArchiveSection) => void; compact?: boolean }) {
  if (!section || archiveReady(archive, section)) return null;
  const req = ARCHIVE_REQUIREMENT[section];
  return <div className={`archive-need${compact ? " compact" : ""}`}>
    <span className="an-icon"><Sparkles size={15} /></span>
    <div><b>还需要《{ARCHIVE_SECTION_LABEL[section]}》：{req.need}</b><small>{req.hint}</small></div>
    {onFix ? <button type="button" className="button primary" onClick={() => onFix(section)}>去填写{ARCHIVE_SECTION_LABEL[section]}</button> : null}
  </div>;
}

// 单份档案卡片：点标题折叠 / 展开，收起时只显示摘要，展开后才露出表单与保存按钮
function ArchiveCard({ id, glyph, title, subtitle, status, open, onToggle, summary, children, footer }: {
  id: ArchiveSection; glyph: string; title: string; subtitle: string;
  status: { tone: "ok" | "warn" | "empty"; label: string };
  open: boolean; onToggle: () => void; summary: React.ReactNode;
  children: React.ReactNode; footer?: React.ReactNode;
}) {
  return <section id={`archive-${id}`} className={`member-card archive-card ${id}${open ? " open" : ""}`}>
    <button type="button" className="archive-head" aria-expanded={open} onClick={onToggle}>
      <span className="archive-icon">{glyph}</span>
      <span className="archive-title"><b>{title}</b><small>{subtitle}</small></span>
      <span className={`archive-status ${status.tone}`}>{status.label}</span>
      <ChevronDown className={`archive-caret${open ? " open" : ""}`} size={18} />
    </button>
    <div className="archive-summary" style={{ display: open ? "none" : undefined }}>{summary}</div>
    <div className="archive-body" style={{ display: open ? undefined : "none" }}>{children}</div>
    {footer ? <div className="archive-footer" style={{ display: open ? undefined : "none" }}>{footer}</div> : null}
  </section>;
}

function ProfilePanel({ user, notify, content, setContent, save, apply, hasDevice, archive, setArchive, focus }: {
  user: User | null; notify: (m: string) => void; content: ContentState; setContent: React.Dispatch<React.SetStateAction<ContentState>>;
  save: () => void; apply: () => void; hasDevice: boolean;
  archive: UserArchive; setArchive: React.Dispatch<React.SetStateAction<UserArchive>>;
  focus?: { section: ArchiveSection; tick: number } | null;
}) {
  const [loadedChild, setLoadedChild] = useState<ChildProfile>({});
  const [archiveBusy, setArchiveBusy] = useState<ArchiveSection | "">("");
  const [open, setOpen] = useState<Record<ArchiveSection, boolean>>({ basic: true, family: true, health: false });
  const [newMember, setNewMember] = useState<{ relation: string; name: string }>({ relation: "son", name: "" });

  // 家庭档案已并入原「孩子信息」：旧孩子资料没在家庭档案里时，带成一位儿子/女儿成员，保存家庭档案即同步
  useEffect(() => {
    if (!user) { setLoadedChild({}); return; }
    api<{ child: ChildProfile | null }>("/api/user/child")
      .then((c) => {
        const cur = c.child || {};
        setLoadedChild(cur);
        if (!cur.name && !cur.birth && !cur.school && !cur.grade_override) return;
        setArchive((prev) => {
          const fam = prev.family || [];
          const exists = fam.some((m) => isChildRelation(m.relation) || (!!cur.name && (m.name || "").trim() === cur.name.trim()));
          if (exists) return prev;
          const gender = cur.gender === "女" || cur.gender === "female" ? "female" : cur.gender === "男" || cur.gender === "male" ? "male" : "";
          const seededMember: ArchiveFamilyMember = {
            id: `child-${Date.now().toString(36)}`,
            relation: gender === "female" ? "daughter" : "son", name: cur.name || "", gender,
            birth: cur.birth || "", birth_time: "", school: cur.school || "", grade: cur.grade_override || "", notes: "",
          };
          return { ...prev, family: [...fam, seededMember] };
        });
      })
      .catch((e) => notify((e as Error).message));
  }, [user]);  // eslint-disable-line react-hooks/exhaustive-deps

  // 旧数据里命理档案已填过生日、新基本档案还空着：带出来让用户直接保存成基本档案
  useEffect(() => {
    const fp = content.fateProfile || {};
    if (!user || !fp.birth || archive.basic?.birth) return;
    const seeded: Partial<ArchiveBasic> = fateProfileFromBasic(fp);
    setArchive((prev) => {
      if (prev.basic?.birth) return prev;
      const nextBasic: ArchiveBasic = { ...prev.basic };
      (Object.keys(seeded) as Array<keyof ArchiveBasic>).forEach((k) => {
        const v = seeded[k];
        if (!nextBasic[k] && v) nextBasic[k] = v;
      });
      return { ...prev, basic: nextBasic };
    });
  }, [user, content.fateProfile, archive.basic?.birth]);  // eslint-disable-line react-hooks/exhaustive-deps

  // 旧的家庭成员只存在家庭日程里：家庭档案还空着时先带出来，点一下保存就成正式档案
  useEffect(() => {
    if (!user || (archive.family || []).length > 0) return;
    const names = Array.from(new Set((content.familyMembers || []).map((m) => (m.name || "").trim()).filter(Boolean)));
    if (!names.length) return;
    const seed: ArchiveFamilyMember[] = names.map((name, i) => {
      const admin = content.familyMembers.find((m) => m.name === name)?.role === "admin";
      return { id: `seed-${i}-${Date.now()}`, relation: admin && i === 0 ? "self" : "other", name, gender: "", birth: "", notes: "" };
    });
    setArchive((prev) => (prev.family?.length ? prev : { ...prev, family: seed }));
  }, [user, content.familyMembers, archive.family?.length]);  // eslint-disable-line react-hooks/exhaustive-deps

  // 从场景/模式页点「去填写」跳过来：自动展开对应档案卡片并滚动到位
  useEffect(() => {
    if (!focus) return;
    setOpen((prev) => ({ ...prev, [focus.section]: true }));
    const timer = window.setTimeout(() => {
      document.getElementById(`archive-${focus.section}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [focus?.tick]);  // eslint-disable-line react-hooks/exhaustive-deps

  function expandSection(section: ArchiveSection) {
    setOpen((prev) => ({ ...prev, [section]: true }));
    window.setTimeout(() => document.getElementById(`archive-${section}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
  }

  const basic = archive.basic || {};
  const health = archive.health || {};
  const family = archive.family || [];
  const basicAge = ageOf(basic.birth || "");
  const basicSign = constellationOf(basic.birth || "");
  const bmi = (() => {
    const hh = parseFloat(health.height || "");
    const ww = parseFloat(health.weight || "");
    if (!hh || !ww) return "";
    const v = ww / Math.pow(hh / 100, 2);
    return isFinite(v) ? v.toFixed(1) : "";
  })();

  const setBasic = (patch: Partial<ArchiveBasic>) => setArchive((prev) => ({ ...prev, basic: { ...prev.basic, ...patch } }));
  const setHealth = (patch: Partial<ArchiveHealth>) => setArchive((prev) => ({ ...prev, health: { ...prev.health, ...patch } }));
  const setFamily = (list: ArchiveFamilyMember[]) => setArchive((prev) => ({ ...prev, family: list }));
  const updateMember = (index: number, patch: Partial<ArchiveFamilyMember>) =>
    setFamily(family.map((m, i) => (i === index ? { ...m, ...patch } : m)));

  function addMember() {
    const name = newMember.name.trim();
    if (!name) { notify("请先填写成员称呼或姓名"); return; }
    if (family.some((m) => (m.name || "").trim() === name)) { notify("家庭档案里已有同名成员"); return; }
    if (family.length >= 12) { notify("家庭档案最多登记 12 位成员"); return; }
    setFamily([...family, {
      id: `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      relation: newMember.relation, name, gender: "", birth: "", birth_time: "", school: "", grade: "", notes: "",
    }]);
    setNewMember({ relation: newMember.relation, name: "" });
    notify("成员已加入，记得点「保存家庭档案」");
  }

  // 按档案分块保存：只 PUT 当前这一份，其余两份由后端保持原样
  async function saveSection(section: ArchiveSection) {
    setArchiveBusy(section);
    try {
      const body = section === "basic" ? { basic: archive.basic } : section === "health" ? { health: archive.health } : { family: archive.family };
      const r = await api<{ archive?: UserArchive }>("/api/user/archive", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (r.archive) setArchive(normalizeClientArchive(r.archive));
      if (section === "basic") {
        // 内容里的命理档案还空着时顺手带入，选「传统文化」即可直接排盘
        if ((basic.birth || "").trim()) {
          setContent((prev) => ((prev.fateProfile || {}).birth ? prev : { ...prev, fateProfile: fateProfileFromBasic(basic) }));
        }
        notify("基本档案已保存");
      } else if (section === "health") {
        notify("健康档案已保存");
      } else {
        // 家庭档案 = 原家庭档案 + 孩子信息：把孩子的姓名/生日/学校/年级同步进学习场景的 /api/user/child
        const childMembers = family.filter((m) => isChildRelation(m.relation) || (m.school || "").trim() || (m.grade || "").trim());
        const primary = childMembers.find((m) => (m.school || "").trim() || (m.grade || "").trim() || (m.birth || "").trim()) || childMembers[0];
        const hadChild = !!(loadedChild.name || loadedChild.birth || loadedChild.school || loadedChild.grade_override);
        if (primary || hadChild) {
          const childPayload = {
            name: primary?.name || "", birth: primary?.birth || "",
            gender: primary?.gender === "female" ? "女" : primary?.gender === "male" ? "男" : "",
            school: primary?.school || "", grade_override: primary?.grade || "",
          };
          try {
            await api("/api/user/child", {
              method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(childPayload),
            });
            setLoadedChild(childPayload);
          } catch (e) { notify(`家庭档案已保存，但孩子资料同步失败：${(e as Error).message}`); }
        }
        // 家庭档案保存后把成员名单同步进家庭日程（保留原有设备管理员标记）
        const names = Array.from(new Set(family.map((m) => (m.name || "").trim()).filter(Boolean)));
        if (names.length) {
          setContent((prev) => {
            const kept = prev.familyMembers.filter((m) => names.includes(m.name));
            const added: FamilyMember[] = names
              .filter((n) => !prev.familyMembers.some((m) => m.name === n))
              .map((name) => ({ name, role: "member" }));
            const merged: FamilyMember[] = [...kept, ...added];
            if (merged.length && !merged.some((m) => m.role === "admin")) merged[0] = { ...merged[0], role: "admin" };
            return { ...prev, familyMembers: merged };
          });
          notify(primary ? "家庭档案已保存，孩子学校和年级已同步到学习场景；成员名单同步到家庭日程（保存双屏模式后生效）" : "家庭档案已保存，成员名单已同步到家庭日程（保存双屏模式后生效）");
        } else {
          notify("家庭档案已保存");
        }
      }
    } catch (e) { notify((e as Error).message); } finally { setArchiveBusy(""); }
  }

  if (!user) return <EmptyState icon={<UserCog />} title="登录后查看个人信息" text="登录后可维护基本档案、家庭档案（含孩子的学校和年级）与健康档案：选传统文化、家庭、养生等场景时会按需读取对应档案。" action="请先登录" onAction={() => notify("请从右上角登录")} />;

  const basicReady = archiveReady(archive, "basic");
  const familyReady = archiveReady(archive, "family");
  const healthReady = archiveReady(archive, "health");
  const basicStatus = !basicReady
    ? { tone: "empty" as const, label: "未填写" }
    : (basic.name && basic.gender) ? { tone: "ok" as const, label: "已完善" } : { tone: "warn" as const, label: "已就绪" };
  const familyStatus = familyReady ? { tone: "ok" as const, label: `已登记 ${family.length} 位` } : { tone: "empty" as const, label: "未填写" };
  const healthStatus = healthReady ? { tone: "ok" as const, label: "已填写" } : { tone: "empty" as const, label: "未填写" };
  const healthSummaryParts = [
    health.blood_type ? `${health.blood_type} 型` : "",
    health.height ? `${health.height} cm` : "",
    health.weight ? `${health.weight} kg` : "",
    bmi ? `BMI ${bmi}` : "",
    health.conditions ? `慢病：${health.conditions}` : "",
  ].filter(Boolean);

  return <>
    <div className="page-intro"><span className="kicker">PROFILE</span><h2>个人信息 · 档案管理</h2><p>档案按用途拆成三份：<b>基本档案</b>（传统文化排盘与基础信息）、<b>家庭档案</b>（家庭成员，孩子的学校 / 年级也登记在这里）、<b>健康档案</b>（养生保健与慢性病管理）。选择模式时会先检查对应档案，缺哪份就提示先补哪份；每份档案都是可折叠卡片，单独保存。</p></div>

    <div className="archive-mode-map">
      {([
        { key: "fate", label: "传统文化场景", section: "basic" as ArchiveSection, ok: basicReady, note: "基本档案 · 出生年月日" },
        { key: "family", label: "家庭场景", section: "family" as ArchiveSection, ok: familyReady, note: "家庭档案 · 家庭成员" },
        { key: "health", label: "养生场景", section: "health" as ArchiveSection, ok: healthReady, note: "健康档案 · 健康信息" },
      ]).map((it) => (
        <button key={it.key} type="button" className={`archive-mode ${it.ok ? "ok" : "warn"}`} onClick={() => expandSection(it.section)}>
          <span className="am-dot" />
          <span><b>{it.label}</b><small>{it.note} · {it.ok ? "已就绪" : "待补充"}</small></span>
          <span className="am-go">{it.ok ? "查看" : "去填写"} <ChevronDown size={13} /></span>
        </button>
      ))}
    </div>

    <div className="archive-grid">
      <ArchiveCard id="basic" glyph="基" title="基本档案" subtitle="传统文化排盘 · 基础信息提示" status={basicStatus}
        open={open.basic} onToggle={() => setOpen({ ...open, basic: !open.basic })}
        summary={<>{basicReady ? `${basic.name || "本人"} · ${basic.gender === "female" ? "女" : basic.gender === "male" ? "男" : "性别未填"} · ${basic.birth}${basicAge ? `（${basicAge} 岁${basicSign ? ` · ${basicSign}座` : ""}）` : ""}` : "还没填出生年月日 — 选「传统文化」场景前要先补上。"}</>}
        footer={<><span className="archive-note">{basicReady ? "保存后同步到账号，换设备登录也能用。" : "先填阳历生日，保存后即可选「传统文化」。"}</span><button type="button" className="button primary" disabled={!!archiveBusy} onClick={() => void saveSection("basic")}>{archiveBusy === "basic" ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}保存基本档案</button></>}>
        <p className="tt-hint">用于传统文化（四柱八字 / 紫微斗数）排盘与基础信息提示：阳历生日 + 出生钟点决定四柱，钟点不填按午时排；出生地目前仅作记录，不做真太阳时校正。</p>
        <div className="archive-grid-fields">
          <label className="mini">称呼<input className="cs-input" placeholder="如：小悟爸爸" maxLength={16} value={basic.name || ""} onChange={(e) => setBasic({ name: e.target.value })} /></label>
          <label className="mini">性别<select className="cs-input" value={basic.gender || ""} onChange={(e) => setBasic({ gender: e.target.value })}><option value="">不填</option><option value="male">男</option><option value="female">女</option></select></label>
          <label className="mini">阳历生日<input className="cs-input" type="date" value={basic.birth || ""} onChange={(e) => setBasic({ birth: e.target.value })} /></label>
          <label className="mini">出生钟点<input className="cs-input" type="time" value={basic.birth_time || ""} onChange={(e) => setBasic({ birth_time: e.target.value })} /></label>
          <label className="mini">出生地（选填）<input className="cs-input" placeholder="如：浙江杭州" value={basic.birth_place || ""} onChange={(e) => setBasic({ birth_place: e.target.value })} /></label>
        </div>
        <div className="grade-badge">
          <span className="kicker">推算</span>
          <b>{basicAge ? `${basicAge} 岁` : "—"}{basicSign ? ` · ${basicSign}座` : ""}</b>
          <small>{basic.birth ? "排盘按阳历生日 + 出生钟点计算；保存基本档案后，内容管理里的命理档案会自动带入这份出生信息" : "填写阳历生日后可推算年龄与星座，并用于传统文化排盘"}</small>
        </div>
      </ArchiveCard>

      <ArchiveCard id="family" glyph="家" title="家庭档案" subtitle="家庭成员 · 孩子学校年级 · 家庭场景选人" status={familyStatus}
        open={open.family} onToggle={() => setOpen({ ...open, family: !open.family })}
        summary={<>{familyReady ? `家庭成员 ${family.length} 位：${family.map((m) => `${relationLabel(m.relation)}${m.name ? ` ${m.name}` : ""}${isChildRelation(m.relation) && (m.school || m.grade) ? `（${[m.school, m.grade].filter(Boolean).join(" ")}）` : ""}`).join("、")}` : "还没有家庭成员 — 选「家庭」场景前要先补上。"}</>}
        footer={<><span className="archive-note">{familyReady ? "保存后成员名单同步到「家庭与设备位置 / 家庭日程」；孩子的学校、年级同步到学习场景。" : "至少添加一位成员后保存。"}</span><button type="button" className="button primary" disabled={!!archiveBusy} onClick={() => void saveSection("family")}>{archiveBusy === "family" ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}保存家庭档案</button></>}>
        <p className="tt-hint">把家里人登记在这里：本人、爱人、儿子、女儿、父亲、母亲……家庭场景的家庭提醒 / 家庭日程按这里的成员来选；孩子选「儿子 / 女儿」后可填学校和年级，学习场景的年级推算与课程表直接用这里的资料。设备管理员角色仍在下方「家庭与设备位置」设置。</p>
        {family.length === 0 ? <div className="tt-empty" style={{ marginTop: 8 }}>还没有家庭成员，先在下面添加一位。</div> : null}
        {family.map((m, idx) => {
          const kid = isChildRelation(m.relation);
          const kidDerived = kid && m.birth ? computeChildStage(m.birth) : null;
          return (
          <div className="archive-member" key={m.id || idx}>
            <div className="archive-member-head">
              <span className="rel-tag">{relationLabel(m.relation)}</span>
              <b>{m.name || "未填写称呼"}</b>
              {m.birth ? <small style={{ color: "var(--muted)", fontSize: 10 }}>{ageOf(m.birth) ? `${ageOf(m.birth)} 岁` : ""}</small> : null}
              {kidDerived ? <small style={{ color: "var(--muted)", fontSize: 10 }}>{m.grade || kidDerived.grade_text}</small> : null}
              <button type="button" aria-label={`移除${m.name || "成员"}`} onClick={() => setFamily(family.filter((_, i) => i !== idx))}><Trash2 size={14} /></button>
            </div>
            <div className="archive-grid-fields">
              <label className="mini">关系<select className="cs-input" value={m.relation || "other"} onChange={(e) => updateMember(idx, { relation: e.target.value })}>{relationOptions(m.relation).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}</select></label>
              <label className="mini">称呼 / 姓名<input className="cs-input" maxLength={16} placeholder="如：糖糖 / 妈妈" value={m.name || ""} onChange={(e) => updateMember(idx, { name: e.target.value })} /></label>
              <label className="mini">性别<select className="cs-input" value={m.gender || ""} onChange={(e) => updateMember(idx, { gender: e.target.value })}><option value="">不填</option><option value="male">男</option><option value="female">女</option></select></label>
              <label className="mini">阳历生日<input className="cs-input" type="date" value={m.birth || ""} onChange={(e) => updateMember(idx, { birth: e.target.value })} /></label>
              {kid ? <>
                <label className="mini">学校（选填）<input className="cs-input" maxLength={40} placeholder="如：某某实验小学" value={m.school || ""} onChange={(e) => updateMember(idx, { school: e.target.value })} /></label>
                <label className="mini">年级（选填）<input className="cs-input" maxLength={20} placeholder={kidDerived ? `留空按生日推算：${kidDerived.grade_text}` : "如：小学三年级"} value={m.grade || ""} onChange={(e) => updateMember(idx, { grade: e.target.value })} /></label>
              </> : null}
              <label className="mini span-all">备注<input className="cs-input" maxLength={120} placeholder="选填，如：对芒果过敏 / 喜欢恐龙" value={m.notes || ""} onChange={(e) => updateMember(idx, { notes: e.target.value })} /></label>
            </div>
          </div>
          );
        })}
        <div className="archive-add">
          <select className="cs-input" aria-label="成员关系" value={newMember.relation} onChange={(e) => setNewMember({ ...newMember, relation: e.target.value })}>{relationOptions(newMember.relation).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}</select>
          <input className="cs-input" maxLength={16} placeholder="成员称呼 / 姓名" value={newMember.name} onChange={(e) => setNewMember({ ...newMember, name: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addMember(); } }} />
          <button type="button" className="button soft" onClick={addMember}><Plus size={15} />添加家庭成员</button>
        </div>
      </ArchiveCard>

      <ArchiveCard id="health" glyph="健" title="健康档案" subtitle="养生保健 · 慢性病管理" status={healthStatus}
        open={open.health} onToggle={() => setOpen({ ...open, health: !open.health })}
        summary={<>{healthReady ? healthSummaryParts.join(" · ") : "还没有健康信息 — 选「养生」场景前要先补上。"}</>}
        footer={<><span className="archive-note">{healthReady ? "只保存在你的账号下，用于养生计划与后续慢病管理。" : "填任意一项健康信息即可启用健康档案。"}</span><button type="button" className="button primary" disabled={!!archiveBusy} onClick={() => void saveSection("health")}>{archiveBusy === "health" ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}保存健康档案</button></>}>
        <p className="tt-hint">用于养生 / 保健场景和后续慢性病管理：身高体重算 BMI，血型、慢性病、过敏史供健康看板与提醒使用。</p>
        <div className="archive-grid-fields">
          <label className="mini">血型<select className="cs-input" value={health.blood_type || ""} onChange={(e) => setHealth({ blood_type: e.target.value })}><option value="">不填</option><option value="A">A 型</option><option value="B">B 型</option><option value="AB">AB 型</option><option value="O">O 型</option></select></label>
          <label className="mini">身高（cm）<input className="cs-input" type="number" min={30} max={250} placeholder="如 175" value={health.height || ""} onChange={(e) => setHealth({ height: e.target.value })} /></label>
          <label className="mini">体重（kg）<input className="cs-input" type="number" min={2} max={300} step={0.1} placeholder="如 68.5" value={health.weight || ""} onChange={(e) => setHealth({ weight: e.target.value })} /></label>
          <label className="mini span-all">慢性病 / 长期状况<input className="cs-input" placeholder="如：高血压（2019 年起，服药控制）；没有可留空" value={health.conditions || ""} onChange={(e) => setHealth({ conditions: e.target.value })} /></label>
          <label className="mini span-all">过敏史<input className="cs-input" placeholder="如：青霉素、芒果；没有可留空" value={health.allergies || ""} onChange={(e) => setHealth({ allergies: e.target.value })} /></label>
          <label className="mini span-all">备注<input className="cs-input" placeholder="其他需要长期记住的信息（吸烟史、手术史等）" value={health.notes || ""} onChange={(e) => setHealth({ notes: e.target.value })} /></label>
        </div>
        <div className="grade-badge">
          <span className="kicker">体征摘要</span>
          <b>{health.blood_type ? `${health.blood_type} 型` : "—"}{health.height ? ` · ${health.height} cm` : ""}{health.weight ? ` · ${health.weight} kg` : ""}{bmi ? ` · BMI ${bmi}` : ""}</b>
          <small>{healthReady ? "健康档案只保存在你的账号下；慢性病与过敏史会用于后续健康提醒。" : "填任意一项（身高体重 / 血型 / 慢病 / 过敏史）即可启用健康档案。"}</small>
        </div>
      </ArchiveCard>
    </div>
    <FamilyHomeSettings content={content} setContent={setContent} save={save} apply={apply} hasDevice={hasDevice} />
  </>;
}

function FamilyHomeSettings({ content, setContent, save, apply, hasDevice }: { content: ContentState; setContent: React.Dispatch<React.SetStateAction<ContentState>>; save: () => void; apply: () => void; hasDevice: boolean }) {
  return <section className="member-card family-home-settings">
    <h3>家庭与设备位置</h3>
    <p className="tt-hint">家庭成员统一在「个人信息 → 家庭档案」维护，保存家庭档案后会同步到家庭日程（设备管理员标记也随成员名单保留）；这里只设置家庭天气使用的设备所在城市。</p>
    <label className="mini">设备所在城市</label>
    <input className="cs-input" placeholder="例如：杭州市" value={content.weatherCity} onChange={e => setContent({ ...content, weatherCity: e.target.value })} />
    <p className="tt-hint">家庭天气优先使用这里的城市；留空时才回退到 小悟AI 的天气模式/全局位置。</p>
    <div className="save-actions"><button className="button primary" onClick={save}><Save size={15} />保存家庭设置</button><button className="button soft" onClick={apply} disabled={!hasDevice}><Cloud size={15} />应用到设备</button></div>
  </section>;
}

type ServiceItem = {
  key: string;
  label: string;
  secret: boolean;
  hint: string;
  placeholder: string;
  masked: string;
  configured: boolean;
  source: "db" | "env" | "none";
};

function ServiceConfigPanel({ user, notify }: { user: User | null; notify: (m: string) => void }) {
  const [items, setItems] = useState<ServiceItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [expressConfigured, setExpressConfigured] = useState<boolean | null>(null);

  async function load() {
    if (!user) return;
    try {
      const r = await api<{ items: ServiceItem[]; express_configured: boolean }>("/api/settings/service");
      setItems(r.items || []);
      setExpressConfigured(r.express_configured);
    } catch (e) { notify((e as Error).message); }
  }
  useEffect(() => { if (user) { void load(); } else { setItems([]); } }, [user]);

  function setDraft(key: string, v: string) {
    setDrafts((prev) => ({ ...prev, [key]: v }));
  }

  async function save() {
    setBusy(true);
    try {
      const changed = items.filter((it) => (drafts[it.key] ?? "") !== "");
      if (changed.length === 0) { notify("没有要保存的变更（留空的字段保持不变）"); return; }
      for (const it of changed) {
        await api("/api/settings/service", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: it.key, value: drafts[it.key] }),
        });
      }
      setDrafts({});
      await load();
      notify("系统配置已保存，快递100 实时查询已生效（无需重启）");
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }

  if (!user) return <EmptyState icon={<Settings2 />} title="登录后配置系统参数" text="这里集中管理服务级配置：大模型接入方式与 Key（对话与作业识别共用）、快递100 实时查询密钥等。" action="请先登录" onAction={() => notify("请从右上角登录")} />;

  return <>
    <div className="page-intro"><span className="kicker">SYSTEM CONFIG</span><h2>系统配置</h2><p>服务级配置集中在这里：大模型接入方式与 Key、快递100 等第三方密钥。原本要写进后端 <code>.env</code> 并重启才能生效的项，改为在后台直接填写——DB 中的值优先于环境变量，清空某项即回退 <code>.env</code>。</p></div>
    <div className="profile-grid">
      <LLMConfigCard user={user} notify={notify} />
      <div className="member-card">
        <h3>快递100 实时查询密钥</h3>
        <p className="tt-hint">「内容管理 → 快递查询」中的「查询物流」按钮依赖此密钥。来自 <code>.env</code> 的已有配置也会在此显示，状态见「来源」。</p>
        {items.length === 0 ? <div className="tt-empty">加载中…</div> : items.map((it) => {
          const draft = drafts[it.key] ?? "";
          const showValue = it.secret ? (reveal[it.key] ? draft : it.masked || "（未配置）") : (draft || it.masked || "");
          const sourceLabel = it.source === "db" ? "后台" : it.source === "env" ? ".env" : "—";
          return (
            <div className="sc-row" key={it.key}>
              <label className="mini">{it.label} {it.configured ? <span className="sc-badge on">已配置 · 来源 {sourceLabel}</span> : <span className="sc-badge off">未配置</span>}</label>
              <div className="sc-input-wrap">
                <input
                  className="cs-input"
                  type={it.secret && !reveal[it.key] ? "password" : "text"}
                  placeholder={it.secret ? (it.configured ? "已保存，留空保持不变；输入新值覆盖" : it.placeholder) : it.placeholder}
                  value={it.secret ? (reveal[it.key] ? draft : (draft || "")) : (draft || "")}
                  onChange={(e) => setDraft(it.key, e.target.value)}
                  disabled={busy}
                />
                {it.secret ? <button className="button sm ghost" type="button" onClick={() => setReveal((p) => ({ ...p, [it.key]: !p[it.key] }))}>{reveal[it.key] ? "隐藏" : "显示"}</button> : null}
              </div>
              <p className="tt-hint">{it.hint}</p>
            </div>
          );
        })}
        <button className="button primary" disabled={busy} onClick={() => void save()}>{busy ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}保存系统配置</button>
      </div>

      <div className="member-card">
        <h3>实时查询状态</h3>
        <div className="sc-status">
          <span className={`status-pill ${expressConfigured ? "on" : ""}`}><i/>{expressConfigured === null ? "检测中…" : expressConfigured ? "快递100 已可用" : "未配置，物流查询为手动维护"}</span>
        </div>
        <p className="tt-hint">在「内容管理 → 快递查询」中录入运单号后，点击「查询物流」即可拉取实时轨迹。未配置时自动降级为手动维护状态，不影响使用。</p>
      </div>
    </div>
  </>;
}

function EmptyState({ icon,title,text,action,onAction }: {icon:React.ReactNode;title:string;text:string;action:string;onAction:()=>void}) { return <div className="empty"><div>{icon}</div><h2>{title}</h2><p>{text}</p><button className="button primary" onClick={onAction}>{action}</button></div>; }

function AuthModal({ onClose, onSuccess }: { onClose:()=>void; onSuccess:(u:User)=>void }) {
  const [mode,setMode]=useState<"login"|"register"|"reset">("login");
  const [resetStep,setResetStep]=useState<"email"|"verify">("email");
  const [username,setUsername]=useState("");const [password,setPassword]=useState("");
  const [email,setEmail]=useState("");const [phone,setPhone]=useState("");const [phoneRegion,setPhoneRegion]=useState("CN");const [code,setCode]=useState("");
  const [busy,setBusy]=useState(false);const [error,setError]=useState("");const [success,setSuccess]=useState("");
  function switchMode(next:"login"|"register"|"reset"){setMode(next);setError("");setSuccess("");setPassword("");}
  async function submit(){setBusy(true);setError("");setSuccess("");try{
    if(mode==="register"){
      await api("/api/auth/register",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username,password,email:email.trim(),...(phone.trim()?{phone:phone.trim(),phone_region:phoneRegion}:{})})});
      setSuccess("注册成功，请使用新账号登录");setMode("login");setPassword("");setPhone("");return;
    }
    if(mode==="reset"){
      if(resetStep==="email"){const res=await api<{message?:string}>("/api/auth/reset-password/send-code",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:email.trim()})});setResetStep("verify");setSuccess(res.message||"验证码已发送，请查收");return;}
      await api("/api/auth/reset-password",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:email.trim(),code:code.trim(),password})});setSuccess("密码重置成功，请重新登录");setMode("login");setResetStep("email");setPassword("");setCode("");return;
    }
    const result=await api<{token?:string}>("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username,password})});if(!result.token)throw new Error("登录响应缺少令牌");
    setToken(result.token);document.cookie=`ink_session=${result.token}; path=/; max-age=${30*24*60*60}; SameSite=Lax`;const me=await api<User>("/api/auth/me");onSuccess(me);
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  const title=mode==="login"?"登录双屏后台":mode==="register"?"注册 小悟AI 账号":"重置密码";
  const disabled=busy||(mode==="login"&&(!username||!password))||(mode==="register"&&(!username||password.length<4||!email))||(mode==="reset"&&(!email||(resetStep==="verify"&&(!code||password.length<4))));
  return <Modal title={title} subtitle="账号、设备和绑定关系与原后台完全共用" onClose={onClose}>
    {mode!=="reset"?<div className="tabs"><button className={mode==="login"?"active":""} onClick={()=>switchMode("login")}>登录</button><button className={mode==="register"?"active":""} onClick={()=>switchMode("register")}>注册</button></div>:null}
    {mode!=="reset"?<><label>用户名<input autoFocus minLength={2} maxLength={30} autoComplete="username" value={username} onChange={e=>setUsername(e.target.value)} placeholder={mode==="register"?"2–30 个字符":"请输入用户名"}/></label><label>密码<input type="password" minLength={4} autoComplete={mode==="login"?"current-password":"new-password"} value={password} onChange={e=>setPassword(e.target.value)} onKeyDown={e=>e.key==="Enter"&&void submit()} placeholder="密码至少 4 位"/></label></>:null}
    {mode==="register"?<><label>注册邮箱 <b className="required">*</b><input type="email" autoComplete="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="用于找回密码"/></label><div className="phone-field"><label>地区<select value={phoneRegion} onChange={e=>setPhoneRegion(e.target.value)}><option value="CN">中国大陆 +86</option><option value="HK">中国香港 +852</option><option value="TW">中国台湾 +886</option><option value="SG">新加坡 +65</option><option value="US">美国 +1</option></select></label><label>手机号（可选）<input value={phone} onChange={e=>setPhone(e.target.value)} placeholder="可不填写"/></label></div></>:null}
    {mode==="reset"?<><label>注册邮箱或登录用户名<input autoFocus type="text" value={email} onChange={e=>setEmail(e.target.value)} placeholder="输入注册邮箱或登录用户名（如 xiaowu1024）"/></label>{resetStep==="verify"?<><label>邮箱验证码<input value={code} onChange={e=>setCode(e.target.value)} placeholder="请输入验证码（演示环境请填页面提示的验证码）"/></label><label>新密码<input type="password" minLength={4} value={password} onChange={e=>setPassword(e.target.value)} placeholder="密码至少 4 位"/></label></>:null}</>:null}
    {error?<p className="form-error">{error}</p>:null}{success?<p className="form-success">{success}</p>:null}<button className="button primary full" disabled={disabled} onClick={()=>void submit()}>{busy?<LoaderCircle className="spin" size={16}/>:null}{mode==="login"?"登录":mode==="register"?"注册":resetStep==="email"?"发送验证码":"确认重置"}</button>
    <div className="auth-links">{mode==="login"?<button onClick={()=>switchMode("reset")}>忘记密码？</button>:mode==="reset"?<button onClick={()=>switchMode("login")}>返回登录</button>:null}</div><p className="modal-note">直接调用原后台认证接口，不创建新的用户体系。</p>
  </Modal>;
}

function PairModal({ onClose,onSuccess }:{onClose:()=>void;onSuccess:()=>void}) {
  const [tab,setTab]=useState<"code"|"mac">("code");const [value,setValue]=useState("");const [nickname,setNickname]=useState("");const [busy,setBusy]=useState(false);const [error,setError]=useState("");
  async function submit(){setBusy(true);setError("");try{if(tab==="code")await api("/api/claim/consume",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({pair_code:value.trim().toUpperCase()})});else await api("/api/user/devices",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({mac:value.trim().toUpperCase(),nickname})});onSuccess();}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  return <Modal title="绑定一台双屏设备" subtitle="沿用 小悟AI 安全绑定流程" onClose={onClose}><div className="tabs"><button className={tab==="code"?"active":""} onClick={()=>{setTab("code");setValue("")}}>配对码</button><button className={tab==="mac"?"active":""} onClick={()=>{setTab("mac");setValue("")}}>MAC 地址</button></div><label>{tab==="code"?"设备配对码":"设备 MAC"}<input autoFocus value={value} onChange={e=>setValue(e.target.value)} placeholder={tab==="code"?"例如 8K2WQ9":"例如 DC:DA:0C:44:6D:D4"}/></label>{tab==="mac"?<label>设备名称（可选）<input value={nickname} onChange={e=>setNickname(e.target.value)} placeholder="客厅双屏"/></label>:<div className="pair-tip"><ShieldCheck size={17}/><span>配对码显示在设备配网页或屏幕上；已有所有者时将发送加入申请。</span></div>}{error?<p className="form-error">{error}</p>:null}<button className="button primary full" disabled={busy||!value.trim()} onClick={()=>void submit()}>{busy?<LoaderCircle className="spin" size={16}/>:<Link2 size={16}/>}确认绑定</button></Modal>;
}

// ===== 内容管理：课程表 + 便签（参考 miaomiao 课程表 / 文字留言模型） =====
type CourseCell = { name: string; teacher?: string; room: string; weeks: string } | null;
type CoursePeriod = { start_hour: number; start_minute: number; end_hour: number; end_minute: number };
type BreakRow = { after: number; label: string; time: string };
type CourseTable = {
  enabled: boolean;
  period_count: number;
  show_days: number;
  semester_start: number;
  periods: CoursePeriod[];
  grid: CourseCell[][];
  school?: string;
  class_name?: string;
  breaks?: BreakRow[];
};
type Note = { id: string; text: string; color: string; sender: string; persistent: boolean; date: string; sender_type?: "parent" | "teacher" };
type HomeworkItem = { id: string; text: string; done: boolean; sender: string; date: string; sender_type?: "parent" | "teacher" };
type ReadingItem = { id: string; title: string; progress: string };
type AlbumPhoto = { id: string; url: string; caption: string };
type AlbumState = { enabled: boolean; photos: AlbumPhoto[] };

// 缴费台账：家庭固定开销（电费/水费/燃气费/伙食费/宽带费/大模型费用/其他），支持月付/年付、提前提醒、一键核销与缴费历史。
type BillCycle = "monthly" | "yearly"; // 月付 / 年付
type BillCategory = "电费" | "水费" | "燃气费" | "伙食费" | "宽带费" | "大模型费用" | "其他";
type BillPayment = { date: string; amount: number };
type BillItem = {
  id: string;
  category: BillCategory;
  name: string;
  amount: number;
  cycle: BillCycle;
  nextDue: string;
  remindDays: number;
  paid: boolean;
  history: BillPayment[];
  note?: string;
};

// 快递查询：家庭包裹物流台账（手动维护 + 可选对接快递100实时查询）。
type ExpressStatus = "ordered" | "transit" | "delivering" | "signed" | "exception"; // 已下单/运输中/派送中/已签收/问题件
type ExpressTrail = { time: string; context: string };
type ExpressItem = {
  id: string;
  company: string;
  trackingNo: string;
  item: string;
  status: ExpressStatus;
  trail: ExpressTrail[];
  updatedAt: string;
  note?: string;
  pickupCode?: string;
  pickupPoint?: string;
};
type FamilyEvent = { id: string; title: string; date: string; time?: string; member?: string; note?: string; category?: string; repeat?: string; reminder?: string };
type FamilyListItem = { id: string; text: string; done?: boolean; date?: string; member?: string };
type FamilyMember = { name: string; role: "admin" | "member" };
type ContentState = { courseTable: CourseTable; notes: Note[]; homework: HomeworkItem[]; reading: ReadingItem[]; album: AlbumState; bills: BillItem[]; express: ExpressItem[]; familySchedule: FamilyEvent[]; familyShopping: FamilyListItem[]; familyAnniversaries: FamilyEvent[]; familyMembers: FamilyMember[]; weatherCity: string; fateProfile?: FateProfile; fateFocusYear?: number };

// 传统文化 · 命理档案：只存出生信息，排盘每次由后端现算（lunar-python + iztro）。
type FateProfile = { name?: string; gender?: "male" | "female"; birth?: string; birth_time?: string };

const BILL_CATEGORIES: BillCategory[] = ["电费", "水费", "燃气费", "伙食费", "宽带费", "大模型费用", "其他"];
const EXPRESS_COMPANIES = ["顺丰", "京东", "中通", "圆通", "韵达", "申通", "邮政EMS", "极兔", "德邦", "其他"];
const EXPRESS_STATUS: { key: ExpressStatus; label: string }[] = [
  { key: "ordered", label: "已下单" },
  { key: "transit", label: "运输中" },
  { key: "delivering", label: "派送中" },
  { key: "signed", label: "已签收" },
  { key: "exception", label: "问题件" },
];
function expressStatusLabel(s: ExpressStatus) {
  return EXPRESS_STATUS.find((x) => x.key === s)?.label || s;
}
function dayDiff(a: string, b: string): number {
  const da = new Date(a + "T00:00:00").getTime();
  const db = new Date(b + "T00:00:00").getTime();
  return Math.round((db - da) / 86400000);
}
function advanceDate(dateStr: string, cycle: BillCycle): string {
  const d = new Date(dateStr + "T00:00:00");
  if (cycle === "yearly") d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function billStatus(b: BillItem, today: string) {
  if (b.paid && today < b.nextDue) return { key: "paid", label: "已缴 ✓", cls: "paid" } as const;
  if (today > b.nextDue) return { key: "overdue", label: "已逾期", cls: "overdue" } as const;
  const days = dayDiff(today, b.nextDue);
  if (days <= (b.remindDays ?? 3)) return { key: "soon", label: `${days} 天后到期`, cls: "soon" } as const;
  return { key: "pending", label: "待缴", cls: "pending" } as const;
}

const TT_DAYS = ["一", "二", "三", "四", "五", "六", "日"];
// A 屏内容模式（写入 config[sceneKey].a.mode，后端据此渲染 DUAL_A）
const A_MODES: { key: string; label: string }[] = [
  { key: "notes", label: "便签" },
  { key: "homework", label: "今日作业" },
  { key: "reading", label: "阅读任务" },
  { key: "album", label: "相册" },
];
const TT_COLORS: { key: string; label: string; bg: string; bd: string }[] = [
  { key: "yellow", label: "黄", bg: "#fdf3c7", bd: "#e6cf6b" },
  { key: "pink", label: "粉", bg: "#fde4ec", bd: "#f0a8c4" },
  { key: "blue", label: "蓝", bg: "#dcebfb", bd: "#9cc4ee" },
  { key: "green", label: "绿", bg: "#dff2e4", bd: "#a9d8b8" },
  { key: "white", label: "白", bg: "#ffffff", bd: "#deded5" },
];

function ttStandardPeriods(): CoursePeriod[] {
  return [
    { start_hour: 8, start_minute: 0, end_hour: 8, end_minute: 45 },
    { start_hour: 8, start_minute: 55, end_hour: 9, end_minute: 40 },
    { start_hour: 10, start_minute: 0, end_hour: 10, end_minute: 45 },
    { start_hour: 10, start_minute: 55, end_hour: 11, end_minute: 40 },
    { start_hour: 14, start_minute: 0, end_hour: 14, end_minute: 45 },
    { start_hour: 14, start_minute: 55, end_hour: 15, end_minute: 40 },
    { start_hour: 16, start_minute: 0, end_hour: 16, end_minute: 45 },
    { start_hour: 16, start_minute: 55, end_hour: 17, end_minute: 40 },
    { start_hour: 19, start_minute: 0, end_hour: 19, end_minute: 45 },
    { start_hour: 19, start_minute: 55, end_hour: 20, end_minute: 40 },
  ];
}

// 中学全天模板（参照真实课表：成都七中初中部 10 节 + 眼保健操/大课间/午餐午休固定行）
function ttMiddleSchoolTemplate(): { periods: CoursePeriod[]; breaks: BreakRow[] } {
  return {
    periods: [
      { start_hour: 8, start_minute: 0, end_hour: 8, end_minute: 40 },
      { start_hour: 8, start_minute: 50, end_hour: 9, end_minute: 30 },
      { start_hour: 9, start_minute: 45, end_hour: 10, end_minute: 25 },
      { start_hour: 11, start_minute: 0, end_hour: 11, end_minute: 35 },
      { start_hour: 11, start_minute: 35, end_hour: 12, end_minute: 25 },
      { start_hour: 14, start_minute: 10, end_hour: 14, end_minute: 50 },
      { start_hour: 15, start_minute: 5, end_hour: 15, end_minute: 45 },
      { start_hour: 16, start_minute: 0, end_hour: 16, end_minute: 40 },
      { start_hour: 16, start_minute: 55, end_hour: 17, end_minute: 35 },
      { start_hour: 17, start_minute: 50, end_hour: 18, end_minute: 30 },
    ],
    breaks: [
      { after: 2, label: "眼保健操（上午）", time: "9:30~9:45" },
      { after: 3, label: "大课间体育锻炼", time: "10:25~11:00" },
      { after: 5, label: "午餐午休；课间十分钟", time: "12:25~14:10" },
      { after: 7, label: "眼保健操（下午）", time: "15:45~16:00" },
    ],
  };
}

function makeDefaultContent(): ContentState {
  return {
    courseTable: {
      enabled: true,
      period_count: 10,
      show_days: 5,
      semester_start: 0,
      periods: ttStandardPeriods(),
      grid: Array.from({ length: 7 }, () => Array(10).fill(null)),
      breaks: [],
    },
    notes: [],
    homework: [],
    reading: [],
    album: { enabled: true, photos: [] },
    bills: [],
    express: [],
    familySchedule: [],
    familyShopping: [],
    familyAnniversaries: [],
    familyMembers: [],
    weatherCity: "",
  };
}

function semesterStartToUnix(dateStr: string): number {
  if (!dateStr) return 0;
  const d = new Date(dateStr + "T00:00:00");
  const dow = d.getDay();
  const off = dow === 0 ? -6 : 1 - dow;
  d.setDate(d.getDate() + off);
  return Math.floor(d.getTime() / 1000);
}
function unixToDateStr(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function ensureGrid(ct: CourseTable): CourseTable {
  const grid: CourseCell[][] = ct.grid.map((r) => r.slice());
  while (grid.length < 7) grid.push([]);
  for (let d = 0; d < 7; d++) {
    const row = grid[d].slice(0, ct.period_count);
    while (row.length < ct.period_count) row.push(null);
    grid[d] = row;
  }
  return { ...ct, grid };
}

// ===== 留言板：文本 + 语音（PC 端 / 小程序新增，设备本地录音上传，语音端播放）=====
type MessageItem = {
  id: string; kind: "text" | "voice"; text: string; sender_name: string;
  sender_type: string; duration: number; audio_url: string;
  created_at: string; played: boolean; source: string;
};

function messageTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso.slice(5, 16).replace("T", " ");
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return sameDay ? hhmm : `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hhmm}`;
}

function useMessages(deviceMac: string) {
  const [items, setItems] = useState<MessageItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!deviceMac) { setItems([]); setUnread(0); return; }
    try {
      const data = await api<{ items: MessageItem[]; unread: number }>(`/api/device/${encodeURIComponent(deviceMac)}/messages`);
      setItems(data.items || []);
      setUnread(data.unread || 0);
    } catch { /* 设备可能刚解绑，静默 */ }
  }, [deviceMac]);

  useEffect(() => {
    if (!deviceMac) { setItems([]); setUnread(0); return; }
    setLoading(true);
    refresh().finally(() => setLoading(false));
    const timer = setInterval(refresh, 30000); // 未读徽标随设备播放自动变化，轻轮询
    return () => clearInterval(timer);
  }, [deviceMac, refresh]);

  const addText = useCallback(async (text: string, senderName: string) => {
    await api(`/api/device/${encodeURIComponent(deviceMac)}/messages`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "text", text, sender_name: senderName }),
    });
    await refresh();
  }, [deviceMac, refresh]);

  const uploadVoice = useCallback(async (blob: Blob, ext: string, duration: number, senderName: string) => {
    const form = new FormData();
    form.append("file", blob, `voice-${Date.now()}.${ext}`);
    form.append("duration", String(Math.max(0, Math.round(duration))));
    form.append("sender_name", senderName);
    await api(`/api/device/${encodeURIComponent(deviceMac)}/messages/voice`, { method: "POST", body: form });
    await refresh();
  }, [deviceMac, refresh]);

  const markPlayed = useCallback(async (id: string) => {
    await api(`/api/device/${encodeURIComponent(deviceMac)}/messages/${id}/played`, { method: "POST" });
    await refresh();
  }, [deviceMac, refresh]);

  const markAllPlayed = useCallback(async () => {
    await api(`/api/device/${encodeURIComponent(deviceMac)}/messages/read-all`, { method: "POST" });
    await refresh();
  }, [deviceMac, refresh]);

  const remove = useCallback(async (id: string) => {
    await api(`/api/device/${encodeURIComponent(deviceMac)}/messages/${id}`, { method: "DELETE" });
    await refresh();
  }, [deviceMac, refresh]);

  return { items, unread, loading, refresh, addText, uploadVoice, markPlayed, markAllPlayed, remove };
}

// 鉴权播放：<audio> 无法带 Authorization 头，先取 blob 再播
function useMessageAudio(onEnded: (id: string) => void) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingId, setPlayingId] = useState("");
  const stop = useCallback(() => {
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    setPlayingId("");
  }, []);
  const play = useCallback(async (msg: MessageItem) => {
    if (playingId === msg.id) { stop(); return; }
    stop();
    try {
      const resp = await fetch(msg.audio_url, { headers: authHeaders() });
      if (!resp.ok) throw new Error("音频加载失败");
      const url = URL.createObjectURL(await resp.blob());
      const audio = new Audio(url);
      audioRef.current = audio;
      setPlayingId(msg.id);
      audio.onended = () => { URL.revokeObjectURL(url); setPlayingId(""); onEnded(msg.id); };
      audio.onerror = () => { URL.revokeObjectURL(url); setPlayingId(""); };
      await audio.play();
    } catch { setPlayingId(""); }
  }, [playingId, stop, onEnded]);
  useEffect(() => () => { if (audioRef.current) audioRef.current.pause(); }, []);
  return { playingId, play, stop };
}

function MessageBoardEditor({ deviceMac, hasDevice, unread, items, loading, notify, addText, uploadVoice, markPlayed, markAllPlayed, remove }: {
  deviceMac: string; hasDevice: boolean; unread: number; items: MessageItem[]; loading: boolean;
  notify: (m: string) => void;
  addText: (text: string, senderName: string) => Promise<void>;
  uploadVoice: (blob: Blob, ext: string, duration: number, senderName: string) => Promise<void>;
  markPlayed: (id: string) => Promise<void>;
  markAllPlayed: () => Promise<void>;
  remove: (id: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [sender, setSender] = useState("");
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const recRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const { playingId, play, stop } = useMessageAudio((id) => { markPlayed(id); notify("留言已播放，设备端徽标将同步消失"); });

  async function submitText() {
    if (!text.trim()) { notify("留言内容不能为空"); return; }
    setBusy(true);
    try { await addText(text.trim(), sender.trim() || "家人"); setText(""); notify("留言已创建，设备屏幕将出现提醒标识"); }
    catch (e) { notify(e instanceof Error ? e.message : "发送失败"); }
    finally { setBusy(false); }
  }

  async function startRecord() {
    if (!navigator.mediaDevices?.getUserMedia) { notify("当前浏览器不支持录音"); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      chunksRef.current = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (timerRef.current) clearInterval(timerRef.current);
        const seconds = recSeconds;
        setRecording(false); setRecSeconds(0);
        const ext = (rec.mimeType || "audio/webm").includes("webm") ? "webm" : "ogg";
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" });
        if (seconds < 1) { notify("录音太短，未保存"); return; }
        setBusy(true);
        try { await uploadVoice(blob, ext, seconds, sender.trim() || "家人"); notify("语音留言已上传"); }
        catch (e) { notify(e instanceof Error ? e.message : "上传失败"); }
        finally { setBusy(false); }
      };
      rec.start();
      recRef.current = rec;
      setRecording(true); setRecSeconds(0);
      timerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000);
    } catch { notify("无法访问麦克风，请检查浏览器权限"); }
  }

  function stopRecord() { recRef.current?.stop(); recRef.current = null; }

  if (!hasDevice || !deviceMac) {
    return <div className="cs-card"><div className="tt-empty">请先在「设备管理」绑定设备后再使用留言功能。</div></div>;
  }
  return <>
    <div className="cs-card">
      <h3><MessageSquare size={16} /> 新建留言</h3>
      <div className="msg-composer">
        <input className="cs-input msg-sender" value={sender} maxLength={12} placeholder="留言人（默认「家人」）"
               onChange={(e) => setSender(e.target.value)} />
        <textarea className="cs-input msg-text" value={text} maxLength={500} rows={2}
                  placeholder="输入文字留言…（小程序 / PC 端均可发送）"
                  onChange={(e) => setText(e.target.value)} />
        <div className="msg-actions">
          <button className="button primary" onClick={submitText} disabled={busy || recording}><Plus size={16} />发送文字留言</button>
          {recording
            ? <button className="button danger msg-rec" onClick={stopRecord}><Square size={15} />停止录音 · {recSeconds}s</button>
            : <button className="button soft msg-rec" onClick={startRecord} disabled={busy}><Mic size={16} />按住说话 · 本地录音</button>}
        </div>
      </div>
      <p className="tt-hint">设备端（小悟语音端）也能录：录音经 <code>POST /api/device/&#123;mac&#125;/messages/voice</code> 上传后出现在这里。语音在设备上播放后自动标记已听。</p>
    </div>
    <div className="cs-card">
      <h3><AudioLines size={16} /> 留言列表{unread > 0 ? <span className="msg-unread-pill">{unread} 条未读</span> : null}
        {unread > 0 ? <button className="button sm ghost" style={{ marginLeft: "auto" }} onClick={() => { markAllPlayed(); notify("已全部标记为已听"); }}><Check size={14} />全部已听</button> : null}
      </h3>
      {loading && items.length === 0 ? <div className="tt-empty">正在读取留言…</div>
        : items.length === 0 ? <div className="tt-empty">还没有留言。发一条试试，设备屏幕左下角会出现「留言 N」提醒标识。</div>
        : <div className="msg-list">
            {items.map((m) => (
              <div className={`msg-item${m.played ? "" : " unread"}`} key={m.id}>
                {m.kind === "voice"
                  ? <button className={`msg-play${playingId === m.id ? " playing" : ""}`} onClick={() => play(m)} aria-label="播放留言">
                      {playingId === m.id ? <Square size={15} /> : <Play size={15} />}
                    </button>
                  : <span className="msg-texticon">文</span>}
                <div className="msg-body">
                  <div className="msg-meta"><b>{m.sender_name}</b>
                    {m.kind === "voice"
                      ? <span className="msg-voice-tag"><AudioLines size={13} />语音 {m.duration ? `${m.duration.toFixed(1)}″` : ""}</span>
                      : null}
                    <small>{messageTime(m.created_at)}{m.source === "device" ? " · 设备录音" : ""}{m.played ? " · 已听" : ""}</small>
                  </div>
                  {m.kind === "text" ? <div className="msg-content">{m.text}</div>
                    : m.text ? <div className="msg-content">{m.text}</div> : null}
                </div>
                {!m.played ? <button className="button sm ghost" onClick={() => { markPlayed(m.id); notify("已标记为已听"); }}><Check size={14} />已听</button> : null}
                <button className="button sm ghost danger" aria-label="删除留言" onClick={() => { stop(); remove(m.id); }}><Trash2 size={14} /></button>
              </div>
            ))}
          </div>}
    </div>
  </>;
}

type ContentTab = "course" | "messages" | "notes" | "pomodoro" | "homework" | "reading" | "album" | "bills" | "express" | "schedule" | "shopping" | "anniversaries" | "history" | "watchlist" | "reco" | "portfolio" | "gold" | "fate";

// 内容 tabs 随场景联动：理财场景直接给自选股 / 推荐股 / 资金管理，不再混入作业、缴费等学习家庭模块
const CONTENT_TABS_BY_SCENE: Record<SceneKey, ContentTab[]> = {
  family: ["notes", "pomodoro", "bills", "express", "schedule", "shopping", "anniversaries", "messages", "album", "history"],
  study: ["course", "messages", "notes", "pomodoro", "homework", "reading", "album", "history"],
  finance: ["watchlist", "reco", "portfolio", "gold", "history"],
  health: ["notes", "pomodoro", "messages", "history"],
  office: ["notes", "pomodoro", "album", "messages", "history"],
  custom: ["notes", "pomodoro", "album", "messages", "history"],
  // 传统文化：只保留「命理档案」，其余内容模块在这个场景里没有意义
  fate: ["fate"],
};

function ContentStudio({ content, setContent, save, savedAt, notify, apply, hasDevice, deviceMac, screen, sceneKey, aMode, bMode, user, device, archive, onFixArchive, showPomodoroOnScreen }: { content: ContentState; setContent: React.Dispatch<React.SetStateAction<ContentState>>; save: () => void; savedAt: string; notify: (m: string) => void; apply: () => void; hasDevice: boolean; deviceMac: string; screen: ScreenSpec; sceneKey: SceneKey; aMode: string; bMode: string; user: User | null; device?: Device; archive: UserArchive; onFixArchive: (s: ArchiveSection) => void; showPomodoroOnScreen: () => Promise<void> }) {
  const { weatherPreview, weatherLoading, weatherError } = useDualWeatherPreview(sceneKey === "family" && aMode === "family-weather", deviceMac, content.weatherCity);
  const [tab, setTab] = useState<ContentTab>("notes");
  const messages = useMessages(deviceMac);
  const sceneTabs = CONTENT_TABS_BY_SCENE[sceneKey] || CONTENT_TABS_BY_SCENE.family;
  // 传统文化：命理档案还没填生日时，用《基本档案》的出生信息自动带入，选场景即可排盘
  useEffect(() => {
    if (sceneKey !== "fate") return;
    if ((content.fateProfile || {}).birth) return;
    if (!(archive.basic?.birth || "").trim()) return;
    setContent((prev) => ((prev.fateProfile || {}).birth ? prev : { ...prev, fateProfile: fateProfileFromBasic(archive.basic) }));
  }, [sceneKey, archive.basic?.birth]);  // eslint-disable-line react-hooks/exhaustive-deps
  // 切场景后当前 tab 若不属于该场景，落到该场景第一个模块
  useEffect(() => {
    if (!sceneTabs.includes(tab)) setTab(sceneTabs[0]);
  }, [sceneKey]);  // eslint-disable-line react-hooks/exhaustive-deps
  const tabMeta: Record<ContentTab, { label: string; icon: React.ReactNode }> = {
    course: { label: "课程表", icon: <CalendarDays size={16} /> },
    messages: { label: "留言", icon: <MessageSquare size={16} /> },
    notes: { label: "便签", icon: <StickyNote size={16} /> },
    pomodoro: { label: "番茄钟", icon: <Timer size={16} /> },
    homework: { label: "今日作业", icon: <ListChecks size={16} /> },
    reading: { label: "阅读任务", icon: <BookOpen size={16} /> },
    album: { label: "相册", icon: <ImageIcon size={16} /> },
    bills: { label: "缴费台账", icon: <WalletCards size={16} /> },
    express: { label: "快递/取件码", icon: <Truck size={16} /> },
    schedule: { label: "家庭日程", icon: <CalendarDays size={16} /> },
    shopping: { label: "采购清单", icon: <ListChecks size={16} /> },
    anniversaries: { label: "纪念日", icon: <Bell size={16} /> },
    history: { label: "历史归档", icon: <History size={16} /> },
    watchlist: { label: "自选股", icon: <TrendingUp size={16} /> },
    reco: { label: "推荐股", icon: <Sparkles size={16} /> },
    portfolio: { label: "资金管理", icon: <WalletCards size={16} /> },
    gold: { label: "黄金/期货", icon: <Coins size={16} /> },
    fate: { label: "命理档案", icon: <Sparkles size={16} /> },
  };
  return <>
    <div className="page-intro row"><div><span className="kicker">CONTENT STUDIO · {scenes[sceneKey].name.toUpperCase()}</span><h2>内容管理 · {scenes[sceneKey].name}场景</h2><p>当前场景只显示相关模块：{sceneTabs.map((k) => tabMeta[k].label).join(" / ")}。切换场景后内容配置自动跟随。</p></div><div className="save-state"><ShieldCheck size={17} />{savedAt ? `模式保存于 ${savedAt}` : "配置尚未保存"}</div></div>
    <ArchiveNeedBanner section={archiveSectionFor(sceneKey, [aMode, bMode])} archive={archive} onFix={onFixArchive} />
    <DualPreview content={content} screen={screen} sceneKey={sceneKey} aMode={aMode} bMode={bMode} weatherPreview={weatherPreview} weatherLoading={weatherLoading} weatherError={weatherError} deviceMac={deviceMac} />
    <div className="content-tabs">
      {sceneTabs.map((k) => <button key={k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
        {tabMeta[k].icon}{tabMeta[k].label}
        {k === "messages" && messages.unread > 0 ? <span className="tab-badge">{messages.unread}</span> : null}
      </button>)}
    </div>
    {tab === "fate"
      ? <FateProfileEditor
          value={content.fateProfile || {}}
          year={content.fateFocusYear}
          onChange={(fateProfile) => setContent({ ...content, fateProfile })}
          onYear={(fateFocusYear) => setContent({ ...content, fateFocusYear })}
          deviceMac={deviceMac}
          screen={screen}
          aMode={aMode}
          bMode={bMode}
          basic={archive.basic}
        />
      : null}
    {tab === "pomodoro"
      ? <PomodoroStudio
          deviceMac={deviceMac}
          hasDevice={hasDevice}
          aMode={aMode}
          bMode={bMode}
          screen={screen}
          sceneKey={sceneKey}
          notify={notify}
          showOnScreen={showPomodoroOnScreen}
        />
      : null}
    {tab === "watchlist"
      ? <FinanceWatchlist user={user} notify={notify} device={device} embedded />
      : tab === "reco"
        ? <FinanceReco notify={notify} device={device} />
        : tab === "portfolio"
          ? <FinancePortfolio notify={notify} device={device} />
          : tab === "gold"
            ? <GoldFuturesPanel notify={notify} />
            : null}
    {tab === "course"
      ? <CourseTableEditor value={content.courseTable} onChange={(ct) => setContent({ ...content, courseTable: ct })} notify={notify} />
      : tab === "messages"
        ? <MessageBoardEditor deviceMac={deviceMac} hasDevice={hasDevice} unread={messages.unread} items={messages.items}
            loading={messages.loading} notify={notify} addText={messages.addText} uploadVoice={messages.uploadVoice}
            markPlayed={messages.markPlayed} markAllPlayed={messages.markAllPlayed} remove={messages.remove} />
        : tab === "notes"
        ? <NotesEditor value={content.notes} onChange={(notes) => setContent({ ...content, notes })} notify={notify} />
        : tab === "homework"
          ? <HomeworkEditor value={content.homework} onChange={(homework) => setContent({ ...content, homework })} notify={notify} />
          : tab === "reading"
            ? <ReadingEditor value={content.reading} onChange={(reading) => setContent({ ...content, reading })} notify={notify} />
            : tab === "album"
              ? <AlbumEditor value={content.album} onChange={(album) => setContent({ ...content, album })} notify={notify} />
              : tab === "bills"
                ? <BillLedgerEditor value={content.bills} onChange={(bills) => setContent({ ...content, bills })} notify={notify} />
                : tab === "express"
                  ? <ExpressEditor value={content.express} onChange={(express) => setContent({ ...content, express })} notify={notify} />
                  : tab === "schedule"
                    ? <FamilyEventsEditor title="家庭日程" members={content.familyMembers} value={content.familySchedule} onChange={(familySchedule) => setContent({ ...content, familySchedule })} />
                    : tab === "shopping"
                      ? <FamilyListEditor title="家庭采购清单" value={content.familyShopping} onChange={(familyShopping) => setContent({ ...content, familyShopping })} />
                      : tab === "anniversaries"
                        ? <FamilyEventsEditor title="家庭纪念日" value={content.familyAnniversaries} onChange={(familyAnniversaries) => setContent({ ...content, familyAnniversaries })} />
                        : tab === "history"
                          ? <HistoryArchive content={content} setContent={setContent} notify={notify} />
                          : null}
    <div className="sticky-save"><div><b>保存双屏模式</b><span>课程表、便签、作业与阅读任务一并写入本地模式，与场景配置共用。</span></div><div className="save-actions"><button className="button primary" onClick={save}><Save size={16} />保存模式</button><button className="button soft" onClick={apply} disabled={!hasDevice} title={hasDevice ? "下发到所选设备" : "请先在设备管理绑定设备"}><Cloud size={16} />应用到设备</button></div></div>
  </>;
}

function CourseTableEditor({ value, onChange, notify }: { value: CourseTable; onChange: (ct: CourseTable) => void; notify: (m: string) => void }) {
  const [edit, setEdit] = useState<{ day: number; period: number } | null>(null);
  const [name, setName] = useState("");
  const [teacher, setTeacher] = useState("");
  const [room, setRoom] = useState("");
  const [weeks, setWeeks] = useState("");
  const cols = value.show_days || 5;

  // 按行添加状态与逻辑
  const [addDay, setAddDay] = useState(0);
  const [selPeriod, setSelPeriod] = useState(0);
  const [addName, setAddName] = useState("");
  const [addTeacher, setAddTeacher] = useState("");
  const [addRoom, setAddRoom] = useState("");
  const [addWeeks, setAddWeeks] = useState("");
  function addRow() {
    const n = addName.trim();
    if (!n) { notify("请先填课程名称"); return; }
    if (value.period_count === 0) { notify("请先添加或套用节次"); return; }
    const grid = value.grid.map((r) => r.slice());
    while (grid.length < 7) grid.push([]);
    grid[addDay][selPeriod] = { name: n, teacher: addTeacher.trim(), room: addRoom.trim(), weeks: addWeeks.trim() };
    onChange({ ...value, grid });
    setAddName(""); setAddTeacher(""); setAddRoom(""); setAddWeeks("");
    notify(`已添加：周${TT_DAYS[addDay]} 第${selPeriod + 1}节 ${n}`);
  }
  function removeRow(d: number, p: number) {
    const grid = value.grid.map((r) => r.slice());
    if (!grid[d]) grid[d] = [];
    grid[d][p] = null;
    onChange({ ...value, grid });
  }
  const courseRows = (() => {
    const out: { day: number; period: number; name: string; teacher: string; room: string; weeks: string }[] = [];
    for (let d = 0; d < cols; d++) {
      for (let p = 0; p < value.period_count; p++) {
        const c = value.grid[d]?.[p];
        if (c && c.name) out.push({ day: d, period: p, name: c.name, teacher: c.teacher || "", room: c.room || "", weeks: c.weeks || "" });
      }
    }
    return out;
  })();

  function patch(next: Partial<CourseTable>) { onChange({ ...value, ...next }); }

  function addPeriod() {
    const last = value.periods[value.periods.length - 1];
    let sh = last ? last.end_hour : 8;
    let sm = last ? (last.end_minute + 10) % 60 : 0;
    if (last && last.end_minute + 10 >= 60) sh += 1;
    const total = sm + 45;
    const periods = [...value.periods, { start_hour: sh, start_minute: sm, end_hour: total >= 60 ? sh + 1 : sh, end_minute: total >= 60 ? total - 60 : total }];
    patch(ensureGrid({ ...value, periods, period_count: periods.length }));
  }
  function removePeriod(i: number) {
    const periods = value.periods.filter((_, idx) => idx !== i);
    patch(ensureGrid({ ...value, periods, period_count: periods.length }));
  }
  function updatePeriod(i: number, k: keyof CoursePeriod, v: number) {
    const periods = value.periods.map((p, idx) => (idx === i ? { ...p, [k]: v } : p));
    patch({ ...value, periods });
  }
  function applyTemplate() {
    const periods = ttStandardPeriods();
    patch(ensureGrid({ ...value, periods, period_count: periods.length }));
    notify("已套用标准 10 节模板");
  }
  function applyZhongxue() {
    const t = ttMiddleSchoolTemplate();
    patch(ensureGrid({ ...value, periods: t.periods, period_count: t.periods.length, breaks: t.breaks }));
    notify("已套用中学全天模板（10 节 + 固定行）");
  }
  function addBreak() {
    const breaks = [...(value.breaks || []), { after: Math.max(1, Math.min(value.period_count, 2)), label: "", time: "" }];
    patch({ ...value, breaks });
  }
  function updateBreak(i: number, k: keyof BreakRow, v: string | number) {
    const breaks = (value.breaks || []).map((b, idx) => (idx === i ? { ...b, [k]: v } : b));
    patch({ ...value, breaks });
  }
  function removeBreak(i: number) {
    patch({ ...value, breaks: (value.breaks || []).filter((_, idx) => idx !== i) });
  }
  function openCell(d: number, p: number) {
    const cell = value.grid[d]?.[p];
    setName(cell?.name ?? "");
    setTeacher(cell?.teacher ?? "");
    setRoom(cell?.room ?? "");
    setWeeks(cell?.weeks ?? "");
    setEdit({ day: d, period: p });
  }
  function saveCell() {
    if (!edit) return;
    const grid = value.grid.map((r) => r.slice());
    while (grid.length < 7) grid.push([]);
    const n = name.trim();
    grid[edit.day][edit.period] = n ? { name: n, teacher: teacher.trim(), room: room.trim(), weeks: weeks.trim() } : null;
    onChange({ ...value, grid });
    setEdit(null);
  }
  function deleteCell() {
    if (!edit) return;
    const grid = value.grid.map((r) => r.slice());
    if (!grid[edit.day]) grid[edit.day] = [];
    grid[edit.day][edit.period] = null;
    onChange({ ...value, grid });
    setEdit(null);
  }
  function clearAll() {
    if (!confirm("确定清空所有课程？")) return;
    const grid = Array.from({ length: 7 }, () => Array(value.period_count).fill(null));
    onChange({ ...value, grid });
    notify("已清空课程表");
  }
  function exportJson() {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "course_table_" + new Date().toISOString().slice(0, 10) + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
    notify("课程表已导出");
  }
  function importJson(input: HTMLInputElement) {
    if (!input.files || input.files.length === 0) return;
    input.files[0].text().then((text) => {
      try {
        const data = JSON.parse(text);
        if (!Array.isArray(data.periods) || !Array.isArray(data.grid)) { notify("JSON 格式无效"); return; }
        onChange(ensureGrid({
          enabled: !!data.enabled,
          period_count: data.periods.length,
          show_days: data.show_days || 5,
          semester_start: data.semester_start || 0,
          periods: data.periods,
          grid: data.grid,
          school: data.school || "",
          class_name: data.class_name || "",
          breaks: Array.isArray(data.breaks) ? data.breaks : [],
        }));
        notify("导入成功，记得点保存");
      } catch { notify("导入失败：JSON 解析错误"); }
    });
    input.value = "";
  }

  return <>
    <div className="card-pad">
      <div className="ct-controls">
        <label className="ct-toggle"><input type="checkbox" checked={value.enabled} onChange={(e) => patch({ enabled: e.target.checked })} /><span className="ct-track"><span className="ct-thumb" /></span><b>启用课程表</b></label>
        <div className="ct-inline">
          <label>学期开始<input className="cs-input" type="date" value={unixToDateStr(value.semester_start)} onChange={(e) => patch({ semester_start: semesterStartToUnix(e.target.value) })} /></label>
          <label>显示天数<select className="cs-input" value={value.show_days} onChange={(e) => patch(ensureGrid({ ...value, show_days: parseInt(e.target.value) || 5 }))}><option value={5}>周一至周五</option><option value={7}>周一至周日</option></select></label>
          <label>学校<input className="cs-input" type="text" value={value.school || ""} onChange={(e) => patch({ school: e.target.value })} placeholder="选填" /></label>
          <label>班级<input className="cs-input" type="text" value={value.class_name || ""} onChange={(e) => patch({ class_name: e.target.value })} placeholder="如：初三16班" /></label>
        </div>
      </div>

      <div className="tt-periods">
        <div className="tt-periods-head"><span>节次时间</span><div><button className="button sm ghost" onClick={addPeriod}>+ 节次</button><button className="button sm ghost" onClick={applyTemplate}>标准模板</button><button className="button sm ghost" onClick={applyZhongxue}>中学全天模板</button></div></div>
        <div className="tt-period-list">
          {value.periods.map((p, i) => (
            <div className="tt-period-row" key={i}>
              <span>第{i + 1}节</span>
              <input className="cs-input" type="number" min={0} max={23} value={p.start_hour} onChange={(e) => updatePeriod(i, "start_hour", parseInt(e.target.value) || 0)} />:
              <input className="cs-input" type="number" min={0} max={59} value={p.start_minute} onChange={(e) => updatePeriod(i, "start_minute", parseInt(e.target.value) || 0)} />
              <span className="dash">—</span>
              <input className="cs-input" type="number" min={0} max={23} value={p.end_hour} onChange={(e) => updatePeriod(i, "end_hour", parseInt(e.target.value) || 0)} />:
              <input className="cs-input" type="number" min={0} max={59} value={p.end_minute} onChange={(e) => updatePeriod(i, "end_minute", parseInt(e.target.value) || 0)} />
              <button className="button sm ghost danger" onClick={() => removePeriod(i)} aria-label="删除节次">×</button>
            </div>
          ))}
          {value.periods.length === 0 ? <div className="tt-empty">暂无节次，点「+ 节次」或「套用模板」。</div> : null}
        </div>
      </div>

      <div className="tt-periods">
        <div className="tt-periods-head"><span>固定行（课间操 / 午休等）</span><div><button className="button sm ghost" onClick={addBreak}>+ 固定行</button></div></div>
        <div className="tt-period-list">
          {(value.breaks || []).map((b, i) => (
            <div className="tt-period-row" key={i}>
              <select className="cs-input" value={b.after} onChange={(e) => updateBreak(i, "after", parseInt(e.target.value) || 0)}>{Array.from({ length: value.period_count }).map((_, x) => <option key={x} value={x + 1}>第{x + 1}节后</option>)}</select>
              <input className="cs-input" type="text" value={b.label} onChange={(e) => updateBreak(i, "label", e.target.value)} placeholder="活动名称，如 大课间体育锻炼" />
              <input className="cs-input" type="text" value={b.time} onChange={(e) => updateBreak(i, "time", e.target.value)} placeholder="时间，如 10:25~11:00" />
              <button className="button sm ghost danger" onClick={() => removeBreak(i)} aria-label="删除固定行">×</button>
            </div>
          ))}
          {(value.breaks || []).length === 0 ? <div className="tt-empty">无固定行。可用「中学全天模板」一键带入眼保健操 / 大课间 / 午休。</div> : null}
        </div>
      </div>

      <div className="card-pad tt-addcard">
        <div className="tt-grid-head"><span>按行添加课程</span><span className="tt-hint">填一行即落到课表，不用再点格子</span></div>
        <div className="tt-addrow">
          <label>星期<select className="cs-input" value={addDay} onChange={(e) => setAddDay(parseInt(e.target.value) || 0)}>{TT_DAYS.slice(0, cols).map((d, i) => <option key={i} value={i}>周{d}</option>)}</select></label>
          <label>节次<select className="cs-input" value={selPeriod} onChange={(e) => setSelPeriod(parseInt(e.target.value) || 0)} disabled={value.period_count === 0}>{Array.from({ length: value.period_count }).map((_, i) => <option key={i} value={i}>第{i + 1}节</option>)}</select></label>
          <label>课程名称<input className="cs-input" type="text" maxLength={39} value={addName} onChange={(e) => setAddName(e.target.value)} placeholder="如：高等数学" /></label>
          <label>老师<input className="cs-input" type="text" maxLength={19} value={addTeacher} onChange={(e) => setAddTeacher(e.target.value)} placeholder="选填，如 戴蔚华" /></label>
          <label>教室<input className="cs-input" type="text" maxLength={19} value={addRoom} onChange={(e) => setAddRoom(e.target.value)} placeholder="如：A101" /></label>
          <label>周次<input className="cs-input" type="text" value={addWeeks} onChange={(e) => setAddWeeks(e.target.value)} placeholder="1-16 / 留空=每周" /></label>
          <button className="button" onClick={addRow} disabled={value.period_count === 0}><Plus size={16} />添加</button>
        </div>
        {value.period_count === 0 ? <div className="tt-empty">还没节次，先用上方「套用模板」或「+ 节次」。</div> : null}
      </div>

      <div className="tt-grid-head"><span>课程安排（点格子也可编辑）</span>
        <div className="tt-grid-actions">
          <button className="button sm ghost danger" onClick={clearAll}>清空</button>
          <label className="button sm ghost" style={{ cursor: "pointer" }}>导入<input type="file" accept=".json" style={{ display: "none" }} onChange={(e) => importJson(e.target as HTMLInputElement)} /></label>
          <button className="button sm ghost" onClick={exportJson}>导出</button>
        </div>
      </div>
      <div className="tt-scroll">
        <table className="tt-table">
          <thead><tr><th className="period-col">节</th>{TT_DAYS.slice(0, cols).map((d, i) => <th key={i}>周{d}</th>)}</tr></thead>
          <tbody>
            {Array.from({ length: value.period_count }).map((_, p) => {
              const pd = value.periods[p];
              const t = pd ? `${String(pd.start_hour).padStart(2, "0")}:${String(pd.start_minute).padStart(2, "0")}` : "";
              const cells: React.ReactNode[] = [
                <tr key={p}>
                  <td className="period-col">{p + 1}<small>{t}</small></td>
                  {Array.from({ length: cols }).map((_, d) => {
                    const c = value.grid[d]?.[p];
                    return (
                      <td key={d} className={c?.name ? "filled" : "empty"} onClick={() => openCell(d, p)}>
                        {c?.name ? <><b>{c.name}</b>{c.teacher ? <small>（{c.teacher}）</small> : null}{c.room ? <small>{c.room}</small> : null}{c.weeks ? <em>{c.weeks}</em> : null}</> : <span className="plus">+</span>}
                      </td>
                    );
                  })}
                </tr>,
              ];
              const br = (value.breaks || []).find((b) => b.after === p + 1);
              if (br) cells.push(<tr className="tt-break" key={p + "-break"}><td colSpan={cols + 1}>{br.label || "固定行"}{br.time ? <small>{br.time}</small> : null}</td></tr>);
              return cells;
            })}
          </tbody>
        </table>
      </div>
      <div className="card-pad">
        <div className="tt-grid-head"><span>已排课程清单（{courseRows.length}）</span></div>
        {courseRows.length === 0 ? <div className="tt-empty">还没有课程，用上面的「按行添加」或点格子填写。</div> : (
          <div className="tt-rowlist">
            {courseRows.map((r) => (
              <div className="tt-rowitem" key={r.day + "-" + r.period}>
                <span className="tt-rd">周{TT_DAYS[r.day]}</span>
                <span className="tt-rp">第{r.period + 1}节</span>
                <span className="tt-rn">{r.name}</span>
                {r.teacher ? <span className="tt-rt">（{r.teacher}）</span> : null}
                <span className="tt-rr">{r.room}</span>
                <span className="tt-rw">{r.weeks || "每周"}</span>
                <button className="button sm ghost danger" onClick={() => removeRow(r.day, r.period)} aria-label="删除"><Trash2 size={14} /></button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>

    {edit ? (
      <div className="modal-backdrop" onMouseDown={(e) => e.currentTarget === e.target && setEdit(null)}>
        <div className="modal">
          <button className="modal-close" onClick={() => setEdit(null)}><X size={18} /></button>
          <img className="modal-brand xw-header-logo" src={`${BASE_PATH}/xiaowuai-logo-horizontal.svg`} alt="小悟 AI"/>
          <h2>{`周${TT_DAYS[edit.day]} 第${edit.period + 1}节`}</h2>
          <p>填写课程信息，留空即删除该格。</p>
          <label>课程名称<input className="cs-input" type="text" maxLength={39} value={name} onChange={(e) => setName(e.target.value)} placeholder="如：高等数学" /></label>
          <label>老师<input className="cs-input" type="text" maxLength={19} value={teacher} onChange={(e) => setTeacher(e.target.value)} placeholder="选填，如 戴蔚华" /></label>
          <label>教室<input className="cs-input" type="text" maxLength={19} value={room} onChange={(e) => setRoom(e.target.value)} placeholder="如：A101" /></label>
          <label>上课周次<input className="cs-input" type="text" value={weeks} onChange={(e) => setWeeks(e.target.value)} placeholder="如 1-16 或 1,3,5 或留空=每周" /></label>
          <div className="modal-body" style={{ display: "flex", gap: 8, justifyContent: "flex-end", padding: 0 }}>
            {name ? <button className="button sm ghost danger" onClick={deleteCell}>删除</button> : null}
            <button className="button sm ghost" onClick={() => setEdit(null)}>取消</button>
            <button className="button sm" onClick={saveCell}>确定</button>
          </div>
        </div>
      </div>
    ) : null}
  </>;
}

function NotesEditor({ value, onChange, notify }: { value: Note[]; onChange: (n: Note[]) => void; notify: (m: string) => void }) {
  const [text, setText] = useState("");
  const [color, setColor] = useState("yellow");
  const [sender, setSender] = useState("家长");
  const [persistent, setPersistent] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const mk = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function add() {
    const t = text.trim();
    if (!t) { notify("便签内容不能为空"); return; }
    onChange([...value, { id: mk(), text: t, color, sender, sender_type: sender === "老师" ? "teacher" : "parent", persistent, date: today }]);
    setText("");
    notify("便签已添加");
  }
  function remove(id: string) { onChange(value.filter((n) => n.id !== id)); }
  function edit(id: string, patchNote: Partial<Note>) { onChange(value.map((n) => (n.id === id ? { ...n, ...patchNote } : n))); }
  return <>
    <div className="card-pad">
      <div className="note-compose">
        <textarea className="cs-input" value={text} maxLength={120} onChange={(e) => setText(e.target.value)} placeholder="输入便签内容…（最多 120 字）" />
        <div className="note-compose-foot">
          <div className="color-dots">
            {TT_COLORS.map((c) => <button key={c.key} type="button" className={color === c.key ? "active" : ""} style={{ background: c.bg, borderColor: c.bd }} onClick={() => setColor(c.key)} aria-label={c.label} />)}
          </div>
          <label className="mini">发送人<select className="cs-input" value={sender} onChange={(e) => setSender(e.target.value)}><option value="家长">家长</option><option value="老师">老师</option></select></label>
          <label className="mini">持续<select className="cs-input" value={persistent ? "1" : "0"} onChange={(e) => setPersistent(e.target.value === "1")}><option value="0">单次(当天)</option><option value="1">持续</option></select></label>
          <button className="button" onClick={add}><Plus size={16} />添加便签</button>
        </div>
      </div>
      <div className="note-list">
        {value.length === 0 ? <div className="tt-empty">还没有便签，先在上面添加一条。</div> : value.map((n) => {
          const col = TT_COLORS.find((c) => c.key === n.color) || TT_COLORS[0];
          return (
            <div className="note-card" key={n.id} style={{ background: col.bg, borderColor: col.bd }}>
              <textarea className="cs-input note-text" value={n.text} maxLength={120} onChange={(e) => edit(n.id, { text: e.target.value })} />
              <div className="note-card-foot">
                <div className="color-dots sm">
                  {TT_COLORS.map((c) => <button key={c.key} type="button" className={n.color === c.key ? "active" : ""} style={{ background: c.bg, borderColor: c.bd }} onClick={() => edit(n.id, { color: c.key })} aria-label={c.label} />)}
                </div>
                <label className="mini">来源<select className="cs-input" value={n.sender || "家长"} onChange={(e) => edit(n.id, { sender: e.target.value, sender_type: e.target.value === "老师" ? "teacher" : "parent" })}><option value="家长">家长</option><option value="老师">老师</option></select></label>
                <label className="mini">持续<input type="checkbox" checked={!!n.persistent} onChange={(e) => edit(n.id, { persistent: e.target.checked })} /></label>
                <button className="button sm ghost danger" onClick={() => remove(n.id)} aria-label="删除便签"><Trash2 size={14} /></button>
              </div>
            </div>
          );
        })}
      </div>
      <p className="tt-hint" style={{ marginTop: 8 }}>「持续」便签会一直显示直到手动删除；「单次」次日 0 点自动归档。老师便签在设备端以「师·」前缀区分。</p>
    </div>
  </>;
}

/** 前端压缩图片：最长边 maxEdge，输出 jpeg，降低上传体积与 OCR 耗时 */
function compressImage(file: File, maxEdge: number, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("图片解析失败"));
      img.onload = () => {
        const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("无法创建画布"));
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("压缩失败"))), "image/jpeg", quality);
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

function HomeworkEditor({ value, onChange, notify }: { value: HomeworkItem[]; onChange: (h: HomeworkItem[]) => void; notify: (m: string) => void }) {
  const [text, setText] = useState("");
  const [paste, setPaste] = useState("");
  const [importMode, setImportMode] = useState<"append" | "overwrite">("append");
  const [sender, setSender] = useState("家长");
  const [busyOcr, setBusyOcr] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const today = new Date().toISOString().slice(0, 10);
  const mk = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function add() {
    const t = text.trim();
    if (!t) { notify("作业内容不能为空"); return; }
    onChange([...value, { id: mk(), text: t, done: false, sender, sender_type: sender === "老师" ? "teacher" : "parent", date: today }]);
    setText("");
    notify("作业已添加");
  }
  function importBatch() {
    const lines = paste.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) { notify("请先粘贴作业文本"); return; }
    const st: "parent" | "teacher" = sender === "老师" ? "teacher" : "parent";
    const items = lines.map((t) => ({ id: mk(), text: t, done: false, sender, sender_type: st, date: today }));
    if (importMode === "overwrite") {
      const kept = value.filter((x) => x.date && x.date !== today); // 清掉当天，写入新作业
      onChange([...kept, ...items]);
      notify(`已覆盖为 ${items.length} 条新作业`);
    } else {
      onChange([...value, ...items]);
      notify(`已追加 ${items.length} 条作业`);
    }
    setPaste("");
  }
  async function onOcrFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = ""; // 允许重复选同一张
    if (!f) return;
    try {
      setBusyOcr(true);
      const blob = await compressImage(f, 1600, 0.85);
      const fd = new FormData();
      fd.append("file", blob, f.name || "homework.jpg");
      const res = await api<{ lines: string[] }>("/api/ocr/homework", { method: "POST", body: fd });
      const joined = (res.lines || []).join("\n").trim();
      if (!joined) {
        notify("未识别到作业，换一张更清晰的照片试试");
      } else {
        setPaste((prev) => (prev ? prev + "\n" : "") + joined);
        notify(`已识别 ${res.lines.length} 条，请核对后再导入`);
      }
    } catch (err) {
      notify((err as Error).message || "识别失败");
    } finally {
      setBusyOcr(false);
    }
  }
  return <>
    <div className="card-pad">
      <div className="hw-import">
        <label>批量粘贴导入<textarea className="cs-input" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"直接粘贴微信群/班级群作业，支持换行，每行一条：\n数学：P42 1-12题\n英语：背诵Unit8单词"} /></label>
        <div className="hw-import-foot">
          <label className="mini">方式<select className="cs-input" value={importMode} onChange={(e) => setImportMode(e.target.value as "append" | "overwrite")}><option value="append">追加（推荐）</option><option value="overwrite">覆盖当天</option></select></label>
          <label className="mini">发送人<select className="cs-input" value={sender} onChange={(e) => setSender(e.target.value)}><option value="家长">家长</option><option value="老师">老师</option></select></label>
          <button className="button" onClick={importBatch}><Plus size={16} />导入作业</button>
        </div>
        <div className="hw-import-foot" style={{ marginTop: 8 }}>
          <button className="button light" onClick={() => fileRef.current?.click()} disabled={busyOcr}>
            {busyOcr ? <LoaderCircle className="spin" size={16} /> : <ScanText size={16} />}
            {busyOcr ? "识别中…" : "上传图片识别"}
          </button>
          <span className="muted" style={{ fontSize: 12, alignSelf: "center" }}>
            拍照/截图黑板作业，自动识别成文字（需配置阿里云视觉模型 Key）
          </span>
        </div>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={onOcrFile} />
      </div>
      <div className="note-compose">
        <input className="cs-input" value={text} maxLength={60} onChange={(e) => setText(e.target.value)}
          placeholder="或单条输入，如：数学口算第 12 页（最多 60 字）"
          onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
        <div className="note-compose-foot"><span />
          <button className="button" onClick={add}><Plus size={16} />添加作业</button>
        </div>
      </div>
      <div className="hw-list">
        {value.length === 0 ? <div className="tt-empty">还没有作业，先粘贴或添加一条。</div> : value.map((it) => (
          <div className="hw-row" key={it.id}>
            <input type="checkbox" checked={it.done} onChange={(e) => onChange(value.map((x) => (x.id === it.id ? { ...x, done: e.target.checked } : x)))} aria-label="标记完成" />
            <input className="cs-input hw-text" value={it.text} maxLength={60}
              onChange={(e) => onChange(value.map((x) => (x.id === it.id ? { ...x, text: e.target.value } : x)))}
              style={it.done ? { textDecoration: "line-through", opacity: 0.55 } : undefined} />
            <select className="cs-input hw-sender" value={it.sender || "家长"} onChange={(e) => onChange(value.map((x) => (x.id === it.id ? { ...x, sender: e.target.value, sender_type: e.target.value === "老师" ? "teacher" : "parent" } : x)))}>
              <option value="家长">家长</option><option value="老师">老师</option>
            </select>
            <button className="button sm ghost danger" onClick={() => onChange(value.filter((x) => x.id !== it.id))} aria-label="删除作业"><Trash2 size={14} /></button>
          </div>
        ))}
      </div>
      {value.length > 0 ? <p className="tt-hint" style={{ marginTop: 8 }}>已完成 {value.filter((i) => i.done).length} / {value.length} 项 · 勾选后设备显示实心框并划线 · 次日 0 点自动归档</p> : null}
    </div>
  </>;
}

function ReadingEditor({ value, onChange, notify }: { value: ReadingItem[]; onChange: (r: ReadingItem[]) => void; notify: (m: string) => void }) {
  const [title, setTitle] = useState("");
  const [progress, setProgress] = useState("");
  function add() {
    const t = title.trim();
    if (!t) { notify("请填写书名或阅读内容"); return; }
    onChange([...value, { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: t, progress: progress.trim() }]);
    setTitle("");
    setProgress("");
    notify("阅读任务已添加");
  }
  return <>
    <div className="card-pad">
      <div className="note-compose">
        <div className="field-row">
          <input className="cs-input" value={title} maxLength={40} onChange={(e) => setTitle(e.target.value)} placeholder="书名 / 内容，如：夏洛的网" />
          <input className="cs-input" value={progress} maxLength={20} onChange={(e) => setProgress(e.target.value)} placeholder="进度（选填），如：P32-45" />
        </div>
        <div className="note-compose-foot"><span />
          <button className="button" onClick={add}><Plus size={16} />添加任务</button>
        </div>
      </div>
      <div className="hw-list">
        {value.length === 0 ? <div className="tt-empty">还没有阅读任务，先在上面添加一条。</div> : value.map((it) => (
          <div className="hw-row" key={it.id}>
            <input className="cs-input hw-text" value={it.title} maxLength={40}
              onChange={(e) => onChange(value.map((x) => (x.id === it.id ? { ...x, title: e.target.value } : x)))} />
            <input className="cs-input hw-progress" value={it.progress} maxLength={20} placeholder="进度"
              onChange={(e) => onChange(value.map((x) => (x.id === it.id ? { ...x, progress: e.target.value } : x)))} />
            <button className="button sm ghost danger" onClick={() => onChange(value.filter((x) => x.id !== it.id))} aria-label="删除任务"><Trash2 size={14} /></button>
          </div>
        ))}
      </div>
      <p className="tt-hint" style={{ marginTop: 8 }}>设备上书名会自动加《》显示，进度显示在行右侧。</p>
    </div>
  </>;
}

function HistoryArchive({ content, setContent, notify }: { content: ContentState; setContent: React.Dispatch<React.SetStateAction<ContentState>>; notify: (m: string) => void }) {
  const [q, setQ] = useState("");
  const today = new Date().toISOString().slice(0, 10);
  // 历史 = 非当天的作业 + 非当天且非持续的便签
  const hwHist = content.homework.filter((h) => h.date && h.date < today);
  const noteHist = content.notes.filter((n) => n.date && n.date < today && !n.persistent);
  const rows = [
    ...hwHist.map((h) => ({ type: "作业" as const, id: h.id, text: h.text, sender: h.sender || "家长", sender_type: h.sender_type, date: h.date! })),
    ...noteHist.map((n) => ({ type: "便签" as const, id: n.id, text: n.text, sender: n.sender || "家长", sender_type: n.sender_type, date: n.date! })),
  ].filter((r) => !q || r.text.includes(q) || r.date.includes(q));
  function copyToToday(id: string, type: "作业" | "便签") {
    const t = today;
    const mk = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (type === "作业") {
      const it = content.homework.find((h) => h.id === id);
      if (!it) return;
      setContent({ ...content, homework: [...content.homework, { ...it, id: mk(), date: t, done: false }] });
    } else {
      const it = content.notes.find((n) => n.id === id);
      if (!it) return;
      setContent({ ...content, notes: [...content.notes, { ...it, id: mk(), date: t }] });
    }
    notify("已复制为今日，记得保存并应用到设备");
  }
  function purge(id: string, type: "作业" | "便签") {
    if (type === "作业") setContent({ ...content, homework: content.homework.filter((h) => h.id !== id) });
    else setContent({ ...content, notes: content.notes.filter((n) => n.id !== id) });
  }
  return <>
    <div className="card-pad">
      <p className="tt-hint" style={{ marginBottom: 8 }}>系统每天 0 点自动把「当天」作业 / 单次便签归档于此；可回看、一键复制为今日或清理。</p>
      <input className="cs-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索历史内容或日期（如 10-16）" />
      <div className="hw-list" style={{ marginTop: 10 }}>
        {rows.length === 0 ? <div className="tt-empty">暂无历史归档（今天之前的作业 / 便签会自动出现在这里）。</div> : rows.map((r) => (
          <div className="hw-row" key={r.type + r.id}>
            <span className="hist-type">{r.type}</span>
            <span className="tx">{r.text}</span>
            <span className="mt">{r.date.slice(5)}{((r.sender_type) || (r.sender === "老师" ? "teacher" : "")) === "teacher" ? " · 师" : ""}</span>
            <button className="button sm" onClick={() => copyToToday(r.id, r.type)} title="复制为今日">复制</button>
            <button className="button sm ghost danger" onClick={() => purge(r.id, r.type)} aria-label="清理"><Trash2 size={14} /></button>
          </div>
        ))}
      </div>
    </div>
  </>;
}

function BillLedgerEditor({ value, onChange, notify }: { value: BillItem[]; onChange: (b: BillItem[]) => void; notify: (m: string) => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const [category, setCategory] = useState<BillCategory>("宽带费");
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [cycle, setCycle] = useState<BillCycle>("monthly");
  const [nextDue, setNextDue] = useState(today);
  const [remindDays, setRemindDays] = useState("3");

  function add() {
    const n = name.trim();
    const amt = parseFloat(amount);
    if (!n) { notify("请填写账单名称"); return; }
    if (!(amt >= 0)) { notify("请填写正确的金额"); return; }
    if (!nextDue) { notify("请选择下次缴费日期"); return; }
    const item: BillItem = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      category, name: n, amount: amt, cycle,
      nextDue, remindDays: Math.max(0, parseInt(remindDays) || 0),
      paid: false, history: [],
    };
    onChange([...value, item]);
    setName(""); setAmount(""); setRemindDays("3");
    notify(`已添加${category}：${n}`);
  }
  function pay(b: BillItem) {
    const history = [...(b.history || []), { date: today, amount: b.amount }];
    const next = advanceDate(b.nextDue, b.cycle);
    onChange(value.map((x) => (x.id === b.id ? { ...x, history, nextDue: next, paid: true } : x)));
    notify(`已核销 ${b.name}（¥${b.amount}），下次${b.cycle === "yearly" ? "年" : "月"}付日期已顺延至 ${next}`);
  }
  function unpay(b: BillItem) {
    onChange(value.map((x) => (x.id === b.id ? { ...x, paid: false } : x)));
    notify(`已撤销 ${b.name} 的已缴标记`);
  }
  const sorted = [...value].sort((a, b) => (a.nextDue < b.nextDue ? -1 : 1));
  const dueSoon = sorted.filter((b) => { const s = billStatus(b, today); return s.key === "soon" || s.key === "overdue"; }).length;
  return <>
    <div className="card-pad">
      <div className="note-compose">
        <div className="field-row">
          <select className="cs-input" value={category} onChange={(e) => setCategory(e.target.value as BillCategory)}>
            {BILL_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input className="cs-input" value={name} maxLength={20} onChange={(e) => setName(e.target.value)} placeholder="名称，如：电信宽带 500M / 通义大模型" />
        </div>
        <div className="field-row">
          <input className="cs-input" type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="金额（元）" />
          <select className="cs-input" value={cycle} onChange={(e) => setCycle(e.target.value as BillCycle)}>
            <option value="monthly">月付</option>
            <option value="yearly">年付</option>
          </select>
          <input className="cs-input" type="date" value={nextDue} onChange={(e) => setNextDue(e.target.value)} title="下次应缴日期" />
          <input className="cs-input" type="number" min="0" value={remindDays} onChange={(e) => setRemindDays(e.target.value)} placeholder="提前提醒天数" title="提前提醒天数" style={{ maxWidth: 110 }} />
        </div>
        <div className="note-compose-foot"><span className="tt-hint">支持 月付 / 年付；临近「提前提醒天数」会变黄，逾期标红。</span>
          <button className="button" onClick={add}><Plus size={16} />添加账单</button>
        </div>
      </div>
      {value.length > 0 && (
        <div className="bill-summary">
          <span>共 {value.length} 笔</span>
          <span>临近/逾期 {dueSoon} 笔</span>
          <span>月付 {value.filter((b) => b.cycle === "monthly").length} · 年付 {value.filter((b) => b.cycle === "yearly").length}</span>
        </div>
      )}
      <div className="hw-list">
        {sorted.length === 0 ? <div className="tt-empty">还没有账单，先在上面添加一条（电费、水费、燃气费、伙食费、宽带费、大模型费用等）。</div> : sorted.map((b) => {
          const st = billStatus(b, today);
          const totalPaid = (b.history || []).reduce((s, h) => s + h.amount, 0);
          return (
            <div className="bill-row" key={b.id}>
              <div className="bill-main">
                <span className="bill-cat">{b.category}</span>
                <b className="bill-name">{b.name}</b>
                <span className="bill-amt">¥{b.amount}</span>
                <span className="bill-cycle">{b.cycle === "yearly" ? "年付" : "月付"}</span>
              </div>
              <div className="bill-sub">
                <span>下次：{b.nextDue}</span>
                <span>提醒：提前 {b.remindDays} 天</span>
                <span className={`bill-status ${st.cls}`}>{st.label}</span>
              </div>
              <div className="bill-actions">
                {b.paid && today < b.nextDue
                  ? <button className="button sm ghost" onClick={() => unpay(b)} title="撤销已缴">撤销</button>
                  : <button className="button sm primary" onClick={() => pay(b)}><Check size={14} />一键核销</button>}
                <button className="button sm ghost danger" onClick={() => onChange(value.filter((x) => x.id !== b.id))} aria-label="删除账单"><Trash2 size={14} /></button>
              </div>
              {(b.history && b.history.length > 0) && (
                <details className="bill-history"><summary>缴费历史（{b.history.length} 笔 · 累计 ¥{totalPaid.toFixed(2)}）</summary>
                  <ul>{[...b.history].reverse().map((h, i) => <li key={i}><span>{h.date}</span><b>¥{h.amount}</b></li>)}</ul>
                </details>
              )}
            </div>
          );
        })}
      </div>
      <p className="tt-hint" style={{ marginTop: 8 }}>「一键核销」会记录本次缴费到历史，并按 月付/年付 自动顺延一个周期的下次应缴日期；数据随双屏配置一起下发到设备，便于在墨水屏家庭看板展示。</p>
    </div>
  </>;
}

function FamilyEventsEditor({ title, value, onChange, members = [] }: { title: string; value: FamilyEvent[]; onChange: (items: FamilyEvent[]) => void; members?: FamilyMember[] }) {
  const now = new Date();
  const todayKey = localDateKey(now);
  const [name, setName] = useState("");
  const [date, setDate] = useState(todayKey);
  const [time, setTime] = useState("09:00");
  const [member, setMember] = useState("全家");
  const [category, setCategory] = useState("家庭");
  const [repeat, setRepeat] = useState("不重复");
  const [reminder, setReminder] = useState("提前30分钟");
  const [note, setNote] = useState("");
  const [month, setMonth] = useState(() => new Date(now.getFullYear(), now.getMonth(), 1));
  const [selectedDate, setSelectedDate] = useState(todayKey);
  const memberOptions = Array.from(new Set(["全家", ...members.map(member => member.name).filter(Boolean)]));
  const monthDays = useMemo(() => {
    const first = new Date(month.getFullYear(), month.getMonth(), 1);
    const mondayOffset = (first.getDay() + 6) % 7;
    return Array.from({ length: 42 }, (_, i) => new Date(month.getFullYear(), month.getMonth(), 1 - mondayOffset + i));
  }, [month]);
  const selectedEvents = value.filter(event => event.date === selectedDate).sort((a,b) => (a.time || "99:99").localeCompare(b.time || "99:99"));
  const eventCounts = useMemo(() => value.reduce<Record<string, number>>((map, event) => { map[event.date] = (map[event.date] || 0) + 1; return map; }, {}), [value]);
  const upcomingCount = value.filter(event => event.date >= todayKey).length;
  function moveMonth(offset: number) { setMonth(current => new Date(current.getFullYear(), current.getMonth() + offset, 1)); }
  function addEvent() {
    if (!name.trim()) return;
    const event: FamilyEvent = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), title: name.trim(), date, time, member, category, repeat, reminder, note: note.trim() };
    onChange([...value, event]);
    setName(""); setNote(""); setSelectedDate(date);
  }
  return <div className="schedule-workspace">
    <div className="schedule-overview"><div><span className="kicker">FAMILY CALENDAR</span><h3>{title}</h3><p>统一安排家庭成员的日程、活动和提醒，变更会同步到双屏预览。</p></div><div className="schedule-stats"><span><b>{upcomingCount}</b><small>待进行</small></span><span><b>{new Set(value.map(x => x.date)).size}</b><small>安排日期</small></span><span><b>{members.length || 1}</b><small>家庭成员</small></span></div></div>
    <div className="schedule-workspace-grid">
      <section className="schedule-calendar-card">
        <div className="schedule-month-head"><div><span className="schedule-month-icon"><CalendarDays size={17}/></span><div><b>{month.getFullYear()}年{month.getMonth() + 1}月</b><small>家庭日历 · {value.length} 项安排</small></div></div><div className="schedule-month-actions"><button onClick={() => { setMonth(new Date(now.getFullYear(), now.getMonth(), 1)); setSelectedDate(todayKey); }}>今天</button><button aria-label="上个月" onClick={() => moveMonth(-1)}><ChevronDown size={15} className="month-prev"/></button><button aria-label="下个月" onClick={() => moveMonth(1)}><ChevronDown size={15} className="month-next"/></button></div></div>
        <div className="schedule-calendar-grid"><div className="schedule-weekdays">{["一","二","三","四","五","六","日"].map(day => <span key={day}>{day}</span>)}</div><div className="schedule-days">{monthDays.map(day => { const key = localDateKey(day); const inMonth = day.getMonth() === month.getMonth(); return <button key={key} className={`${inMonth ? "" : "outside"} ${key === selectedDate ? "selected" : ""} ${key === todayKey ? "today" : ""}`} onClick={() => { setSelectedDate(key); setDate(key); }}><span>{day.getDate()}</span>{eventCounts[key] ? <i className={eventCounts[key] > 1 ? "multi" : ""}/> : null}</button>; })}</div></div>
        <div className="schedule-agenda-head"><div><b>{selectedDate === todayKey ? "今天" : `${Number(selectedDate.slice(5,7))}月${Number(selectedDate.slice(8,10))}日`}</b><small>{selectedEvents.length} 项安排</small></div><button className="text-button" onClick={() => { setDate(selectedDate); document.getElementById("family-event-title")?.focus(); }}><Plus size={14}/>添加日程</button></div>
        <div className="schedule-agenda">{selectedEvents.length ? selectedEvents.map(event => <article className="schedule-agenda-event" key={event.id}><time>{event.time || "全天"}</time><i className={`event-marker ${familyEventTone(event.category)}`}/><div><b>{event.title}</b><small>{[event.member || "全家", event.category, event.note].filter(Boolean).join(" · ")}</small></div><button aria-label="删除日程" onClick={() => onChange(value.filter(item => item.id !== event.id))}><Trash2 size={14}/></button></article>) : <div className="schedule-empty"><CalendarDays size={20}/><span>这一天还没有日程</span><small>从右侧快速创建，家庭成员都能看到</small></div>}</div>
      </section>
      <section className="schedule-compose-card">
        <div className="schedule-compose-head"><span><Plus size={17}/></span><div><b>新建日程</b><small>把重要安排分享给家人</small></div></div>
        <label className="schedule-field">标题<input id="family-event-title" value={name} onChange={event => setName(event.target.value)} placeholder="例如：周末去科技馆" /></label>
        <div className="schedule-field"><span>成员</span><div className="schedule-member-pills">{memberOptions.map(option => <button type="button" key={option} className={member === option ? "active" : ""} onClick={() => setMember(option)}>{option}</button>)}</div></div>
        <div className="schedule-fields-two"><label className="schedule-field">日期<input type="date" value={date} onChange={event => { setDate(event.target.value); setSelectedDate(event.target.value); }} /></label><label className="schedule-field">时间<input type="time" value={time} onChange={event => setTime(event.target.value)} /></label></div>
        <div className="schedule-fields-two"><label className="schedule-field">类型<select value={category} onChange={event => setCategory(event.target.value)}>{["家庭","就医","课程","出行","纪念日","其他"].map(item => <option key={item}>{item}</option>)}</select></label><label className="schedule-field">重复<select value={repeat} onChange={event => setRepeat(event.target.value)}>{["不重复","每天","每周","每月","每年"].map(item => <option key={item}>{item}</option>)}</select></label></div>
        <label className="schedule-field">提醒<select value={reminder} onChange={event => setReminder(event.target.value)}>{["不提醒","准时提醒","提前5分钟","提前15分钟","提前30分钟","提前1小时","提前1天"].map(item => <option key={item}>{item}</option>)}</select></label>
        <label className="schedule-field">备注<textarea value={note} onChange={event => setNote(event.target.value)} placeholder="地点、物品或其他提醒" rows={2}/></label>
        <button className="button primary schedule-submit" onClick={addEvent} disabled={!name.trim()}><CalendarDays size={16}/>保存日程</button>
      </section>
    </div>
  </div>;
}
function FamilyListEditor({ title, value, onChange }: { title: string; value: FamilyListItem[]; onChange: (items: FamilyListItem[]) => void }) {
  const [text,setText]=useState(""); return <div className="card-pad"><h3>{title}</h3><div className="note-compose"><div className="field-row"><input className="cs-input" placeholder="采购项目" value={text} onChange={e=>setText(e.target.value)} /><button className="button" onClick={()=>{if(!text.trim())return;onChange([...value,{id:Date.now().toString(36),text:text.trim()}]);setText("")}}><Plus size={16}/>添加</button></div></div><div className="hw-list">{value.length===0?<div className="tt-empty">清单为空</div>:value.map(x=><div className="bill-row" key={x.id}><b>{x.text}</b><button className="button sm ghost danger" onClick={()=>onChange(value.filter(y=>y.id!==x.id))}><Trash2 size={14}/></button></div>)}</div></div>;
}

function ExpressEditor({ value, onChange, notify }: { value: ExpressItem[]; onChange: (e: ExpressItem[]) => void; notify: (m: string) => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const [company, setCompany] = useState("顺丰");
  const [trackingNo, setTrackingNo] = useState("");
  const [pickupCode, setPickupCode] = useState("");
  const [pickupPoint, setPickupPoint] = useState("");
  const [item, setItem] = useState("");
  const [busy, setBusy] = useState("");

  function add() {
    const no = trackingNo.trim();
    const code = pickupCode.trim();
    if (!no && !code) { notify("请填写取件码（运单号为可选）"); return; }
    if (no && value.some((x) => x.trackingNo === no)) { notify("该运单号已存在"); return; }
    const it: ExpressItem = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      company, trackingNo: no, pickupCode: code, pickupPoint: pickupPoint.trim(), item: item.trim(),
      status: "ordered", trail: [], updatedAt: today,
    };
    onChange([...value, it]);
    setTrackingNo(""); setPickupCode(""); setPickupPoint(""); setItem("");
    notify(code ? `已添加取件码 ${code}` : `已添加${company}快递`);
  }
  async function track(ex: ExpressItem) {
    setBusy(ex.id);
    try {
      const data = await api<{ configured?: boolean; ok?: boolean; state?: number; data?: ExpressTrail[]; message?: string }>(
        `/api/express/track?no=${encodeURIComponent(ex.trackingNo)}&company=${encodeURIComponent(ex.company)}`,
      );
      if (data.configured === false) {
        notify("未配置快递100密钥，已切换为手动维护状态（请在左侧「系统配置」中填写 KUAIDI100_KEY / KUAIDI100_CUSTOMER）");
        return;
      }
      const trail = Array.isArray(data.data) ? data.data : [];
      const map: Record<number, ExpressStatus> = { 0: "ordered", 1: "transit", 2: "transit", 3: "delivering", 4: "signed", 5: "exception" };
      const status = data.state != null && map[data.state] ? map[data.state] : ex.status;
      onChange(value.map((x) => x.id === ex.id ? { ...x, trail, status, updatedAt: today } : x));
      notify(trail.length ? `已更新 ${ex.trackingNo} 的 ${trail.length} 条轨迹` : "暂无轨迹返回");
    } catch (e) {
      notify((e as Error).message);
    } finally { setBusy(""); }
  }
  function setStatus(ex: ExpressItem, s: ExpressStatus) {
    onChange(value.map((x) => x.id === ex.id ? { ...x, status: s, updatedAt: today } : x));
  }
  const inTransit = value.filter((x) => x.status !== "signed" && x.status !== "exception").length;
  return <>
    <div className="card-pad">
      <div className="note-compose">
        <div className="field-row">
          <select className="cs-input" value={company} onChange={(e) => setCompany(e.target.value)}>
            {EXPRESS_COMPANIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input className="cs-input" value={pickupCode} maxLength={24} onChange={(e) => setPickupCode(e.target.value)} placeholder="取件码（主要填写）" />
          <input className="cs-input" value={pickupPoint} maxLength={30} onChange={(e) => setPickupPoint(e.target.value)} placeholder="驿站/柜号（选填）" />
          <input className="cs-input" value={item} maxLength={30} onChange={(e) => setItem(e.target.value)} placeholder="物品（选填）" />
          <input className="cs-input" value={trackingNo} maxLength={40} onChange={(e) => setTrackingNo(e.target.value)} placeholder="运单号（可选，用于物流查询）" />
        </div>
        <div className="note-compose-foot"><span className="tt-hint">家庭看板以取件码/取件点提醒为主；只有填写运单号时才可选用快递100查询。</span>
          <button className="button" onClick={add}><Plus size={16} />添加快递</button>
        </div>
      </div>
      {value.length > 0 && (
        <div className="bill-summary">
          <span>共 {value.length} 件</span>
          <span>在途 {inTransit} 件</span>
          <span>已签收 {value.filter((x) => x.status === "signed").length} 件</span>
        </div>
      )}
      <div className="hw-list">
        {value.length === 0 ? <div className="tt-empty">还没有包裹，添加取件码即可登记。</div> : value.map((ex) => (
          <div className="bill-row" key={ex.id}>
            <div className="bill-main">
              <span className="bill-cat">取件码</span>
              <b className="bill-name">{ex.pickupCode || ex.trackingNo}</b>
              {ex.pickupPoint ? <span>{ex.pickupPoint}</span> : null}
              {ex.item ? <span className="bill-amt">{ex.item}</span> : null}
              <span className={`bill-status ${ex.status === "signed" ? "paid" : ex.status === "exception" ? "overdue" : "soon"}`}>{expressStatusLabel(ex.status)}</span>
            </div>
            <div className="bill-sub">
              <span>更新：{ex.updatedAt}</span>
              <select className="cs-input" style={{ maxWidth: 120 }} value={ex.status} onChange={(e) => setStatus(ex, e.target.value as ExpressStatus)}>
                {EXPRESS_STATUS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
              {ex.trackingNo ? <button className="button sm" onClick={() => void track(ex)} disabled={busy === ex.id}>{busy === ex.id ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}可选查询物流</button> : null}
            </div>
            {ex.trail.length > 0 && (
              <ul className="express-trail">
                {ex.trail.slice(0, 8).map((t, i) => <li key={i}><span>{t.time}</span><b>{t.context}</b></li>)}
              </ul>
            )}
            <div className="bill-actions">
              <button className="button sm ghost danger" onClick={() => onChange(value.filter((x) => x.id !== ex.id))} aria-label="删除快递"><Trash2 size={14} /></button>
            </div>
          </div>
        ))}
      </div>
      <p className="tt-hint" style={{ marginTop: 8 }}>「查询物流」会调用后端对接的快递100实时接口；若未配置密钥则自动降级为手动维护状态，不影响使用。</p>
    </div>
  </>;
}

function CoursePreview({ ct, colors }: { ct: CourseTable; colors?: number }) {
  const today = (new Date().getDay() + 6) % 7;
  const isColor = (colors || 4) >= 3;
  const dayCourses = (ct.grid[today] || [])
    .map((c, i) => ({ c, i }))
    .filter((x) => x.c && x.c.name)
    .slice(0, 6)
    .map(({ c, i }) => ({ name: c!.name, teacher: c!.teacher || "", room: c!.room, period: i }));
  return (
    <div className={`eink-screen${isColor ? " color" : ""}`}>
      <div className="eink-title"><b>{ct.class_name || "课程表"}</b><span>周{TT_DAYS[today]}{isColor ? " · 彩色" : " · 黑白"}</span></div>
      {dayCourses.length === 0 ? <div className="eink-empty">今日无课</div> : (
        <div className="eink-courses">
          {dayCourses.map((d) => {
            const pd = ct.periods[d.period];
            const t = pd ? `${String(pd.start_hour).padStart(2, "0")}:${String(pd.start_minute).padStart(2, "0")}` : "";
            return <div key={d.period}><span className="ck">{d.name}{d.teacher ? `（${d.teacher}）` : ""}</span><span className="ct">{t}</span><b>{d.room}</b></div>;
          })}
        </div>
      )}
      <div className="eink-foot"><span>{ct.show_days === 7 ? "全周" : "工作日"}</span><span>{ct.school || "课程表"}</span></div>
    </div>
  );
}

function NotesPreview({ notes }: { notes: Note[] }) {
  return (
    <div className="eink-screen">
      <div className="eink-title"><b>便签</b><span>共 {notes.length} 条</span></div>
      {notes.length === 0 ? <div className="eink-empty">暂无便签</div> : (
        <div className="eink-rows">
          {notes.slice(0, 6).map((n) => {
            const col = TT_COLORS.find((c) => c.key === n.color) || TT_COLORS[0];
            const st = n.sender_type || (n.sender === "老师" ? "teacher" : (n.sender === "家长" ? "parent" : ""));
            const prefix = st === "teacher" ? "师·" : "";
            return <div key={n.id}><i className="eink-tick" style={{ background: col.bd }} /><span className="tx">{prefix}{n.text}</span></div>;
          })}
        </div>
      )}
    </div>
  );
}

function HomeworkPreview({ items }: { items: HomeworkItem[] }) {
  const done = items.filter((i) => i.done).length;
  return (
    <div className="eink-screen">
      <div className="eink-title"><b>今日作业</b><span>共 {items.length} 项</span></div>
      {items.length === 0 ? <div className="eink-empty">暂无作业</div> : (
        <div className="eink-rows">
          {items.slice(0, 6).map((it) => (
            <div key={it.id} className={it.done ? "done" : ""}>
              <i className={`eink-check${it.done ? " on" : ""}`} />
              <span className="tx">{((it.sender_type || (it.sender === "老师" ? "teacher" : "")) === "teacher" ? "师·" : "")}{it.text}</span>
            </div>
          ))}
        </div>
      )}
      {items.length > 0 ? <div className="eink-sub">已完成 {done} / {items.length}</div> : null}
    </div>
  );
}

function ReadingPreview({ items }: { items: ReadingItem[] }) {
  return (
    <div className="eink-screen">
      <div className="eink-title"><b>阅读任务</b><span>共 {items.length} 项</span></div>
      {items.length === 0 ? <div className="eink-empty">暂无阅读任务</div> : (
        <div className="eink-rows">
          {items.slice(0, 6).map((it) => (
            <div key={it.id}>
              <span className="tx">{it.title.startsWith("《") ? it.title : `《${it.title}》`}</span>
              {it.progress ? <span className="mt">{it.progress}</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// 后端上传接口返回的是后端侧相对路径（/uploads/<24hex>.png）。next.config 已把
// /uploads/* 反代到后端；但 <img> 是原生标签，basePath（子路径部署时）不会自动
// 加前缀，根路径部署（默认）时前缀为空，行为不变。
function mediaSrc(url?: string): string {
  if (!url) return "";
  return url.startsWith("http") || url.startsWith("data:") ? url : `${BASE_PATH}${url}`;
}

function AlbumEditor({ value, onChange, notify }: { value: AlbumState; onChange: (a: AlbumState) => void; notify: (m: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  async function uploadOne(file: File) {
    const fd = new FormData();
    fd.append("file", file);
    const tok = getToken();
    const res = await fetch(`${BASE_PATH}/api/uploads`, { method: "POST", headers: tok ? { Authorization: `Bearer ${tok}` } : {}, body: fd });
    if (!res.ok) throw new Error(`上传失败 ${res.status}`);
    const j = await res.json();
    return { id: j.id as string, url: j.url as string, caption: "" };
  }
  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setBusy(true);
    try {
      const added: AlbumPhoto[] = [];
      for (const f of files) added.push(await uploadOne(f));
      onChange({ ...value, photos: [...value.photos, ...added] });
      notify(`已添加 ${added.length} 张照片`);
    } catch (err) { notify((err as Error).message); }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = ""; }
  }
  function remove(id: string) { onChange({ ...value, photos: value.photos.filter((p) => p.id !== id) }); }
  function setCaption(id: string, caption: string) {
    onChange({ ...value, photos: value.photos.map((p) => (p.id === id ? { ...p, caption } : p)) });
  }
  return (
    <div className="member-card">
      <h3>相册</h3>
      <p className="muted">上传家庭照片，墨水屏在「无课 / 便签为空」等无内容时自动展示相册，周末无课程表也会切换为相册。照片按「日」轮换展示。</p>
      <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={onPick} />
      <div className="row" style={{ alignItems: "center" }}>
        <button className="button" onClick={() => fileRef.current?.click()} disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <ImageIcon size={16} />}上传照片</button>
        <span className="muted">共 {value.photos.length} 张</span>
      </div>
      {value.photos.length === 0 ? <div className="eink-empty">暂无照片，先上传几张吧</div> : (
        <div className="album-grid">
          {value.photos.map((p) => (
            <div key={p.id} className="album-item">
              <img src={mediaSrc(p.url)} alt={p.caption || "相册照片"} />
              <input className="cs-input" placeholder="说明文字（可选）" value={p.caption} onChange={(e) => setCaption(p.id, e.target.value)} />
              <button className="button soft danger" onClick={() => remove(p.id)}><Trash2 size={14} />删除</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AlbumPreview({ album }: { album: AlbumState }) {
  const photos = album.photos || [];
  const first = photos[0];
  return (
    <div className="eink-screen album-screen">
      <div className="eink-title"><b>相册</b><span>共 {photos.length} 张</span></div>
      {!first ? <div className="eink-empty">暂无照片</div> : (
        <div className="album-prev">
          <img src={mediaSrc(first.url)} alt={first.caption || "相册照片"} />
        </div>
      )}
    </div>
  );
}

function aModeLabel(mode?: string): string {
  return A_MODES.find((m) => m.key === (mode || "notes"))?.label || "便签";
}

function aModePreview(mode: string, content: ContentState): React.ReactNode {
  if (mode === "homework") return <HomeworkPreview items={content.homework} />;
  if (mode === "reading") return <ReadingPreview items={content.reading} />;
  if (mode === "album") return <AlbumPreview album={content.album} />;
  return <NotesPreview notes={content.notes} />;
}

// 双屏实时预览：A 屏=便签/作业/阅读，B 屏=课程表；两块屏各自按面板色数出图
function DualPreview({ content, screen, sceneKey, aMode, bMode, weatherPreview, weatherLoading, weatherError, deviceMac }: { content: ContentState; screen: ScreenSpec; sceneKey: SceneKey; aMode?: string; bMode?: string; weatherPreview?: DualWeatherPreview | null; weatherLoading?: boolean; weatherError?: string; deviceMac?: string }) {
  const dims = screen.size === "5.83" ? "648 × 480" : "400 × 300";
  const bColor = panelColorName(screen.bColors);
  const aColor = panelColorName(screen.aColors);
  const mode = aMode || defaultMode(sceneKey, "a");
  const bModeKey = bMode || defaultMode(sceneKey, "b");
  const aModeText = (SCENE_MODES[sceneKey]?.a as { key: string; label: string }[] | undefined)?.find((m) => m.key === mode)?.label || aModeLabel(mode);
  const bModeText = (SCENE_MODES[sceneKey]?.b as { key: string; label: string }[] | undefined)?.find((m) => m.key === bModeKey)?.label || "课程表";
  const family = sceneKey === "family";
  const fate = sceneKey === "fate";
  const fateMac = deviceMac ? `&mac=${encodeURIComponent(deviceMac)}` : "";
  return (
    <div className="card-pad dual-preview-card">
      <div className="tt-grid-head"><span>双屏实时预览</span><span className="tt-hint">{family ? `A 屏${aMode === "family-weather" ? "天气" : aMode === "family" ? "家庭共享看板" : "家庭提醒"} · B 屏${bMode === "calendar" ? "家庭日程" : bMode === "family" ? "家庭共享看板" : "相册"}` : `A 屏${aModeText}（${aColor}） · B 屏${bModeText}（${bColor}）`}，编辑即时刷新</span></div>
      <div className="dual-preview">
        <div className="preview-card a">
          <div className="preview-meta"><span>实时预览 · A 屏</span><small>{dims} · {aColor}</small></div>
          {fate
            ? <div className="kline-full"><img className="kline-full-img" alt="A 屏命理排盘" src={`${BASE_PATH}/api/preview?persona=DUAL_A&w=400&h=300&colors=${screen.aColors}&forceColors=${screen.aColors}&sceneKey=fate&aMode=${encodeURIComponent(mode)}&bMode=${encodeURIComponent(bModeKey)}${fateMac}&v=fate-a-${encodeURIComponent(mode)}`} /></div>
            : family ? aMode === "family-weather"
            ? <WeatherBoard data={weatherPreview} loading={!!weatherLoading} error={weatherError || ""} city={content.weatherCity || "设备城市"} />
            : <FamilyTodayScreen content={content} mode={aMode} />
            : sceneKey === "finance" && mode !== "notes"
              ? <FinanceModePreview kind="a" mode={mode} />
              : aModePreview(mode, content)}
        </div>
        <div className="dp-mid"><span>双屏协同</span></div>
        <div className="preview-card b">
          <div className="preview-meta"><span>实时预览 · B 屏</span><small>{dims} · {bColor}</small></div>
          {fate
            ? <div className="kline-full"><img className="kline-full-img" alt="B 屏命理流运" src={`${BASE_PATH}/api/preview?persona=DUAL_B&w=400&h=300&colors=${screen.bColors}&forceColors=${screen.bColors}&sceneKey=fate&aMode=${encodeURIComponent(mode)}&bMode=${encodeURIComponent(bModeKey)}${fateMac}&v=fate-b-${encodeURIComponent(bModeKey)}`} /></div>
            : family ? bMode === "calendar" ? <FamilyWeekScreen content={content} /> : bMode === "album" ? <AlbumPreview album={content.album} /> : <FamilyTodayScreen content={content} mode="family" /> : sceneKey === "finance" ? <FinanceModePreview kind="b" mode={bMode || "finance-trend"} /> : (() => {
            const todayIdx = (new Date().getDay() + 6) % 7;
            const hasCourse = (content.courseTable.periods || []).some((_, p) => !!content.courseTable.grid?.[todayIdx]?.[p]?.name);
            return !hasCourse && (content.album?.photos?.length || 0) > 0
              ? <AlbumPreview album={content.album} />
              : <CoursePreview ct={content.courseTable} colors={screen.bColors} />;
          })()}
        </div>
      </div>
      <div className="dp-hardware">
        <span><i className="dot-a" />A 屏 · FPC1 · {aColor}（{dims}）</span>
        <span><i className="dot-b" />B 屏 · FPC2 · {bColor}（{dims}）</span>
      </div>
    </div>
  );
}

function localDateKey(date: Date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
function familyEventTone(category?: string) { if (/就医|医疗/.test(category || "")) return "coral"; if (/课程|学习/.test(category || "")) return "teal"; if (/出行/.test(category || "")) return "gold"; return "green"; }
function FamilyTodayScreen({ content, mode = "family" }: { content: ContentState; mode?: string }) {
  const today = localDateKey(new Date());
  const events = content.familySchedule.filter(x => x.date === today).sort((a,b) => (a.time || "99:99").localeCompare(b.time || "99:99"));
  const visibleEvents = events.length ? events.slice(0, 4) : content.familySchedule.filter(x => x.date >= today).sort((a,b) => `${a.date}${a.time || ""}`.localeCompare(`${b.date}${b.time || ""}`)).slice(0, 4);
  const todos = content.homework.filter(x => !x.done).slice(0, 3);
  // Older/local content may omit optional fields despite the current Note type.
  const note = (Array.isArray(content.notes) ? content.notes : []).slice().sort((a,b) => String(b?.date || "").localeCompare(String(a?.date || "")))[0];
  const eventsToShow = mode === "family-todos" ? [] : visibleEvents;
  return <div className="eink-screen family-day-screen">
    <header className="family-screen-head"><div><b>{new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric" })}</b><span>{new Date().toLocaleDateString("zh-CN", { weekday: "long" })}</span></div><small>家庭今日总览</small></header>
    <div className="family-day-grid">
      <section className="family-timeline"><div className="family-section-title"><b>{mode === "family-todos" ? "待办与便签" : events.length ? `今天，全家 ${events.length} 项安排` : "近期家庭安排"}</b><span>{mode === "family-todos" ? `${todos.length} 项待办` : events.length ? "今日" : "接下来"}</span></div>
        {eventsToShow.length ? eventsToShow.map((event) => <article className="family-event-row" key={event.id}><time>{event.date === today ? (event.time || "全天") : `${event.date.slice(5)} ${event.time || ""}`}</time><i className={`event-marker ${familyEventTone(event.category)}`}/><div><b>{event.title}</b><small>{[event.member || "全家", event.note].filter(Boolean).join(" · ")}</small></div>{event.category && <em>{event.category}</em>}</article>) : mode === "family-todos" && todos.length ? todos.map(todo => <article className="family-event-row" key={todo.id}><time>待办</time><i className="event-marker teal"/><div><b>{todo.text}</b><small>家庭任务</small></div></article>) : <div className="family-preview-empty">今天还没有安排</div>}
      </section>
      <aside className="family-side-widgets"><section className="family-mini-widget"><div className="family-section-title"><b>今日待办</b><span>{todos.length} 项</span></div>{todos.length ? todos.map(todo => <div className="family-check-row" key={todo.id}><i/>{todo.text}</div>) : <div className="family-widget-empty">暂无待办</div>}</section><section className="family-mini-widget family-note-widget"><div className="family-section-title"><b>最新留言</b><span>{note ? note.sender : "家庭"}</span></div><p>{note?.text || "家人留言会显示在这里"}</p></section></aside>
    </div>
    <footer className="family-screen-footer"><span>家庭日程</span><span>{content.familyMembers.length || 1} 位成员 · 已同步</span></footer>
  </div>;
}
function FamilyWeekScreen({ content }: { content: ContentState }) {
  const today = new Date();
  const monday = new Date(today); const offset = (today.getDay() + 6) % 7; monday.setDate(today.getDate() - offset);
  const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(monday); d.setDate(monday.getDate() + i); return d; });
  const events = content.familySchedule.filter(event => event.date >= localDateKey(monday) && event.date <= localDateKey(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6))).sort((a,b) => `${a.date}${a.time || ""}`.localeCompare(`${b.date}${b.time || ""}`));
  const weekEnd = days[6];
  return <div className="eink-screen family-week-screen">
    <header className="family-week-head"><div><b>本周安排</b><span>{days[0].toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })} — {weekEnd.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}</span></div><small>家庭周历</small></header>
    <div className="family-week-grid"><div className="family-week-days">{days.map(day => <div className={localDateKey(day) === localDateKey(today) ? "today" : ""} key={localDateKey(day)}><span>{["一","二","三","四","五","六","日"][((day.getDay()+6)%7)]}</span><b>{day.getDate()}</b></div>)}</div><div className="family-week-columns">{days.map(day => { const dateKey = localDateKey(day); const dayEvents = events.filter(event => event.date === dateKey).slice(0, 3); return <div className={`family-week-column ${dateKey === localDateKey(today) ? "today" : ""}`} key={dateKey}>{dayEvents.length ? dayEvents.map(event => <div className={`family-week-event ${familyEventTone(event.category)}`} key={event.id}><b>{event.title}</b><small>{event.time || "全天"}{event.member ? ` · ${event.member}` : ""}</small></div>) : <span className="family-week-empty"/>}</div>; })}</div></div>
    <footer className="family-screen-footer"><span>本周 {events.filter(x => x.date >= localDateKey(days[0]) && x.date <= localDateKey(weekEnd)).length} 项安排</span><span>{content.familyMembers.length || 1} 位家庭成员</span></footer>
  </div>;
}

function Modal({title,subtitle,onClose,children}:{title:string;subtitle:string;onClose:()=>void;children:React.ReactNode}){return <div className="modal-backdrop" onMouseDown={e=>e.currentTarget===e.target&&onClose()}><div className="modal"><button className="modal-close" onClick={onClose}><X size={18}/></button><img className="modal-brand xw-header-logo" src={`${BASE_PATH}/xiaowuai-logo-horizontal.svg`} alt="小悟 AI"/><h2>{title}</h2><p>{subtitle}</p><div className="modal-body">{children}</div></div></div>}

// 传统文化 · 命理档案：只填出生信息，排盘由后端现算（lunar-python + iztro-py）。
// 右侧两张图直接打后端 /api/fate/preview，和设备拉到的图是同一套渲染。
function FateProfileEditor({ value, year, onChange, onYear, deviceMac, screen, aMode, bMode, basic }: {
  value: FateProfile; year?: number;
  onChange: (v: FateProfile) => void; onYear: (y?: number) => void;
  deviceMac: string; screen: ScreenSpec; aMode?: string; bMode?: string; basic?: ArchiveBasic;
}) {
  const nextYear = new Date().getFullYear() + 1;
  const focusYear = year || nextYear;
  const set = (patch: Partial<FateProfile>) => onChange({ ...value, ...patch });
  const q = new URLSearchParams({
    name: value.name || "",
    gender: value.gender || "male",
    birth: value.birth || "",
    birth_time: value.birth_time || "12:00",
    year: String(focusYear),
  });
  // 预览图与「双屏配置」所选体系一致：A 流年运势（摘要+曲线）→ B 四柱八字命盘；
  // A 紫微→B 紫微流运；A 四柱（旧版式）→B 八字流运
  const aKey = fateAKey(aMode || "fate-sign");
  const bFinal = fateBCompatible(aKey, bMode || "") ? (bMode || "") : fateBModeForA(aKey);
  const dims = screen.size === "5.83" ? "648 × 480" : "400 × 300";
  const aScreen = aKey === "fate-ziwei" ? "ZIWEI" : aKey === "fate-sign" ? "SIGN" : "A";
  const aSrc = `${BASE_PATH}/api/fate/preview?screen=${aScreen}&colors=${screen.aColors}&w=400&h=300&${q.toString()}`;
  const bSrc = `${BASE_PATH}/api/fate/preview?screen=B&mode=${encodeURIComponent(bFinal)}&colors=${screen.bColors}&w=400&h=300&${q.toString()}`;
  const aTitle = aKey === "fate-ziwei" ? "紫微斗数十二宫" : aKey === "fate-sign" ? "流年运势" : "四柱八字";
  const aDesc = aKey === "fate-ziwei" ? `${dims} · 十二宫 / 主星亮度 / 命宫高亮`
    : aKey === "fate-sign" ? `${dims} · 星座属相 / 四柱摘要 / ${focusYear} 五维运势曲线`
    : `${dims} · 四柱 / 十神 / 大运 / ${focusYear} 流年`;
  const bTitle = bFinal === "fate-ziwei-yun" ? "紫微流运" : bFinal === "ziwei" ? "紫微斗数十二宫"
    : bFinal === "fate-sign" ? "星座摘要" : bFinal === "fate-bazi" ? "四柱八字命盘" : "八字流运";
  const bDesc = bFinal === "fate-ziwei-yun" ? `${dims} · 大限 / 流年 / 流年四化`
    : bFinal === "ziwei" ? `${dims} · 十二宫 / 主星亮度 / 命宫高亮`
    : bFinal === "fate-sign" ? `${dims} · 星座 / 四柱摘要`
    : bFinal === "fate-bazi" ? `${dims} · 四柱 / 十神 / 大运 / ${focusYear} 流年解读`
    : `${dims} · 大运 / ${focusYear} 流年 / 流月`;
  return <>
    <div className="card-pad">
      <div className="tt-hint">
        填的是一份「命理档案」：阳历生日 + 出生钟点（不确定就选时辰中点，别乱猜）。
        排盘口径固定为立春换年、起运按分钟折算；A 屏放星座摘要 + 目标流年运势曲线
        （事业 / 爱情 / 健康 / 家庭 / 学业五维评分与综合分，按十神生克规则推算），
        B 屏放四柱八字命盘（四柱 / 十神 / 大运 / 流年解读）；选紫微时 A 十二宫 → B 紫微流运。
        评分与传统命理内容仅供文化体验，细节追问可交给语音。
      </div>
      <div className="note-compose" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
        <label className="mini">称呼<input className="cs-input" value={value.name || ""} maxLength={12} placeholder="如：小悟" onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="mini">性别<select className="cs-input" value={value.gender || "male"} onChange={(e) => set({ gender: e.target.value as "male" | "female" })}><option value="male">男</option><option value="female">女</option></select></label>
        <label className="mini">阳历生日<input className="cs-input" type="date" value={value.birth || ""} onChange={(e) => set({ birth: e.target.value })} /></label>
        <label className="mini">出生钟点<input className="cs-input" type="time" value={value.birth_time || "12:00"} onChange={(e) => set({ birth_time: e.target.value })} /></label>
        <label className="mini">看哪一年<input className="cs-input" type="number" min={1900} max={2100} value={focusYear} onChange={(e) => onYear(Number(e.target.value) || nextYear)} /></label>
      </div>
      <p className="tt-hint" style={{ marginTop: 10 }}>出生信息默认取自「个人信息 → 基本档案」{basic?.birth ? `（当前基本档案：${basic.name || "本人"} · ${basic.birth}${basic.birth_time ? ` ${basic.birth_time}` : ""}）` : "；基本档案还没填阳历生日，建议先去补上，或直接在这里填写"}。这里的改动只作用于当前设备的命理内容。</p>
      {!value.birth ? <div className="tt-empty">填上生日，右边两张图就会排出这个人的命盘与流运。</div> : null}
    </div>
    <div className="ss-live-grid" style={{ padding: "0 16px 16px" }}>
      <div className="ss-live-item">
        <img src={aSrc} alt={`A 屏${aTitle}预览`} />
        <div><b>A 屏 · {aTitle}</b><span>{aDesc}{deviceMac ? ` · ${deviceMac}` : ""}</span><a href={aSrc} target="_blank" rel="noreferrer">新窗口打开</a></div>
      </div>
      <div className="ss-live-item">
        <img src={bSrc} alt={`B 屏${bTitle}预览`} />
        <div><b>B 屏 · {bTitle}</b><span>{bDesc}{deviceMac ? ` · ${deviceMac}` : ""}</span><a href={bSrc} target="_blank" rel="noreferrer">新窗口打开</a></div>
      </div>
    </div>
  </>;
}
