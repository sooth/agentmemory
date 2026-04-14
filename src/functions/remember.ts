import type { ISdk } from "iii-sdk";
import { getContext } from "iii-sdk";
import type { Memory, CompressedObservation } from "../types.js";
import { KV, generateId, jaccardSimilarity } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { deleteAccessLog } from "./access-tracker.js";
import type { SearchIndex } from "../state/search-index.js";
import type { VectorIndex } from "../state/vector-index.js";
import type { EmbeddingProvider } from "../types.js";

export function registerRememberFunction(
  sdk: ISdk,
  kv: StateKV,
  bm25Index?: SearchIndex,
  vectorIndex?: VectorIndex | null,
  embeddingProvider?: EmbeddingProvider | null,
): void {
  sdk.registerFunction(
    { id: "mem::remember" },
    async (data: {
      content: string;
      type?: string;
      concepts?: string[];
      files?: string[];
      ttlDays?: number;
      sourceObservationIds?: string[];
    }) => {
      const ctx = getContext();
      if (
        !data.content ||
        typeof data.content !== "string" ||
        !data.content.trim()
      ) {
        return { success: false, error: "content is required" };
      }
      if (data.files && !Array.isArray(data.files)) {
        return { success: false, error: "files must be an array" };
      }
      if (data.concepts && !Array.isArray(data.concepts)) {
        return { success: false, error: "concepts must be an array" };
      }
      if (data.sourceObservationIds && !Array.isArray(data.sourceObservationIds)) {
        return { success: false, error: "sourceObservationIds must be an array" };
      }
      const validTypes = new Set([
        "pattern",
        "preference",
        "architecture",
        "bug",
        "workflow",
        "fact",
      ]);
      const memType = validTypes.has(data.type || "")
        ? (data.type as Memory["type"])
        : "fact";

      const now = new Date().toISOString();

      return withKeyedLock("mem:remember", async () => {
        const existingMemories = await kv.list<Memory>(KV.memories);
        let supersededId: string | undefined;
        let supersededVersion = 1;
        let supersededMemory: Memory | undefined;
        const lowerContent = data.content.toLowerCase();
        for (const existing of existingMemories) {
          if (existing.isLatest === false) continue;
          const similarity = jaccardSimilarity(
            lowerContent,
            existing.content.toLowerCase(),
          );
          if (similarity > 0.7) {
            supersededId = existing.id;
            supersededVersion = existing.version ?? 1;
            supersededMemory = existing;
            break;
          }
        }

        const memory: Memory = {
          id: generateId("mem"),
          createdAt: now,
          updatedAt: now,
          type: memType,
          title: data.content.slice(0, 80),
          content: data.content,
          concepts: data.concepts || [],
          files: data.files || [],
          sessionIds: [],
          strength: 7,
          version: supersededId ? supersededVersion + 1 : 1,
          parentId: supersededId,
          supersedes: supersededId ? [supersededId] : [],
          sourceObservationIds: (data.sourceObservationIds || []).filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
          isLatest: true,
        };

        if (data.ttlDays && typeof data.ttlDays === "number" && data.ttlDays > 0) {
          memory.forgetAfter = new Date(Date.now() + data.ttlDays * 86400000).toISOString();
        }

        if (supersededMemory) {
          supersededMemory.isLatest = false;
          await kv.set(KV.memories, supersededMemory.id, supersededMemory);
        }
        await kv.set(KV.memories, memory.id, memory);

        if (bm25Index) {
          bm25Index.add({
            id: memory.id,
            sessionId: "memory",
            title: memory.title,
            narrative: memory.content,
            type: memory.type as any,
            facts: [],
            concepts: memory.concepts || [],
            files: memory.files || [],
            timestamp: memory.createdAt,
            importance: 7,
          });
        }

        if (vectorIndex && embeddingProvider) {
          try {
            const embedding = await embeddingProvider.embed(memory.content);
            vectorIndex.add(memory.id, "memory", embedding);
          } catch {}
        }

        if (supersededId) {
          sdk.triggerVoid("mem::cascade-update", {
            supersededMemoryId: supersededId,
          });
        }

        ctx.logger.info("Memory saved", {
          memId: memory.id,
          type: memory.type,
        });
        return { success: true, memory };
      });
    },
  );

  sdk.registerFunction(
    { id: "mem::forget" },
    async (data: {
      sessionId?: string;
      observationIds?: string[];
      memoryId?: string;
    }) => {
      const ctx = getContext();
      let deleted = 0;

      if (data.memoryId) {
        await kv.delete(KV.memories, data.memoryId);
        await deleteAccessLog(kv, data.memoryId);
        deleted++;
      }

      if (
        data.sessionId &&
        data.observationIds &&
        data.observationIds.length > 0
      ) {
        for (const obsId of data.observationIds) {
          await kv.delete(KV.observations(data.sessionId), obsId);
          deleted++;
        }
      }

      if (
        data.sessionId &&
        (!data.observationIds || data.observationIds.length === 0) &&
        !data.memoryId
      ) {
        const observations = await kv.list<{ id: string }>(
          KV.observations(data.sessionId),
        );
        for (const obs of observations) {
          await kv.delete(KV.observations(data.sessionId), obs.id);
          deleted++;
        }
        await kv.delete(KV.sessions, data.sessionId);
        await kv.delete(KV.summaries, data.sessionId);
        deleted += 2;
      }

      ctx.logger.info("Memory forgotten", { deleted });
      return { success: true, deleted };
    },
  );
}
