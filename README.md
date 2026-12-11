# P1 Assistant

P1 Assistant is a self-hosted WhatsApp assistant for conversation and technology news. A Mastra workflow retrieves articles, its agent handles Groq chat and per-user memory, and a private MCP server calls the FastAPI P1 API. The API manages a defined source pool and local Qdrant search. The linked WhatsApp account runs through Evolution API.

**Public guide:** [p1.kadamsahil.com](https://p1.kadamsahil.com) explains WhatsApp registration, key setup, and commands. Vercel serves the static guide from `public/`. Short-lived setup links use `setup.p1.kadamsahil.com`; they cannot be opened without a link sent in WhatsApp.

## Repository

```
apps/bot/                 WhatsApp bot and Mastra
  src/                    server, GitHub tools
  tests/unit/             logic, review, budget, keys, GitHub ops
  tests/integration/      accounts, action gate, setup page, guest
apps/api/                 FastAPI, MCP server, source index
  data/                   default_sources.json, codegenius_kb.json
  tests/unit/             sources, news store, keys, MCP client
  tests/integration/      API, CodeGenius, GitHub, public site
public/                   static guide (not served by the bot or the API)
```

Python modules stay flat in `apps/api/` (not under `apps/api/app/`). Imports are already top-level (`from sources import ...`, `uvicorn api:app`). A package directory would rename every one of them. Pytest adds `apps/api` with `pythonpath`.

One image still runs both processes. The bot listens on port 3000. Local `./run.sh` serves the API on `127.0.0.1:8766`. The container serves it on `127.0.0.1:8765`. `.env` stays at the repo root (`/app/.env` in the container). Runtime files stay in `data/` (`/app/data` in the container), including `accounts.db`.

Optional overrides: `P1_ENV_FILE`, `P1_DATA_DIR` (else `DATA_DIR`), `P1_MCP_SERVER`, `P1_KB_PATH`, `P1_DEFAULT_SOURCES`.

## Guest demo

Recruiters can try retrieval chat at [p1.kadamsahil.com#try](https://p1.kadamsahil.com#try) with no WhatsApp and no Groq key in the browser. The Vercel landing posts to `https://setup.p1.kadamsahil.com/guest/*`; inference stays on the VPS.

Set `GUEST_ENABLED=true` and `python apps/api/keys.py set GUEST_GROQ_API_KEY`, then restart Compose. Guest chat uses only `GUEST_GROQ_API_KEY` (not `GROQ_API_KEY`). Until both are set, `/guest/chat` returns a warming-up message and the landing still loads. Guest sessions cannot scrape URLs, add sources, or run the owner digest.

## Setup and start

Use Python 3.12+ and Node 22+. From this directory:

```sh
npm ci --prefix apps/bot
python3 -m venv .venv
.venv/bin/pip install -r apps/api/requirements.txt pytest
cp .env.example .env
# Fill in the .env values. Generate ACCOUNT_ENCRYPTION_KEY with: openssl rand -base64 32
./run.sh
```

From the repo root:

```sh
npm test                  # all bot tests and all pytest
npm run test:bot          # Node tests only
npm run test:api          # pytest only
npm run test:unit         # bot unit tests and apps/api/tests/unit
npm run test:integration  # bot integration tests and apps/api/tests/integration
npm run check             # tsc --noEmit in apps/bot
```

Stop `./run.sh` with Ctrl+C. Runtime logs use JSON stage names such as `server.ready`, `digest.start`, `whatsapp.sent`, and `schedule.failed`. `GET http://127.0.0.1:3000/health` checks the webhook service; `GET http://127.0.0.1:8766/health` checks the P1 API.

The local `.env` can use `http://127.0.0.1:3000` for setup tests. A phone cannot open that localhost address; actual WhatsApp signup uses the VPS `SETUP_BASE_URL=https://setup.p1.kadamsahil.com` behind Nginx.

Set the Evolution API instance webhook to `http://host.docker.internal:3000/webhook/<WEBHOOK_SECRET>` if Evolution runs in Docker on the same computer, or to the host's private network address on a server. Subscribe to `MESSAGES_UPSERT`. The webhook accepts inbound direct messages; groups are ignored. The Evolution API port and Mastra webhook stay private. Pair a dedicated WhatsApp number with the Evolution instance's QR code. The owner number is your personal WhatsApp number, in international digits without `+`.

Commands: `/register`, `/confirm <code>`, `/account`, `/deleteaccount`, `/help`, `/newchat`, `/latest`, `/ask <question>`, `/review <code>`, `/github`, `/repo owner/name [path] [ref]`, `/fix owner/name path`, `/apply <id>`, `/cancel`, `/watch owner/repo`, `/unwatch owner/repo`, `/watching`, `/prreview <PR link>`, `/sources`. Only the owner can use `/addsource <https-url>`, `/removesource <id>`, and `/refresh`. Any direct-message sender can register. `/register` sends a ten-minute HTTPS setup link; the page asks for a required Primary Groq key and optional, different Backup Groq key. The server checks each key against Groq's model list, then sends a confirmation code to that WhatsApp number. Only `/confirm <code>` from the same number activates the encrypted keys. A new registration replaces both keys; leaving Backup blank removes it. The bot does not accept keys in chat. Tapping the link may open WhatsApp's in-app browser, depending on the phone's settings.

Plain messages are normal chat after registration. Each number gets separate Mastra memory; a new thread starts after one idle hour. The backup key is tried only after the primary model request fails. The existing 07:00 IST digest and shared source administration remain owner-only. `/refresh` and the schedule select only stories missing from the delivery ledger. A story enters that ledger only after Evolution accepts the WhatsApp message. The ledger, encrypted account database, Mastra SQLite memory, source registry, and Qdrant files are under `data/` and must be included in backups. Keep `ACCOUNT_ENCRYPTION_KEY` with those backups: without it, stored user keys cannot be recovered.

Send a public HTTPS link in an ordinary message or after `/ask` to have P1 read that page through Firecrawl, answer your question, and cite the URL. A link on its own gets a summary. The first link in a message is used. This live page reading is separate from the approved news pool and does not add the page to the index. Set `FIRECRAWL_API_KEY` in the server `.env`; this key is used by the private API, not sent to Groq users. Registered users can read five links per hour; the owner has no limit. Firecrawl scraping can consume account credits.

Website search uses local lexical Qdrant retrieval, so source terms in the question improve matches. Scraping honors robots rules and does not bypass paywalls.

## Hostinger KVM 1 deployment

The stack lives in `/opt/p1` on Hostinger KVM 1. Compose runs P1, Evolution, PostgreSQL, and Redis. Host Nginx proxies `setup.p1.kadamsahil.com` to P1 on loopback; the public guide is deployed separately from `public/` to Vercel. Evolution calls the webhook over the private Compose network. The apex and `www` DNS records are unchanged.

Install `deploy/nginx/p1-setup.conf` as the Nginx site, then run `certbot --nginx -d setup.p1.kadamsahil.com` to enable HTTPS and automatic renewal.

Evolution v2.3.7's bundled Baileys cannot complete new WhatsApp device pairing. `Dockerfile.evolution` installs Baileys rc14 and applies the narrow, version-pinned [upstream pairing patch](https://github.com/evolution-foundation/evolution-api/pull/2727). Remove that patch once an official Evolution release includes the fix; keep the PostgreSQL and WhatsApp volumes across image updates.

On the server:

```sh
cd /opt/p1
docker compose ps
docker compose logs -f p1 evolution
docker compose up -d
docker compose stop p1
docker compose down                 # preserves database and WhatsApp volumes
```

Set `WHATSAPP_OWNER_NUMBER` in the mode-0600 `.env` file to international digits without `+`. Pair the dedicated bot number to the `p1` Baileys instance. An SSH tunnel to server loopback port 8080 opens the private Evolution Manager at `/manager/`. After pairing, start P1 with `docker compose start p1`. Check `curl http://127.0.0.1:3000/health` on the server. The P1 API listens inside the P1 container on `127.0.0.1:8765`.

Use `./backup.sh` from a terminal with `age` installed to create a passphrase-encrypted archive of `.env`, app data, the Evolution PostgreSQL dump, and linked WhatsApp instance files. Keep the passphrase and archive away from the VM. To restore, decrypt with `age -d` and extract the tar, then restore the SQL dump and instance files before restarting Compose. `docker compose down` stops the stack without deleting volumes; do not use `down -v` unless you intend to erase Evolution data.

Manage secrets with `python apps/api/keys.py status` and `python apps/api/keys.py set GROQ_API_KEY` (or another listed key). Values are entered without echo and are never printed by `status`. The command reads the repo-root `.env` (`P1_ENV_FILE` overrides that path). Restart Compose after rotating a key. The `.env` file is ignored by Git and mode `0600`.

## CI/CD

The [GitHub Actions workflow](.github/workflows/ci-cd.yml) runs the TypeScript check, every Node test, every pytest, and Compose validation for pushes and pull requests. A successful push to `main` syncs code to `/opt/p1`, rebuilds the Compose stack, and checks the private health endpoint. The `production` job uses a dedicated `p1deploy` SSH user and pinned server host key. Set repository secrets `DEPLOY_SSH_KEY` and `DEPLOY_KNOWN_HOSTS`; application credentials remain only in the VPS `.env`. See [MIGRATION.md](MIGRATION.md) for the manual cutover.

## Architecture

WhatsApp talks to Evolution. The Node process runs Mastra, calls Groq, and reaches GitHub only through FastAPI. FastAPI keeps the guideline collection in Qdrant.

```mermaid
flowchart TB
  subgraph row1[Ingress]
    direction LR
    WhatsApp[WhatsApp] --> Evolution[Evolution] --> Node[Node]
  end
  subgraph row2[Services]
    direction LR
    Groq[Groq] --- Api[FastAPI] --- GitHub[GitHub]
  end
  subgraph row3[Store]
    direction LR
    Qdrant[Qdrant]
  end
  Node --> Groq
  Node --> Api
  Api --> Qdrant
```

A GitHub chat message picks a tool bundle, then checks the per-minute budget before the model call. `yes` never takes that path: it only confirms a staged action.

```mermaid
flowchart TB
  subgraph row1[Gate]
    direction LR
    message[Message] --> confirm{Yes?} --> pending[Pending]
  end
  subgraph row2[Bundle]
    direction LR
    bundles[Bundles] --> budget{Budget} --> model[Model]
  end
  subgraph row3[Retry]
    direction LR
    limited{413 or 429} --> slim[Slim retry] --> reply[Reply]
  end
  confirm --> bundles
  model --> limited
  pending --> reply
```

- **Tool bundles.** The default set reads repositories, trees, files, commits, pull requests, checks, and watches, and includes `review_code`. Write, issue, and release tools are added only when the message uses those words (merge, close, branch, commit, approve, comment, issue, release, tag).
- **Confirmation.** Merge, close, delete, approve, release, and a commit on the default branch are stored in `pending_actions`. `yes`, `y`, `confirm`, or `/confirm-action <id>` runs that row. It expires after 10 minutes. `/apply <id>` applies a pending fix and does not confirm a gated action.
- **GitHub operations.** Chat tools call FastAPI `POST /github/ops/<op>` with the user's token. Reviews and `/fix` still use `/github/read`, `/github/pull`, and `/github/fix-pr`.
- **Size.** GitHub chat keeps about 800 tokens of history. Estimates use twice a character count so a request stays under about 5,500 before it is sent. Each tool result is cut at about 1500 tokens, a turn keeps at most about 2500 tokens of tool output, and a turn takes at most 4 tool steps. A cut result ends with `...truncated, ask for a specific path/range`.
- **Groq budget.** Free models are separate limits of about 8,000 tokens and 30 requests a minute (`qwen/qwen3.8-27b`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`). Before a call, if this minute's use plus the estimate would pass about 6,500 tokens, history is dropped or the fallback model is used. A 413 or 429 is retried with the read tools and no history, then with `GROQ_FALLBACK_MODELS` (default `openai/gpt-oss-20b`). A 429 whose `retry-after` is under 10 seconds waits and retries the same call once.
- **Reviews.** A pull request diff is reviewed per file, in chunks, so one model call stays under about 5,000 input tokens. The webhook review uses the same split, then posts one combined comment.
- **Logs.** Each chat message writes `{stage:"route", github, bundles, linked}`. Each model call writes `{stage:"llm.request", model, estTokens, tools}`. Neither line has message text or secrets.

## CodeGenius code review

CodeGenius is a code review tool beside the news and link tools. Send `/review` followed by code, or paste a ``` code block in chat; messages that clearly contain code are routed to a review automatically.

RAG flow:

1. **Ingest.** `apps/api/data/codegenius_kb.json` holds coding guidelines (OWASP Top 10 items, PEP 8 and Python pitfalls, JS/TS, Java and general rules) plus sample resolved bug reports marked `"demo": true`. On API start, `codegenius.py` embeds each entry as a lexical sparse vector and upserts it into its own local Qdrant collection, `codegenius`, separate from the news collection. Stable ids keep reseeding idempotent. `P1_KB_PATH` overrides the file.
2. **Retrieve.** `POST /review` (`{code, language?, question?}`) vectorizes the snippet and returns the top 4 guideline and bug report matches with ids and titles. The private MCP server exposes it as `review_code`.
3. **Augment.** The `codegenius-review` Mastra workflow calls `review_code` and builds a prompt with the matches and the code, both marked as data.
4. **Generate.** The agent answers with the user's own Groq key (primary, then backup) in a short WhatsApp format: bugs found with severity, why, fixed code, guidelines used, and a reminder to run tests before merging.

## GitHub integration

CodeGenius can review and fix code straight from GitHub. Each registered user links their own token; nothing is shared between numbers.

Commands:

- `/github` sends a ten-minute private HTTPS link. The page takes a GitHub personal access token, checks it with `GET https://api.github.com/user`, then sends a confirmation code to the same WhatsApp number. Only `/confirm <code>` links it. `/github status` shows the linked login and `/github remove` deletes the token.
- `/repo owner/name [path] [ref]` lists a folder (or the repo root) or runs the CodeGenius review on one file (up to 30 KB). `/repo owner/name#12` or a pull request link reviews the PR's changed files. Public repositories work without a linked token.
- `/fix owner/name path [instruction]` reads only the path named in the command. The instruction is limited to 500 characters, the same limit as a review question. CodeGenius retrieves matching guidelines, asks the model for the complete corrected file, and replies with a one-line summary, the file name, addition and deletion counts, and the full diff when that diff is 60 lines or fewer. A larger diff is not staged. The reply is `change too large to preview, narrow the instruction`. The preview shows an id. `/apply <id>` within 15 minutes opens `codegenius/fix-<id>` from the default branch only when `<id>` is the id in that preview and the file sha on the default branch is unchanged. If the sha changed, nothing is written and the reply is `file changed since preview, run /fix again`. The pull request body is that one-line summary with tokens removed. `/cancel` drops the pending fix. A second `/fix` while one is still pending replaces it, and the new preview names the old id and the new id.
- In ordinary chat, a linked user gets the read bundle described under Architecture. Write, issue, and release tools are added only when the message asks for them. Staging a fix is not a model tool. Only `/fix` stages a change, and only for the path in that command.

Security model:

- **Encrypted token.** The token is stored per number with AES-256-GCM using `ACCOUNT_ENCRYPTION_KEY`, the same as Groq keys. It is never accepted in chat; messages that look like `ghp_` or `github_pat_` tokens are refused with a pointer to `/github`.
- **Least privilege.** The setup page asks for a fine-grained token limited to chosen repositories with Contents and Pull requests read/write only.
- **Human approval.** Nothing is written until the user replies `/apply <id>` with the id from the preview. A different id leaves the pending fix in place. Pending fixes are stored per number in `accounts.db` for 15 minutes.
- **PR-only fix writes.** `/apply` puts the file on a new `codegenius/fix-*` branch and opens a pull request. It does not commit to the default branch, force-push, or merge. Merge and other publishing actions are gated; see below.
- **Redacted output.** Review replies, fix notes, and pull request bodies strip `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, and `github_pat_` tokens, including the same tokens with whitespace removed. The pull request body is only the sanitized one-line summary.
- **Private calls.** Developer operations go to `POST /github/ops/<op>` on the private API. File reads, pull request diffs, and fix pull requests still use `/github/read`, `/github/pull`, and `/github/fix-pr`. Logs record outcomes only, never tokens or file contents.

## Automatic pull request review

CodeGenius can watch a repository and review every pull request automatically, the way a review bot does. Each P1 account watches repos with its own GitHub token and Groq key.

Commands (plain chat works too, for example "watch my repo owner/repo", "what repos are you watching", "stop watching it" or "review this PR <link>"):

- `/watch owner/repo` creates a `pull_request` webhook on the repo pointing at `https://setup.p1.kadamsahil.com/github/webhook`, with a random per-repo secret. The repo, WhatsApp number, hook id and the encrypted secret are stored in `accounts.db` (`repo_watches`). The token needs **Webhooks: read and write** in addition to Contents and Pull requests.
- `/unwatch owner/repo` deletes the webhook and the row. `/watching` lists watched repos.
- `/prreview <PR link>` runs the same review on demand and posts it. Add `force` to review a commit that was already reviewed.

How a review runs:

1. **Webhook.** `POST /github/webhook` reads the raw body, looks up the repo's secret and checks `X-Hub-Signature-256` with a constant-time HMAC SHA-256 compare. Bad or unknown signatures get 401. `ping` gets 200. `pull_request` events with action `opened`, `synchronize` or `reopened` get 202 straight away and the review runs in the background.
2. **Queue and dedupe.** Reviews run one at a time. Each job is keyed by repo, PR and head sha, so repeated deliveries are dropped. Every posted review ends with a hidden `<!-- codegenius-review sha=... -->` marker, so the same commit is never reviewed twice even after a restart.
3. **Incremental.** For `synchronize`, the files changed between the previous and the new head (compare API) are reviewed; otherwise all changed files are reviewed, up to 10 files. Each file is split so one model call stays under about 5,000 input tokens, and the findings are combined.
4. **Retrieve and generate.** For each file the patch is annotated with new-file line numbers, the top guidelines are retrieved from the `codegenius` Qdrant collection, and the model returns strict JSON findings: path, line, severity, title, explanation and suggestion. Unparseable replies become summary notes.
5. **Validate.** Every finding's line is checked against the added and context lines on the right side of that file's diff. Valid findings become inline comments; the rest move to the summary.
6. **Post.** One review is posted with `event: COMMENT`, inline comments and a summary body with a findings table by severity, files reviewed, retrieved guidelines and the marker. Token patterns are redacted from everything posted. CodeGenius never approves, requests changes or merges. If GitHub rejects an inline position, the review is posted as summary only.
7. **WhatsApp.** The watcher gets the review itself: PR title and link, counts by severity, and each issue as file:line, severity, title and a one-line fix, split into WhatsApp-sized messages.

## GitHub automation and software factory

Chat can drive the repository, not only read it. With a linked token, P1 commits on a branch, opens and updates pull requests, reports CI, and can run a factory loop from an issue through merge. Publishing and destructive actions stay behind a confirmation gate. The model can describe those actions. It cannot perform them.

### Chat-driven GitHub tools

Ordinary messages use the linked token. Slash commands remain for `/fix`, `/apply <id>`, `/watch`, and `/prreview`.

| Area | What chat can do |
| --- | --- |
| Code | Read files and directories. Commit one or many files on a named branch, push that branch, and open a pull request. `/fix` is narrower: it stages one file, and only the path written in the command. |
| Pull requests | Open, edit title or body, review, approve, resolve review threads, merge, and close. |
| Issues | List and read issues, and comment on them. |
| Repository | Report the default branch and tree, CI checks on a commit or pull request, and releases. |

A review question and a `/fix` instruction are each cut at 500 characters before they reach retrieval or the model.

### Confirmation gate

These actions are gated: merge, close, delete, approve, cut a release, and any write on the default branch. P1 stores the action in `pending_actions` and waits. `yes`, `y`, `confirm`, or `/confirm-action <id>` runs that row and nothing else. The row expires after 10 minutes. The model has no tool that executes a gated action. A sentence in the model's reply is not approval. Webhook reviews stay `COMMENT` reviews; they do not approve, request changes, or merge.

### Automatic pull request review

`/watch owner/repo` registers a `pull_request` webhook. GitHub signs each delivery. P1 checks `X-Hub-Signature-256`, answers `202`, and reviews `opened`, `synchronize`, and `reopened` in the background. The same summary is sent to the watcher on WhatsApp. `/unwatch` removes the hook. The steps above (signature, queue, incremental diff, guideline retrieval, inline comments, WhatsApp summary) are the body of that review.

```mermaid
flowchart TB
  subgraph row1[Delivery]
    direction LR
    GitHub[GitHub] --> Hook[Webhook] --> Sign[Signature]
  end
  subgraph row2[Review]
    direction LR
    Queue[Queue] --> Diff[Chunked diff] --> Post[Comment]
  end
  Sign --> Queue
  Post --> Phone[WhatsApp]
```

### Factory loop

The loop below is the intended factory flow. It is not connected in this build. It starts when an issue is labeled `factory`, or when chat says `build issue #N`.

1. Comment the plan on the issue.
2. Create a branch.
3. Write the code and commit it on that branch.
4. Open a pull request.
5. Run a CodeGenius review.
6. If the review finds issues, push an auto-fix and review again, up to two rounds.
7. Read CI status.
8. Send a WhatsApp summary of the plan, the pull request, the review, and CI.
9. Merge only after the user replies `yes` within 10 minutes. Otherwise the pull request stays open.

```mermaid
flowchart TB
  subgraph row1[Start]
    direction LR
    start[Issue] --> plan[Plan] --> branch[Branch]
  end
  subgraph row2[Change]
    direction LR
    code[Commit] --> pr[Pull request] --> review[Review]
  end
  subgraph row3[Finish]
    direction LR
    ci[CI] --> summary[WhatsApp] --> gate{Yes?}
  end
  subgraph row4[Result]
    direction LR
    merge[Merge] --- open[Leave open]
  end
  branch --> code
  review --> ci
  gate --> merge
  gate --> open
```

### Example chat phrases

| Phrase | Result |
| --- | --- |
| review owner/repo src/app.py | Reviews that file. |
| commit src/app.py and src/auth.py on branch feature/login and open a PR | Multi-file commit on that branch, then a pull request. |
| edit PR 14 title and body | Updates the pull request. |
| approve PR 14 | Asks for `yes`. The model cannot approve on its own. |
| resolve the review threads on PR 14 | Resolves the open threads. |
| merge PR 14 | Gated. Needs `yes` within 10 minutes. |
| close PR 14 | Gated. |
| delete the branch feature/old | Gated. |
| commit this to the default branch | Gated. Default-branch writes need `yes`. |
| cut release v1.2.0 | Gated. |
| what is failing on owner/repo PR 14 | Reports CI checks. |
| list open issues in owner/repo | Lists issues. |
| watch owner/repo | Registers the pull request webhook. |
| build issue #12 | Starts the factory loop for issue 12. |
| /fix owner/repo app.py handle empty input | Stages a preview for `app.py` only. |
| /apply ab12cd34 | Opens the pull request when `ab12cd34` is the pending fix id. |
| yes | Confirms the gated action shown in the previous message, within 10 minutes. |
