// inference-engine/document-preview.ts — 长附件按需读取(对齐安卓 194e83f1/f9b7ba02)
// 附件解析文本超过 MAX_INLINE_DOCUMENT_CHARS 时,上下文里只放前 DOCUMENT_PREVIEW_CHARS
// 字符和一个 id,模型通过 read_document 工具按需分段读取或搜索。
import type { Conversation, JsonValue, Message, MessagePart, StoredFile } from "../foundation/types";
import { readExtractedTextSync } from "../files/index";

export const MAX_INLINE_DOCUMENT_CHARS = 20000;
export const DOCUMENT_PREVIEW_CHARS = 1000;
export const MAX_READ_CHARS = 20000;
export const READ_DOCUMENT_TOOL_NAME = "read_document";

export interface DocumentPromptContext {
  fileName: string;
  url: string;
  entry: StoredFile | null;
  extractedText: string;
}

export function documentShortId(fileId: number): string {
  return `f${fileId}`;
}

export function documentPromptText(fileName: string, content: string) {
  return `## user sent a file: ${fileName}
<content>
\`\`\`
${content}
\`\`\`
</content>`;
}

export function previewDocumentPromptText(fileName: string, id: string, preview: string, totalChars: number) {
  return `<UploadFile id="${id}" name="${fileName}" chars="${totalChars}">
\`\`\`
${preview}
\`\`\`
[Preview only. Use read_document with this id to read or search the rest of this file (${totalChars} chars total).]
</UploadFile>`;
}

/** 长附件用预览+id,短附件保持旧 documentPromptText(兼容既有测试/计费口径)。 */
export function formatDocumentPromptText(fileName: string, extractedText: string, entry: StoredFile | null | undefined): string {
  if (entry && extractedText.length > MAX_INLINE_DOCUMENT_CHARS) {
    return previewDocumentPromptText(fileName, documentShortId(entry.id), extractedText.slice(0, DOCUMENT_PREVIEW_CHARS), extractedText.length);
  }
  return documentPromptText(fileName, extractedText);
}

export function selectedPathMessages(conversation: Conversation): Message[] {
  const result: Message[] = [];
  for (const node of conversation.messages ?? []) {
    const message = node.messages?.[Math.min(node.selectIndex ?? 0, Math.max(0, (node.messages?.length ?? 1) - 1))];
    if (message) result.push(message);
  }
  return result;
}

export interface ConversationDocument {
  id: string;
  fileId: number;
  fileName: string;
  text: string;
}

export function collectConversationDocuments(conversation: Conversation, beforeMessageId?: string | null): ConversationDocument[] {
  const docs = new Map<number, ConversationDocument>();
  for (const message of selectedPathMessages(conversation)) {
    if (beforeMessageId && message.id === beforeMessageId) break;
    for (const part of message.parts ?? []) {
      if (!part || typeof part !== "object" || (part as MessagePart).type !== "document") continue;
      const record = part as unknown as Record<string, JsonValue>;
      const url = String(record.url ?? "");
      const fileId = Number(/^\/(?:api\/)?files\/(\d+)\/content/.exec(url)?.[1] ?? NaN);
      if (!Number.isFinite(fileId)) continue;
      if (docs.has(fileId)) continue;
      const entry = stateFilesLookup(fileId);
      if (!entry) continue;
      const text = readExtractedTextSync(entry).trim();
      docs.set(fileId, {
        id: documentShortId(fileId),
        fileId,
        fileName: String(record.fileName ?? entry.fileName ?? "document"),
        text,
      });
    }
  }
  return [...docs.values()];
}

// 延迟查找,避免与 state 模块形成静态环。
import { state } from "../persistence/json-store";
function stateFilesLookup(fileId: number): StoredFile | null {
  return state.files.find((file) => file.id === fileId) ?? null;
}

export function conversationHasLongDocuments(conversation: Conversation): boolean {
  return collectConversationDocuments(conversation).some((doc) => doc.text.length > MAX_INLINE_DOCUMENT_CHARS);
}

