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
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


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
            try:
                message = response.json().get("message", "")
            except ValueError:
                message = ""
            if response.status_code in (401, 403):
                message = "GitHub refused access. Check the token's repository access and permissions." + (f" ({message})" if message else "")
            elif response.status_code == 404:
                message = "Not found on GitHub, or the token cannot see this repository."
            raise GitHubError(response.status_code, message or f"GitHub returned HTTP {response.status_code}.")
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
        if body.get("type") != "file":
            raise GitHubError(400, "That path is not a regular file.")
        size = int(body.get("size") or 0)
        if size > MAX_FILE_BYTES or not body.get("content"):
            raise GitHubError(413, f"File is {size} bytes; CodeGenius reads files up to {MAX_FILE_BYTES} bytes.")
        try:
            content = base64.b64decode(body["content"]).decode("utf-8")
        except (ValueError, UnicodeDecodeError) as error:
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
        return {"repo": repo, "number": int(number), "title": pr.get("title", ""), "url": pr.get("html_url", ""), "state": pr.get("state", ""), "files": changed, "truncated": budget <= 0}

    def open_fix_pr(self, repo: str, path: str, content: str, branch: str, message: str, title: str, body: str) -> dict:
        repo, path = check_repo(repo), clean_path(path)
        if not path or not re.fullmatch(r"codegenius/fix-[a-z0-9]{4,16}", branch):
            raise GitHubError(400, "Invalid fix branch or path.")
        info = self.request("GET", f"/repos/{repo}")
        default = info["default_branch"]
        base = self.request("GET", f"/repos/{repo}/git/ref/heads/{quote(default)}")["object"]["sha"]
        self.request("POST", f"/repos/{repo}/git/refs", json={"ref": f"refs/heads/{branch}", "sha": base})
        current = self.request("GET", f"/repos/{repo}/contents/{quote(path)}", params={"ref": branch})
        self.request("PUT", f"/repos/{repo}/contents/{quote(path)}", json={
            "message": message, "content": base64.b64encode(content.encode("utf-8")).decode("ascii"),
            "sha": current.get("sha"), "branch": branch,
        })
        pr = self.request("POST", f"/repos/{repo}/pulls", json={"title": title, "head": branch, "base": default, "body": body})
        return {"repo": repo, "branch": branch, "base": default, "url": pr.get("html_url", ""), "number": pr.get("number")}
