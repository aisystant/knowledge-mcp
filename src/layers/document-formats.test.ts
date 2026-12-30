/** The reader against the examples shared with the other programs that read these tables. */
import { describe, expect, it } from "vitest";
import examples from "../test-support/document-formats-examples.json";
import { FormatError, documentFormat, parseFormats, type FormatsDescription } from "./document-formats.js";

type DocumentName = Parameters<typeof documentFormat>[0];

describe("document formats: shared examples", () => {
  it.each(examples.columns)("columns: $name", ({ document, header, fields }) => {
    const format = documentFormat(document as DocumentName);
    expect(header.map(cell => format.field(cell))).toEqual(fields);
  });

  it.each(examples.positions)("positions: $name", ({ document, header, positions }) => {
    expect(Object.fromEntries(documentFormat(document as DocumentName).positions(header))).toEqual(positions);
  });

  it.each(examples.refused)("refused: $name", example => {
    expect(() => parseFormats(example.formats as FormatsDescription)).toThrow(FormatError);
  });
});
