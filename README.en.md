**English** | [繁體中文](README.md)

# JReader

A self-hosted read-it-later server for [JRead](https://github.com/jimmysu0309/JRead). Your articles, highlights, notes and reading progress live in your own Cloudflare account.

JReader stores and serves; the reading experience is JRead's layout (the browser extension, the iPhone / iPad app, and the web version bundled with the server).

**The author does not run a hosted service.** Every JReader is deployed by its own user, and the data stays in that user's account.

## Three things to know first

- **It needs Cloudflare's Workers Paid plan, US$5 a month.** It does not run on the free plan. The database and storage a personal library uses fit inside what that plan includes
- **The extension and the app need only a token.** Opening the web version in a browser also needs a domain of your own and Cloudflare Access (free for up to 50 users); the server has no built-in username and password login
- **You do not need to know how to run a server.** [`docs/SETUP.md`](docs/SETUP.md) is written so an AI coding agent can carry it out

## Features

- **Saving**: JRead sends the cleaned article directly; given only a URL, the server fetches the page and extracts the article. Markdown, plain text and PDF files can be uploaded
- **Images kept on your side**: article images are copied to R2 in the background, so they survive the original site removing them or blocking hotlinks
- **Library**: Inbox / Later / Archive, tags, notes, highlights, reading progress that follows you across devices, a trash emptied after 30 days, and editable article content with previous versions kept
- **Search**: full-text search over title, body, author, notes and highlights; optional semantic search finds by meaning and across languages
- **AI search and summaries** (optional): with your own Gemini, Claude, OpenAI or compatible key
- **Public share pages** (optional): a public link for one article, with view statistics (no IP addresses stored)
- **Multiple accounts**: each account has its own library and tokens, and accounts can send articles to each other; the admin pages manage accounts, show usage and download backups
- **MCP** (optional): let Claude, ChatGPT and other AI tools search and read your library
- **E-readers**: a Wallabag-compatible API lets KOReader on Kobo sync articles
- **Backup and restore**: incremental backups of the database and every file to your own computer, restorable into another JReader
- **Moving from Readwise Reader**: an import tool brings over articles, tags, highlights and reading progress
- **Interface languages**: Traditional Chinese and English

## Deploying

Follow [`docs/SETUP.md`](docs/SETUP.md). The core takes six steps; everything else is optional.

With an AI coding agent, clone the repository and tell it:

> Follow docs/SETUP.md and deploy JReader for me, up to level A

The only parts that need you are logging in to Cloudflare, subscribing to the plan and, for the web version, setting up the login in the Cloudflare dashboard.

## Architecture

One Cloudflare Worker and nothing else:

| Component | Used for |
|---|---|
| Workers | API, web version, share pages, admin pages |
| D1 | Article records, tags, highlights, accounts, the full-text index |
| R2 | Article HTML, images, uploaded files |
| Queues | Background jobs: fetching pages, copying images, computing embeddings |
| KV, Workers AI, Vectorize | Optional: OAuth for MCP, semantic search |

JRead talks to JReader through an API compatible with Readwise Reader, plus JReader's own endpoints (saving is described in [`docs/api-save.md`](docs/api-save.md), in Chinese). The reading UI of the web version lives in `public/core/`; it is the web core published by JRead and is updated with `tools/sync-jread.sh`.

## Development

```bash
npm install
npm test            # runs inside the Workers runtime; D1 and R2 are simulated locally
npm run typecheck
npm run dev         # local Worker; see "Local development" in docs/SETUP.md
```

## Reporting security issues

Please use GitHub's [private vulnerability reporting](https://github.com/jimmysu0309/JReader/security/advisories/new) rather than a public issue.

## License

[Elastic License 2.0](LICENSE). You may run and modify it for yourself; you may not offer it to others as a hosted service. Bundled third-party components are listed in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
