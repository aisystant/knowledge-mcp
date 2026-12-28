#!/usr/bin/env npx tsx
/**
 * Knowledge MCP — Data Ingestion Script (Neon + OpenAI Embeddings)
 *
 * Reads markdown files from Pack/DS/guides repos and indexes them into
 * Neon PostgreSQL `public.knowledge_chunk` (post WP-268 schema) with
 * embeddings from OpenAI (text-embedding-3-small, 1024d).
 *
 * Schema mapping (WP-268 cut-over, 28 апр 2026):
 *   knowledge.documents (legacy)  →  public.knowledge_chunk (new)
 *   filename                      →  source_uri + document_path
 *   content                       →  content
 *   source                        →  source
 *   source_type                   →  source_kind
 *   hash                          →  content_hash + hash
 *   embedding                     →  embedding
 *   parent_id (FK к id)           →  parent_chunk_id (FK к chunk_uuid)
 *   user_id                       →  account_id (NULL для platform)
 *
 * Все sources в sources.json — platform-wide (no user_id) → collection_kind='platform'.
 *
 * Usage:
 *   npx tsx scripts/ingest.ts --source PACK-digital-platform --type pack --path ~/IWE/PACK-digital-platform/pack
 *   npx tsx scripts/ingest.ts --config scripts/sources.json   # bulk ingest from config
 *   (single-source mode takes the same switches as flags: --exclude <pattern> (repeatable) --exclude-drafts --prune-missing --prune-max-ratio 0.2 --dry-run)
 *
 * Environment variables (or .dev.vars file):
 *   DATABASE_URL — Neon PostgreSQL connection string (knowledge DB)
 *   OPENAI_API_KEY — OpenAI API key
 */

import { readFileSync, readdirSync, statSync, existsSync } from "fs";
import { join, relative, extname, dirname } from "path";
import { createHash, randomUUID } from "crypto";
import { fileURLToPath } from "url";
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { parseDocument } from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// --- Config ---

const EMBEDDING_MODEL = "text-embedding-3-small";
const EMBEDDING_DIM = 1024;
const BATCH_SIZE = 10;
const CHUNK_CHAR_LIMIT = 10_000;
const LARGE_FILE_THRESHOLD = CHUNK_CHAR_LIMIT;
const VERY_LARGE_WARNING = 50_000;
const SKIP_PATTERNS = [
  /node_modules/,
  /\.git\//,
  /\.obsidian/,
  /dist\//,
  /build\//,
  /__pycache__/,
  /\.env/,
];

// --- Types ---

// Классификация происхождения знания (WP-596 Ф7, зонтик WP-542) — метаданные для
// будущего регионального разделения, НЕ механизм контроля доступа. Доступ по-прежнему
// решают collection_kind/account_id; source_class/source_owner только классифицируют.
export type SourceClass = "methodology" | "personal" | "team" | "public_user";

export interface SourceConfig {
  source: string;
  source_type: "pack" | "guides" | "ds" | "content";
  path: string;
  exclude?: string[];
  user_id?: string; // если задан → personal collection (account_id, collection_kind='personal')
  source_class: SourceClass;
  source_owner: string; // "platform" для методологии, иначе имя пилота/команды — не account_id
  // WP-596 Ф10 п.5: не индексировать черновики автора в общий (платформенный) слой. Включается
  // на уровне источника, потому что в других репозиториях `status: draft` — рабочая спецификация,
  // которую искать нужно. Только для платформенного слоя: личный слой тех же файлов не трогаем.
  exclude_drafts?: boolean;
  // WP-596 Ф10 п.5: удалять строки файлов, которых уже нет на диске (перенесены, удалены автором).
  // Без этого переиндексация их не трогает, и удалённые черновики остаются в общей выдаче.
  // Только для платформенного слоя; включается явно на источнике. Правка списка `exclude` тоже
  // делает ранее проиндексированные файлы «пропавшими» и удаляет их (если их не больше порога).
  // Порог --prune-max-ratio: 0 = никогда не чистить, 1 = без ограничения.
  prune_missing?: boolean;
}

const VALID_SOURCE_CLASSES: readonly SourceClass[] = ["methodology", "personal", "team", "public_user"];

