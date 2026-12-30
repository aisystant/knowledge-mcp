/**
 * Column names of the WP registry and the week plan.
 *
 * document-formats.json is a copy: the IWE template owns the file, and
 * scripts/document-formats.sh compares and updates the copy. How a header cell is compared is
 * written in "rules" of the file. The examples in src/test-support come from the template too, so
 * this reader and the programs on a person's computer understand the same headers.
 */
import description from "./document-formats.json";

const FORMAT_VERSION = 1;

export interface DocumentDescription {
  columns: Record<string, string[]>;
  columns_with_note?: string[];
}

export interface FormatsDescription {
  format_version?: number;
  documents: Record<string, DocumentDescription>;
}

function cellKey(cell: string): string {
  return cell.replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** The description of the formats cannot be used. */
export class FormatError extends Error {}

/** Names of the columns of one document. */
export class DocumentFormat {
  private readonly fields = new Map<string, string>();
  private readonly noted: ReadonlyArray<string>;

  constructor({ columns, columns_with_note: withNote = [] }: DocumentDescription) {
    for (const [field, names] of Object.entries(columns)) {
      for (const name of names) {
        const key = cellKey(name);
        if (!key) throw new FormatError(`empty name of the column ${field}`);
        if ((this.fields.get(key) ?? field) !== field) throw new FormatError(`the name "${name}" belongs to two columns`);
        this.fields.set(key, field);
      }
    }
    const unknown = withNote.filter(field => !Object.hasOwn(columns, field));
    if (unknown.length > 0) throw new FormatError(`columns_with_note has columns that are not described: ${unknown.join(", ")}`);
    this.noted = [...this.fields].filter(([, field]) => withNote.includes(field)).map(([key]) => key);
  }

  /** The field a header cell names, or null: an unknown name is never guessed. */
  field(cell: string): string | null {
    const key = cellKey(cell);
    const name = this.fields.has(key)
      ? key
      : this.noted.find(noted => key.startsWith(noted) && !/^[\p{L}\p{N}]/u.test(key.slice(noted.length)));
    return name === undefined ? null : this.fields.get(name) ?? null;
  }

  /** Index of each known column; of two columns with one field the left one counts. */
  positions(header: string[]): Map<string, number> {
    const found = new Map<string, number>();
    header.forEach((cell, index) => {
      const field = this.field(cell);
      if (field !== null && !found.has(field)) found.set(field, index);
    });
    return found;
  }
}

export function parseFormats(formats: FormatsDescription): Map<string, DocumentFormat> {
  if (formats.format_version !== FORMAT_VERSION) {
    throw new FormatError(`format_version ${formats.format_version}, expected ${FORMAT_VERSION}`);
  }
  return new Map(Object.entries(formats.documents).map(([name, document]) => [name, new DocumentFormat(document)]));
}

const formats = parseFormats(description);

export function documentFormat(name: keyof typeof description.documents): DocumentFormat {
  return formats.get(name)!;
}
