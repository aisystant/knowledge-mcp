// A fictional note v2 proposal shared by the memory note tests (WP-589 F29).
export const NOTE_ID = "mem_01M9GDD11C4H976P6ZR942YMD2";

export function proposalText(over: { header?: string; body?: string } = {}): string {
  const header = [
    "schema_version: 2", `id: ${NOTE_ID}`, 'name: "Проверка записи из окна"', 'description: "Вымышленная заметка для пробы"',
    "type: lesson", "horizon: warm", "domains: [проба]", "status: active", ...(over.header ? [over.header] : []),
  ];
  return ["---", ...header, "---", "", over.body ?? "Выдуманный факт для испытания записи."].join("\n");
}

/** A fictional note as it lies in the store, hot and active unless told otherwise. */
export function storedNoteText(over: {
  source: string; version?: number; name?: string; description?: string; horizon?: string; status?: string;
}): string {
  return ["---", "schema_version: 2", `id: ${NOTE_ID}`, `name: ${JSON.stringify(over.name ?? "Выдуманная заметка")}`,
    `description: ${JSON.stringify(over.description ?? "Выдуманное описание")}`, "type: lesson", `horizon: ${over.horizon ?? "hot"}`,
    `status: ${over.status ?? "active"}`, `version: ${over.version ?? 1}`, "created_at: 2026-12-18T07:00:00.000Z",
    'author: { agent: "test-window", host: "platform" }', `source: ${over.source}`, "---", "Выдуманное тело.", ""].join("\n");
}
