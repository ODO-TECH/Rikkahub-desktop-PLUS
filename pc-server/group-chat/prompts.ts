// group-chat/prompts.ts — 群聊提示词默认值与变量渲染(对齐 Rikkahub-DC GroupPrompts.kt)
import type { Assistant, GroupChat, GroupPrompts } from "../foundation/types";
import { state } from "../persistence/json-store";
import { activeReviewer, mainMember, memberDisplayName, subsOf } from "./members";

export const DEFAULT_GROUP_PROMPTS: GroupPrompts = {
  mainPlan: [
    "## Group Chat",
    "You are the Main Agent \"{{self}}\" in a multi-agent group chat.",
    "{{members}}",
    "",
    "After the user states a request, first make a work plan: break the work into actionable steps and clearly assign tasks to each sub agent.",
    "Assigning tasks must use the assign_task tool (agent = sub agent name, task = concrete task, reasoning = optional reasoning level), one call per sub agent.",
    "To pause a sub agent, call pause_agent (agent = sub agent name).",
    "Also output the work plan as text so the user can confirm or edit it. Only plan and assign now; do not do the actual work.",
    "Do not call any other tools during planning.",
  ].join("\n"),
  mainPlanSolo: [
    "## Group Chat",
    "You are the Main Agent \"{{self}}\" in a multi-agent group chat.",
    "{{members}}",
    "",
    "You are currently the only member of this group chat; after the user confirms the plan you will do all the work yourself.",
    "Only output the work plan now, do not do the actual work and do not call any tools. Use a short bulleted list so the user can confirm or edit it.",
  ].join("\n"),
  mainCheck: [
    "## Group Chat",
    "You are the Main Agent \"{{self}}\" in a multi-agent group chat.",
    "{{members}}",
    "",
    "The sub agents have completed their assigned tasks. Check their results:",
    "- All good: reply to the user with the final result directly, do not call any tools",
    "- Some sub agent needs rework: call assign_task (agent = sub agent name, task = rework instructions, reasoning = optional)",
    "- Need to pause a sub agent: call pause_agent (agent = sub agent name)",
  ].join("\n"),
  mainSummary: [
    "## Group Chat",
    "You are the Main Agent \"{{self}}\" in a multi-agent group chat.",
    "{{members}}",
    "",
    "Summarize the sub agents' results from the group chat history and give the user a complete, concise final reply.",
    "Output only the reply content; do not call any tools.",
  ].join("\n"),
  mainWork: [
    "## Group Chat",
    "You are the Main Agent \"{{self}}\" in a multi-agent group chat, and you are the only member.",
    "The user has confirmed the work plan. Follow the plan to do the work; decide yourself whether tools that need approval are allowed.",
    "Reply to the user when done.",
  ].join("\n"),
  subWork: [
    "## Group Chat",
    "You are the Sub Agent \"{{self}}\" in a multi-agent group chat.",
    "{{members}}",
    "",
    "The Main Agent has made a work plan (see the group chat history). Complete the task assigned to you and collaborate with the other sub agents.",
    "You can use the available tools directly; tools that need approval are automatically sent to the approval agent.",
    "When done, briefly report your result and output. Do not repeat work already done by other members.",
  ].join("\n"),
  reviewerReview: [
    "## Group Chat",
    "You are the Reviewer Agent \"{{self}}\" in a multi-agent group chat.",
    "{{members}}",
    "",
    "The Main Agent has made a work plan and assigned tasks. Review whether the plan and task assignment are reasonable and complete.",
    "If it is fine, reply with PASS only; otherwise point out concrete problems and give revision suggestions.",
  ].join("\n"),
  reviewerApproval: "You are the approval agent in a group chat, responsible for approving tool calls made by other members. Judge whether the tool call is safe and necessary based on the work plan and the call arguments. Output only APPROVE to approve, or DENY:reason to reject. Do not output anything else.",
};

export function groupPrompts(): GroupPrompts {
  const configured = (state.settings as unknown as { groupPrompts?: Partial<GroupPrompts> }).groupPrompts;
  return { ...DEFAULT_GROUP_PROMPTS, ...(configured ?? {}) };
}

export function renderGroupPrompt(template: string, group: GroupChat, selfId: string, selfName: string, fallbackAssistant?: Assistant): string {
  const memberLines = group.members
    .map((member) => {
      const name = memberDisplayName(member, fallbackAssistant);
      const role = member.role === "MAIN"
        ? "Main Agent"
        : member.role === "REVIEWER"
          ? "Reviewer Agent (reviews plans, approves sub agent tool calls)"
          : "Sub Agent";
      let line = `- ${role}: ${name}`;
      if (!member.enabled) line += " (disabled)";
      if (member.id === selfId) line += " (you)";
      return line;
    })
    .join("\n");
  const main = mainMember(group);
  const reviewer = activeReviewer(group);
  const subs = subsOf(group)
    .map((m) => memberDisplayName(m, fallbackAssistant))
    .filter((name) => name && name !== "Unnamed Assistant")
    .join("、");
  return template
    .replaceAll("{{self}}", selfName.trim() || "Member")
    .replaceAll("{{members}}", memberLines)
    .replaceAll("{{main}}", main ? memberDisplayName(main, fallbackAssistant) : "")
    .replaceAll("{{reviewer}}", reviewer ? memberDisplayName(reviewer, fallbackAssistant) : "")
    .replaceAll("{{subs}}", subs);
}
