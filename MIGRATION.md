# Monorepo cutover

`/opt/p1` is not a git checkout. Apply this tree as a diff. Do not run these steps until you intend to cut over. Nothing in this change deploys by itself.

Leave these in place:

- `/opt/p1/.env`
- `/opt/p1/data/` (includes `accounts.db`, Qdrant, and Mastra memory)
- `/opt/p1/public/`

## Delete these old paths

```
/opt/p1/api.py
/opt/p1/codegenius.py
/opt/p1/github_client.py
/opt/p1/github_ops.py
/opt/p1/keys.py
/opt/p1/logging_utils.py
/opt/p1/mcp_server.py
/opt/p1/news_store.py
/opt/p1/seed_sources.py
/opt/p1/sources.py
/opt/p1/default_sources.json
/opt/p1/codegenius_kb.json
/opt/p1/requirements-api.txt
/opt/p1/package-lock.json
/opt/p1/tsconfig.json
/opt/p1/src/
/opt/p1/test_api.py
/opt/p1/test_codegenius.py
/opt/p1/test_github.py
/opt/p1/test_github_ops.py
/opt/p1/test_keys.py
/opt/p1/test_mcp_server.py
/opt/p1/test_news_store.py
/opt/p1/test_public_site.py
/opt/p1/test_sources.py
```

Replace `/opt/p1/package.json` with the new root script file. It is not the old bot manifest.

## New paths

```
/opt/p1/apps/bot/          src/, tests/, package.json, package-lock.json, tsconfig.json
/opt/p1/apps/api/          Python modules, paths.py, requirements.txt, pytest.ini, tests/, data/
/opt/p1/apps/api/data/     default_sources.json, codegenius_kb.json
/opt/p1/package.json       root test and start scripts
/opt/p1/MIGRATION.md
```

Also replace `Dockerfile`, `.dockerignore`, `compose.yaml`, `run.sh`, `run-container.sh`, `README.md`, `DESIGN.md`, `.env.example`, and `.github/workflows/ci-cd.yml`.

The workflow on `main` still rsyncs with `--delete` (that removes the old paths) and runs `docker compose up -d --build`. For a manual cutover, use the narrower rebuild below so Evolution, Postgres, and Redis stay up.

## Rebuild

From `/opt/p1`:

```sh
docker compose build p1 && docker compose up -d --no-build --no-deps p1
```

Ports stay the same. The bot is on `127.0.0.1:3000`. The API inside the container is on `127.0.0.1:8765`. The volume `./data:/app/data` is unchanged, so `/app/data/accounts.db` stays. `.env` stays at `/opt/p1/.env` and is passed in with `env_file`. The process also resolves `P1_ENV_FILE` (default `/app/.env` in the image).

## Where runtime files resolve

| File | Old path | New path | Override |
| --- | --- | --- | --- |
| `.env` | repo root, next to `keys.py` | repo root | `P1_ENV_FILE` |
| `accounts.db` and Qdrant | `data/`, container `/app/data` | same | `P1_DATA_DIR`, else `DATA_DIR` |
| MCP server | `mcp_server.py` at the repo root | `apps/api/mcp_server.py` | `P1_MCP_SERVER` |
| Guideline JSON | `codegenius_kb.json` next to `codegenius.py` | `apps/api/data/codegenius_kb.json` | `P1_KB_PATH` |
| Source seed | `default_sources.json` next to `api.py` | `apps/api/data/default_sources.json` | `P1_DEFAULT_SOURCES` |
| Static guide | `public/` | `public/` | none |

Python modules stay flat in `apps/api` so `uvicorn api:app` and the existing imports stay the same. `PYTHONPATH` includes `/app/apps/api` in the image.

## Factory files

`dev/factory` is not in this tree. When those files are merged, put them here:

- `src/factory.ts` goes to `apps/bot/src/factory.ts`
- `src/factory-core.ts` goes to `apps/bot/src/factory-core.ts`
- `src/factory.test.ts` goes to `apps/bot/tests/integration/factory.test.ts`
