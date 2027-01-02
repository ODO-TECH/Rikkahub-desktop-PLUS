// components/sidebar-brand.tsx — 侧边栏品牌行(纯静态展示)。
// 主界面/设置页/图像生成页三处同源:Logo + "RikkaHub" 字样。
// 品牌行是静态图标/标题,不绑定拖拽、双击最大化、点击等任何交互(点击误触发
// startDragging 曾导致 WebView2 停止渲染);窗口拖拽由顶带其余空白区承担。

import { cn } from "~/lib/utils";
import { isTauriEnvironment } from "~/lib/system-info";

export function SidebarBrandRow({ className }: { className?: string }) {
  // Web 浏览器不显示左上角 Logo + RikkaHub 品牌行（避免浪费纵向空间）；
  // 桌面 Tauri App 内保留品牌行,仅静态展示。
  if (!isTauriEnvironment()) return null;
  // data-titlebar-chrome:顶带 chrome 标记。data-titlebar-brand:品牌行专属标记——
  // 设置模态打开时品牌行不隐去,留在原地被模态毛玻璃遮罩盖住(模糊可见,用户要求),
  // 关模态无需重现;窗控条 [-口×] 则由 app.css 的隐藏规则交给替身清晰副本。
  // 同时 window-controls 的拖拽闸门按 data-titlebar-brand 跳过本行,保证点击/
  // 双击/拖动 Logo 都不会触发窗口拖拽或最大化。
  return (
    <div
      data-titlebar-chrome=""
      data-titlebar-brand=""
      className={cn("flex h-7 select-none items-center", className)}
    >
      <div className="flex min-w-0 items-center gap-2">
        <img
          src="/app-icon.png"
          alt=""
          aria-hidden
          draggable={false}
          className="size-5 shrink-0"
        />
        <span className="truncate text-sm font-semibold text-[var(--ds-text-primary)]">RikkaHub</span>
      </div>
    </div>
  );
}