// Два независимых признака черновика в репозитории автора (непересекающиеся множества на 29.10,
// в индексируемом наборе из 1226 файлов: 139 с категорией, 133 со `status`): фронтматтер `status`
// и строка `**Категория:**` с названием раздела клуба. Ни один не запасной для другого.
const DRAFT_STATUSES: readonly string[] = ["draft", "draft-internal"];
const DRAFT_CATEGORY_PREFIX = "черновики";
const CATEGORY_SCAN_LINES = 30;

export type DraftReason = "status" | "category";

export function draftReason(rawContent: string): DraftReason | null {
  const content = rawContent.replace(/^\uFEFF/, ""); // a BOM would hide the frontmatter from the `^---` match
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (frontmatter) {
    // parseDocument does not throw on malformed YAML: errors are collected and the file is
    // judged by the category line only (it stays indexed rather than silently vanishing).
    const doc = parseDocument(frontmatter[1]);
    const status = doc.errors.length === 0 ? doc.get("status") : undefined;
    if (typeof status === "string" && DRAFT_STATUSES.includes(status.trim().toLowerCase())) return "status";
  }
  for (const line of content.split(/\r?\n/, CATEGORY_SCAN_LINES)) {
    const category = line.match(/^\*\*Категория:\*\*\s*(.+)$/);
    if (category) return category[1].trim().toLowerCase().startsWith(DRAFT_CATEGORY_PREFIX) ? "category" : null;
  }
  return null;
}

/**
 * Источники, которые в платформенном слое ведёт только Worker (ежедневный проход
 * syncFullIngestSource по GitHub, FULL_INGEST_SOURCES в src/index.ts). Второй автор с другой
 * нарезкой фрагментов (префикс частей, нумерация повторных заголовков) переписывает строки
 * Worker'а, а тот каждую ночь заново качает FPF-Spec.md (WP-596 Ф14).
 */
export const SERVER_OWNED_SOURCES: readonly string[] = ["FPF", "SPF"];

/**
 * Проверяет весь набор конфигов сразу и собирает ВСЕ ошибки, а не падает на первой —
 * иначе исправление по одной source за прогон индексации (WP-596 Ф7, уточнение Codex).
 */
export function validateSourceConfigs(configs: SourceConfig[]): void {
  const errors: string[] = [];
  for (const config of configs) {
    if (!config.user_id && SERVER_OWNED_SOURCES.includes(config.source)) {
      errors.push(`"${config.source}": платформенный источник ведёт только Worker (ежедневный проход по GitHub); локальная индексация запрещена`);
    }
    if (!config.source_class || !VALID_SOURCE_CLASSES.includes(config.source_class)) {
      errors.push(
        `"${config.source}": source_class отсутствует или невалиден (ожидается одно из: ${VALID_SOURCE_CLASSES.join(", ")}), получено: ${JSON.stringify(config.source_class)}`
      );
    }
    if (!config.source_owner || config.source_owner.trim() === "") {
      errors.push(`"${config.source}": source_owner отсутствует или пуст`);
    }
    if (config.exclude_drafts !== undefined && typeof config.exclude_drafts !== "boolean") {
      errors.push(`"${config.source}": exclude_drafts должен быть true/false, получено: ${JSON.stringify(config.exclude_drafts)}`);
    }
    if (config.exclude_drafts && config.user_id) {
      errors.push(`"${config.source}": exclude_drafts применим только к платформенному слою (user_id задан — личный слой держит черновики)`);
    }
    if (config.prune_missing !== undefined && typeof config.prune_missing !== "boolean") {
      errors.push(`"${config.source}": prune_missing должен быть true/false, получено: ${JSON.stringify(config.prune_missing)}`);
    }
    if (config.prune_missing && config.user_id) {
      errors.push(`"${config.source}": prune_missing применим только к платформенному слою (user_id задан)`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Невалидные источники (${errors.length}):\n  - ${errors.join("\n  - ")}`);
  }
}

// --- OpenAI Embeddings (REST API) ---

async function getEmbeddings(
  apiKey: string,
  texts: string[]
): Promise<number[][]> {
  const MAX_RETRIES = 5;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        input: texts,
        model: EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIM,
      }),
    });

    if (response.status === 429) {
      const wait = Math.pow(2, attempt + 1) * 1000;
      console.log(`  Rate limited, waiting ${wait / 1000}s (attempt ${attempt + 1}/${MAX_RETRIES})...`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OpenAI Embeddings error: ${response.status} ${text}`);
    }

    const data = (await response.json()) as {
      data: { embedding: number[] }[];
    };
    return data.data.map((d) => d.embedding);
  }
  throw new Error("OpenAI Embeddings: max retries exceeded (rate limited)");
}

