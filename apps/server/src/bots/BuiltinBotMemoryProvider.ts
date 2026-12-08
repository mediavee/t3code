import {
  BotDocumentConflictError,
  BotOperationError,
  BotValidationError,
  IsoDateTime,
  type BotDocument,
  type BotDocumentAuthor,
  type BotDocumentKind,
  type BotDocumentPath,
  type BotDocumentRef,
  type BotError,
  type BotId,
  type BotMemorySearchHit,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ForkHubDatabaseShape } from "../forkHub/ForkHubDatabase.ts";
import {
  assertValidBotDocumentContent,
  classifyBotDocumentPath,
  defaultTitleForBotDocument,
  type BotMemoryWriteOptions,
} from "./BotMemoryProvider.ts";

interface BotDocumentRow {
  readonly bot_id: string;
  readonly path: string;
  readonly kind: string;
  readonly title: string;
  readonly content: string;
  readonly previous_content: string | null;
  readonly updated_by: string;
  readonly revision: number;
  readonly updated_at: string;
}

interface BotDocumentRefRow {
  readonly bot_id: string;
  readonly path: string;
  readonly kind: string;
  readonly title: string;
  readonly updated_by: string;
  readonly revision: number;
  readonly has_previous_content: number;
  readonly updated_at: string;
}

interface BotFtsRow {
  readonly path: string;
  readonly title: string;
  readonly snippet: string;
  readonly rank: number;
}

function toDocumentRef(row: BotDocumentRefRow): BotDocumentRef {
  return {
    botId: row.bot_id as BotId,
    path: row.path as BotDocumentPath,
    kind: row.kind as BotDocumentKind,
    title: row.title,
    updatedBy: row.updated_by as BotDocumentAuthor,
    revision: row.revision,
    hasPreviousContent: row.has_previous_content === 1,
    updatedAt: row.updated_at as IsoDateTime,
  };
}

