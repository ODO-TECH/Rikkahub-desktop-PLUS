import { describe, expect, test } from "bun:test";
import { hasLinuxDesktop, loopbackBrowserUrl, startupBrowserOwner } from "./browser-launch";

describe("startup browser ownership", () => {
  test("default Windows sandbox startup opens the browser from the normal supervisor", () => {
    expect(startupBrowserOwner([], "win32", true)).toBe("windows_supervisor");
    expect(startupBrowserOwner([], "win32", false)).toBe("backend");
    expect(startupBrowserOwner([], "linux", true)).toBe("linux_supervisor");
    expect(startupBrowserOwner([], "linux", false)).toBe("backend");
  });
  test("containers never launch a browser even without no-open", () => {
    expect(startupBrowserOwner([], "linux", false, true)).toBe("none");
    expect(startupBrowserOwner([], "linux", true, true)).toBe("none");
  });
  test("headless Linux needs neither xdg-open nor a desktop browser", () => {
    expect(hasLinuxDesktop({})).toBe(false);
    expect(hasLinuxDesktop({ DISPLAY: " " })).toBe(false);
    expect(hasLinuxDesktop({ DISPLAY: ":0" })).toBe(true);
    expect(hasLinuxDesktop({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
  });
  test("explicit no-open, development and Tauri startup never open an external browser", () => {
    for (const flag of ["--no-open", "--dev", "--ui-shell"]) {
      expect(startupBrowserOwner([flag], "win32", true)).toBe("none");
      expect(startupBrowserOwner([flag], "win32", false)).toBe("none");
    }
  });
});

describe("desktop URL handoff", () => {
  test("supports the real loopback origin and origin relay entry URL", () => {
    for (const url of ["http://localhost:17455/", "http://127.0.0.1:17455/", "http://[::1]:17455/", "http://localhost:8080/relay?next=%2F"]) {
      expect(loopbackBrowserUrl(url)).toBe(url);
    }
  });
  test("rejects external targets, credentials, local files and command strings", () => {
    for (const url of ["https://localhost:17455/", "http://example.com:17455/", "http://localhost/", "file:///C:/Windows/notepad.exe", "http://user:pass@localhost:17455/", "http://localhost:17455/\ncalc", "cmd /c calc"]) {
      expect(() => loopbackBrowserUrl(url)).toThrow();
    }
    // Encoded query text is still passed as one URL to ShellExecute, never a shell.
    expect(loopbackBrowserUrl("http://localhost:17455/?a=1&b=2")).toBe("http://localhost:17455/?a=1&b=2");
  });
});
