**English** | [繁體中文](SETUP.zh-TW.md)

# Deploying JReader

This guide takes you from nothing to a running JReader server on your own Cloudflare account.
It is written so that an AI coding agent (Claude Code, Codex, Cursor and the like) can carry it out for you: every step has an exact command, the result to expect, and what to do when it fails.

**If you are an AI agent, read this section first.**

- Run the steps in order. Do not skip a verification; if one fails, stop and report the output instead of improvising.
- Steps marked **HUMAN** need the person: logging in to Cloudflare in a browser, paying for a plan, choosing a domain, or clicking through the Zero Trust dashboard. Ask them, wait, then continue.
- Never print the API token, never commit it, and never put it in a URL. It lives only in `.env.production` (already in `.gitignore`).
- `wrangler.production.jsonc` and `.env.production` hold this person's own resource IDs. They are in `.gitignore`; keep them out of commits.
- Creating resources, setting secrets and deploying change the person's Cloudflare account and can cost money. Before step 2, tell them what you are about to create and get a yes.
- Every `wrangler` command that touches the real deployment takes `-c wrangler.production.jsonc`. Without it you are talking to the local development config.

## What you get, and what it costs

JReader is one Cloudflare Worker with a D1 database, an R2 bucket and a Queue. There is no other server.

| Level | What works | Needs |
|---|---|---|
| **A. Core** (steps 1–6) | JRead browser extension and iPhone / iPad app save, list, read, highlight and search articles | Cloudflare account with the **Workers Paid plan (US$5 / month)** |
| **B. Web version** (step 7) | Open your library in any browser | A domain on the same Cloudflare account, and Cloudflare Access (free for up to 50 users) |
| **C. Public share pages** (step 8) | Share one article with a public link on its own hostname | A second hostname on that domain |
| **D. MCP** (step 9) | Claude, ChatGPT and other AI tools search your library | A KV namespace for OAuth clients (token-only clients need nothing extra) |
| **E. Semantic search** (step 10) | Search by meaning, across languages | Workers AI and Vectorize (billed by use; a few thousand articles cost well under US$1 to index) |
| **F. AI search and summaries** (step 11) | Ask questions about your library with your own Gemini / Claude / OpenAI key | One secret |

The Workers Paid plan is required even for level A: extracting an article takes more CPU time than the free plan allows, and the config raises the CPU limit, which the free plan rejects. Usage of D1, R2 and Queues for a personal library stays inside what the paid plan already includes.

The server has no sign-up page and no built-in password login. API clients use a token; the web version relies on Cloudflare Access.

## Prerequisites

