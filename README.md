![knowledge-mcp — search and read shared knowledge from your AI assistant](docs/assets/banner.svg)

# knowledge-mcp

knowledge-mcp is an MCP server that gives AI assistants tools to search and read a shared library of domain knowledge and guides, follow links between concepts, and work with the personal sources a user has connected. It is part of [Aisystant](https://aisystant.com/).

## Who it is for

- **People who use the hosted Aisystant service.** You don't need to clone this repository; the hosted MCP endpoint at `https://mcp.aisystant.com/mcp` requires authentication.
- **Developers** who want to inspect or contribute to the server itself.

## First step for developers

You need Node.js 22.

```sh
git clone https://github.com/aisystant/knowledge-mcp.git
cd knowledge-mcp
npm ci
npm test
```

The tests run without a live database; database-dependent tests are skipped. Running the server itself requires PostgreSQL with pgvector and the settings and secrets referenced in [`wrangler.toml`](wrangler.toml).

## What an assistant can do with it

| Task | Tools |
|---|---|
| Find documents by meaning, keyword, or entity code | `search`, `resolve_document` |
| Read a document, its outline, or one section | `get_document` |
| See which sources and files are available | `list_sources`, `list_documents`, `list_path` |
| Look up a concept and follow its links | `concept_search_by_name`, `concept_status`, `concept_expand`, `pack_traverse` |
| Report whether a result was helpful | `feedback` |

Tools for personal sources, such as writing a file or connecting a repository, are defined in [`src/index.ts`](src/index.ts); they need an authenticated user.

## How search works

1. Entity codes such as `DP.AGENT.001` go to keyword search.
2. Natural-language queries go to vector search; when confidence is low, keyword results are merged in.
3. A language model reranks the candidates, and the assistant receives excerpts it can open in full.

The server runs on Cloudflare Workers and keeps its index in PostgreSQL with pgvector.

## Where things are

| Path | Contents |
|---|---|
| [`src/`](src/) | Server, tools, and tests |
| [`migrations/`](migrations/) | Database changes |
| [`scripts/`](scripts/) | Indexing, evaluation, and deployment |
| [`docs/technical-notes.md`](docs/technical-notes.md) | Search evaluation, observations, team repositories, personal search |
| [`docs/concept-graph-process.md`](docs/concept-graph-process.md) | How the concept graph is maintained |

## License

MIT, see [`LICENSE`](LICENSE).
