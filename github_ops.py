"""GitHub developer operations for the private API.

Reads and writes go to api.github.com only. Repository and path checks come
from github_client, and HTTP errors use the same fixed messages.
"""

import base64
import inspect
import json
import re
from urllib.parse import quote

import requests

from github_client import API, GitHubError, check_repo, clean_path, response_header


MAX_DECODE_BYTES = 1_000_000
MAX_COMMIT_FILES = 20
MAX_COMMIT_FILE_BYTES = 200_000
MAX_COMMITS = 30
MAX_TREE_PATHS = 2000
MAX_READ_FILES = 10
MAX_DIFF_CHARS = 1_000_000
MAX_TEXT_BYTES = 100_000

_REF = re.compile(r"^[A-Za-z0-9._/-]{1,255}$")
_SHA = re.compile(r"^[0-9a-fA-F]{40}$")
_SECRET = re.compile(r"github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}")
_HEX = re.compile(r"\b[0-9a-fA-F]{32,}\b")
_B64 = re.compile(r"(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/])")

_THREADS = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          path
          line
          comments(first: 1) { nodes { body } }
        }
      }
    }
  }
}
""".strip()


def redact(text: str) -> str:
    """Strip GitHub tokens and long hex or base64 secrets from text."""
    if not isinstance(text, str) or text == "":
        return text if isinstance(text, str) else ""

    def base64_secret(match: re.Match) -> str:
        token = match.group(0)
        if "+" in token or "/" in token or token.endswith("="):
            return "[REDACTED]"
        if any(char.isdigit() for char in token) and any(char.isalpha() for char in token):
            return "[REDACTED]"
        return token

    cleaned = _SECRET.sub("[REDACTED]", text)
    cleaned = _HEX.sub("[REDACTED]", cleaned)
    return _B64.sub(base64_secret, cleaned)


def _check_ref(ref: str) -> str:
    if not isinstance(ref, str):
        raise GitHubError(400, "Invalid ref.")
    ref = ref.strip()
    if not _REF.fullmatch(ref) or ".." in ref or "@{" in ref or ref.endswith(".") or ref.endswith(".lock") or ref.startswith("-"):
        raise GitHubError(400, "Invalid ref.")
    if any(part in ("", ".", "..") for part in ref.split("/")):
        raise GitHubError(400, "Invalid ref.")
    return ref


def _check_head(head: str) -> str:
    if not isinstance(head, str) or head.count(":") > 1:
        raise GitHubError(400, "Invalid ref.")
    if ":" not in head:
        return _check_ref(head)
    owner, branch = head.split(":", 1)
    if not re.fullmatch(r"[A-Za-z0-9-]{1,39}", owner):
        raise GitHubError(400, "Invalid ref.")
    _check_ref(branch)
    return f"{owner}:{branch}"


def _sha(value, message: str = "GitHub did not return a commit SHA.") -> str:
    if not isinstance(value, str) or not _SHA.fullmatch(value):
        raise GitHubError(502, message)
    return value


def _positive_int(value, field: str = "number") -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 1_000_000_000:
        raise GitHubError(400, f"Invalid {field}.")
    return value


def _flag(value, field: str) -> bool:
    if value is None:
        return False
    if not isinstance(value, bool):
        raise GitHubError(400, f"Invalid {field}.")
    return value


def _prose(value, field: str, required: bool = True, limit: int = MAX_TEXT_BYTES) -> str:
    if not isinstance(value, str):
        raise GitHubError(400, f"Invalid {field}.")
    if required and not value.strip():
        raise GitHubError(400, f"{field} is empty.")
    if len(value.encode("utf-8")) > limit:
        raise GitHubError(413, f"{field} is too large.")
    return redact(value)


def _as_dict(body) -> dict:
    if not isinstance(body, dict):
        raise GitHubError(502, "GitHub returned an unreadable response.")
    return body


def _as_list(body) -> list:
    if not isinstance(body, list):
        raise GitHubError(502, "GitHub returned an unreadable response.")
    return body


def _names(value, field: str, limit: int = 20, pattern: str | None = None) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > limit:
        raise GitHubError(400, f"Invalid {field}.")
    names = []
    for item in value:
        if not isinstance(item, str) or not item.strip() or len(item) > 100 or any(ord(char) < 32 for char in item):
            raise GitHubError(400, f"Invalid {field}.")
        cleaned = item.strip()
        if pattern and not re.fullmatch(pattern, cleaned):
            raise GitHubError(400, f"Invalid {field}.")
        names.append(cleaned)
    return names


def _token(token: str) -> str:
    if not isinstance(token, str) or len(token) > 512 or re.search(r"[\x00-\x1f\x7f]", token):
        raise GitHubError(400, "Invalid GitHub token.")
    return token.strip()


def _headers(token: str) -> dict:
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "p1-codegenius"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _read_body(response, limit: int, strict: bool) -> bytes:
    if isinstance(response, requests.Response):
        chunks = []
        total = 0
        for chunk in response.iter_content(65536):
            if not chunk:
                continue
            if total + len(chunk) > limit:
                if strict:
                    response.close()
                    raise GitHubError(413, "GitHub response exceeded 1 MB.")
                chunks.append(chunk[: limit - total])
                response.close()
                return b"".join(chunks)
            chunks.append(chunk)
            total += len(chunk)
        return b"".join(chunks)
    raw = getattr(response, "content", b"") or b""
    if isinstance(raw, str):
        raw = raw.encode("utf-8")
    if not isinstance(raw, (bytes, bytearray)):
        raise GitHubError(502, "GitHub returned an unreadable response.")
    if len(raw) > limit:
        if strict:
            raise GitHubError(413, "GitHub response exceeded 1 MB.")
        return bytes(raw[:limit])
    return bytes(raw)


def _error_text(raw: bytes) -> str:
    try:
        body = json.loads(raw.decode("utf-8", errors="replace"))
    except (UnicodeError, json.JSONDecodeError, ValueError):
        return ""
    if isinstance(body, dict) and isinstance(body.get("message"), str):
        return body["message"]
    return ""


def _raise_for_status(response, raw: bytes) -> None:
    detail = _error_text(raw)
    low = detail.lower()
    limited = response.status_code == 429 or response_header(response, "X-RateLimit-Remaining") == "0" or bool(response_header(response, "Retry-After")) or "rate limit" in low
    if limited:
        raise GitHubError(429, "GitHub rate limit reached. Wait a minute and try again.")
    if response.status_code == 401:
        raise GitHubError(401, "GitHub refused the token. Link GitHub again with /github.")
    if response.status_code == 403:
        raise GitHubError(403, "GitHub refused access. Check the token's repository access and permissions.")
    if response.status_code == 404:
        raise GitHubError(404, "Not found on GitHub, or the token cannot see this repository.")
    if response.status_code == 422:
        raise GitHubError(422, "GitHub returned HTTP 422.")
    status = response.status_code if 400 <= response.status_code < 600 else 502
    raise GitHubError(status, f"GitHub returned HTTP {status}.")


def _exchange(token: str, method: str, path: str, payload: dict | None = None, params: dict | None = None):
    token = _token(token)
    if not path.startswith("/") or not (API + path).startswith("https://api.github.com/"):
        raise GitHubError(400, "Invalid GitHub URL.")
    options = {"headers": _headers(token), "timeout": 20, "allow_redirects": False, "stream": True}
    if payload is not None:
        options["json"] = payload
    if params:
        options["params"] = params
    try:
        response = requests.request(method, API + path, **options)
    except requests.RequestException as error:
        raise GitHubError(502, "GitHub is unreachable right now.") from error
    status = getattr(response, "status_code", 0) or 0
    try:
        if status >= 400:
            raw = _read_body(response, 8192, strict=False)
            _raise_for_status(response, raw)
        if 300 <= status < 400:
            raise GitHubError(502, "GitHub returned an unexpected redirect.")
        raw = _read_body(response, MAX_DECODE_BYTES, strict=True)
    finally:
        if isinstance(response, requests.Response):
            response.close()
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError) as error:
        raise GitHubError(502, "GitHub returned an unreadable response.") from error


def _ref_sha(token: str, repo: str, branch: str) -> str | None:
    try:
        body = _as_dict(_exchange(token, "GET", f"/repos/{repo}/git/ref/heads/{quote(branch, safe='')}"))
    except GitHubError as error:
        if error.status == 404:
            return None
        raise
    obj = body.get("object") if isinstance(body.get("object"), dict) else {}
    return _sha(obj.get("sha"))


def _default_branch(token: str, repo: str) -> str:
    body = _as_dict(_exchange(token, "GET", f"/repos/{repo}"))
    try:
        return _check_ref(body.get("default_branch"))
    except GitHubError:
        raise GitHubError(502, "GitHub did not return a default branch.") from None


def _resolve_commit(token: str, repo: str, ref: str) -> str:
    ref = _check_ref(ref)
    body = _as_dict(_exchange(token, "GET", f"/repos/{repo}/commits/{quote(ref, safe='')}"))
    return _sha(body.get("sha"))


def _prepare_files(files) -> list[tuple[str, str | None]]:
    if not isinstance(files, list) or not files:
        raise GitHubError(400, "Provide at least one file.")
    if len(files) > MAX_COMMIT_FILES:
        raise GitHubError(400, "Commit at most 20 files.")
    prepared = []
    seen = set()
    for item in files:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            raise GitHubError(400, "Invalid file path.")
        path = clean_path(item["path"])
        if not path:
            raise GitHubError(400, "Invalid file path.")
        if path in seen:
            raise GitHubError(400, "Duplicate file path.")
        seen.add(path)
        if "content" not in item:
            raise GitHubError(400, "Each file needs a content field.")
        content = item["content"]
        if content is None:
            prepared.append((path, None))
            continue
        if not isinstance(content, str):
            raise GitHubError(400, "File content must be text or null.")
        if len(content.encode("utf-8")) > MAX_COMMIT_FILE_BYTES:
            raise GitHubError(413, "Each file must be 200 KB or smaller.")
        prepared.append((path, redact(content)))
    return prepared


def _decode_content(encoded: str) -> tuple[str, bool]:
    compact = "".join(encoded.split())
    truncated = False
    raw_text = compact.encode("utf-8")
    if len(raw_text) > MAX_DECODE_BYTES:
        compact = raw_text[:MAX_DECODE_BYTES].decode("utf-8", errors="ignore")
        truncated = True
    compact = compact[: len(compact) - (len(compact) % 4)]
    try:
        raw = base64.b64decode(compact, validate=True)
    except (ValueError, TypeError) as error:
        raise GitHubError(415, "That file is not UTF-8 text.") from error
    if b"\x00" in raw:
        raise GitHubError(415, "That file is not UTF-8 text.")
    if len(raw) > MAX_DECODE_BYTES:
        raw = raw[:MAX_DECODE_BYTES]
        truncated = True
    try:
        return raw.decode("utf-8"), truncated
    except UnicodeDecodeError as error:
        raise GitHubError(415, "That file is not UTF-8 text.") from error


def _file_body(body: dict) -> dict:
    if body.get("type") not in (None, "file"):
        raise GitHubError(400, "That path is not a regular file.")
    try:
        size = int(body.get("size") or 0)
    except (TypeError, ValueError):
        size = 0
    if size > MAX_DECODE_BYTES:
        raise GitHubError(413, "GitHub response exceeded 1 MB.")
    encoded = body.get("content")
    sha = body.get("sha") if isinstance(body.get("sha"), str) else ""
    if not isinstance(encoded, str) or encoded.strip() == "":
        if size == 0 and isinstance(encoded, str):
            return {"sha": sha, "size": 0, "content": "", "truncated": False}
        raise GitHubError(413, "GitHub response exceeded 1 MB.")
    if body.get("encoding") not in (None, "base64"):
        raise GitHubError(415, "That file is not UTF-8 text.")
    text, truncated = _decode_content(encoded)
    return {"sha": sha, "size": size, "content": redact(text), "truncated": truncated}


def _side(value) -> dict:
    if not isinstance(value, dict):
        return {"ref": "", "sha": ""}
    ref = value.get("ref") if isinstance(value.get("ref"), str) else ""
    sha = value.get("sha") if isinstance(value.get("sha"), str) else ""
    return {"ref": ref, "sha": sha}


def _label_names(body) -> list[str] | None:
    if not isinstance(body, list):
        return None
    return [item.get("name") for item in body if isinstance(item, dict) and isinstance(item.get("name"), str)]


def _comment_page(body) -> list[dict]:
    comments = []
    for item in body if isinstance(body, list) else []:
        if not isinstance(item, dict):
            continue
        user = item.get("user") if isinstance(item.get("user"), dict) else {}
        text = item.get("body") if isinstance(item.get("body"), str) else ""
        comments.append({"id": item.get("id"), "body": redact(text), "user": user.get("login") if isinstance(user.get("login"), str) else ""})
    return comments


def _link_page(link: str, rel: str) -> int | None:
    if not link:
        return None
    for part in link.split(","):
        if f'rel="{rel}"' not in part:
            continue
        match = re.search(r"[?&]page=(\d+)", part)
        if match:
            return int(match.group(1))
    return None


def _issue_comments(token: str, repo: str, number: int) -> list[dict]:
    path = f"/repos/{repo}/issues/{number}/comments"
    response_body, link = _exchange_with_header(token, "GET", path, params={"per_page": 20}, header="Link")
    comments = _comment_page(response_body)
    last = _link_page(link, "last")
    if not last or last <= 1:
        return comments[-20:]
    last_body = _as_list(_exchange(token, "GET", path, params={"per_page": 20, "page": last}))
    last_comments = _comment_page(last_body)
    if len(last_comments) >= 20:
        return last_comments[-20:]
    if last == 1:
        return last_comments[-20:]
    prev = _comment_page(_exchange(token, "GET", path, params={"per_page": 20, "page": last - 1}))
    return (prev + last_comments)[-20:]


def _exchange_with_header(token: str, method: str, path: str, params: dict | None = None, header: str = "Link"):
    token = _token(token)
    options = {"headers": _headers(token), "timeout": 20, "allow_redirects": False, "stream": True}
    if params:
        options["params"] = params
    try:
        response = requests.request(method, API + path, **options)
    except requests.RequestException as error:
        raise GitHubError(502, "GitHub is unreachable right now.") from error
    status = getattr(response, "status_code", 0) or 0
    try:
        if status >= 400:
            raw = _read_body(response, 8192, strict=False)
            _raise_for_status(response, raw)
        if 300 <= status < 400:
            raise GitHubError(502, "GitHub returned an unexpected redirect.")
        raw = _read_body(response, MAX_DECODE_BYTES, strict=True)
        link = response_header(response, header)
    finally:
        if isinstance(response, requests.Response):
            response.close()
    if not raw:
        return {}, link
    try:
        return json.loads(raw.decode("utf-8")), link
    except (UnicodeError, json.JSONDecodeError) as error:
        raise GitHubError(502, "GitHub returned an unreadable response.") from error


def _graphql(token: str, query: str, variables: dict) -> dict:
    body = _as_dict(_exchange(token, "POST", "/graphql", payload={"query": query, "variables": variables}))
    if body.get("errors"):
        raise GitHubError(422, "GitHub returned HTTP 422.")
    return body


def _set_state(token: str, repo: str, number: int, state: str, kind: str) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    body = _as_dict(_exchange(token, "PATCH", f"/repos/{repo}/{kind}/{number}", payload={"state": state}))
    return {"number": body.get("number", number), "state": body.get("state") if isinstance(body.get("state"), str) else state}


def commit_files(token: str, repo: str, branch: str, message: str, files: list, base_branch: str | None = None, allow_default: bool = False) -> dict:
    repo = check_repo(repo)
    branch = _check_ref(branch)
    source = _check_ref(base_branch) if isinstance(base_branch, str) and base_branch.strip() else None
    if base_branch not in (None, "") and source is None:
        raise GitHubError(400, "Invalid ref.")
    allow_default = _flag(allow_default, "allow_default flag")
    prepared = _prepare_files(files)
    message = _prose(message, "Commit message")
    default = _default_branch(token, repo)
    if branch == default and not allow_default:
        raise GitHubError(400, "Refusing to commit to the default branch.")
    parent = _ref_sha(token, repo, branch)
    if parent is None:
        if branch == default:
            raise GitHubError(404, "Not found on GitHub, or the token cannot see this repository.")
        parent = _ref_sha(token, repo, source or default)
        if parent is None:
            raise GitHubError(404, "Not found on GitHub, or the token cannot see this repository.")
        _exchange(token, "POST", f"/repos/{repo}/git/refs", payload={"ref": f"refs/heads/{branch}", "sha": parent})
    current = _as_dict(_exchange(token, "GET", f"/repos/{repo}/git/commits/{parent}"))
    tree = current.get("tree") if isinstance(current.get("tree"), dict) else {}
    tree_sha = tree.get("sha")
    if not isinstance(tree_sha, str) or not _SHA.fullmatch(tree_sha):
        raise GitHubError(502, "GitHub did not return a tree SHA.")
    entries = []
    for path, content in prepared:
        if content is None:
            entries.append({"path": path, "mode": "100644", "type": "blob", "sha": None})
            continue
        blob = _as_dict(_exchange(token, "POST", f"/repos/{repo}/git/blobs", payload={"content": content, "encoding": "utf-8"}))
        entries.append({"path": path, "mode": "100644", "type": "blob", "sha": _sha(blob.get("sha"), "GitHub did not return a blob SHA.")})
    created = _as_dict(_exchange(token, "POST", f"/repos/{repo}/git/trees", payload={"base_tree": tree_sha, "tree": entries}))
    new_tree = created.get("sha")
    if not isinstance(new_tree, str) or not _SHA.fullmatch(new_tree):
        raise GitHubError(502, "GitHub did not return a tree SHA.")
    commit = _as_dict(_exchange(token, "POST", f"/repos/{repo}/git/commits", payload={"message": message, "tree": new_tree, "parents": [parent]}))
    commit_sha = _sha(commit.get("sha"))
    _exchange(token, "PATCH", f"/repos/{repo}/git/refs/heads/{quote(branch, safe='')}", payload={"sha": commit_sha})
    return {"sha": commit_sha, "branch": branch}


def create_branch(token: str, repo: str, name: str, from_ref: str | None = None) -> dict:
    repo = check_repo(repo)
    name = _check_ref(name)
    if from_ref:
        sha = _resolve_commit(token, repo, from_ref)
    else:
        sha = _resolve_commit(token, repo, _default_branch(token, repo))
    body = _as_dict(_exchange(token, "POST", f"/repos/{repo}/git/refs", payload={"ref": f"refs/heads/{name}", "sha": sha}))
    ref = body.get("ref") if isinstance(body.get("ref"), str) else f"refs/heads/{name}"
    return {"name": name, "sha": sha, "ref": ref}


def delete_branch(token: str, repo: str, name: str) -> dict:
    repo = check_repo(repo)
    name = _check_ref(name)
    if name == _default_branch(token, repo):
        raise GitHubError(400, "Refusing to delete the default branch.")
    _exchange(token, "DELETE", f"/repos/{repo}/git/refs/heads/{quote(name, safe='')}")
    return {"deleted": True, "name": name}


def get_default_branch(token: str, repo: str) -> dict:
    repo = check_repo(repo)
    return {"default_branch": _default_branch(token, repo)}


def list_repos(token: str) -> dict:
    body = _as_list(_exchange(token, "GET", "/user/repos", params={"per_page": 100, "sort": "updated"}))
    repos = []
    for item in body:
        if not isinstance(item, dict) or not isinstance(item.get("full_name"), str):
            continue
        description = item.get("description") if isinstance(item.get("description"), str) else ""
        default = item.get("default_branch") if isinstance(item.get("default_branch"), str) else ""
        repos.append({"full_name": item["full_name"], "private": bool(item.get("private")), "default_branch": default, "description": redact(description)})
    return {"repos": repos}


def list_commits(token: str, repo: str, ref: str | None = None, limit: int = 30) -> dict:
    repo = check_repo(repo)
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > MAX_COMMITS:
        raise GitHubError(400, "Limit must be from 1 to 30.")
    params = {"per_page": limit}
    if ref:
        params["sha"] = _check_ref(ref)
    body = _as_list(_exchange(token, "GET", f"/repos/{repo}/commits", params=params))
    commits = []
    for item in body[:limit]:
        if not isinstance(item, dict):
            continue
        commit = item.get("commit") if isinstance(item.get("commit"), dict) else {}
        author = commit.get("author") if isinstance(commit.get("author"), dict) else {}
        message = commit.get("message") if isinstance(commit.get("message"), str) else ""
        commits.append({
            "sha": item.get("sha") if isinstance(item.get("sha"), str) else "",
            "message": redact(message),
            "author": author.get("name") if isinstance(author.get("name"), str) else "",
            "date": author.get("date") if isinstance(author.get("date"), str) else "",
        })
    return {"commits": commits}


def list_prs(token: str, repo: str, state: str = "open") -> dict:
    repo = check_repo(repo)
    if not isinstance(state, str) or state not in {"open", "closed", "all"}:
        raise GitHubError(400, "Invalid pull request state.")
    body = _as_list(_exchange(token, "GET", f"/repos/{repo}/pulls", params={"state": state, "per_page": 30}))
    pulls = []
    for item in body:
        if not isinstance(item, dict):
            continue
        number = item.get("number")
        if isinstance(number, bool) or not isinstance(number, int):
            continue
        title = item.get("title") if isinstance(item.get("title"), str) else ""
        head = item.get("head") if isinstance(item.get("head"), dict) else {}
        base = item.get("base") if isinstance(item.get("base"), dict) else {}
        user = item.get("user") if isinstance(item.get("user"), dict) else {}
        pulls.append({
            "number": number,
            "title": redact(title),
            "state": item.get("state") if isinstance(item.get("state"), str) else state,
            "url": item.get("html_url") if isinstance(item.get("html_url"), str) else "",
            "draft": bool(item.get("draft")),
            "user": user.get("login") if isinstance(user.get("login"), str) else "",
            "head": head.get("ref") if isinstance(head.get("ref"), str) else "",
            "base": base.get("ref") if isinstance(base.get("ref"), str) else "",
        })
    return {"pulls": pulls}


def compare(token: str, repo: str, base: str, head: str) -> dict:
    repo = check_repo(repo)
    base, head = _check_ref(base), _check_ref(head)
    body = _as_dict(_exchange(token, "GET", f"/repos/{repo}/compare/{quote(base, safe='')}...{quote(head, safe='')}"))
    files = body.get("files") if isinstance(body.get("files"), list) else []
    budget, truncated, changed = MAX_DIFF_CHARS, False, []
    for item in files:
        if not isinstance(item, dict):
            continue
        patch = item.get("patch") if isinstance(item.get("patch"), str) else ""
        if len(patch) > budget:
            patch = patch[: max(0, budget)]
            truncated = True
        budget -= len(patch)
        additions = item.get("additions") if isinstance(item.get("additions"), int) and not isinstance(item.get("additions"), bool) else 0
        deletions = item.get("deletions") if isinstance(item.get("deletions"), int) and not isinstance(item.get("deletions"), bool) else 0
        changed.append({
            "filename": item.get("filename") if isinstance(item.get("filename"), str) else "",
            "status": item.get("status") if isinstance(item.get("status"), str) else "",
            "additions": additions,
            "deletions": deletions,
            "patch": redact(patch),
        })
    return {"files": changed, "truncated": truncated}


def get_tree(token: str, repo: str, ref: str | None = None) -> dict:
    repo = check_repo(repo)
    ref = _check_ref(ref) if ref else _default_branch(token, repo)
    body = _as_dict(_exchange(token, "GET", f"/repos/{repo}/git/trees/{quote(ref, safe='')}", params={"recursive": "1"}))
    tree = body.get("tree") if isinstance(body.get("tree"), list) else []
    paths = [item.get("path") for item in tree if isinstance(item, dict) and isinstance(item.get("path"), str)]
    truncated = bool(body.get("truncated")) or len(paths) > MAX_TREE_PATHS
    return {"ref": ref, "paths": paths[:MAX_TREE_PATHS], "truncated": truncated}


def read_files(token: str, repo: str, paths: list, ref: str | None = None) -> dict:
    repo = check_repo(repo)
    checked = _check_ref(ref) if ref else ""
    if not isinstance(paths, list) or not paths:
        raise GitHubError(400, "Provide at least one path.")
    if len(paths) > MAX_READ_FILES:
        raise GitHubError(400, "Read at most 10 files at once.")
    params = {"ref": checked} if checked else None
    files = []
    for raw_path in paths:
        if not isinstance(raw_path, str):
            raise GitHubError(400, "Invalid file path.")
        path = clean_path(raw_path)
        if not path:
            raise GitHubError(400, "Invalid file path.")
        body = _exchange(token, "GET", f"/repos/{repo}/contents/{quote(path)}", params=params)
        if isinstance(body, list):
            raise GitHubError(400, "That path is not a regular file.")
        files.append({"path": path, **_file_body(_as_dict(body))})
    return {"files": files}


def pr_open(token: str, repo: str, head: str, base: str, title: str, body: str) -> dict:
    repo = check_repo(repo)
    payload = {"title": _prose(title, "Pull request title"), "head": _check_head(head), "base": _check_ref(base), "body": _prose(body, "Pull request body", required=False)}
    opened = _as_dict(_exchange(token, "POST", f"/repos/{repo}/pulls", payload=payload))
    return {"number": opened.get("number"), "url": opened.get("html_url") or "", "state": opened.get("state") or ""}


def pr_get(token: str, repo: str, number: int) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    body = _as_dict(_exchange(token, "GET", f"/repos/{repo}/pulls/{number}"))
    text = body.get("body") if isinstance(body.get("body"), str) else ""
    title = body.get("title") if isinstance(body.get("title"), str) else ""
    mergeable = body.get("mergeable") if isinstance(body.get("mergeable"), bool) or body.get("mergeable") is None else None
    return {
        "number": body.get("number", number),
        "title": redact(title),
        "body": redact(text),
        "state": body.get("state") if isinstance(body.get("state"), str) else "",
        "mergeable": mergeable,
        "url": body.get("html_url") or "",
        "head": _side(body.get("head")),
        "base": _side(body.get("base")),
    }


def pr_edit(token: str, repo: str, number: int, title: str | None = None, body: str | None = None, base: str | None = None) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    payload = {}
    if title is not None:
        payload["title"] = _prose(title, "Pull request title")
    if body is not None:
        payload["body"] = _prose(body, "Pull request body", required=False)
    if base is not None:
        payload["base"] = _check_ref(base)
    if not payload:
        raise GitHubError(400, "Nothing to update.")
    updated = _as_dict(_exchange(token, "PATCH", f"/repos/{repo}/pulls/{number}", payload=payload))
    return {"number": updated.get("number", number), "title": redact(updated.get("title") or "") if isinstance(updated.get("title"), str) else payload.get("title", ""), "state": updated.get("state") or ""}


def pr_review(token: str, repo: str, number: int, event: str, body: str, comments: list | None = None) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    if event not in ("APPROVE", "REQUEST_CHANGES", "COMMENT"):
        raise GitHubError(400, "Review event must be APPROVE, REQUEST_CHANGES, or COMMENT.")
    text = _prose(body, "Review body", required=event != "APPROVE")
    if comments is None:
        comments = []
    if not isinstance(comments, list) or len(comments) > 50:
        raise GitHubError(400, "Invalid review comments.")
    payload = {"event": event, "body": text}
    clean = []
    for item in comments:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            raise GitHubError(400, "Invalid review comment.")
        path = clean_path(item["path"])
        if not path:
            raise GitHubError(400, "Invalid file path.")
        try:
            line = int(item["line"])
        except (KeyError, TypeError, ValueError):
            raise GitHubError(400, "Invalid review comment line.") from None
        if isinstance(item.get("line"), bool) or line < 1:
            raise GitHubError(400, "Invalid review comment line.")
        note = item.get("body")
        if not isinstance(note, str) or not note.strip():
            raise GitHubError(400, "Review comment body is empty.")
        clean.append({"path": path, "line": line, "side": "RIGHT", "body": _prose(note, "Review comment")})
    if clean:
        pull = _as_dict(_exchange(token, "GET", f"/repos/{repo}/pulls/{number}"))
        head = pull.get("head") if isinstance(pull.get("head"), dict) else {}
        payload["commit_id"] = _sha(head.get("sha"), "GitHub did not return the pull request head.")
        payload["comments"] = clean
    review = _as_dict(_exchange(token, "POST", f"/repos/{repo}/pulls/{number}/reviews", payload=payload))
    return {"id": review.get("id"), "state": review.get("state") or event, "url": review.get("html_url") or ""}


def pr_reply_comment(token: str, repo: str, number: int, comment_id: int, body: str) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    comment_id = _positive_int(comment_id, "comment id")
    reply = _as_dict(_exchange(token, "POST", f"/repos/{repo}/pulls/{number}/comments/{comment_id}/replies", payload={"body": _prose(body, "Comment")}))
    text = reply.get("body") if isinstance(reply.get("body"), str) else ""
    return {"id": reply.get("id"), "body": redact(text)}


def pr_threads(token: str, repo: str, number: int) -> list:
    repo = check_repo(repo)
    number = _positive_int(number)
    owner, name = repo.split("/", 1)
    body = _graphql(token, _THREADS, {"owner": owner, "name": name, "number": number})
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    repository = data.get("repository") if isinstance(data.get("repository"), dict) else None
    pull = repository.get("pullRequest") if isinstance(repository, dict) else None
    if not isinstance(pull, dict):
        raise GitHubError(404, "Not found on GitHub, or the token cannot see this repository.")
    threads = pull.get("reviewThreads") if isinstance(pull.get("reviewThreads"), dict) else {}
    nodes = threads.get("nodes") if isinstance(threads.get("nodes"), list) else []
    result = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        comments = node.get("comments") if isinstance(node.get("comments"), dict) else {}
        comment_nodes = comments.get("nodes") if isinstance(comments.get("nodes"), list) else []
        first = ""
        if comment_nodes and isinstance(comment_nodes[0], dict) and isinstance(comment_nodes[0].get("body"), str):
            first = redact(comment_nodes[0]["body"])
        line = node.get("line")
        if isinstance(line, bool) or not isinstance(line, int):
            line = None
        result.append({
            "id": node.get("id") if isinstance(node.get("id"), str) else "",
            "path": node.get("path") if isinstance(node.get("path"), str) else "",
            "line": line,
            "isResolved": bool(node.get("isResolved")),
            "first_comment": first,
        })
    return result


def pr_resolve_thread(token: str, thread_id: str, resolve: bool) -> dict:
    if not isinstance(thread_id, str) or not re.fullmatch(r"[A-Za-z0-9_+/=-]{1,200}", thread_id):
        raise GitHubError(400, "Invalid thread id.")
    if not isinstance(resolve, bool):
        raise GitHubError(400, "Resolve must be true or false.")
    field = "resolveReviewThread" if resolve else "unresolveReviewThread"
    query = f"mutation($id: ID!) {{ {field}(input: {{threadId: $id}}) {{ thread {{ id isResolved }} }} }}"
    body = _graphql(token, query, {"id": thread_id})
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    payload = data.get(field) if isinstance(data.get(field), dict) else {}
    thread = payload.get("thread") if isinstance(payload.get("thread"), dict) else {}
    if not thread:
        raise GitHubError(502, "GitHub returned an unreadable response.")
    return {"id": thread.get("id") if isinstance(thread.get("id"), str) else thread_id, "isResolved": bool(thread.get("isResolved"))}


def pr_merge(token: str, repo: str, number: int, method: str, sha: str | None = None) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    if method not in ("squash", "merge", "rebase"):
        raise GitHubError(400, "Merge method must be squash, merge, or rebase.")
    payload = {"merge_method": method}
    if sha:
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-fA-F]{7,40}", sha):
            raise GitHubError(400, "Invalid commit SHA.")
        payload["sha"] = sha
    body = _as_dict(_exchange(token, "PUT", f"/repos/{repo}/pulls/{number}/merge", payload=payload))
    message = body.get("message") if isinstance(body.get("message"), str) else ""
    merged_sha = body.get("sha") if isinstance(body.get("sha"), str) else ""
    return {"merged": bool(body.get("merged")), "sha": merged_sha, "message": redact(message)}


def pr_close(token: str, repo: str, number: int) -> dict:
    return _set_state(token, repo, number, "closed", "pulls")


def pr_reopen(token: str, repo: str, number: int) -> dict:
    return _set_state(token, repo, number, "open", "pulls")


def issue_create(token: str, repo: str, title: str, body: str, labels: list | None = None, assignees: list | None = None) -> dict:
    repo = check_repo(repo)
    payload = {"title": _prose(title, "Issue title"), "body": _prose(body, "Issue body", required=False)}
    label_names = _names(labels, "labels")
    people = _names(assignees, "assignees", pattern=r"[A-Za-z0-9-]{1,39}")
    if label_names:
        payload["labels"] = label_names
    if people:
        payload["assignees"] = people
    created = _as_dict(_exchange(token, "POST", f"/repos/{repo}/issues", payload=payload))
    return {"number": created.get("number"), "url": created.get("html_url") or "", "state": created.get("state") or ""}


def issue_get(token: str, repo: str, number: int) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    body = _as_dict(_exchange(token, "GET", f"/repos/{repo}/issues/{number}"))
    labels = body.get("labels") if isinstance(body.get("labels"), list) else []
    people = body.get("assignees") if isinstance(body.get("assignees"), list) else []
    text = body.get("body") if isinstance(body.get("body"), str) else ""
    title = body.get("title") if isinstance(body.get("title"), str) else ""
    return {
        "number": body.get("number", number),
        "title": redact(title),
        "body": redact(text),
        "state": body.get("state") if isinstance(body.get("state"), str) else "",
        "labels": [item.get("name") for item in labels if isinstance(item, dict) and isinstance(item.get("name"), str)],
        "assignees": [item.get("login") for item in people if isinstance(item, dict) and isinstance(item.get("login"), str)],
        "comments": _issue_comments(token, repo, number),
    }


def issue_comment(token: str, repo: str, number: int, body: str) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    created = _as_dict(_exchange(token, "POST", f"/repos/{repo}/issues/{number}/comments", payload={"body": _prose(body, "Comment")}))
    text = created.get("body") if isinstance(created.get("body"), str) else ""
    return {"id": created.get("id"), "body": redact(text)}


def issue_labels(token: str, repo: str, number: int, add: list | None = None, remove: list | None = None) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    added = _names(add, "labels")
    removed = _names(remove, "labels")
    current = None
    for label in removed:
        current = _exchange(token, "DELETE", f"/repos/{repo}/issues/{number}/labels/{quote(label, safe='')}")
    if added:
        current = _exchange(token, "POST", f"/repos/{repo}/issues/{number}/labels", payload={"labels": added})
    names = _label_names(current)
    if names is None:
        names = _label_names(_exchange(token, "GET", f"/repos/{repo}/issues/{number}/labels")) or []
    return {"labels": names}


def issue_assign(token: str, repo: str, number: int, assignees: list) -> dict:
    repo = check_repo(repo)
    number = _positive_int(number)
    people = _names(assignees, "assignees", pattern=r"[A-Za-z0-9-]{1,39}")
    if not people:
        raise GitHubError(400, "Provide assignees.")
    body = _as_dict(_exchange(token, "POST", f"/repos/{repo}/issues/{number}/assignees", payload={"assignees": people}))
    assigned = body.get("assignees") if isinstance(body.get("assignees"), list) else []
    return {"assignees": [item.get("login") for item in assigned if isinstance(item, dict) and isinstance(item.get("login"), str)]}


def issue_close(token: str, repo: str, number: int) -> dict:
    return _set_state(token, repo, number, "closed", "issues")


def issue_reopen(token: str, repo: str, number: int) -> dict:
    return _set_state(token, repo, number, "open", "issues")


def checks(token: str, repo: str, ref: str) -> dict:
    repo = check_repo(repo)
    ref = _check_ref(ref)
    encoded = quote(ref, safe="")
    status = _as_dict(_exchange(token, "GET", f"/repos/{repo}/commits/{encoded}/status"))
    runs = _as_dict(_exchange(token, "GET", f"/repos/{repo}/commits/{encoded}/check-runs", params={"per_page": 100}))
    statuses = status.get("statuses") if isinstance(status.get("statuses"), list) else []
    check_runs = runs.get("check_runs") if isinstance(runs.get("check_runs"), list) else []
    failing, pending = [], False
    for item in statuses:
        if not isinstance(item, dict):
            continue
        state = item.get("state")
        if state in ("failure", "error"):
            failing.append(item.get("context") if isinstance(item.get("context"), str) else "")
        elif state == "pending":
            pending = True
    failed_conclusions = {"failure", "timed_out", "cancelled", "action_required", "startup_failure"}
    for run in check_runs:
        if not isinstance(run, dict):
            continue
        if run.get("conclusion") in failed_conclusions:
            failing.append(run.get("name") if isinstance(run.get("name"), str) else "")
        elif run.get("status") in ("queued", "in_progress", "pending", "waiting"):
            pending = True
    if failing or status.get("state") in ("failure", "error"):
        state = "failure"
    elif pending or status.get("state") == "pending":
        state = "pending"
    else:
        state = "success"
    status_total = status.get("total_count") if isinstance(status.get("total_count"), int) and not isinstance(status.get("total_count"), bool) else len(statuses)
    run_total = runs.get("total_count") if isinstance(runs.get("total_count"), int) and not isinstance(runs.get("total_count"), bool) else len(check_runs)
    return {"state": state, "total": status_total + run_total, "failing": failing}


def releases_list(token: str, repo: str) -> dict:
    repo = check_repo(repo)
    body = _as_list(_exchange(token, "GET", f"/repos/{repo}/releases", params={"per_page": 30}))
    releases = []
    for item in body:
        if not isinstance(item, dict):
            continue
        name = item.get("name") if isinstance(item.get("name"), str) else ""
        releases.append({
            "id": item.get("id"),
            "tag": item.get("tag_name") if isinstance(item.get("tag_name"), str) else "",
            "name": redact(name),
            "draft": bool(item.get("draft")),
            "prerelease": bool(item.get("prerelease")),
            "url": item.get("html_url") or "",
        })
    return {"releases": releases}


def release_create(token: str, repo: str, tag: str, name: str, body: str, target: str | None = None, draft: bool = False, prerelease: bool = False) -> dict:
    repo = check_repo(repo)
    payload = {
        "tag_name": _check_ref(tag),
        "name": _prose(name, "Release name"),
        "body": _prose(body, "Release body", required=False),
        "draft": _flag(draft, "draft flag"),
        "prerelease": _flag(prerelease, "prerelease flag"),
    }
    if target:
        payload["target_commitish"] = _check_ref(target)
    created = _as_dict(_exchange(token, "POST", f"/repos/{repo}/releases", payload=payload))
    return {"id": created.get("id"), "tag": created.get("tag_name") or payload["tag_name"], "url": created.get("html_url") or ""}


def release_delete(token: str, repo: str, id: int) -> dict:
    repo = check_repo(repo)
    release_id = _positive_int(id, "release id")
    _exchange(token, "DELETE", f"/repos/{repo}/releases/{release_id}")
    return {"deleted": True, "id": release_id}


def tag_delete(token: str, repo: str, tag: str) -> dict:
    repo = check_repo(repo)
    tag = _check_ref(tag)
    _exchange(token, "DELETE", f"/repos/{repo}/git/refs/tags/{quote(tag, safe='')}")
    return {"deleted": True, "tag": tag}


OPERATIONS = (
    "commit_files",
    "create_branch",
    "delete_branch",
    "get_default_branch",
    "list_repos",
    "list_commits",
    "list_prs",
    "compare",
    "get_tree",
    "read_files",
    "pr_open",
    "pr_get",
    "pr_edit",
    "pr_review",
    "pr_reply_comment",
    "pr_threads",
    "pr_resolve_thread",
    "pr_merge",
    "pr_close",
    "pr_reopen",
    "issue_create",
    "issue_get",
    "issue_comment",
    "issue_labels",
    "issue_assign",
    "issue_close",
    "issue_reopen",
    "checks",
    "releases_list",
    "release_create",
    "release_delete",
    "tag_delete",
)


def run_op(name: str, token: str, arguments: dict):
    if name not in _OPS:
        raise GitHubError(404, "Unknown GitHub operation.")
    if not isinstance(arguments, dict):
        raise GitHubError(400, "Invalid request.")
    func = _OPS[name]
    accepted = inspect.signature(func).parameters
    kwargs = {"token": token if isinstance(token, str) else ""}
    for key, value in arguments.items():
        if key != "token" and key in accepted:
            kwargs[key] = value
    missing = [key for key, param in accepted.items() if key not in kwargs and param.default is inspect.Parameter.empty]
    if missing:
        raise GitHubError(400, "Missing " + ", ".join(missing) + ".")
    return func(**kwargs)


_OPS = {name: globals()[name] for name in OPERATIONS}