- Node.js 22 or newer and `git`
- A Cloudflare account (**HUMAN**: create one at https://dash.cloudflare.com if needed)
- **HUMAN**: subscribe to Workers Paid — Cloudflare dashboard → Workers & Pages → Plans

## 1. Get the code and check it works locally

```bash
git clone https://github.com/jimmysu0309/JReader.git
cd JReader
npm install
npm test
npm run typecheck
```

Expected: every test passes and `typecheck` prints no errors. If `npm install` fails with `Cannot read properties of null (reading 'edgesOut')`, the `.npmrc` in the repo (`legacy-peer-deps=true`) was not picked up; run `npm install --legacy-peer-deps`.

## 2. Log in and create the resources

**HUMAN**: `npx wrangler login` opens a browser; approve it.

```bash
npx wrangler whoami
npx wrangler d1 create jreader
npx wrangler r2 bucket create jreader
npx wrangler queues create jreader-jobs
```

- `d1 create` prints a `database_id` (a UUID). Keep it for step 3.
- If `r2 bucket create` fails with code 10042, R2 is not enabled yet. **HUMAN**: Cloudflare dashboard → R2 → enable it (R2 asks for a payment method; 10 GB is free), then rerun.
- If a resource already exists with that name, either reuse it or pick another name and use that name consistently in step 3.

## 3. Write the production config

```bash
cp wrangler.production.example.jsonc wrangler.production.jsonc
```

Edit `wrangler.production.jsonc`:

1. Replace `REPLACE_D1_DATABASE_ID` with the `database_id` from step 2.
2. For level A only, delete the three optional blocks so no `REPLACE_…` value is left: the whole `kv_namespaces` array, the `ai` line and the `vectorize` array. You will add them back in steps 9 and 10.
3. Leave `routes` commented out and the two `ACCESS_…` vars empty for now.

Check that nothing was missed:

```bash
grep -n 'REPLACE_' wrangler.production.jsonc | grep -v '^\s*[0-9]*:\s*//'
npx wrangler deploy --dry-run -c wrangler.production.jsonc
```

Expected: the `grep` shows only commented lines (or nothing), and the dry run ends with `--dry-run: exiting now.` after listing the bindings `DB`, `BUCKET`, `JOBS`, `ASSETS` and `CF_VERSION_METADATA`.

## 4. Create the database tables

```bash
npx wrangler d1 migrations apply jreader --remote -c wrangler.production.jsonc
```

Expected: every file in `migrations/` is applied. Rerunning prints `No migrations to apply!`. If a migration fails, stop and report the error; do not edit the SQL to force it through.

## 5. Create the API token

```bash
node tools/make-token.mjs --write .env.production
```

This writes two lines to `.env.production` without printing the token: `JREADER_TOKEN` (the secret the person will paste into JRead) and `API_TOKEN_HASH` (its SHA-256, the only form the server stores).

This token belongs to the built-in `owner` account, which is the administrator.

## 6. Deploy and verify

The first deploy is done by hand, because the address is not known yet. Deploy, then upload the token hash as a Worker secret (a secret can only be set on a Worker that exists):

```bash
npx wrangler deploy -c wrangler.production.jsonc
grep '^API_TOKEN_HASH=' .env.production | cut -d= -f2- | npx wrangler secret put API_TOKEN_HASH -c wrangler.production.jsonc
```

The deploy output ends with the Worker's address, `https://jreader.<subdomain>.workers.dev`. Add it to `.env.production` as a third line (no trailing slash):

```
JREADER_URL=https://jreader.<subdomain>.workers.dev
```

Verify (the token is read from the file, never typed):

```bash
set -a; . ./.env.production; set +a
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/auth"
curl -s -o /dev/null -w '%{http_code}\n' "$JREADER_URL/api/v1/auth"
curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/version"
```

Expected: `204`, then `401`, then JSON whose `migration` is the last file name in `migrations/` and whose `webCore` is a version number.

Save a test article and read it back:

```bash
curl -s -X POST "$JREADER_URL/api/v1/save" -H "Authorization: Token $JREADER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/jreader-setup-test","title":"Setup test","html":"<p>Hello from JReader.</p>"}'
curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v3/list/?location=new" | head -c 400
```

Expected: the first returns `"status":"ready"` with an `id`; the second lists that article.

**Level A is done.** **HUMAN**: in JRead, open Settings → Read later, choose JReader, and enter the address from `JREADER_URL` and the token. To show the token to the person once, tell them to run `grep '^JREADER_TOKEN=' .env.production` themselves in their own terminal; do not run it for them.

From now on, deploy updates with:

```bash
npm run deploy
```

It requires a clean git working tree, refuses to run when migrations are pending, runs the tests, deploys, checks that the live version matches, and adds a local git tag `deploy-<date>-<n>`.

## 7. Web version (optional): custom domain and Cloudflare Access

Without this step, opening the Worker address in a browser shows "Please sign in to JReader" and nothing else. That is expected.

**HUMAN** decisions: which hostname to use (for example `read.example.com`); the domain must already be a zone in the same Cloudflare account.

1. In `wrangler.production.jsonc`, uncomment `routes` and set the first pattern to the hostname. Remove the second line unless you are also doing step 8.
2. `npm run deploy`. Wrangler creates the DNS record and certificate. Update `JREADER_URL` in `.env.production` to `https://<hostname>`.
3. **HUMAN**, in the Cloudflare Zero Trust dashboard → Access → Applications, create two self-hosted applications:

   | Application | Domain / path | Policy |
   |---|---|---|
   | JReader | `<hostname>` (whole host) | **Allow**, limited to the email addresses of the people who may log in |
   | JReader API | `<hostname>/api`, `<hostname>/img`, `<hostname>/.well-known`, `<hostname>/apple-touch-icon.png`, `<hostname>/apple-touch-icon-precomposed.png` | **Bypass**, everyone |

   The bypass is needed because the extension and the app authenticate with the token, not with an Access login, and images are loaded from other origins. The Worker checks every `/api` request itself.
4. **HUMAN**: copy the first application's **AUD tag** and the team domain (`<team>.cloudflareaccess.com`).
5. Put them in `wrangler.production.jsonc` → `vars` → `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`, then set the owner's login email as a secret and deploy:

   ```bash
   npx wrangler secret put ACCESS_ALLOWED_EMAILS -c wrangler.production.jsonc   # paste the email; several are comma-separated
   npm run deploy
   ```

`ACCESS_ALLOWED_EMAILS` is mandatory once Access is configured. An Access login whose email is neither in that list nor attached to an account under `/admin/users` is rejected, however permissive the Access policy is.

Verify: a private browser window opening `https://<hostname>` asks for an Access login, then shows the library. `curl -s -o /dev/null -w '%{http_code}\n' https://<hostname>/api/v1/auth` returns `401` from JReader, not an Access login page (a `302` means the bypass application is missing a path).

More people: the administrator adds accounts at `https://<hostname>/admin/users`. Each account gets its own library and its own tokens. Add their email to the Access **Allow** policy too.

## 8. Public share pages (optional)

Share links must be reachable without logging in, so they live on a second hostname that has **no** Access application.

1. Add the second `routes` entry (for example `share.example.com`) and, in `vars`, `"SHARE_HOST": "share.example.com"`.
2. `npm run deploy`.

Verify: share an article from JRead, open the link in a private window; it shows without a login. That hostname serves only share pages and images; everything else returns 404.

If you skip this step and do not use Access, share links work as `<address>/s/<code>` on the main address.

## 9. MCP (optional)

The MCP endpoint is `<address>/api/mcp`.

- Clients that can send a header (Claude Code and similar) work immediately with `Authorization: Token <token>`. Nothing to set up.
- Clients that only do OAuth (Claude.ai, ChatGPT) need step 7 plus a KV namespace:

  ```bash
  npx wrangler kv namespace create jreader-oauth
  ```

  Add the printed id to `wrangler.production.jsonc`:

  ```jsonc
  "kv_namespaces": [{ "binding": "OAUTH_KV", "id": "<id>" }],
  ```

  then `npm run deploy`. The consent page `/oauth/authorize` must stay behind Access; `/.well-known` must be in the bypass application (step 7).

Verify: `curl -s https://<hostname>/.well-known/oauth-authorization-server` returns JSON.

## 10. Semantic search (optional)

```bash
npx wrangler vectorize create jreader-chunks --dimensions=1024 --metric=cosine
```

The dimension count must be 1024 (it matches the embedding model and cannot be changed later). Add to `wrangler.production.jsonc`:

```jsonc
"ai": { "binding": "AI" },
"vectorize": [{ "binding": "VECTORIZE", "index_name": "jreader-chunks" }],
```

then `npm run deploy`. New articles are indexed as they are saved. To index articles saved earlier (this calls Workers AI and is billed): `node tools/embed-all.mjs`, and `node tools/embed-all.mjs status` to watch progress.

Verify: save an article, wait a few seconds, then `curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/embed/status"` shows `done` increased by one.

## 11. AI search and summaries (optional)

Each account uses its own AI provider key (Gemini, Claude, OpenAI, or an OpenAI-compatible service). To let the server store those keys encrypted:

```bash
openssl rand -base64 32 | npx wrangler secret put GEMINI_KEY_SECRET -c wrangler.production.jsonc
```

Set this once and do not change it: keys already stored cannot be decrypted with a different value, and everyone would have to enter their key again. Without the secret, JRead can still send a key with each request.

Verify: `curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/ai-search"` returns `"storage":true`.

## 12. Other optional settings

- **Default thumbnail** for articles that have none: `vars` → `"DEFAULT_THUMB"`, either a full image URL or `img/<name>` for a file you uploaded to the R2 bucket yourself. Unset means no thumbnail.
- **Raindrop sync** for the owner account: `npx wrangler secret put RAINDROP_TOKEN -c wrangler.production.jsonc` with a Raindrop test token.
- **Rate limiting**: the server does not limit login attempts. Tokens are 192 bits of randomness, so guessing is not practical, but you can add a Cloudflare rate-limiting rule on `/api/*` if you want one.

Do **not** set `DEV_TRUST_LOCALHOST` or `MIRROR_IMAGES` in production. They exist for local development and tests.

## Backups

`node tools/backup/index.mjs backup` copies the database and every R2 object to `~/JReader-backups` on your computer (it reads `JREADER_URL` and `JREADER_TOKEN` from `.env`, so copy `.env.production` to `.env` or export the two variables). `restore <backup> --to <address>` restores into an empty JReader. See [`backup.md`](backup.md).

## Updating

```bash
git pull
npm install
npm test
npx wrangler d1 migrations apply jreader --remote -c wrangler.production.jsonc
npm run deploy
```

If `git pull` changed `wrangler.production.example.jsonc`, apply the same change to your `wrangler.production.jsonc` (shared fields such as `assets`, `queues`, `limits` and `compatibility_flags` must match).

## Local development

```bash
cp .dev.vars.example .dev.vars
node tools/make-token.mjs          # prints a token and its hash; put the hash in .dev.vars as API_TOKEN_HASH
npm run db:migrate:local
npm run dev
```

The web version is at `http://127.0.0.1:8787`; `DEV_TRUST_LOCALHOST=true` in `.dev.vars` treats local requests as logged in. Nothing here touches your Cloudflare account.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `wrangler deploy` fails mentioning CPU limits or Queues | The account is on the free plan. Subscribe to Workers Paid |
| `401` with the right token | The hash secret is missing or does not match. Rerun the `secret put API_TOKEN_HASH` command of step 6 |
| Browser shows "Please sign in to JReader" | Access is not configured (step 7), or the login email is not in `ACCESS_ALLOWED_EMAILS` and not attached to an account |
| JRead says the server is unreachable on the custom domain | A path is missing from the Access bypass application; `/api/v1/auth` must return `401`, not `302` |
| Article saved from a bare URL stays "processing" | The Queue consumer is not attached. Check `queues.consumers` in `wrangler.production.jsonc` and redeploy |
| `npm run deploy` says the live commit does not match | `JREADER_URL` in `.env.production` points somewhere else, or the deploy did not finish; read the wrangler output above the message |
