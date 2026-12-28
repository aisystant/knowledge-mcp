import { describe, expect, it, vi } from "vitest";
import { classifyNoteRead, createNoteFileAccessFactory, treeEntries } from "./notes-github.js";
import { getInstallationToken, type PersonalEnv, type UserContext } from "./personal.js";
import { ReadFailure } from "../read-failure.js";

vi.mock("./personal.js", async importOriginal => ({
  ...await importOriginal<typeof import("./personal.js")>(),
  getInstallationToken: vi.fn(async () => "token"),
}));

const SHA = "a".repeat(40);
const TYPE: Record<string, string> = { "040000": "tree", "160000": "commit" };
const item = (path: string, mode = "100644", sha = SHA) => ({ path, mode, type: TYPE[mode] ?? "blob", sha });
const tree = (items: unknown[], truncated = false) => Response.json({ sha: SHA, tree: items, truncated });

describe("treeEntries", () => {
  it("keeps files and links with their type from the commit's tree, and skips directories and submodules", async () => {
    expect(await treeEntries(tree([item("a.md"), item("run.sh", "100755"), item("sub", "040000"), item("link.md", "120000", "B".repeat(40)), item("module", "160000")])))
      .toEqual([{ name: "a.md", link: false, sha: SHA }, { name: "run.sh", link: false, sha: SHA }, { name: "link.md", link: true, sha: "b".repeat(40) }]);
  });

  it("gives no list when GitHub fails or hides the directory, answers for something else, or cut the tree", async () => {
    for (const status of [404, 500]) expect(await treeEntries(new Response("", { status }))).toBeNull();
    expect(await treeEntries(Response.json([item("a.md")]))).toBeNull();
    expect(await treeEntries(tree([item("a.md")], true))).toBeNull();
  });

  it("reads an empty directory only from a complete answer that names its tree", async () => {
    const valid = { sha: SHA, tree: [], truncated: false };
    expect(await treeEntries(Response.json(valid))).toEqual([]);
    // Each case drops or breaks exactly one field of the valid answer.
    for (const broken of [{ ...valid, sha: undefined }, { ...valid, sha: "abc" }, { ...valid, truncated: undefined }, { ...valid, tree: undefined }]) {
      expect(await treeEntries(Response.json(broken))).toBeNull();
    }
  });

  it.each([
    ["null", null], ["a string", "a.md"], ["no path", { ...item("b.md"), path: undefined }], ["an empty path", item("")], ["a blank path", item(" ")],
    ["a path with a slash", item("a/b.md")], ["the directory itself", item(".", "040000")], ["the parent directory", item("..", "040000")],
    ["a directory that is a blob", { ...item("d", "040000"), type: "blob" }], ["a file that is a tree", { ...item("b.md"), type: "tree" }],
    ["a submodule that is a blob", { ...item("m", "160000"), type: "blob" }], ["a submodule that is a tree", { ...item("m", "160000"), type: "tree" }], ["no type", { ...item("b.md"), type: undefined }],
    ["a repeated name", item("a.md")], ["a repeated name as a directory", item("a.md", "040000")],
    ["no mode", { ...item("b.md"), mode: undefined }], ["an unknown mode", item("b.md", "100600")], ["no sha", { ...item("b.md"), sha: undefined }], ["a short sha", item("b.md", "100644", "abc")],
  ])("gives no list when an entry is malformed: %s", async (_case, malformed) => {
    expect(await treeEntries(tree([item("a.md"), malformed]))).toBeNull();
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

  it("does not give out a note whose header closes it to the platform (WP-589 F31 slice 2, part 1b)", async () => {
    const closed = "---\nplatform: closed\n---\nЗакрытая заметка\n";
    const bytes = new TextEncoder().encode(closed);
    const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
    const all = new Uint8Array(header.length + bytes.length); all.set(header); all.set(bytes, header.length);
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-1", all))].map(b => b.toString(16).padStart(2, "0")).join("");
    const read = await classifyNoteRead({ type: "file", path, sha, encoding: "base64", content: encode(closed) }, path);
    expect(read).toEqual({ state: "closed", sha });
    expect(JSON.stringify(read)).not.toContain("Закрытая");
  });

  it("reads a regular file at the requested path", async () => {
    expect(await classifyNoteRead(file, path)).toEqual({ state: "exists", sha: NOTE_SHA, content: NOTE });
    expect(await classifyNoteRead({ ...file, encoding: "none", content: "" }, path)).toEqual({ state: "too_large", sha: NOTE_SHA });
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
    [`${repo}/branches/main`]: Response.json({ commit: { sha: HEAD } }),
    [`${repo}/git/trees/${HEAD}:notes`]: tree([item("a.md")]),
  });

  async function list(over: Record<string, Response> = {}) {
    const api = github({ ...answers(), ...over });
    const open = createNoteFileAccessFactory({} as PersonalEnv, ctx, api.fetch);
    const access = await open({ source: "PD-memory", path: "notes" });
    try {
      return { listing: await access!.listFileNames("main"), urls: api.urls };
    } finally {
      await access!.release();
    }
  }

  it("lists the directory from the tree of the given branch's head commit and returns that commit", async () => {
    const { listing, urls } = await list();
    expect(listing).toEqual({ commit: HEAD, entries: [{ name: "a.md", link: false, sha: SHA }] });
    // The branch the caller checked is used as given: the repository's default branch is not asked again.
    expect(urls).toEqual([`${repo}/branches/main`, `${repo}/git/trees/${HEAD}:notes`]);
  });

  it("builds the tree address from the source's path prefix, encoding each segment but not the slashes", async () => {
    const prefixed = { ...ctx, sources: [{ ...ctx.sources[0], pathPrefix: "личное/память" }] } as UserContext;
    const treeUrl = `${repo}/git/trees/${HEAD}:${encodeURIComponent("личное")}/${encodeURIComponent("память")}/notes`;
    const api = github({ [`${repo}/branches/main`]: Response.json({ commit: { sha: HEAD } }), [treeUrl]: tree([item("a.md")]) });
    const access = (await createNoteFileAccessFactory({} as PersonalEnv, prefixed, api.fetch)({ source: "PD-memory", path: "notes" }))!;
    expect(await access.listFileNames("main")).toEqual({ commit: HEAD, entries: [{ name: "a.md", link: false, sha: SHA }] });
    expect(api.urls).toEqual([`${repo}/branches/main`, treeUrl]);
  });

  it.each([
    ["the branch is unreadable", { [`${repo}/branches/main`]: new Response("", { status: 500 }) }],
    ["the branch names no commit", { [`${repo}/branches/main`]: Response.json({ commit: {} }) }],
    ["the directory at that commit is unreadable", { [`${repo}/git/trees/${HEAD}:notes`]: new Response("", { status: 404 }) }],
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

describe("access refusals when opening a note repository (WP-560)", () => {
  const ctx: UserContext = {
    userId: "user-1", sourceNames: ["PD-memory"],
    sources: [{ source: "PD-memory", githubOwner: "owner", githubRepo: "PD-memory", pathPrefix: "", sourceType: "ds" }],
  };
  const open = () => createNoteFileAccessFactory({} as PersonalEnv, ctx)({ source: "PD-memory", path: "notes/a.md" });

  it.each(["github_account_mismatch", "github_organization_repository", "github_repository_not_granted"] as const)("reports %s as no confirmed access", async code => {
    vi.mocked(getInstallationToken).mockRejectedValueOnce(new ReadFailure(code, "github_token"));
    expect(await open()).toBeNull();
  });

  it("does not hide any other failure as a missing access", async () => {
    vi.mocked(getInstallationToken).mockRejectedValueOnce(new ReadFailure("dependency_unavailable", "github_token"));
    await expect(open()).rejects.toMatchObject({ code: "dependency_unavailable" });
  });
});
