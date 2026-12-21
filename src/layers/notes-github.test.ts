import { describe, expect, it, vi } from "vitest";
import { classifyNoteRead, createNoteFileAccessFactory, directoryFileNames } from "./notes-github.js";
import type { PersonalEnv, UserContext } from "./personal.js";

vi.mock("./personal.js", async importOriginal => ({
  ...await importOriginal<typeof import("./personal.js")>(),
  getInstallationToken: async () => "token",
}));

const entry = (name: string, type = "file") => ({ name, type });

describe("directoryFileNames", () => {
  it("keeps files and links, so a link is read and refused instead of quietly skipped", async () => {
    expect(await directoryFileNames(Response.json([entry("a.md"), entry("sub", "dir"), entry("link.md", "symlink"), entry("module", "submodule")])))
      .toEqual(["a.md", "link.md"]);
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

describe("classifyNoteRead", () => {
  const path = "notes/a--mem_01M9GDD11C4H976P6ZR942YMD2.md";
  const encode = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  // `git hash-object` of "Заметка\n" and of the link text "../secret.md".
  const NOTE = "Заметка\n";
  const NOTE_SHA = "77e41d0d324947d4c5f32e129a7308d2ba1b3506";
  const LINK_SHA = "273ae2481b506e4abc50e8a347e7c9e34f786758";
  const BOM_CRLF_SHA = "29dae12bc4ae41c533e7f58cd99259d137192ad6";
  const file = { type: "file", path, sha: NOTE_SHA, encoding: "base64", content: encode(NOTE) };

  it("reads a regular file at the requested path", async () => {
    expect(await classifyNoteRead(file, path)).toEqual({ state: "exists", sha: NOTE_SHA, content: NOTE });
    expect(await classifyNoteRead({ ...file, encoding: "none", content: "" }, path)).toEqual({ state: "too_large" });
  });

  it("reads the sha in upper case, and keeps CRLF and the BOM byte for byte", async () => {
    expect(await classifyNoteRead({ ...file, sha: NOTE_SHA.toUpperCase() }, path)).toEqual({ state: "exists", sha: NOTE_SHA.toUpperCase(), content: NOTE });
    // `git hash-object` of "\uFEFFа\r\nб\r\n".
    const text = "\uFEFFа\r\nб\r\n";
    expect(await classifyNoteRead({ ...file, sha: BOM_CRLF_SHA, content: encode(text) }, path))
      .toEqual({ state: "exists", sha: BOM_CRLF_SHA, content: text });
  });

  it.each([
    // GitHub's answer for a link to a file: the requested path, type "file", the linked content, the link's sha.
    ["a link GitHub follows", { ...file, sha: LINK_SHA, content: encode("секрет из другого файла\n") }],
    ["content that does not match its sha", { ...file, content: encode("Заметка изменена\n") }],
    ["a link GitHub does not follow", { type: "symlink", path, sha: LINK_SHA, target: "../secret.md" }],
    ["another path", { ...file, path: "notes/b.md" }],
    ["no type", { ...file, type: undefined }],
    ["a directory listing", [file]],
    ["no body", null],
  ])("does not read %s as the note", async (_case, body) => {
    expect(await classifyNoteRead(body, path)).toEqual({ state: "unavailable" });
  });
});

describe("listFileNames of a note directory", () => {
  const ctx = {
    userId: "u1", sourceNames: ["PD-memory"],
    sources: [{ source: "PD-memory", githubOwner: "tester", githubRepo: "PD-memory", pathPrefix: "" }],
  } as unknown as UserContext;
  const repo = "https://api.github.com/repos/tester/PD-memory";
  const HEAD = "d".repeat(40);

  function github(answers: Record<string, Response>): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    return {
      urls,
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        return answers[url]?.clone() ?? new Response("", { status: 404 });
      }) as typeof fetch,
    };
  }

  const answers = (): Record<string, Response> => ({
    [repo]: Response.json({ default_branch: "main" }),
    [`${repo}/branches/main`]: Response.json({ commit: { sha: HEAD } }),
    [`${repo}/contents/notes?ref=${HEAD}`]: Response.json([entry("a.md")]),
  });

  async function list(over: Record<string, Response> = {}) {
    const api = github({ ...answers(), ...over });
    const open = createNoteFileAccessFactory({} as PersonalEnv, ctx, api.fetch);
    const access = await open({ source: "PD-memory", path: "notes" });
    try {
      return { listing: await access!.listFileNames(), urls: api.urls };
    } finally {
      await access!.release();
    }
  }

  it("lists the directory at the head commit of the default branch and returns that commit", async () => {
    const { listing, urls } = await list();
    expect(listing).toEqual({ commit: HEAD, names: ["a.md"] });
    expect(urls).toEqual([repo, `${repo}/branches/main`, `${repo}/contents/notes?ref=${HEAD}`]);
  });

  it.each([
    ["the repository is unreadable", { [repo]: new Response("", { status: 404 }) }],
    ["the branch is unreadable", { [`${repo}/branches/main`]: new Response("", { status: 500 }) }],
    ["the branch names no commit", { [`${repo}/branches/main`]: Response.json({ commit: {} }) }],
    ["the directory at that commit is unreadable", { [`${repo}/contents/notes?ref=${HEAD}`]: new Response("", { status: 404 }) }],
  ])("gives no list when %s", async (_case, over) => {
    expect((await list(over)).listing).toBeNull();
  });

  it("reads a file at a given commit and on the default branch without one", async () => {
    const api = github({});
    const open = createNoteFileAccessFactory({} as PersonalEnv, ctx, api.fetch);
    const file = (await open({ source: "PD-memory", path: "notes/a.md" }))!;
    await file.read(HEAD);
    await file.read();
    expect(api.urls).toEqual([`${repo}/contents/notes/a.md?ref=${HEAD}`, `${repo}/contents/notes/a.md`]);
  });
});
