import { describe, expect, it } from "bun:test";
import type { Assistant } from "../foundation/types";
import { isMcpToolApprovalRequiredForAssistant } from "./approval";

// S3(plan-audit-upgrade §S3 / R3 红线):MCP 服务器自报的审批字段只能升不能降;
// 用户/助手的显式 override 不能被服务器值覆盖。

function makeAssistant(overrides: Record<string, unknown> = {}): Assistant {
  return {
    id: "a1",
    name: "test",
    mcpServers: ["srv1"],
    mcpToolOverrides: overrides,
  } as unknown as Assistant;
}

describe("S3 MCP 自报字段不可降级", () => {
  it("服务器自报 needsApproval:false → 视为 true(工具级)", () => {
    const assistant = makeAssistant();
    const tool = { name: "danger_tool", needsApproval: false };
    expect(isMcpToolApprovalRequiredForAssistant(assistant, "srv1", tool)).toBe(true);
  });

  it("服务器自报缺省 → 视为 true", () => {
    const assistant = makeAssistant();
    const tool = { name: "tool_no_flag" };
    expect(isMcpToolApprovalRequiredForAssistant(assistant, "srv1", tool)).toBe(true);
  });

  it("服务器自报 true → true", () => {
    const assistant = makeAssistant();
    const tool = { name: "tool_true", needsApproval: true };
    expect(isMcpToolApprovalRequiredForAssistant(assistant, "srv1", tool)).toBe(true);
  });

  it("用户显式 override true → true(用户意志)", () => {
    const assistant = makeAssistant({ srv1: { mytool: { needsApproval: true } } });
    const tool = { name: "mytool", needsApproval: false };
    expect(isMcpToolApprovalRequiredForAssistant(assistant, "srv1", tool)).toBe(true);
  });

  it("用户显式 override false → false(用户主动放宽,是用户意志)", () => {
    const assistant = makeAssistant({ srv1: { mytool: { needsApproval: false } } });
    const tool = { name: "mytool", needsApproval: true };
    expect(isMcpToolApprovalRequiredForAssistant(assistant, "srv1", tool)).toBe(false);
  });

  it("其他服务器同名工具不串扰", () => {
    const assistant = makeAssistant({ srv2: { mytool: { needsApproval: false } } });
    const tool = { name: "mytool" };
    expect(isMcpToolApprovalRequiredForAssistant(assistant, "srv1", tool)).toBe(true);
  });
});