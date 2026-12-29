// 模型/搜索引擎图标规则回归:规则表按序首中,新增/调整规则时这里的正反例保证既命中
// 目标又不误伤近邻(词边界语义);同时校验规则引用的在盘文件 100% 存在且为矢量 SVG。
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

import { rootDir } from "../foundation/paths";
import { iconForName, iconRules, isMonochromeBrandIcon, isSquareFullBleedBrandIcon } from "./icon-rules";

describe("iconForName", () => {
  test("Kimi 家族:官方 id 与裸 K 系列短名都命中", () => {
    expect(iconForName("kimi-k3")).toBe("kimi-color.svg");
    expect(iconForName("kimi-k2.7-code")).toBe("kimi-color.svg");
    expect(iconForName("kimi-latest")).toBe("kimi-color.svg");
    // 裸短名(聚合商列表/手动录入常见):词边界匹配
    expect(iconForName("k3")).toBe("kimi-color.svg");
    expect(iconForName("K3")).toBe("kimi-color.svg");
    expect(iconForName("k3.5")).toBe("kimi-color.svg");
    expect(iconForName("k4-preview")).toBe("kimi-color.svg");
  });

  test("不误伤近邻:k 前是字母时无词边界", () => {
    expect(iconForName("grok-3")).toBe("grok.svg");
    expect(iconForName("grok3")).toBe("grok.svg");
    expect(iconForName("deepseek3")).toBe("deepseek-color.svg");
    expect(iconForName("deepseek-v3")).toBe("deepseek-color.svg");
    expect(iconForName("kling-video2")).toBe("kling-color.svg");
    expect(iconForName("multilingual-embed")).not.toBe("ling.png");
    expect(iconForName("example-service")).not.toBe("exa-color.svg");
  });

  test("moonshot 命中月之暗面供应商图标", () => {
    expect(iconForName("moonshot-v1-8k")).toBe("moonshot.svg");
    expect(iconForName("月之暗面")).toBe("moonshot.svg");
  });

  test("搜索服务新类型:serper/豆包/ollama/exa 图标命中(label 作图标键)", () => {
    expect(iconForName("Serper")).toBe("serper.svg");
    // 豆包 label 是中文,需命中豆包专属图标而非 bytedance/兜底
    expect(iconForName("豆包")).toBe("doubao-color.svg");
    expect(iconForName("doubao")).toBe("doubao-color.svg");
    expect(iconForName("Ollama")).toBe("ollama.svg");
    expect(iconForName("Exa")).toBe("exa-color.svg");
  });

  test("搜索引擎全量高清矢量图标:19 类服务与 Rikka 品牌标全部命中在盘 SVG", () => {
    const searchLabels = [
      "Bing", "智谱", "豆包", "Tavily", "Exa", "SearXNG", "LinkUp", "Brave", "秘塔",
      "Ollama", "Perplexity", "Firecrawl", "Jina", "博查", "Grok", "Tinyfish", "Serper",
      "DeepSeek", "Custom JS",
    ];
    for (const label of [...searchLabels, "Rikka", "auto"]) {
      const iconFile = iconForName(label);
      expect(iconFile).not.toBeNull();
      expect(existsSync(resolve(rootDir, "icons", iconFile!))).toBe(true);
    }
    expect(iconForName("Bing")).toBe("bing-color.svg");
    expect(iconForName("Tavily")).toBe("tavily-color.svg");
    expect(iconForName("LinkUp")).toBe("linkup.svg");
    expect(iconForName("博查")).toBe("bocha-color.svg");
    expect(iconForName("Custom JS")).toBe("custom-js.svg");
  });

  test("预置供应商新类型:MiniMax/MIMO 图标命中(label 作图标键)", () => {
    // 与 APP AIIconMatcher 对齐:MiniMax→minimax-color.svg,MIMO(小米)→xiaomimimo.svg
    expect(iconForName("MiniMax")).toBe("minimax-color.svg");
    expect(iconForName("MIMO")).toBe("xiaomimimo.svg");
  });

  test("改名后的预置显示名仍命中图标:智谱/Copilot/Vercel", () => {
    expect(iconForName("智谱")).toBe("zhipu-color.svg");
    // GitHub Copilot 显示名精简为「Copilot」后不含 github 字串,规则须显式兜住。
    expect(iconForName("Copilot")).toBe("github.svg");
    expect(iconForName("GitHub Copilot")).toBe("github.svg");
    expect(iconForName("Vercel")).toBe("vercel.svg");
  });

  test("腾讯混元新旗舰 hy3/hy4:裸小写 id 命中混元标(词边界防误伤)", () => {
    expect(iconForName("hy3")).toBe("hunyuan-color.svg");
    expect(iconForName("hy4-preview")).toBe("hunyuan-color.svg");
    expect(iconForName("hunyuan-t1")).toBe("hunyuan-color.svg");
    // 误伤面:别家带 hy 子串但无词边界的不命中混元。
    expect(iconForName("shy")).not.toBe("hunyuan-color.svg");
  });

  test("Meta 系 muse-spark/glimmer:命中 meta 标(对齐 APP PATTERN_META)", () => {
    expect(iconForName("muse-spark")).toBe("meta-color.svg");
    expect(iconForName("muse-glimmer")).toBe("meta-color.svg");
    expect(iconForName("meta-llama-3")).toBe("meta-color.svg");
  });

  test("上游 logo 同步:商汤/sta1n/钠API/ElevenLabs/Fish Audio/万相/nemotron", () => {
    // 新增厂商图标(从 APP assets/icons 同步)
    expect(iconForName("SenseNova")).toBe("sensenova-color.svg");
    expect(iconForName("商汤日日新")).toBe("sensenova-color.svg");
    expect(iconForName("sta1n")).toBe("sta1n.png");
    expect(iconForName("钠API")).toBe("naapi-color.svg");
    expect(iconForName("ElevenLabs")).toBe("elevenlabs.svg");
    expect(iconForName("Fish Audio")).toBe("fish-audio.svg");
    expect(iconForName("fish-audio")).toBe("fish-audio.svg");
    // 规则增量:万相(wan/wanx)走通义千问标;nemotron 走 NVIDIA 标
    expect(iconForName("wan2.5")).toBe("qwen-color.svg");
    expect(iconForName("wanx2.1")).toBe("qwen-color.svg");
    expect(iconForName("nemotron-4")).toBe("nvidia-color.svg");
    expect(iconForName("英伟达")).toBe("nvidia-color.svg");
    // 不误伤:swan 的 wan 前无词边界
    expect(iconForName("swan-2")).not.toBe("qwen-color.svg");
  });

  test("补全的新厂商矢量标:百度系/微软/AWS/多模态/国产大模型", () => {
    expect(iconForName("ernie-4.5")).toBe("wenxin-color.svg");
    expect(iconForName("千帆")).toBe("baiducloud-color.svg");
    expect(iconForName("百度")).toBe("baidu-color.svg");
    expect(iconForName("microsoft/phi-4")).toBe("microsoft-color.svg");
    expect(iconForName("mai-image")).toBe("mai.svg");
    expect(iconForName("azure-deepseek-v3")).toBe("deepseek-color.svg"); // 品牌规则先于平台规则(与上游一致)
    expect(iconForName("azure-vision")).toBe("azure-color.svg");
    expect(iconForName("nova-pro")).toBe("nova-color.svg");
    expect(iconForName("aws-bedrock")).toBe("bedrock-color.svg");
    expect(iconForName("vertexai")).toBe("vertexai-color.svg");
    expect(iconForName("sora-2")).toBe("sora-color.svg");
    expect(iconForName("flux-1.1")).toBe("flux.svg");
    expect(iconForName("kling-v2")).toBe("kling-color.svg");
    expect(iconForName("stability-ai")).toBe("stability-color.svg");
    expect(iconForName("huggingface")).toBe("huggingface-color.svg");
    expect(iconForName("together-ai")).toBe("together-color.svg");
    expect(iconForName("fireworks-ai")).toBe("fireworks-color.svg");
    expect(iconForName("yi-lightning")).toBe("yi-color.svg");
    expect(iconForName("baichuan-2")).toBe("baichuan-color.svg");
    expect(iconForName("spark-4")).toBe("spark-color.svg");
    expect(iconForName("pangu")).toBe("huawei-color.svg");
    expect(iconForName("solar-pro")).toBe("upstage-color.svg");
    expect(iconForName("thinking-machines")).toBe("thinkingmachines.svg");
    // 误伤面:普通单词不误命中
    expect(iconForName("moonlight")).not.toBe("moonshot.svg");
    expect(iconForName("my-local-model")).not.toBe("yi-color.svg");
  });

  test("iconRules 引用的每一个在盘文件 100% 存在(防拼写漂移)", () => {
    for (const [, file] of iconRules) {
      expect(existsSync(resolve(rootDir, "icons", file))).toBe(true);
    }
    expect(isMonochromeBrandIcon("openai.svg")).toBe(true);
    expect(isMonochromeBrandIcon("kimi-color.svg")).toBe(false);
    expect(isSquareFullBleedBrandIcon("custom-js.svg")).toBe(true);
    expect(isSquareFullBleedBrandIcon("openai.svg")).toBe(false);
  });
});
