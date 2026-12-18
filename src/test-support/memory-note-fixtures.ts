// A fictional note v2 proposal shared by the memory note tests (WP-589 F29).
export const NOTE_ID = "mem_01M9GDD11C4H976P6ZR942YMD2";

export function proposalText(over: { header?: string; body?: string } = {}): string {
  const header = [
    "schema_version: 2", `id: ${NOTE_ID}`, 'name: "Проверка записи из окна"', 'description: "Вымышленная заметка для пробы"',
    "type: lesson", "horizon: warm", "domains: [проба]", "status: active", ...(over.header ? [over.header] : []),
  ];
  return ["---", ...header, "---", "", over.body ?? "Выдуманный факт для испытания записи."].join("\n");
}
