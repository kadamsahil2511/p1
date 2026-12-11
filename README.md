# P1 Assistant

P1 Assistant is a self-hosted WhatsApp assistant for conversation and technology news. A Mastra workflow retrieves articles, its agent handles Groq chat and per-user memory, and a private MCP server calls the FastAPI P1 API. The API manages a defined source pool and local Qdrant search. The linked WhatsApp account runs through Evolution API.

**Public guide:** [p1.kadamsahil.com](https://p1.kadamsahil.com) explains WhatsApp registration, key setup, and commands. Vercel serves the static guide. Short-lived setup links use `setup.p1.kadamsahil.com`; they cannot be opened without a link sent in WhatsApp.

## Guest demo

Recruiters can try retrieval chat at [p1.kadamsahil.com#try](https://p1.kadamsahil.com#try) with no WhatsApp and no Groq key in the browser. The Vercel landing posts to `https://setup.p1.kadamsahil.com/guest/*`; inference stays on the VPS.

Set `GUEST_ENABLED=true` and `python keys.py set GUEST_GROQ_API_KEY`, then restart Compose. Guest chat uses only `GUEST_GROQ_API_KEY` (not `GROQ_API_KEY`). Until both are set, `/guest/chat` returns a warming-up message and the landing still loads. Guest sessions cannot scrape URLs, add sources, or run the owner digest.

## Setup and start

Use Python 3.12+ and Node 22+. From this directory:

```sh
npm ci
python3 -m venv .venv
.venv/bin/pip install -r requirements-api.txt pytest
cp .env.example .env
# Fill in the .env values. Generate ACCOUNT_ENCRYPTION_KEY with: openssl rand -base64 32
./run.sh
```

`npm run check`, `npm test`, and `.venv/bin/python -m pytest -q test_api.py test_sources.py test_news_store.py test_mcp_server.py test_keys.py` verify the two layers. Stop with Ctrl+C. Runtime logs use JSON stage names such as `server.ready`, `digest.start`, `whatsapp.sent`, and `schedule.failed`. `GET http://127.0.0.1:3000/health` checks the webhook service; `GET http://127.0.0.1:8766/health` checks the P1 API.

The local `.env` can use `http://127.0.0.1:3000` for setup tests. A phone cannot open that localhost address; actual WhatsApp signup uses the VPS `SETUP_BASE_URL=https://setup.p1.kadamsahil.com` behind Nginx.

Set the Evolution API instance webhook to `http://host.docker.internal:3000/webhook/<WEBHOOK_SECRET>` if Evolution runs in Docker on the same computer, or to the host's private network address on a server. Subscribe to `MESSAGES_UPSERT`. The webhook accepts inbound direct messages; groups are ignored. The Evolution API port and Mastra webhook stay private. Pair a dedicated WhatsApp number with the Evolution instance's QR code. The owner number is your personal WhatsApp number, in international digits without `+`.

Commands: `/register`, `/confirm <code>`, `/account`, `/deleteaccount`, `/help`, `/newchat`, `/latest`, `/ask <question>`, `/review <code>`, `/github`, `/repo owner/name [path] [ref]`, `/fix owner/name path`, `/apply`, `/cancel`, `/watch owner/repo`, `/unwatch owner/repo`, `/watching`, `/prreview <PR link>`, `/sources`. Only the owner can use `/addsource <https-url>`, `/removesource <id>`, and `/refresh`. Any direct-message sender can register. `/register` sends a ten-minute HTTPS setup link; the page asks for a required Primary Groq key and optional, different Backup Groq key. The server checks each key against Groq's model list, then sends a confirmation code to that WhatsApp number. Only `/confirm <code>` from the same number activates the encrypted keys. A new registration replaces both keys; leaving Backup blank removes it. The bot does not accept keys in chat. Tapping the link may open WhatsApp's in-app browser, depending on the phone's settings.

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

Manage secrets with `python keys.py status` and `python keys.py set GROQ_API_KEY` (or another listed key). Values are entered without echo and are never printed by `status`. Restart Compose after rotating a key. The `.env` file is ignored by Git and mode `0600`.

## CI/CD

The [GitHub Actions workflow](.github/workflows/ci-cd.yml) runs TypeScript checks, Node tests, Python tests, and Compose validation for pushes and pull requests. A successful push to `main` syncs code to `/opt/p1`, rebuilds the Compose stack, and checks the private health endpoint. The `production` job uses a dedicated `p1deploy` SSH user and pinned server host key. Set repository secrets `DEPLOY_SSH_KEY` and `DEPLOY_KNOWN_HOSTS`; application credentials remain only in the VPS `.env`.

## CodeGenius code review

CodeGenius is a code review tool beside the news and link tools. Send `/review` followed by code, or paste a ``` code block in chat; messages that clearly contain code are routed to a review automatically.

RAG flow:

1. **Ingest.** `codegenius_kb.json` holds coding guidelines (OWASP Top 10 items, PEP 8 and Python pitfalls, JS/TS, Java and general rules) plus sample resolved bug reports marked `"demo": true`. On API start, `codegenius.py` embeds each entry as a lexical sparse vector and upserts it into its own local Qdrant collection, `codegenius`, separate from the news collection. Stable ids keep reseeding idempotent.
2. **Retrieve.** `POST /review` (`{code, language?, question?}`) vectorizes the snippet and returns the top 4 guideline and bug report matches with ids and titles. The private MCP server exposes it as `review_code`.
3. **Augment.** The `codegenius-review` Mastra workflow calls `review_code` and builds a prompt with the matches and the code, both marked as data.
4. **Generate.** The agent answers with the user's own Groq key (primary, then backup) in a short WhatsApp format: bugs found with severity, why, fixed code, guidelines used, and a reminder to run tests before merging.

## GitHub integration

CodeGenius can review and fix code straight from GitHub. Each registered user links their own token; nothing is shared between numbers.

Commands:

- `/github` sends a ten-minute private HTTPS link. The page takes a GitHub personal access token, checks it with `GET https://api.github.com/user`, then sends a confirmation code to the same WhatsApp number. Only `/confirm <code>` links it. `/github status` shows the linked login and `/github remove` deletes the token.
- `/repo owner/name [path] [ref]` lists a folder (or the repo root) or runs the CodeGenius review on one file (up to 30 KB). `/repo owner/name#12` or a pull request link reviews the PR's changed files. Public repositories work without a linked token.
- `/fix owner/name path [instruction]` reads the file, retrieves matching guidelines, asks the model for the complete corrected file, and replies with a summary and a compact diff preview. The change is only staged. `/apply` within 15 minutes creates `codegenius/fix-<id>` from the default branch, commits the file with a `fix: <summary>` message and opens a pull request with the review notes. `/cancel` drops it.
- In ordinary chat, users with a linked token can ask about a repository; the agent has `github_read_file`, `github_review_pr` and `github_open_fix_pr` tools beside `review_code`. The fix tool only stages a change, so writes still need `/apply`.

Security model:

- **Encrypted token.** The token is stored per number with AES-256-GCM using `ACCOUNT_ENCRYPTION_KEY`, the same as Groq keys. It is never accepted in chat; messages that look like `ghp_` or `github_pat_` tokens are refused with a pointer to `/github`.
- **Least privilege.** The setup page asks for a fine-grained token limited to chosen repositories with Contents and Pull requests read/write only.
- **Human approval.** Nothing is written until the user replies `/apply`. Pending fixes live in memory for 15 minutes and are lost on restart.
- **PR-only writes.** Fixes go to a new `codegenius/fix-*` branch and a pull request. P1 never commits to the default branch, force-pushes or merges.
- **Private calls.** GitHub requests run in the private P1 API (`/github/read`, `/github/pull`, `/github/fix-pr`, `/github/user`) behind the API token and are exposed through matching MCP tools. Logs record outcomes only, never tokens or file contents.

## Automatic pull request review

CodeGenius can watch a repository and review every pull request automatically, the way a review bot does. Each P1 account watches repos with its own GitHub token and Groq key.

Commands (plain chat works too, for example "watch my repo owner/repo", "what repos are you watching", "stop watching it" or "review this PR <link>"):

- `/watch owner/repo` creates a `pull_request` webhook on the repo pointing at `https://setup.p1.kadamsahil.com/github/webhook`, with a random per-repo secret. The repo, WhatsApp number, hook id and the encrypted secret are stored in `accounts.db` (`repo_watches`). The token needs **Webhooks: read and write** in addition to Contents and Pull requests.
- `/unwatch owner/repo` deletes the webhook and the row. `/watching` lists watched repos.
- `/prreview <PR link>` runs the same review on demand and posts it. Add `force` to review a commit that was already reviewed.

How a review runs:

1. **Webhook.** `POST /github/webhook` reads the raw body, looks up the repo's secret and checks `X-Hub-Signature-256` with a constant-time HMAC SHA-256 compare. Bad or unknown signatures get 401. `ping` gets 200. `pull_request` events with action `opened`, `synchronize` or `reopened` get 202 straight away and the review runs in the background.
2. **Queue and dedupe.** Reviews run one at a time. Each job is keyed by repo, PR and head sha, so repeated deliveries are dropped. Every posted review ends with a hidden `<!-- codegenius-review sha=... -->` marker, so the same commit is never reviewed twice even after a restart.
3. **Incremental.** For `synchronize`, the files changed between the previous and the new head (compare API) are reviewed; otherwise all changed files are reviewed, up to 10 files and 6,000 characters of patch each.
4. **Retrieve and generate.** For each file the patch is annotated with new-file line numbers, the top guidelines are retrieved from the `codegenius` Qdrant collection, and the model returns strict JSON findings: path, line, severity, title, explanation and suggestion. Unparseable replies become summary notes.
5. **Validate.** Every finding's line is checked against the added and context lines on the right side of that file's diff. Valid findings become inline comments; the rest move to the summary.
6. **Post.** One review is posted with `event: COMMENT`, inline comments and a summary body with a findings table by severity, files reviewed, retrieved guidelines and the marker. Token patterns are redacted from everything posted. CodeGenius never approves, requests changes or merges. If GitHub rejects an inline position, the review is posted as summary only.
7. **WhatsApp.** The watcher gets the review itself: PR title and link, counts by severity, and each issue as file:line, severity, title and a one-line fix, split into WhatsApp-sized messages.
