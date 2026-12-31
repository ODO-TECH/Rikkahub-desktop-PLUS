// group.ts — 群聊(多 Agent)共享类型(对齐 Rikkahub-DC GroupChat.kt)

export type GroupRole = "MAIN" | "REVIEWER" | "SUB";
export type GroupPhase = "idle" | "planning" | "awaiting_plan" | "executing";

export interface GroupMember {
  id: string;
  role: GroupRole;
  assistantId: string | null;
  modelId: string | null;
  enabled: boolean;
  paused: boolean;
}

export interface GroupTask {
  id: string;
  agentId: string;
  task: string;
  extraRequirement: string;
  skipped: boolean;
  reasoningLevel?: string | null;
  failed: boolean;
}

export interface GroupChat {
  members: GroupMember[];
  phase: GroupPhase;
  planMessageId: string | null;
  tasks: GroupTask[];
  reviewerReviewsPlan: boolean;
}

export interface GroupTemplate {
  id: string;
  name: string;
  members: GroupMember[];
}

export interface GroupPrompts {
  mainPlan: string;
  mainPlanSolo: string;
  mainCheck: string;
  mainSummary: string;
  mainWork: string;
  subWork: string;
  reviewerReview: string;
  reviewerApproval: string;
}
