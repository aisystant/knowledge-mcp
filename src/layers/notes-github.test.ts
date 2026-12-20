import { describe, expect, it } from "vitest";
import { directoryFileNames } from "./notes-github.js";

const entry = (name: string, type = "file") => ({ name, type });

describe("directoryFileNames", () => {
  it("keeps only files", async () => {
    expect(await directoryFileNames(Response.json([entry("a.md"), entry("sub", "dir"), entry("link", "symlink")]))).toEqual(["a.md"]);
  });

  it("gives no list when GitHub fails or hides the directory, answers for a file, or may have cut the directory", async () => {
    for (const status of [404, 500]) expect(await directoryFileNames(new Response("", { status }))).toBeNull();
    expect(await directoryFileNames(Response.json(entry("a.md")))).toBeNull();
    expect(await directoryFileNames(Response.json(Array.from({ length: 1000 }, (_, i) => entry(`${i}.md`))))).toBeNull();
  });
});
