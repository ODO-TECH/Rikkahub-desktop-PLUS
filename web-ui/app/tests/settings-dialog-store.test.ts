// settings-dialog-store.test.ts — 设置模态开合、二级记忆与深链参数的来源切换。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  closeSettingsDialog,
  currentSettingsSub,
  getSettingsParam,
  openSettingsDialog,
  rememberSettingsLocation,
  setSettingsDialogSection,
  setSettingsDialogSub,
  toggleSettingsDialog,
  useSettingsDialogStore,
  withSettingsLocation,
} from "~/stores/settings-dialog-store";

const originalWindow = (globalThis as { window?: unknown }).window;

function setAddressBarSearch(search: string) {
  (globalThis as { window?: unknown }).window = { location: { search } };
}

const currentSub = () => currentSettingsSub(useSettingsDialogStore.getState());

beforeEach(() => {
  useSettingsDialogStore.setState({ open: false, section: "preferences", subBySection: {}, search: "" });
  setAddressBarSearch("");
});

afterEach(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
});

describe("openSettingsDialog", () => {
  test("深链带 sub 时定位到该一级与二级", () => {
    openSettingsDialog(",");
    const state = useSettingsDialogStore.getState();
    expect(state.open).toBe(true);
    expect(state.section).toBe("preferences");
    expect(currentSub()).toBe("theme");
    expect(state.search).toBe(",");
  });

  test("深链缺 sub 时取该一级记忆的二级", () => {
    setSettingsDialogSection("models");
    setSettingsDialogSub("prompt");
    setSettingsDialogSection("memory");
    openSettingsDialog("?section=models");
    expect(currentSub()).toBe("prompt");
  });

  test("旧 id 深链落到新位置", () => {
    openSettingsDialog("?section=proxy");
    expect(useSettingsDialogStore.getState().section).toBe("preferences");
    expect(currentSub()).toBe("network");
  });

  test("无参打开回到上次停留的一级与二级,并清掉旧深链参数", () => {
    openSettingsDialog(",");
    setSettingsDialogSection("speech");
    setSettingsDialogSub("asr");
    closeSettingsDialog();
    openSettingsDialog();
    const state = useSettingsDialogStore.getState();
    expect(state.section).toBe("speech");
    expect(currentSub()).toBe("asr");
    expect(state.search).toBe("");
  });

  test("非法 section 不污染当前位置", () => {
    setSettingsDialogSection("data");
    openSettingsDialog("?section=not-a-section");
    expect(useSettingsDialogStore.getState().section).toBe("data");
    expect(currentSub()).toBeNull();
  });

  test("toggle 开合往返", () => {
    toggleSettingsDialog();
    expect(useSettingsDialogStore.getState().open).toBe(true);
    toggleSettingsDialog();
    expect(useSettingsDialogStore.getState().open).toBe(false);
  });
});

describe("二级记忆", () => {
  test("切到别的一级再切回,恢复上次的二级", () => {
    setSettingsDialogSection("extensions");
    setSettingsDialogSub("quick");
    setSettingsDialogSection("memory");
    expect(currentSub()).toBeNull();
    setSettingsDialogSection("extensions");
    expect(currentSub()).toBe("quick");
  });

  test("没记过的一级默认第一个二级", () => {
    setSettingsDialogSection("preferences");
    expect(currentSub()).toBe("theme");
  });

  test("不属于当前一级的二级不会被当成当前页", () => {
    setSettingsDialogSection("preferences");
    setSettingsDialogSub("tts");
    expect(currentSub()).toBe("theme");
  });

  test("整页写入与模态共用记忆,并返回补全后的二级", () => {
    expect(rememberSettingsLocation({ section: "speech", sub: "asr" })).toBe("asr");
    expect(rememberSettingsLocation({ section: "preferences", sub: null })).toBe("theme");
    setSettingsDialogSection("speech");
    expect(currentSub()).toBe("asr");
  });
});

describe("getSettingsParam", () => {
  test("模态打开时读模态的深链,不读地址栏", () => {
    setAddressBarSearch("?providerId=from-address-bar");
    openSettingsDialog("?section=models&sub=providers&providerId=from-dialog");
    expect(getSettingsParam("providerId")).toBe("from-dialog");
  });

  test("模态关闭时读整页路由的地址栏", () => {
    setAddressBarSearch("?section=extensions&sub=injection&tab=lorebook");
    expect(getSettingsParam("tab")).toBe("lorebook");
  });

  test("深链只用一次:主动切一级或二级后不再读到页内参数", () => {
    openSettingsDialog(",");
    setSettingsDialogSub("scenes");
    expect(getSettingsParam("providerId")).toBeNull();

    openSettingsDialog(",");
    setSettingsDialogSection("network");
    expect(getSettingsParam("providerId")).toBeNull();
  });
});

describe("withSettingsLocation", () => {
  test("改写 section/sub 且保留其余深链参数", () => {
    const params = new URLSearchParams(
      withSettingsLocation("?section=preferences&sub=interface&providerId=p1", "models", "prompt"),
    );
    expect(params.get("section")).toBe("models");
    expect(params.get("sub")).toBe("prompt");
    expect(params.get("providerId")).toBe("p1");
  });

  test("无二级时去掉 sub", () => {
    const params = new URLSearchParams(withSettingsLocation("?section=preferences&sub=interface", "memory", null));
    expect(params.get("section")).toBe("memory");
    expect(params.has("sub")).toBe(false);
  });

  test("空查询串只产出位置本身", () => {
    expect(withSettingsLocation("", "about", null)).toBe("?section=about");
    expect(withSettingsLocation("", "preferences", "general")).toBe("?section=preferences&sub=general");
  });
});
