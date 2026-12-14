# Third-party notices

JReader itself is licensed under the Elastic License 2.0 (see `LICENSE`).
It includes or depends on the following third-party software and assets, each under its own license.

## Bundled in this repository

| Component | Location | License |
|---|---|---|
| JRead web core (the reading front end) | `public/core/` | Elastic License 2.0 — `public/core/LICENSE` |
| Noto Serif TC, Source Serif, Source Sans, Public Sans, Piazzolla (fonts) | `public/core/assets/fonts/` | SIL Open Font License 1.1 — `public/core/assets/fonts/LICENSE.txt` |
| Adobe CMap resources (copied from pdf.js) | `public/pdf-cmaps/` | BSD 3-Clause — `public/pdf-cmaps/LICENSE` |

## Runtime dependencies (installed by npm, bundled into the Worker at deploy time)

| Package | License | Source |
|---|---|---|
| `@anthropic-ai/sdk` | Apache-2.0 | https://github.com/anthropics/anthropic-sdk-typescript |
| `@cloudflare/workers-oauth-provider` | MIT | https://github.com/cloudflare/workers-oauth-provider |
| `@modelcontextprotocol/server` | Apache-2.0 | https://github.com/modelcontextprotocol/typescript-sdk |
| `@mozilla/readability` | Apache-2.0 | https://github.com/mozilla/readability |
| `agents` | MIT | https://github.com/cloudflare/agents |
| `jose` | MIT | https://github.com/panva/jose |
| `linkedom` | ISC | https://github.com/WebReflection/linkedom |
| `marked` | MIT | https://github.com/markedjs/marked |
| `unpdf` (includes a build of pdf.js, Apache-2.0) | MIT | https://github.com/unjs/unpdf |
| `zod` | MIT | https://github.com/colinhacks/zod |

The full license text of each package is in its directory under `node_modules/` after `npm install`.
Development-only dependencies (TypeScript, Vitest, Wrangler, `pdfjs-dist`, Cloudflare type packages) are not part of the deployed Worker.