export function openAiReadDocumentTool() {
  return {
    type: "function" as const,
    function: {
      name: READ_DOCUMENT_TOOL_NAME,
      description:
        "Read a long user-uploaded document by its <UploadFile> id. Supports paging with offset and case-insensitive text search with query.",
      parameters: {
        type: "object",
        properties: {
          file_id: { type: "string", description: "The id attribute of the <UploadFile> tag" },
          offset: { type: "number", description: "Character offset to start reading from (default 0)" },
          query: { type: "string", description: "Optional case-insensitive substring to search for instead of reading" },
        },
        required: ["file_id"],
      },
    },
  };
}

function clipWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function formatSearchResults(doc: ConversationDocument, offset: number, query: string): string {
  const needle = query.toLowerCase().replace(/\s+/g, "");
  const haystack = doc.text;
  const lowered = haystack.toLowerCase();
  const matches: Array<{ offset: number; index: number }> = [];
  if (!needle) return `[ERROR, query is empty]`;
  // 匹配忽略大小写与空白;构造去空白索引映射,支持汉字/换行等空白。
  const map: number[] = [];
  let compact = "";
  for (let i = 0; i < lowered.length; i++) {
    if (/\s/.test(lowered[i]!)) continue;
    compact += lowered[i]!;
    map.push(i);
  }
  let pos = 0;
  while (pos < compact.length) {
    const found = compact.indexOf(needle, pos);
    if (found < 0) break;
    const original = map[found]!;
    if (original >= offset) matches.push({ offset: original, index: matches.length });
    pos = found + Math.max(1, needle.length);
  }
  if (matches.length === 0) return `[0 matches (from offset ${offset})]`;
  const shown = matches.slice(0, 20);
  const lines = [`[${matches.length} matches (from offset ${offset}), showing the first ${shown.length}]`];
  for (const match of shown) {
    const start = Math.max(0, match.offset - 80);
    const end = Math.min(haystack.length, match.offset + query.length + 80);
    const line = clipWhitespace(haystack.slice(start, end));
    lines.push(`offset ${match.offset}: ...${line}...`);
  }
  if (matches.length > shown.length) {
    lines.push(`[next offset: ${matches[shown.length]!.offset}]`);
  }
  return lines.join("\n");
}

export function readDocument(conversation: Conversation, args: Record<string, unknown>, beforeMessageId?: string | null): string {
  const fileIdRaw = String(args.file_id ?? "").trim();
  const docs = collectConversationDocuments(conversation, beforeMessageId);
  const doc = docs.find((item) => item.id === fileIdRaw || item.fileName === fileIdRaw) ?? docs.find((item) => item.id === `f${fileIdRaw}`);
  if (!doc) {
    const available = docs.map((item) => `${item.id} (${item.fileName})`).join(", ") || "(none)";
    return `[ERROR, unknown file_id: ${fileIdRaw}. Available files: ${available}]`;
  }
  if (!doc.text) return `[ERROR, the document ${doc.id} has no extractable text]`;
  const rawOffset = Number(args.offset ?? 0);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  if (offset > doc.text.length) {
    return `[ERROR, offset ${offset} is out of range, the file has ${doc.text.length} characters]`;
  }
  const query = typeof args.query === "string" ? args.query : "";
  if (query.trim()) return formatSearchResults(doc, offset, query);
  const start = offset;
  let end = Math.min(doc.text.length, start + MAX_READ_CHARS);
  // 尽量在换行处断开(断点至少过半才采用),且不劈开代理对。
  if (end < doc.text.length) {
    const newline = doc.text.lastIndexOf("\n", end);
    if (newline >= start + Math.floor(MAX_READ_CHARS / 2)) end = newline + 1;
    const code = doc.text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff && end > start + 1) end -= 1;
  }
  const chunk = doc.text.slice(start, end);
  const header = `[chars ${start}-${end} of ${doc.text.length}, next offset: ${end < doc.text.length ? end : "end of file"}]`;
  return `${header}\n${chunk}`;
}
