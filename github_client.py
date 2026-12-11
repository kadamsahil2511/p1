"""Small GitHub REST client for CodeGenius reads and pull-request-only writes."""

import base64
import re
from urllib.parse import quote

import requests


API = "https://api.github.com"
MAX_FILE_BYTES = 30_000
MAX_PATCH_CHARS = 30_000
REPO_PATTERN = re.compile(r"^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$")


class GitHubError(RuntimeError):
    def __init__(self, status: int, message: str, detail: str = ""):
        super().__init__(message)
        self.status = status
        self.detail = detail


def response_header(response, name: str) -> str:
    headers = getattr(response, "headers", None)
    getter = getattr(headers, "get", None)
    if not callable(getter):
        return ""
    value = getter(name)
    return value if isinstance(value, str) else ""


def check_repo(repo: str) -> str:
    repo = repo.strip().removesuffix(".git")
    if not REPO_PATTERN.match(repo):
        raise GitHubError(400, "Use owner/name for the repository.")
    return repo


def clean_path(path: str) -> str:
    path = path.strip().strip("/")
    if any(part in ("", ".", "..") for part in path.split("/")) and path:
        raise GitHubError(400, "Invalid file path.")
    return path


class GitHub:
    def __init__(self, token: str = "", timeout: int = 20):
        self.token = token.strip()
        self.timeout = timeout

    def request(self, method: str, path: str, **kwargs):
        headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "p1-codegenius"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        try:
            response = requests.request(method, API + path, headers=headers, timeout=self.timeout, **kwargs)
        except requests.RequestException as error:
            raise GitHubError(502, "GitHub is unreachable right now.") from error
        if response.status_code >= 400:
            detail = ""
            try:
                body = response.json()
                if isinstance(body, dict) and isinstance(body.get("message"), str):
                    detail = body["message"]
            except ValueError:
                detail = ""
            low = detail.lower()
            limited = response.status_code == 429 or response_header(response, "X-RateLimit-Remaining") == "0" or bool(response_header(response, "Retry-After")) or "rate limit" in low
            if limited:
                raise GitHubError(429, "GitHub rate limit reached. Wait a minute and try again.", detail)
            if response.status_code == 401:
                raise GitHubError(401, "GitHub refused the token. Link GitHub again with /github.", detail)
            if response.status_code == 403:
                raise GitHubError(403, "GitHub refused access. Check the token's repository access and permissions.", detail)
            if response.status_code == 404:
                raise GitHubError(404, "Not found on GitHub, or the token cannot see this repository.", detail)
            status = response.status_code if 400 <= response.status_code < 600 else 502
            raise GitHubError(status, f"GitHub returned HTTP {status}.", detail)
        return response.json() if response.content else {}

    def user(self) -> dict:
        body = self.request("GET", "/user")
        return {"login": body.get("login", "")}

    def read(self, repo: str, path: str = "", ref: str = "") -> dict:
        repo, path = check_repo(repo), clean_path(path)
        params = {"ref": ref} if ref else None
        body = self.request("GET", f"/repos/{repo}/contents/{quote(path)}", params=params)
        if isinstance(body, list):
            entries = [{"name": item.get("name"), "path": item.get("path"), "type": item.get("type"), "size": item.get("size", 0)} for item in body[:200]]
            return {"repo": repo, "path": path, "ref": ref, "type": "dir", "entries": entries}
        if not isinstance(body, dict) or body.get("type") != "file":
            raise GitHubError(400, "That path is not a regular file.")
        try:
            size = int(body.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        if size > MAX_FILE_BYTES:
            raise GitHubError(413, f"File is {size} bytes; CodeGenius reads files up to {MAX_FILE_BYTES} bytes.")
        encoded = body.get("content")
        if not isinstance(encoded, str) or encoded.strip() == "":
            if size == 0 and isinstance(encoded, str):
                return {"repo": repo, "path": body.get("path", path), "ref": ref, "type": "file", "sha": body.get("sha", ""), "size": 0, "content": ""}
            raise GitHubError(413, f"File is {size} bytes; CodeGenius reads files up to {MAX_FILE_BYTES} bytes.")
        if body.get("encoding") not in (None, "base64"):
            raise GitHubError(415, "That file is not UTF-8 text.")
        try:
            raw = base64.b64decode("".join(encoded.split()), validate=True)
        except (ValueError, TypeError) as error:
            raise GitHubError(415, "That file is not UTF-8 text.") from error
        if b"\x00" in raw:
            raise GitHubError(415, "That file is not UTF-8 text.")
        if len(raw) > MAX_FILE_BYTES:
            raise GitHubError(413, f"File is {len(raw)} bytes; CodeGenius reads files up to {MAX_FILE_BYTES} bytes.")
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as error:
            raise GitHubError(415, "That file is not UTF-8 text.") from error
        return {"repo": repo, "path": body.get("path", path), "ref": ref, "type": "file", "sha": body.get("sha", ""), "size": size, "content": content}

    def pull(self, repo: str, number: int) -> dict:
        repo = check_repo(repo)
        pr = self.request("GET", f"/repos/{repo}/pulls/{int(number)}")
        files = self.request("GET", f"/repos/{repo}/pulls/{int(number)}/files", params={"per_page": 50})
        budget, changed = MAX_PATCH_CHARS, []
        for item in files:
            patch = (item.get("patch") or "")[:max(0, budget)]
            budget -= len(patch)
            changed.append({"filename": item.get("filename"), "status": item.get("status"), "additions": item.get("additions", 0), "deletions": item.get("deletions", 0), "patch": patch})
        head = pr.get("head") if isinstance(pr.get("head"), dict) else {}
        return {"repo": repo, "number": int(number), "title": pr.get("title", ""), "url": pr.get("html_url", ""), "state": pr.get("state", ""),
                "head_sha": head.get("sha", "") if isinstance(head.get("sha"), str) else "", "files": changed, "truncated": budget <= 0}

    def compare_files(self, repo: str, base: str, head: str) -> list[str]:
        repo = check_repo(repo)
        if not re.fullmatch(r"[0-9a-f]{7,40}", base or "") or not re.fullmatch(r"[0-9a-f]{7,40}", head or ""):
            raise GitHubError(400, "Invalid commit range.")
        body = self.request("GET", f"/repos/{repo}/compare/{base}...{head}")
        files = body.get("files") if isinstance(body, dict) else None
        return [item.get("filename") for item in files or [] if isinstance(item, dict) and isinstance(item.get("filename"), str)]

    def review_bodies(self, repo: str, number: int) -> list[str]:
        repo = check_repo(repo)
        reviews = self.request("GET", f"/repos/{repo}/pulls/{int(number)}/reviews", params={"per_page": 100})
        return [item.get("body") or "" for item in reviews if isinstance(item, dict)] if isinstance(reviews, list) else []

    def post_review(self, repo: str, number: int, commit_id: str, body: str, comments: list[dict]) -> dict:
        repo = check_repo(repo)
        clean = [{"path": str(item["path"]), "line": int(item["line"]), "side": "RIGHT", "body": str(item["body"])[:6000]} for item in comments[:50]]
        payload = {"event": "COMMENT", "body": body[:60000], "comments": clean}
        if commit_id:
            payload["commit_id"] = commit_id
        try:
            review = self.request("POST", f"/repos/{repo}/pulls/{int(number)}/reviews", json=payload)
        except GitHubError as error:
            if error.status != 422 or not clean:
                raise
            # GitHub rejects the whole review if one inline position is stale; fall back to summary only.
            fallback = {**payload, "comments": [], "body": (body + "\n\n_Inline comments could not be placed on this diff; see the findings table above._")[:60000]}
            review = self.request("POST", f"/repos/{repo}/pulls/{int(number)}/reviews", json=fallback)
            clean = []
        return {"id": review.get("id"), "url": review.get("html_url", ""), "inline": len(clean)}

    def create_hook(self, repo: str, url: str, secret: str) -> dict:
        repo = check_repo(repo)
        try:
            hook = self.request("POST", f"/repos/{repo}/hooks", json={
                "name": "web", "active": True, "events": ["pull_request"],
                "config": {"url": url, "content_type": "json", "secret": secret, "insecure_ssl": "0"},
            })
        except GitHubError as error:
            if error.status in (403, 404):
                raise GitHubError(403, "GitHub refused to create the webhook. Give the token Webhooks: read and write (and admin access to the repo), then try again.", error.detail) from error
            if error.status == 422 and "already exists" in error.detail.lower():
                raise GitHubError(409, "A webhook for this URL already exists on the repo. Remove it in GitHub settings, then /watch again.", error.detail) from error
            raise
        return {"id": hook.get("id"), "url": url}

    def delete_hook(self, repo: str, hook_id: int) -> dict:
        repo = check_repo(repo)
        try:
            self.request("DELETE", f"/repos/{repo}/hooks/{int(hook_id)}")
        except GitHubError as error:
            if error.status != 404:
                raise
        return {"deleted": True}

    def open_fix_pr(self, repo: str, path: str, content: str, branch: str, message: str, title: str, body: str) -> dict:
        repo, path = check_repo(repo), clean_path(path)
        if not path or not re.fullmatch(r"codegenius/fix-[a-z0-9]{4,16}", branch):
            raise GitHubError(400, "Invalid fix branch or path.")
        if len(content.encode("utf-8")) > MAX_FILE_BYTES:
            raise GitHubError(413, f"Fix is over {MAX_FILE_BYTES} bytes.")
        info = self.request("GET", f"/repos/{repo}")
        default = info.get("default_branch") if isinstance(info, dict) else None
        if not isinstance(default, str) or not re.fullmatch(r"[A-Za-z0-9._/-]{1,200}", default) or ".." in default.split("/"):
            raise GitHubError(502, "GitHub did not return a default branch.")
        ref = self.request("GET", f"/repos/{repo}/git/ref/heads/{quote(default, safe='')}")
        base = ref.get("object", {}).get("sha") if isinstance(ref, dict) else None
        if not isinstance(base, str) or not base or any(char.isspace() for char in base):
            raise GitHubError(502, "GitHub did not return the default branch commit.")
        try:
            self.request("POST", f"/repos/{repo}/git/refs", json={"ref": f"refs/heads/{branch}", "sha": base})
        except GitHubError as error:
            if error.status != 422 or "already exists" not in error.detail.lower():
                raise
        current = None
        try:
            current = self.request("GET", f"/repos/{repo}/contents/{quote(path)}", params={"ref": branch})
        except GitHubError as error:
            if error.status != 404:
                raise
        if isinstance(current, list):
            raise GitHubError(400, "That path is a directory.")
        if current is not None and (not isinstance(current, dict) or current.get("type") not in (None, "file")):
            raise GitHubError(400, "That path is not a regular file.")
        payload = {
            "message": (message or "fix: apply CodeGenius review fixes")[:200],
            "content": base64.b64encode(content.encode("utf-8")).decode("ascii"),
            "branch": branch,
        }
        sha = current.get("sha") if isinstance(current, dict) else None
        if isinstance(sha, str) and sha:
            payload["sha"] = sha
        elif current is not None:
            raise GitHubError(502, "GitHub did not return the file SHA needed to update it.")
        try:
            self.request("PUT", f"/repos/{repo}/contents/{quote(path)}", json=payload)
        except GitHubError as error:
            if "identical" not in error.detail.lower():
                if error.status == 409:
                    raise GitHubError(409, "The file changed on GitHub before the fix was applied. Run /fix again.", error.detail) from error
                raise
        try:
            pr = self.request("POST", f"/repos/{repo}/pulls", json={"title": title[:200], "head": branch, "base": default, "body": body[:60000]})
        except GitHubError as error:
            if error.status != 422:
                raise
            if "no commits between" in error.detail.lower():
                raise GitHubError(422, "GitHub found no changes between the fix branch and the default branch.", error.detail) from error
            owner = repo.split("/", 1)[0]
            existing = self.request("GET", f"/repos/{repo}/pulls", params={"head": f"{owner}:{branch}", "state": "open"})
            found = existing[0] if isinstance(existing, list) and existing and isinstance(existing[0], dict) else None
            if not found or not found.get("html_url"):
                raise GitHubError(422, "GitHub rejected the pull request.", error.detail) from error
            pr = found
        return {"repo": repo, "branch": branch, "base": default, "url": pr.get("html_url", ""), "number": pr.get("number")}
