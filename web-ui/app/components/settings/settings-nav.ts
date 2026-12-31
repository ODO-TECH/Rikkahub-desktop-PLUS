// 设置页导航的**唯一数据源**。纯数据 + 纯函数,不 import 任何组件/React 运行时,
// 以便未来被「设置页搜索索引」「深链解析」「快捷键」等模块安全引用,而不把它们拖进
// 组件的依赖图。
//
// 铁律:一级/二级的清单与分组只在这里改。布局、渲染派发一律从这张表推导,
// 不许在路由或组件里再写一份影子列表(两处列表 = 必然漂移)。
import {
  Blocks,
  Bot,
  Boxes,
  Brain,
  ChartNoAxesColumn,
  Database,
  FlaskConical,
  Globe,
  Heart,
  ImagePlus,
  Info,
  ListChecks,
  Mic,
  Plug,
  Server,
  SlidersHorizontal,
  User,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

export interface SettingsSubItem {
  /** 二级 id:英文短横线小写。进 URL 参数(?sub=)/ 未来搜索索引,不宜再改。 */
  readonly id: string;
  readonly labelKey: string;
}

/** 侧栏分组标题。顺序即显示顺序,group id 与 SETTINGS_NAV 项的 group 字段对应。 */
export const SETTINGS_NAV_GROUPS = [
  { id: "general", labelKey: "settings:nav.group.general" },
  { id: "services", labelKey: "settings:nav.group.services" },
  { id: "extensions", labelKey: "settings:nav.group.extensions" },
  { id: "data", labelKey: "settings:nav.group.data" },
  { id: "experiments", labelKey: "settings:nav.group.experiments" },
  { id: "about", labelKey: "settings:nav.group.about" },
] as const;

export type SettingsNavGroupId = (typeof SETTINGS_NAV_GROUPS)[number]["id"];

export interface SettingsNavItem {
  /** 一级 id:英文短横线小写。进 URL 参数(?section=)、搜索索引;停留位置只记内存,不持久化。 */
  readonly id: string;
  readonly labelKey: string;
  readonly icon: LucideIcon;
  /** 所属分组(见 SETTINGS_NAV_GROUPS);同组连续排列,侧栏在组首渲染分组标题。 */
  readonly group: SettingsNavGroupId;
  /** 无二级则**省略**(不要给空数组):二级标签栏只在有 children 时渲染,语义单一。 */
  readonly children?: readonly SettingsSubItem[];
}

export const SETTINGS_NAV = [
  // ─── 通用设置 ───
  {
    id: "preferences",
    labelKey: "settings:nav.preferences",
    icon: SlidersHorizontal,
    group: "general",
    children: [
      { id: "theme", labelKey: "settings:subnav.preferences.theme" },
      { id: "general", labelKey: "settings:subnav.preferences.general" },
      { id: "interface", labelKey: "settings:subnav.preferences.interface" },
      { id: "network", labelKey: "settings:subnav.preferences.network" },
    ],
  },
  { id: "profile", labelKey: "settings:nav.profile", icon: User, group: "general" },
  { id: "assistants", labelKey: "settings:nav.assistants", icon: Bot, group: "general" },
  { id: "memory", labelKey: "settings:nav.memory", icon: Brain, group: "general" },
  { id: "agent", labelKey: "settings:nav.agent", icon: Bot, group: "general" },

  // ─── 模型与服务 ───
  {
    id: "models",
    labelKey: "settings:nav.models",
    icon: Boxes,
    group: "services",
    children: [
      { id: "model", labelKey: "settings:subnav.models.model" },
      { id: "prompt", labelKey: "settings:subnav.models.prompt" },
    ],
  },
  { id: "providers", labelKey: "settings:nav.providers", icon: Server, group: "services" },
  { id: "network", labelKey: "settings:nav.network_search", icon: Globe, group: "services" },
  {
    id: "speech",
    labelKey: "settings:nav.speech",
    icon: Mic,
    group: "services",
    children: [
      { id: "tts", labelKey: "settings:subnav.speech.tts" },
      { id: "asr", labelKey: "settings:subnav.speech.asr" },
    ],
  },
  {
    id: "media",
    labelKey: "settings:nav.media",
    icon: ImagePlus,
    group: "services",
    children: [
      { id: "providers", labelKey: "settings:subnav.media.providers" },
      { id: "storage", labelKey: "settings:subnav.media.storage" },
    ],
  },
  { id: "im", labelKey: "settings:nav.im", icon: Plug, group: "services" },

  // ─── 扩展管理 ───
  {
    id: "extensions",
    labelKey: "settings:nav.extensions",
    icon: Blocks,
    group: "extensions",
    children: [
      { id: "quick", labelKey: "settings:subnav.extensions.quick" },
      { id: "injection", labelKey: "settings:subnav.extensions.injection" },
      { id: "skills", labelKey: "settings:subnav.extensions.skills" },
      { id: "mcp", labelKey: "settings:subnav.extensions.mcp" },
      { id: "ssh", labelKey: "settings:subnav.extensions.ssh" },
      { id: "sandbox", labelKey: "settings:subnav.extensions.sandbox" },
    ],
  },

  // ─── 数据设置 ───
  { id: "data", labelKey: "settings:nav.data", icon: Database, group: "data" },
  { id: "webserver", labelKey: "settings:nav.webserver", icon: Server, group: "data" },

  // ─── 实验功能 ───
  {
    id: "experiments",
    labelKey: "settings:nav.experiments",
    icon: FlaskConical,
    group: "experiments",
    children: [
      { id: "memory", labelKey: "settings:subnav.experiments.memory" },
      { id: "mood", labelKey: "settings:subnav.experiments.mood" },
    ],
  },

  // ─── 关于 ───
  { id: "usage", labelKey: "settings:nav.usage", icon: ChartNoAxesColumn, group: "about" },
  { id: "logs", labelKey: "settings:nav.logs", icon: ListChecks, group: "about" },
  { id: "about", labelKey: "settings:nav.about", icon: Info, group: "about" },
  { id: "donate", labelKey: "settings:nav.donate", icon: Heart, group: "about" },
] as const satisfies readonly SettingsNavItem[];

type NavEntry = (typeof SETTINGS_NAV)[number];

/**
 * 一级 id 联合类型,从表推导——用户改表则类型自动跟随,不会出现"加了项没加类型"的漏网。
 * `as const` 不可省:单靠 `satisfies` 时数组元素的 id 仍被拓宽成 string,本类型会退化为
 * string,注册表的缺键检查随之静默失效。
 */
export type SettingsTabId = NavEntry["id"];

/**
 * 页键:有二级的一级展开成 `一级/二级`,无二级的就是一级 id 本身。注册表以它为键,
 * 表里多一页而注册表没挂组件,typecheck 当场报缺键。
 */
export type SettingsPageKey = NavEntry extends infer E
  ? E extends {
      readonly id: infer P extends string;
      readonly children: readonly { readonly id: infer S extends string }[];
    }
    ? `${P}/${S}`
    : E extends { readonly id: infer P extends string }
      ? P
      : never
  : never;

/** 一级与其当前二级(无二级的一级恒为 null)。 */
export interface SettingsLocation {
  section: SettingsTabId;
  sub: string | null;
}

/** 运行时守卫:把来路不明的字符串(URL 参数等)安全收窄成 SettingsTabId。 */
export function isSettingsTabId(value: string): value is SettingsTabId {
  return SETTINGS_NAV.some((item) => item.id === value);
}

export function settingsNavItem(section: SettingsTabId): NavEntry {
  // 类型已保证 section 在表内,find 必中。
  return SETTINGS_NAV.find((item) => item.id === section)!;
}

export function settingsSubItems(section: SettingsTabId): readonly SettingsSubItem[] {
  const item = settingsNavItem(section);
  return "children" in item ? item.children : [];
}

/** 分组标题的 i18n key;未知 group 回落到原字符串(防御,表里由 satisfies 锁住)。 */
export function settingsNavGroupLabelKey(group: string): string {
  return SETTINGS_NAV_GROUPS.find((item) => item.id === group)?.labelKey ?? group;
}

/** 候选二级属于该一级则用之,否则落到第一个二级;无二级恒为 null。 */
export function resolveSettingsSub(
  section: SettingsTabId,
  candidate: string | null | undefined,
): string | null {
  const subs = settingsSubItems(section);
  if (subs.length === 0) return null;
  return subs.some((sub) => sub.id === candidate) ? candidate! : subs[0].id;
}

export function settingsPageKey(section: SettingsTabId, sub: string | null): SettingsPageKey {
  const resolved = resolveSettingsSub(section, sub);
  return (resolved ? `${section}/${resolved}` : section) as SettingsPageKey;
}

/**
 * 2026-12-29 设置菜单层级重构后的旧位置 → 新位置。
 * 旧版一级 id → 新位置(旧一级已不在表里时的兜底)。
 */
const LEGACY_SECTIONS: Record<string, SettingsLocation> = {
  general: { section: "profile", sub: null },
  personalization: { section: "preferences", sub: "interface" },
  connectivity: { section: "preferences", sub: "network" },
  stats: { section: "usage", sub: null },
  providers: { section: "providers", sub: null },
  search: { section: "network", sub: null },
  proxy: { section: "preferences", sub: "network" },
  logs: { section: "logs", sub: null },
};

/** 旧 `mcp` 分区靠 tab 参数选编辑器;拆页后 tab 决定落到哪个二级(模式注入/世界书同在提示词注入页)。 */
const LEGACY_MCP_TABS: Record<string, string> = {
  mcp: "mcp",
  skills: "skills",
  quick: "quick",
  mode: "injection",
  lorebook: "injection",
};

/**
 * 旧 `一级/二级`(或旧一级) → 新位置。2026-12-29 设置菜单层级重构:
 *  - 「通用 › 应用」拆成 偏好设置 › 常规(长文本/托盘/快捷键) 与 偏好设置 › 界面(显示/字体);
 *  - 「个性化 › 外观/快捷键」并入偏好设置;「网络」(代理)并入偏好设置 › 网络;
 *  - 「模型 › 供应商」升为一级「提供商」;「模型 › 场景模型/场景模型设置」改为
 *    「默认模型和提示词 › 模型/提示词」;
 *  - 「网络」(Web 服务)与「外部接入」拆成一级「Web 服务器」「外部接入」;
 *  - 「统计日志」拆成一级「统计」「请求日志」。
 */
const LEGACY_PAGES: Record<string, SettingsLocation> = {
  "general/profile": { section: "profile", sub: null },
  "general/app": { section: "preferences", sub: "interface" },
  "personalization/appearance": { section: "preferences", sub: "interface" },
  "personalization/shortcuts": { section: "preferences", sub: "general" },
  "connectivity/proxy": { section: "preferences", sub: "network" },
  "connectivity/server": { section: "webserver", sub: null },
  "connectivity/im": { section: "im", sub: null },
  "models/providers": { section: "providers", sub: null },
  "models/scenes": { section: "models", sub: "model" },
  "models/scene-settings": { section: "models", sub: "prompt" },
  "network/port": { section: "webserver", sub: null },
  "network/proxy": { section: "preferences", sub: "network" },
  "data/server": { section: "webserver", sub: null },
  "data/backup": { section: "data", sub: null },
  "experiments/agent-loop": { section: "agent", sub: null },
  "experiments/agent-bot": { section: "agent", sub: null },
  "extensions/workspace": { section: "agent", sub: null },
  "stats/usage": { section: "usage", sub: null },
  "stats/logs": { section: "logs", sub: null },
};

/**
 * 解析 `?section=&sub=`。section 缺失或不认识 → null(调用方回落到记忆位置)。
 * 返回的 sub 是"用户指定的二级":不属于该一级时为 null,由调用方按记忆/默认补全。
 */
export function resolveSettingsLocation(search: string): SettingsLocation | null {
  const params = new URLSearchParams(search);
  const section = params.get("section");
  if (!section) return null;
  const sub = params.get("sub");
  // 旧 `一级/二级` 优先于新表判断:新旧同名一级(models/network)的旧二级仍要搬到新位置。
  const moved = sub ? LEGACY_PAGES[`${section}/${sub}`] : undefined;
  if (moved) return moved;
  if (isSettingsTabId(section)) {
    const valid = settingsSubItems(section).some((item) => item.id === sub);
    return { section, sub: valid ? sub : null };
  }
  if (section === "mcp") {
    return { section: "extensions", sub: LEGACY_MCP_TABS[params.get("tab") ?? ""] ?? null };
  }
  return LEGACY_SECTIONS[section] ?? null;
}
