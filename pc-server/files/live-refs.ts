// files/live-refs.ts — 附件存活引用的单一权威 + 孤儿文件回收。
//
// 全系统对 state.files 的持有只有两种形态:
//   1. URL 引用 `/api/files/<id>/content`:会话消息 part / 工具输出、设置(助手头像等)、作品 url;
//   2. 纯数字引用:生图/媒体账本 generatedImages、generatedMedia 的 fileId / sourceFileIds / outputs[].fileId。
// 删除会话、删除/截断消息、移除草稿附件、删除生成图都只「提名候选」,是否物理删除一律由
// collectLiveReferencedFileIds 统一裁决——任一持有方仍在引用即保留,杜绝跨域误删。

import { unlinkSync } from "node:fs";
import { collectPcFileRefs } from "../backup/file-refs";
import { collectConversationReferencedFileIds, flushConvDirtyNow, getConversationsDb } from "../conversations";
import { collectAllQueuedMessageParts } from "../conversations/message-queue";
import type { GeneratedImage, GeneratedMediaRecord, MessageNode } from "../foundation/types";
import { safeJsonStringify } from "../foundation/utils";
import { saveState, state } from "../persistence/json-store";
import { extractedTextPath } from "./index";

/** 从任意消息 / 节点 / part 结构中提取 `/api/files/<id>/content` 引用(删除前提名候选用)。 */
export function collectMessagePartFileIds(value: unknown): Set<number> {
  const ids = new Set<number>();
  if (value === undefined || value === null) return ids;
  collectPcFileRefs(typeof value === "string" ? value : safeJsonStringify(value), ids);
  return ids;
}

/** 生图账本条目持有的全部文件(产物 + 参考底图)。 */
export function generatedImageFileIds(image: GeneratedImage): number[] {
  const ids = new Set<number>();
  if (typeof image.fileId === "number" && image.fileId > 0) ids.add(image.fileId);
  if (Array.isArray(image.sourceFileIds)) {
    for (const sid of image.sourceFileIds) if (typeof sid === "number" && sid > 0) ids.add(sid);
  }
  return [...ids];
}

/** 媒体工作台账本条目持有的全部文件(首个产出 + outputs 全量)。 */
export function generatedMediaFileIds(media: GeneratedMediaRecord): number[] {
  const ids = new Set<number>();
  if (typeof media.fileId === "number" && media.fileId > 0) ids.add(media.fileId);
  if (Array.isArray(media.outputs)) {
    for (const output of media.outputs) {
      if (output && typeof output.fileId === "number" && output.fileId > 0) ids.add(output.fileId);
    }
  }
  return [...ids];
}

/**
 * 全系统仍在使用中的文件 ID 集合:生图/媒体账本数字引用 + 状态内一切 URL 引用(设置/头像等)
 * + 内存中尚未落库的排队消息附件 + 会话库全部存活节点。files 账本本身、请求日志与统计不构成
 * 持有,扫描时剔除以控成本。
 */
export function collectLiveReferencedFileIds(): Set<number> {
  const keep = new Set<number>();
  for (const image of state.generatedImages ?? []) {
    for (const fid of generatedImageFileIds(image)) keep.add(fid);
  }
  for (const media of state.generatedMedia ?? []) {
    for (const fid of generatedMediaFileIds(media)) keep.add(fid);
  }
  const { files: _files, logs: _logs, stats: _stats, generatedImages: _generatedImages, generatedMedia: _generatedMedia, ...holders } = state;
  collectPcFileRefs(safeJsonStringify(holders), keep);
  const queuedParts = collectAllQueuedMessageParts();
  if (queuedParts.length > 0) {
    collectPcFileRefs(safeJsonStringify(queuedParts), keep);
  }
  const db = getConversationsDb();
  if (db) {
    try {
      // 先落盘 200ms 节流窗口内的会话脏写(刚出图的工具输出可能还没进库),再按库扫描。
      flushConvDirtyNow();
      collectConversationReferencedFileIds(db, keep);
    } catch {
      /* 会话库未初始化(纯内存单测):仅按内存态判断 */
    }
  }
  return keep;
}

/**
 * 对候选文件做引用裁决:不再被任何持有方引用的,从 files 账本移除并物理删除字节与抽取旁车。
 * 返回实际回收数量。历史去重条目可能共享同一路径,仅当无其余条目指向该路径时才删字节。
 */
export function releaseUnreferencedFileIds(candidateFileIds: Iterable<number>): number {
  const candidates = [...new Set(candidateFileIds)].filter((fid) => Number.isFinite(fid) && fid > 0);
  if (candidates.length === 0) return 0;
  const live = collectLiveReferencedFileIds();
  let released = 0;
  for (const fid of candidates) {
    if (live.has(fid)) continue;
    const entry = state.files.find((file) => file.id === fid);
    if (!entry) continue;
    state.files = state.files.filter((file) => file.id !== fid);
    released++;
    if (!state.files.some((file) => file.path === entry.path)) {
      try {
        unlinkSync(entry.path);
      } catch {
        /* 已不存在或瞬时句柄占用:忽略 */
      }
    }
    try {
      unlinkSync(extractedTextPath(fid));
    } catch {
      /* 无抽取旁车 */
    }
  }
  if (released > 0) saveState();
  return released;
}

/**
 * 删除 / 截断消息后的孤儿文件回收:对比改动前后的消息集合(按消息 id),被移除消息引用过的文件
 * 交由单源裁决(同会话其他分支、其他会话、设置、生图/媒体账本仍引用的自动保留)。须在 persistConversation 之后调用。
 */
export function releaseFilesOfRemovedMessages(before: readonly MessageNode[], after: readonly MessageNode[]): number {
  const surviving = new Set(after.flatMap((node) => node.messages.map((msg) => msg.id)));
  const removed = before.flatMap((node) => node.messages.filter((msg) => !surviving.has(msg.id)));
  if (removed.length === 0) return 0;
  const candidates = collectMessagePartFileIds(removed.map((msg) => msg.parts));
  return candidates.size > 0 ? releaseUnreferencedFileIds(candidates) : 0;
}
