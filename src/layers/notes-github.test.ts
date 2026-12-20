import { describe, expect, it } from "vitest";
import { directoryFileNames } from "./notes-github.js";

const entry = (name: string, type = "file") => ({ name, type });

describe("directoryFileNames", () => {
  it("keeps only files", async () => {
    expect(await directoryFileNames(Response.json([entry("a.md"), entry("sub", "dir"), entry("link", "symlink"), entry("module", "submodule")]))).toEqual(["a.md"]);
  });

  it("gives no list when GitHub fails or hides the directory, answers for a file, or may have cut the directory", async () => {
    for (const status of [404, 500]) expect(await directoryFileNames(new Response("", { status }))).toBeNull();
    expect(await directoryFileNames(Response.json(entry("a.md")))).toBeNull();
    expect(await directoryFileNames(Response.json(Array.from({ length: 1000 }, (_, i) => entry(`${i}.md`))))).toBeNull();
  });

  it.each([
    ["null", null], ["a string", "a.md"], ["no name", { type: "file" }], ["an empty name", entry("")], ["no type", { name: "b.md" }],
    ["an empty type", entry("b.md", "")], ["an unknown type", entry("b.md", "blob")], ["a blank name", entry(" ")], ["a path as a name", entry("a/b.md")],
    ["the directory itself", entry(".", "dir")], ["the parent directory", entry("..", "dir")], ["the parent as a file", entry("..")],
  ])("gives no list when an entry is malformed: %s", async (_case, malformed) => {
    expect(await directoryFileNames(Response.json([entry("a.md"), malformed]))).toBeNull();
  });
});
