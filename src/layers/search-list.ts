/**
 * The person's search list (WP-589 F31 slice 2, part 3; DP.ARCH.015 §3.4; migration 043).
 *
 * A connected source may be indexed or served only while it is on this list. The GitHub
 * connection service creates sources without a list row, so they stay out until the person acts.
 * One predicate, SEARCHABLE, is the only rule: every boundary that indexes or serves a personal
 * source uses it. Technical uses of `active` (scope provisioning, delete snapshot) do not.
 */
import type { personalDb } from "./personal.js";
import { getKnowledgeSchema, KNOWLEDGE_TABLES } from "../utils/db.js";

type Sql = ReturnType<typeof personalDb>;

export function searchListTable(env: Parameters<typeof getKnowledgeSchema>[0]): string {
  return KNOWLEDGE_TABLES.source_search_list(getKnowledgeSchema(env));
}

/** The list table in the same schema as a qualified user_sources table name. */
export function searchListTableFor(userSourcesTable: string): string {
  const dot = userSourcesTable.lastIndexOf(".");
  return `${dot < 0 ? "" : userSourcesTable.slice(0, dot + 1)}source_search_list`;
}

/** Reason given when an active source is refused because it is not on the person's search list. */
export const NOT_ON_SEARCH_LIST = "not_on_search_list";

/**
 * Whether the user's source row exists and is searchable now. Used where a skip must be told
 * apart from an unknown source; the boundaries themselves use searchableCondition in their own
 * statement, so this read never decides access on its own.
 */
export async function searchState(
  sql: Sql,
  userSourcesTable: string,
  userId: string,
  source: string,
): Promise<"searchable" | "not_on_search_list" | "inactive" | "unknown"> {
  const rows = await sql`
    SELECT user_source.active,
      ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))} AS searchable
    FROM ${sql.unsafe(userSourcesTable)} AS user_source
    WHERE user_source.user_id = ${userId} AND user_source.source = ${source}
    LIMIT 1
  `;
  if (rows.length === 0) return "unknown";
  if (rows[0].searchable === true) return "searchable";
  return rows[0].active === true ? "not_on_search_list" : "inactive";
}

/**
 * SQL condition, true when the user_sources row aliased `alias` is technically active and on the
 * person's search list. `listed` rows match only by the immutable repository id; name matching is
 * kept for legacy rows that never had an id. A legacy row stops matching once its confirmation
 * date has passed. `now()` is fixed for a transaction, so one transaction gets one answer.
 * An id match ignores the names on purpose: the repository id is the identity, so a listing
 * follows its repository through renames even while the list row still shows an older name.
 * `alias` and `listTable` are code constants, never user input.
 */
export function searchableCondition(alias: string, listTable: string): string {
  return `(${alias}.active = true AND EXISTS (
    SELECT 1 FROM ${listTable} search_list
    WHERE search_list.user_id = ${alias}.user_id
      AND (
        (search_list.github_repository_id IS NOT NULL
          AND search_list.github_repository_id = ${alias}.github_repository_id)
        OR (search_list.github_repository_id IS NULL AND search_list.state = 'legacy_pending'
          AND search_list.source = ${alias}.source)
      )
      AND (search_list.state = 'listed'
        OR (search_list.state = 'legacy_pending'
          AND (search_list.confirmation_due_at IS NULL OR search_list.confirmation_due_at > now())))
  ))`;
}

/**
 * Statement that puts a repository on the search list as an explicit act of the person, for use
 * inside the same transaction as the activation and the job (connect_source, connect_team_source).
 * A legacy row of the same repository (by id, or by name when it had no id) becomes `listed`
 * and gets the id. The repository id must be verified by the caller.
 */
export function listSourceStatements(
  sql: Sql,
  listTable: string,
  userId: string,
  source: string,
  repositoryId: string,
) {
  return [
    // A legacy row kept by name (the source had no id when the list was introduced) is bound to
    // the verified id now, unless a row with that id already exists.
    sql`
      UPDATE ${sql.unsafe(listTable)} AS legacy
      SET github_repository_id = ${repositoryId}::bigint
      WHERE legacy.user_id = ${userId} AND legacy.source = ${source}
        AND legacy.github_repository_id IS NULL AND legacy.state = 'legacy_pending'
        AND NOT EXISTS (
          SELECT 1 FROM ${sql.unsafe(listTable)} bound
          WHERE bound.user_id = ${userId} AND bound.github_repository_id = ${repositoryId}::bigint
        )
    `,
    sql`
      INSERT INTO ${sql.unsafe(listTable)} AS listing (user_id, github_repository_id, source, state, listed_at)
      VALUES (${userId}, ${repositoryId}::bigint, ${source}, 'listed', now())
      ON CONFLICT (user_id, github_repository_id) WHERE github_repository_id IS NOT NULL
      DO UPDATE SET state = 'listed', source = EXCLUDED.source,
        listed_at = COALESCE(listing.listed_at, now()),
        confirmation_due_at = NULL
    `,
    // A legacy row of this name left over because an id-bound row already existed: the explicit
    // listing replaces it, so no second row keeps matching a recreated source by name.
    sql`
      DELETE FROM ${sql.unsafe(listTable)}
      WHERE user_id = ${userId} AND source = ${source}
        AND github_repository_id IS NULL AND state = 'legacy_pending'
    `,
  ];
}