function toDocument(row: BotDocumentRow): BotDocument {
  return {
    botId: row.bot_id as BotId,
    path: row.path as BotDocumentPath,
    kind: row.kind as BotDocumentKind,
    title: row.title,
    content: row.content,
    previousContent: row.previous_content,
    updatedBy: row.updated_by as BotDocumentAuthor,
    revision: row.revision,
    hasPreviousContent: row.previous_content !== null,
    updatedAt: row.updated_at as IsoDateTime,
  };
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll(/["*^:(){}[\]\\-]/g, "").trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"*`).join(" ");
}

const mapSqlError = (operation: string) => (cause: unknown) =>
  new BotOperationError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

export function makeBuiltinBotMemory(db: ForkHubDatabaseShape) {
  const { sql } = db;

  const listDocuments = Effect.fn("BuiltinBotMemory.listDocuments")(function* (
    botId: BotId,
  ): Effect.fn.Return<ReadonlyArray<BotDocumentRef>, BotError> {
    const rows = yield* sql<BotDocumentRefRow>`
      SELECT
        bot_id,
        path,
        kind,
        title,
        updated_by,
        revision,
        CASE WHEN previous_content IS NOT NULL THEN 1 ELSE 0 END AS has_previous_content,
        updated_at
      FROM bot_documents
      WHERE bot_id = ${botId}
      ORDER BY
        CASE kind
          WHEN 'soul' THEN 0
          WHEN 'memory_index' THEN 1
          WHEN 'memory' THEN 2
          ELSE 3
        END,
        path ASC
    `.pipe(Effect.mapError(mapSqlError("listDocuments")));
    return rows.map(toDocumentRef);
  });

  const readDocument = Effect.fn("BuiltinBotMemory.readDocument")(function* (
    botId: BotId,
    path: BotDocumentPath,
  ): Effect.fn.Return<BotDocument | null, BotError> {
    const rows = yield* sql<BotDocumentRow>`
      SELECT bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
      FROM bot_documents
      WHERE bot_id = ${botId} AND path = ${path}
    `.pipe(Effect.mapError(mapSqlError("readDocument")));
    const row = rows[0];
    return row === undefined ? null : toDocument(row);
  });

  const writeDocument = Effect.fn("BuiltinBotMemory.writeDocument")(function* (
    input: BotMemoryWriteOptions,
  ): Effect.fn.Return<BotDocument, BotError> {
    const kind = classifyBotDocumentPath(input.path);
    if (kind === null) {
      return yield* new BotValidationError({
        detail: `Invalid bot document path: ${input.path}`,
      });
    }
    if (kind === "soul" && input.author === "agent") {
      return yield* new BotValidationError({
        detail: "SOUL.md is owner-authored and cannot be modified by an agent.",
      });
    }
    yield* assertValidBotDocumentContent(input.path, input.content);
    const now = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const title = (
      input.title?.trim() || defaultTitleForBotDocument(input.path, input.content)
    ).slice(0, 120);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<BotDocumentRow>`
            SELECT bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
            FROM bot_documents
            WHERE bot_id = ${input.botId} AND path = ${input.path}
          `;
          const existing = existingRows[0];
          if (existing === undefined) {
            if (input.expectedRevision !== undefined) {
              return yield* new BotDocumentConflictError({
                path: input.path,
                expectedRevision: input.expectedRevision,
                actualRevision: 0,
              });
            }
            yield* sql`
              INSERT INTO bot_documents (
                bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
              ) VALUES (
                ${input.botId},
                ${input.path},
                ${kind},
                ${title},
                ${input.content},
                ${null},
                ${input.author},
                ${1},
                ${now}
              )
            `;
            return {
              botId: input.botId,
              path: input.path,
              kind,
              title,
              content: input.content,
              previousContent: null,
              updatedBy: input.author,
              revision: 1,
              hasPreviousContent: false,
              updatedAt: now,
            } satisfies BotDocument;
          }

          if (
            input.expectedRevision !== undefined &&
            existing.revision !== input.expectedRevision
          ) {
            return yield* new BotDocumentConflictError({
              path: input.path,
              expectedRevision: input.expectedRevision,
              actualRevision: existing.revision,
            });
          }

          const nextRevision = existing.revision + 1;
          const previousContent =
            existing.content === input.content ? existing.previous_content : existing.content;
          yield* sql`
            UPDATE bot_documents
            SET
              title = ${title},
              content = ${input.content},
              previous_content = ${previousContent},
              updated_by = ${input.author},
              revision = ${nextRevision},
              updated_at = ${now}
            WHERE bot_id = ${input.botId} AND path = ${input.path}
          `;
          return {
            botId: input.botId,
            path: input.path,
            kind,
            title,
            content: input.content,
            previousContent,
            updatedBy: input.author,
            revision: nextRevision,
            hasPreviousContent: previousContent !== null,
            updatedAt: now,
          } satisfies BotDocument;
        }),
      )
      .pipe(
        Effect.mapError((error): BotError =>
          error._tag === "BotDocumentConflictError" ? error : mapSqlError("writeDocument")(error),
        ),
      );
  });

  const revertDocument = Effect.fn("BuiltinBotMemory.revertDocument")(function* (
    botId: BotId,
    path: BotDocumentPath,
  ): Effect.fn.Return<BotDocument, BotError> {
    const now = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<BotDocumentRow>`
            SELECT bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
            FROM bot_documents
            WHERE bot_id = ${botId} AND path = ${path}
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return yield* new BotValidationError({ detail: `${path} does not exist.` });
          }
          if (existing.previous_content === null) {
            return yield* new BotValidationError({
              detail: `${path} has no previous revision to revert to.`,
            });
          }
          const nextRevision = existing.revision + 1;
          const restoredContent = existing.previous_content;
          const restoredTitle = defaultTitleForBotDocument(path, restoredContent);
          yield* sql`
            UPDATE bot_documents
            SET
              title = ${restoredTitle},
              content = ${restoredContent},
              previous_content = ${existing.content},
              updated_by = 'user',
              revision = ${nextRevision},
              updated_at = ${now}
            WHERE bot_id = ${botId} AND path = ${path} AND revision = ${existing.revision}
          `;
          const updatedRows = yield* sql<BotDocumentRow>`
            SELECT bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
            FROM bot_documents
            WHERE bot_id = ${botId} AND path = ${path}
          `;
          const updated = updatedRows[0];
          if (updated === undefined || updated.revision !== nextRevision) {
            return yield* new BotDocumentConflictError({
              path,
              expectedRevision: existing.revision,
              actualRevision: updated?.revision ?? 0,
            });
          }
          return toDocument(updated);
        }),
      )
      .pipe(
        Effect.mapError((error): BotError =>
          error._tag === "BotDocumentConflictError" || error._tag === "BotValidationError"
            ? error
            : mapSqlError("revertDocument")(error),
        ),
      );
  });

  const deleteDocument = Effect.fn("BuiltinBotMemory.deleteDocument")(function* (
    botId: BotId,
    path: BotDocumentPath,
  ): Effect.fn.Return<boolean, BotError> {
    if (path === "SOUL.md" || path === "MEMORY.md") {
      return yield* new BotValidationError({
        detail: `${path} is a core bot file and cannot be deleted; edit it instead.`,
      });
    }
    const existing = yield* readDocument(botId, path);
    if (existing === null) return false;
    yield* sql`
      DELETE FROM bot_documents
      WHERE bot_id = ${botId} AND path = ${path}
    `.pipe(Effect.mapError(mapSqlError("deleteDocument")));
    return true;
  });

  const searchBuiltin = Effect.fn("BuiltinBotMemory.search")(function* (
    botId: BotId,
    query: string,
    limit: number,
  ): Effect.fn.Return<ReadonlyArray<BotMemorySearchHit>, BotError> {
    const ftsQuery = buildFtsQuery(query);
    if (ftsQuery !== null) {
      const ftsRows = yield* sql<BotFtsRow>`
        SELECT
          path,
          title,
          snippet(bot_documents_fts, 3, '[', ']', '…', 20) AS snippet,
          bm25(bot_documents_fts) AS rank
        FROM bot_documents_fts
        WHERE bot_id = ${botId} AND bot_documents_fts MATCH ${ftsQuery}
        ORDER BY rank ASC
        LIMIT ${limit}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotFtsRow>));
      if (ftsRows.length > 0) {
        return ftsRows.map((row) => ({
          source: "builtin" as const,
          path: row.path as BotDocumentPath,
          title: row.title,
          snippet: row.snippet,
          score: Number((-row.rank).toFixed(4)),
        }));
      }
    }

    const pattern = `%${query.trim().toLowerCase()}%`;
    const fallbackRows = yield* sql<{ path: string; title: string; content: string }>`
      SELECT path, title, content
      FROM bot_documents
      WHERE bot_id = ${botId}
        AND (LOWER(title) LIKE ${pattern} OR LOWER(content) LIKE ${pattern})
      ORDER BY updated_at DESC
      LIMIT ${limit}
    `.pipe(Effect.mapError(mapSqlError("searchMemory")));
    return fallbackRows.map((row) => ({
      source: "builtin" as const,
      path: row.path as BotDocumentPath,
      title: row.title,
      snippet: row.content.slice(0, 240),
    }));
  });

  return {
    listDocuments,
    readDocument,
    writeDocument,
    revertDocument,
    deleteDocument,
    searchBuiltin,
  };
}