// --- File scanning ---

// An exclude pattern is a folder name with a slash: "docs/" is that folder at any
// depth, not "audit-docs/".
export function shouldSkip(filepath: string, extraExclude?: string[]): boolean {
  for (const pattern of SKIP_PATTERNS) {
    if (pattern.test(filepath)) return true;
  }
  if (extraExclude) {
    for (const pattern of extraExclude) {
      if (filepath.startsWith(pattern) || filepath.includes("/" + pattern)) return true;
    }
  }
  return false;
}

function scanMarkdownFiles(basePath: string, extraExclude?: string[]): { filepath: string; relative: string }[] {
  const results: { filepath: string; relative: string }[] = [];

  function walk(dir: string) {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const relPath = relative(basePath, fullPath);

      if (shouldSkip(relPath, extraExclude)) continue;

      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (extname(entry) === ".md" && stat.size > 0) {
        results.push({ filepath: fullPath, relative: relPath });
      }
    }
  }

  walk(basePath);
  return results;
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

// --- Hierarchical chunking for large files (unchanged from legacy ingest) ---

export function chunkLargeFile(
  content: string,
  filename: string
): { filename: string; content: string }[] {
  const chunks: { filename: string; content: string }[] = [];

  const titleMatch = content.match(/^#\s+(.+)/m);
  const docTitle = titleMatch ? titleMatch[1].trim() : "";

  const sections = content.split(/^(?=## )/m);

  for (const section of sections) {
    if (section.trim().length < 10) continue;

    const headerMatch = section.match(/^##\s+(.+)/m);
    const sectionName = headerMatch ? headerMatch[1].trim() : "_intro";

    if (section.length <= CHUNK_CHAR_LIMIT) {
      const prefix = docTitle ? `> ${docTitle} > ${sectionName}\n\n` : "";
      chunks.push({
        filename: `${filename}::${sectionName}`,
        content: prefix + section,
      });
    } else {
      const subsections = section.split(/^(?=### )/m);

      for (const subsection of subsections) {
        if (subsection.trim().length < 10) continue;

        const subMatch = subsection.match(/^###\s+(.+)/m);
        const subName = subMatch
          ? `${sectionName} > ${subMatch[1].trim()}`
          : sectionName;

        if (subsection.length <= CHUNK_CHAR_LIMIT) {
          const prefix = docTitle ? `> ${docTitle} > ${subName}\n\n` : "";
          chunks.push({
            filename: `${filename}::${subName}`,
            content: prefix + subsection,
          });
        } else {
          const paragraphs = subsection.split(/\n\n+/);
          let accumulator = "";
          let partIndex = 0;

          for (const para of paragraphs) {
            if (
              accumulator.length + para.length + 2 > CHUNK_CHAR_LIMIT &&
              accumulator.length > 0
            ) {
              const prefix = docTitle
                ? `> ${docTitle} > ${subName} (part ${++partIndex})\n\n`
                : "";
              chunks.push({
                filename: `${filename}::${subName}::part${partIndex}`,
                content: prefix + accumulator.trim(),
              });
              accumulator = "";
            }
            accumulator += (accumulator ? "\n\n" : "") + para;
          }

          if (accumulator.trim().length >= 10) {
            if (partIndex > 0) {
              const prefix = docTitle
                ? `> ${docTitle} > ${subName} (part ${++partIndex})\n\n`
                : "";
              chunks.push({
                filename: `${filename}::${subName}::part${partIndex}`,
                content: prefix + accumulator.trim(),
              });
            } else {
              const prefix = docTitle ? `> ${docTitle} > ${subName}\n\n` : "";
              chunks.push({
                filename: `${filename}::${subName}`,
                content: prefix + accumulator.trim(),
              });
            }
          }
        }
      }
    }
  }

  return chunks;
}

// --- Main ingestion (REFACTORED to public.knowledge_chunk) ---

export interface IngestOptions {
  // Only report what the draft purge would delete; nothing is deleted, nothing is indexed.
  dryRun?: boolean;
  // prune_missing refuses to run when more than this share of the already indexed files is missing
  // from the scan (a wrong path or a half-mounted directory looks exactly like that). Default 0.2.
  pruneMaxRatio?: number;
}

const DEFAULT_PRUNE_MAX_RATIO = 0.2;
const PRUNE_PREVIEW_NAMES = 20;

interface DraftSplit {
  kept: { filepath: string; relative: string }[];
  drafts: { relative: string; reason: DraftReason }[];
}

function splitDrafts(files: { filepath: string; relative: string }[]): DraftSplit {
  const split: DraftSplit = { kept: [], drafts: [] };
  for (const file of files) {
    const reason = draftReason(readFileSync(file.filepath, "utf-8"));
    if (reason) split.drafts.push({ relative: file.relative, reason });
    else split.kept.push(file);
  }
  return split;
}

// Names of the files whose rows are already in the database for this source and owner.
async function listIndexedFiles(
  sql: NeonQueryFunction<false, false>,
  source: string,
  accountId: string | null
): Promise<string[]> {
  const rows = (await sql`
    SELECT DISTINCT split_part(source_uri, '::', 1) AS filename
    FROM public.knowledge_chunk
    WHERE source = ${source}
      AND account_id IS NOT DISTINCT FROM ${accountId}::uuid`) as { filename: string }[];
  return rows.map((r) => r.filename);
}

// Rows of the named files: the file itself and its "::section" chunks. Callers pass an explicit list
// (drafts found by the scan, or files proven missing by prune_missing), never an open-ended condition.
async function deleteFileRows(
  sql: NeonQueryFunction<false, false>,
  source: string,
  accountId: string | null,
  draftFilenames: string[],
  dryRun: boolean
): Promise<number> {
  if (draftFilenames.length === 0) return 0;
  const rows = (dryRun
    ? await sql`
        SELECT source_uri FROM public.knowledge_chunk
        WHERE source = ${source}
          AND account_id IS NOT DISTINCT FROM ${accountId}::uuid
          AND split_part(source_uri, '::', 1) = ANY(${draftFilenames}::text[])`
    : await sql`
        DELETE FROM public.knowledge_chunk
        WHERE source = ${source}
          AND account_id IS NOT DISTINCT FROM ${accountId}::uuid
          AND split_part(source_uri, '::', 1) = ANY(${draftFilenames}::text[])
        RETURNING source_uri`) as unknown[];
  return rows.length;
}

export async function ingestSource(
  config: SourceConfig,
  sql: NeonQueryFunction<false, false>,
  apiKey: string,
  options: IngestOptions = {}
): Promise<number> {
  const { source, source_type, path: basePath, source_class, source_owner } = config;
  // Personal vs platform: use user_id from config if present
  const collectionKind = config.user_id ? 'personal' : 'platform';
  const accountId: string | null = config.user_id ?? null;

  const resolvedPath = basePath.replace("~", process.env.HOME || "");
  if (!existsSync(resolvedPath)) {
    console.error(`  Path not found: ${resolvedPath}`);
    return 0;
  }

  // Read before the scan: a file another run indexes after this point can never count as "missing".
  const indexedBefore = config.prune_missing ? await listIndexedFiles(sql, source, accountId) : [];

  console.log(`\n  Scanning ${resolvedPath}...`);
  let files = scanMarkdownFiles(resolvedPath, config.exclude);
  console.log(`  Found ${files.length} markdown files`);
  const scannedNames = new Set(files.map((f) => f.relative));
  const dryRun = options.dryRun === true;

  if (config.exclude_drafts) {
    const { kept, drafts } = splitDrafts(files);
    const byStatus = drafts.filter((d) => d.reason === "status").length;
    console.log(`  Drafts excluded: ${drafts.length} (status: ${byStatus}, category: ${drafts.length - byStatus})`);
    const purged = await deleteFileRows(sql, source, accountId, drafts.map((d) => d.relative), dryRun);
    console.log(`  ${dryRun ? "Would delete" : "Deleted"} ${purged} already-indexed draft rows`);
    files = kept;
  }

  if (config.prune_missing) {
    const missing = indexedBefore.filter((name) => !scannedNames.has(name));
    const maxRatio = options.pruneMaxRatio ?? DEFAULT_PRUNE_MAX_RATIO;
    if (indexedBefore.length > 0 && missing.length / indexedBefore.length > maxRatio) {
      console.error(
        `  ⛔ prune_missing skipped for [${source}]: ${missing.length} of ${indexedBefore.length} indexed files are missing ` +
        `from the scan (limit ${Math.round(maxRatio * 100)}%). Check the path and exclude list, then re-run with --prune-max-ratio.`
      );
    } else {
      const deleted = await deleteFileRows(sql, source, accountId, missing, dryRun);
      console.log(`  ${dryRun ? "Would delete" : "Deleted"} ${deleted} rows of ${missing.length} files that are no longer on disk`);
      if (dryRun && missing.length > 0) console.log(`  Missing (first ${PRUNE_PREVIEW_NAMES}): ${missing.slice(0, PRUNE_PREVIEW_NAMES).join(", ")}`);
    }
  }

  if (dryRun) return 0;
  if (files.length === 0) return 0;

  // Read files and compute hashes (chunk large files)
  const documents: { filename: string; content: string; hash: string; parentFile?: string; isParent?: boolean }[] = [];
  const blankFiles: string[] = [];
  for (const file of files) {
    const content = readFileSync(file.filepath, "utf-8");
    if (content.trim().length < 10) {
      blankFiles.push(file.relative);
      continue;
    }

    if (content.length > LARGE_FILE_THRESHOLD) {
      const chunks = chunkLargeFile(content, file.relative);
      const parentHash = contentHash(content);
      const sizeKB = (content.length / 1024).toFixed(0);
      const warn = content.length > VERY_LARGE_WARNING ? " ⚠️  consider splitting" : "";
      console.log(`  ${file.relative}: large file (${sizeKB}KB) → ${chunks.length} chunks + parent${warn}`);

      documents.push({
        filename: file.relative,
        content,
        hash: parentHash,
        isParent: true,
      });

      // Dedupe chunk filenames — markdown файлы могут иметь повторяющиеся
      // заголовки (`## Источники` 7×) → одинаковые chunk filenames → нарушение
      // unique index. Suffix #N для дубликатов.
      const seen = new Map<string, number>();
      for (const chunk of chunks) {
        let chunkFilename = chunk.filename;
        const count = seen.get(chunkFilename) ?? 0;
        if (count > 0) {
          chunkFilename = `${chunk.filename}#${count + 1}`;
        }
        seen.set(chunk.filename, count + 1);
        documents.push({
          filename: chunkFilename,
          content: chunk.content,
          hash: contentHash(chunk.content),
          parentFile: file.relative,
        });
      }
    } else {
      documents.push({
        filename: file.relative,
        content,
        hash: contentHash(content),
      });
    }
  }

  // A file emptied in place is still on disk, so prune_missing never sees it.
  const blankRows = await deleteFileRows(sql, source, accountId, blankFiles, false);
  if (blankRows > 0) console.log(`  Deleted ${blankRows} rows of files that are now blank`);

  console.log(`  ${documents.length} documents to process`);

  // Check existing hashes for this source + owner
  const existingRows = await sql`
    SELECT source_uri, content_hash
    FROM public.knowledge_chunk
    WHERE source = ${source}
      AND account_id IS NOT DISTINCT FROM ${accountId}::uuid
  ` as { source_uri: string; content_hash: string }[];
  const existingHashes = new Map<string, string>();
  for (const row of existingRows) {
    existingHashes.set(row.source_uri, row.content_hash);
  }

  // Filter to new/changed
  const initialChanged = documents.filter((d) => existingHashes.get(d.filename) !== d.hash);

  // Если изменился parent OR хотя бы один его chunk → все chunks этого parent должны быть
  // переинсёрчены (DELETE сметает все, иначе rows просто исчезнут).
  const dirtyParents = new Set<string>();
  for (const d of initialChanged) {
    if (d.isParent) dirtyParents.add(d.filename);
    if (d.parentFile) dirtyParents.add(d.parentFile);
  }

  // A file that used to be split into sections and now fits in one row keeps its old "::section"
  // rows until it is written again (WP-581: Russian sections stayed next to the shorter English
  // edition), so such a file counts as changed even when its own hash matches.
  const filesWithSectionRows = new Set(
    existingRows.filter((r) => r.source_uri.includes("::")).map((r) => r.source_uri.split("::")[0])
  );

  const toIndex = documents.filter((d) => {
    if (dirtyParents.has(d.filename) || (d.parentFile && dirtyParents.has(d.parentFile))) return true;
    if (!d.isParent && !d.parentFile && filesWithSectionRows.has(d.filename)) return true;
    return existingHashes.get(d.filename) !== d.hash;
  });

  const unchanged = documents.length - toIndex.length;
  if (unchanged > 0) console.log(`  ${unchanged} unchanged (skipped)`);
  if (toIndex.length === 0) {
    console.log(`  Nothing to index`);
    return 0;
  }

  console.log(`  Indexing ${toIndex.length} documents...`);

  const changedParents = dirtyParents;
  const standaloneChanged = toIndex.filter((d) => !d.parentFile && !d.isParent).map((d) => d.filename);

  // Compute embeddings for every chunk BEFORE touching the DB. Delete+insert for a
  // unit only happens once its replacement rows are fully ready in memory, so an
  // interruption can never leave a document deleted without its replacement
  // (WP-443 review: critical — DELETE→INSERT was not transactional).
  const chunks = toIndex.filter((d) => !d.isParent);
  const embeddingByFilename = new Map<string, number[]>();
  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const batch = chunks.slice(i, i + BATCH_SIZE);
    const texts = batch.map((d) => d.content.slice(0, CHUNK_CHAR_LIMIT));
    const embeddings = await getEmbeddings(apiKey, texts);
    batch.forEach((doc, j) => embeddingByFilename.set(doc.filename, embeddings[j]));
    if (i + BATCH_SIZE < chunks.length) {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  console.log(`  ${chunks.length} embeddings computed`);

  // documents (not toIndex) so a parent whose own content is unchanged but whose
  // children were re-chunked can still be re-inserted after the cascade delete below.
  const parentByFilename = new Map(documents.filter((d) => d.isParent).map((d) => [d.filename, d]));
  let posCounter: Record<string, number> = {};
  let indexed = 0;

  const chunkInsert = (
    doc: (typeof chunks)[number],
    pos: number,
    parentUuid: string | null
  ) => sql`
    INSERT INTO public.knowledge_chunk (
      chunk_id, document_path, paragraph_pos, content_hash, hash,
      source, source_uri, source_kind, collection_kind, account_id,
      source_class, source_owner,
      content, embedding, parent_chunk_id, indexed_at
    )
    VALUES (
      ${`${doc.filename}::p${pos}`}, ${doc.filename}, ${pos}, ${doc.hash}, ${doc.hash},
      ${source}, ${doc.filename}, ${source_type}, ${collectionKind}, ${accountId}::uuid,
      ${source_class}, ${source_owner},
      ${doc.content}, ${`[${embeddingByFilename.get(doc.filename)!.join(",")}]`}::vector,
      ${parentUuid}::uuid, NOW()
    )
    ON CONFLICT (source_uri, source, COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid))
    DO UPDATE SET content = EXCLUDED.content, embedding = EXCLUDED.embedding,
      content_hash = EXCLUDED.content_hash, hash = EXCLUDED.hash,
      parent_chunk_id = EXCLUDED.parent_chunk_id, indexed_at = EXCLUDED.indexed_at,
      source_class = EXCLUDED.source_class, source_owner = EXCLUDED.source_owner
    RETURNING chunk_uuid
  `;

  // Serializes concurrent ingest runs against the same unit (source + parent/standalone
  // file): the lock is transaction-scoped, so a second process's DELETE+INSERT for the
  // same unit waits for the first to commit instead of interleaving with it.
  const unitLock = (unitKey: string) => sql`SELECT pg_advisory_xact_lock(hashtext(${source + '::' + unitKey}))`;

  const failedUnits: string[] = [];

  for (const parentFile of changedParents) {
    const parent = parentByFilename.get(parentFile);
    const ownChunks = chunks.filter((d) => d.parentFile === parentFile);
    const deleteQuery = sql`
      DELETE FROM public.knowledge_chunk
      WHERE source = ${source}
        AND account_id IS NOT DISTINCT FROM ${accountId}::uuid
        AND (source_uri = ${parentFile} OR starts_with(source_uri, ${parentFile + '::'}))
    `;

    const inserts: ReturnType<typeof sql>[] = [];
    const parentUuid = parent ? randomUUID() : null;
    if (parent) {
      inserts.push(sql`
        INSERT INTO public.knowledge_chunk (
          chunk_uuid, chunk_id, document_path, paragraph_pos, content_hash, hash,
          source, source_uri, source_kind, collection_kind, account_id,
          source_class, source_owner,
          content, embedding, indexed_at
        )
        VALUES (
          ${parentUuid}::uuid, ${`${parent.filename}::p0`}, ${parent.filename}, 0, ${parent.hash}, ${parent.hash},
          ${source}, ${parent.filename}, ${source_type}, ${collectionKind}, ${accountId}::uuid,
          ${source_class}, ${source_owner},
          ${parent.content}, NULL, NOW()
        )
      `);
    }
    for (const doc of ownChunks) {
      const pos = (posCounter[parentFile] ?? 0) + 1;
      posCounter[parentFile] = pos;
      inserts.push(chunkInsert(doc, pos, parentUuid));
    }

    try {
      await sql.transaction([unitLock(parentFile), deleteQuery, ...inserts]);
    } catch (err) {
      console.error(`  [ingest] unit "${parentFile}" failed, skipping: ${(err as Error).message}`);
      failedUnits.push(parentFile);
      continue;
    }
    indexed += ownChunks.length + (parent ? 1 : 0);
    console.log(`  ${indexed}/${toIndex.length} indexed (unit: ${parentFile})`);
  }

  for (const filename of standaloneChanged) {
    const doc = chunks.find((d) => d.filename === filename && !d.parentFile)!;
    const deleteQuery = sql`
      DELETE FROM public.knowledge_chunk
      WHERE source = ${source}
        AND account_id IS NOT DISTINCT FROM ${accountId}::uuid
        AND (source_uri = ${filename} OR starts_with(source_uri, ${filename + '::'}))
    `;
    const pos = (posCounter[filename] ?? 0) + 1;
    posCounter[filename] = pos;

    try {
      await sql.transaction([unitLock(filename), deleteQuery, chunkInsert(doc, pos, null)]);
    } catch (err) {
      console.error(`  [ingest] unit "${filename}" failed, skipping: ${(err as Error).message}`);
      failedUnits.push(filename);
      continue;
    }
    indexed += 1;
    console.log(`  ${indexed}/${toIndex.length} indexed`);
  }

  if (failedUnits.length > 0) {
    console.error(`  [ingest] ${failedUnits.length} unit(s) failed for source "${source}": ${failedUnits.join(", ")}`);
  }

  return indexed;
}

// --- CLI ---

// Every `--exclude <pattern>` in single-source mode, in order. selective-reindex.sh runs one source
// at a time through this mode, so without the flag the nightly path ignored a source's exclude list
// (WP-581, 2026-12-15: the template indexed its docs/ twice).
export function parseExcludeArgs(args: string[]): string[] {
  const patterns: string[] = [];
  args.forEach((arg, i) => {
    if (arg !== "--exclude") return;
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      console.error("--exclude expects a pattern");
      process.exit(1);
    }
    patterns.push(value);
  });
  return patterns;
}

function parsePruneMaxRatio(args: string[]): number | undefined {
  const idx = args.indexOf("--prune-max-ratio");
  if (idx === -1) return undefined;
  const ratio = Number(args[idx + 1]);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    console.error(`--prune-max-ratio expects a number from 0 to 1, got: ${args[idx + 1]}`);
    process.exit(1);
  }
  return ratio;
}

async function main() {
  const args = process.argv.slice(2);
  const pruneMaxRatio = parsePruneMaxRatio(args);

  const env: Record<string, string> = {
    DATABASE_URL: process.env.DATABASE_URL || "",
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
  };

  const devVarsPath = join(__dirname, "../.dev.vars");
  if (existsSync(devVarsPath)) {
    const vars = readFileSync(devVarsPath, "utf-8");
    for (const line of vars.split("\n")) {
      const match = line.match(/^(\w+)\s*=\s*(.+)$/);
      if (match) env[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
    }
  }

  if (!env.DATABASE_URL || !env.OPENAI_API_KEY) {
    console.error("Missing env vars: DATABASE_URL, OPENAI_API_KEY");
    console.error("Set them in environment or in .dev.vars file");
    process.exit(1);
  }

  const sql = neon(env.DATABASE_URL);

  if (args.includes("--config")) {
    const configPath = args[args.indexOf("--config") + 1];
    const configs: SourceConfig[] = JSON.parse(readFileSync(configPath, "utf-8"));
    // WP-596 Ф7: валидировать ВЕСЬ набор до первого ingestSource() — источник без
    // class/owner не проходит молча, и ошибка показывает все невалидные source сразу,
    // не по одной за прогон.
    validateSourceConfigs(configs);
    console.log(`Ingesting ${configs.length} sources from ${configPath}`);
    let total = 0;
    const failedSources: string[] = [];
    for (const config of configs) {
      console.log(`\n[${config.source}] (${config.source_type})`);
      try {
        total += await ingestSource(config, sql, env.OPENAI_API_KEY, { dryRun: args.includes("--dry-run"), pruneMaxRatio });
      } catch (err) {
        console.error(`  [ingest] source "${config.source}" failed, skipping: ${(err as Error).message}`);
        failedSources.push(config.source);
      }
    }
    console.log(`\nDone. Total indexed: ${total}`);
    if (failedSources.length > 0) {
      console.error(`Failed sources: ${failedSources.join(", ")}`);
    }
  } else {
    const sourceIdx = args.indexOf("--source");
    const typeIdx = args.indexOf("--type");
    const pathIdx = args.indexOf("--path");

    const classIdx = args.indexOf("--class");
    const ownerIdx = args.indexOf("--owner");

    if (sourceIdx === -1 || typeIdx === -1 || pathIdx === -1 || classIdx === -1 || ownerIdx === -1) {
      console.error("Usage: npx tsx scripts/ingest.ts --source NAME --type pack|guides|ds --path /path/to/repo --class methodology|personal|team|public_user --owner OWNER");
      console.error("       npx tsx scripts/ingest.ts --config scripts/sources.json");
      process.exit(1);
    }

    const uidIdx = args.indexOf("--user-id");
    const userId: string | undefined = uidIdx !== -1 ? args[uidIdx + 1] : undefined;

    const exclude = parseExcludeArgs(args);
    const config: SourceConfig = {
      source: args[sourceIdx + 1],
      source_type: args[typeIdx + 1] as "pack" | "guides" | "ds",
      path: args[pathIdx + 1],
      user_id: userId,
      source_class: args[classIdx + 1] as SourceClass,
      source_owner: args[ownerIdx + 1],
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(args.includes("--exclude-drafts") ? { exclude_drafts: true } : {}),
      ...(args.includes("--prune-missing") ? { prune_missing: true } : {}),
    };
    validateSourceConfigs([config]);

    // Guard: block platform ingest when path is covered by a personal source config
    const personalConfigPath = join(__dirname, "sources-personal.json");
    if (!userId && existsSync(personalConfigPath)) {
      const home = process.env.HOME;
      if (!home) {
        console.error("⛔ HOME env var is not set — cannot resolve ~/paths for personal-source guard. Aborting.");
        process.exit(1);
      }
      const personalSources: SourceConfig[] = JSON.parse(readFileSync(personalConfigPath, "utf-8"));
      const normalize = (p: string) => (p.endsWith("/") ? p : p + "/");
      const resolvedPath = normalize(config.path.replace("~/", home + "/"));
      const covered = personalSources.find((s) => {
        const sPath = normalize(s.path.replace("~/", home + "/"));
        return resolvedPath.startsWith(sPath) || sPath.startsWith(resolvedPath);
      });
      if (covered) {
        console.error(`⛔ GUARD: "${config.path}" покрыт personal-источником "${covered.source}" (sources-personal.json).`);
        console.error(`   Добавь --user-id ${covered.user_id} чтобы индексировать как personal.`);
        console.error(`   Без --user-id данные будут записаны как platform (видны всем) — это ошибка для личного контента.`);
        process.exit(1);
      }
    }

    const dryRun = args.includes("--dry-run");
    if (args.includes("--clean") && dryRun) {
      console.log("--dry-run: --clean skipped, nothing is deleted");
    } else if (args.includes("--clean")) {
      const cleanAccountId: string | null = userId ?? null;
      const deleted = await sql`
        DELETE FROM public.knowledge_chunk
        WHERE source = ${config.source}
          AND account_id IS NOT DISTINCT FROM ${cleanAccountId}::uuid
      `;
      console.log(`Cleaned ${(deleted as any).length ?? 0} old entries for [${config.source}]`);
    }

    console.log(`Ingesting [${config.source}] (${config.source_type}) from ${config.path}`);
    const count = await ingestSource(config, sql, env.OPENAI_API_KEY, { dryRun, pruneMaxRatio });
    console.log(`\nDone. Indexed: ${count}`);
  }
}

const isDirectRun = process.argv[1]?.endsWith("ingest.ts") || process.argv[1]?.endsWith("ingest.js");
if (isDirectRun) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
