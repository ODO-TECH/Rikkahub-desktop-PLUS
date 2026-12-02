// Shared restart lifecycle for settings that apply at the next application start.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import api, { ApiError } from "~/services/api";
import { isTauriEnvironment } from "~/lib/system-info";

export function useAppRestart() {
  const { t } = useTranslation();
  const [restarting, setRestarting] = useState(false);

  // ── 重启机制(端口与受限沙盒共用)──
  // Tauri(唯一桌面壳):先拿 relaunch 再停机(插件不可用时绝不先停后端造成死页面),
  // 保存 → POST app/shutdown → 等 600ms → relaunch。
  // 浏览器/自托管:没有壳可拉起进程,走后端自重启
  // (POST app/restart → 轮询 pid 变化 → 刷新)。
  // 受限沙盒开启时,重启的后端会在启动编排里自降级(标目录 → Low 令牌重启 → 准备进程
  // 退出),壳/前端要等的是"慢半拍的同一端口"(S4)。
  const restartWith = async (save: () => Promise<boolean>) => {
    setRestarting(true);
    try {
      if (isTauriEnvironment()) {
        const { relaunch } = await import("@tauri-apps/plugin-process");
        if (!(await save())) {
          setRestarting(false);
          return;
        }
        try {
          await api.post("app/shutdown", {});
        } catch {
          // 停机请求可能因服务端立即退出而断开——属预期,继续重启。
        }
        await new Promise((resolve) => window.setTimeout(resolve, 600));
        await relaunch();
        return;
      }
      if (!(await save())) {
        setRestarting(false);
        return;
      }
      const health = await api
        .get<{ pid?: number }>("health", { timeout: 3000, retry: 0 })
        .catch(() => null);
      try {
        await api.post("app/restart", undefined, { timeout: 10_000, retry: 0 });
      } catch (err) {
        // 4xx 是端点明确拒绝(低完整性关沙盒/容器),要原样告诉用户;
        // 连接在响应前断开与 shutdown 同源(服务端已退出),按重启已触发继续等。
        if (err instanceof ApiError && err.code >= 400 && err.code < 500) throw err;
      }
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        const next = await api
          .get<{ pid?: number }>("health", { timeout: 3000, retry: 0 })
          .catch(() => null);
        if (next?.pid && next.pid !== health?.pid) {
          window.location.reload();
          return;
        }
      }
      toast.error(t("settings:proxy.restart_timeout"));
      setRestarting(false);
    } catch (err) {
      setRestarting(false);
      toast.error(
        err instanceof ApiError && err.code >= 400 && err.code < 500
          ? err.message
          : t("settings:proxy.restart_failed"),
      );
      console.warn("[restart] failed", err);
    }
  };

  return { restarting, restartWith };
}
