// sidebar-brand-static.test.ts — 品牌行必须是纯静态图标(不绑定任何交互)。
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const ROOT = join(import.meta.dir, "..");
const SIDEBAR_BRAND = readFileSync(join(ROOT, "components", "sidebar-brand.tsx"), "utf8");
const WINDOW_CONTROLS = readFileSync(join(ROOT, "components", "window-controls.tsx"), "utf8");

describe("品牌行静态化", () => {
  test("SidebarBrandRow 不绑定拖拽/点击/双击交互", () => {
    expect(SIDEBAR_BRAND).not.toContain("windowDragRegionProps");
    expect(SIDEBAR_BRAND).not.toContain("data-tauri-drag-region");
    expect(SIDEBAR_BRAND).not.toMatch(/on(?:MouseDown|DoubleClick|Click|KeyDown)=/);
    expect(SIDEBAR_BRAND).toContain("draggable={false}");
    expect(SIDEBAR_BRAND).toContain('data-titlebar-brand=""');
  });
  test("顶带拖拽闸门跳过品牌行(点击 Logo 不触发 startDragging/toggleMaximize)", () => {
    const m = /const INTERACTIVE_SELECTOR = "([^"]+)"/.exec(WINDOW_CONTROLS);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("[data-titlebar-brand]");
  });
});