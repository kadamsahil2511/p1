"""MCP tools that talk only to the private P1 API."""

import json
import os
import re

import requests
from mcp.server.mcpserver import MCPServer

_SECRET = re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gsk_[A-Za-z0-9_\-]{10,}")


def safe_detail(body, status: int) -> str:
    detail = body.get("detail") if isinstance(body, dict) else None
    if not isinstance(detail, str) or not detail.strip():
        detail = f"API returned HTTP {status}"
    return _SECRET.sub("[redacted]", detail)[:500]


mcp = MCPServer("p1-api")


def request_api(method: str, path: str, payload: dict | None = None):
    try:
        response = requests.request(
            method,
            os.getenv("P1_API_URL", "http://127.0.0.1:8765") + path,
            headers={"Authorization": f"Bearer {os.getenv('P1_API_TOKEN', '')}"},
            json=payload if method == "POST" else None,
            params=payload if method == "GET" else None,
            timeout=120 if path in ("/refresh", "/github/fix-pr") else 30,
        )
    except requests.RequestException as error:
        raise RuntimeError(f"P1 API unavailable: {error}") from error
    try:
        body = response.json()
    except ValueError as error:
        raise RuntimeError(f"P1 API returned HTTP {response.status_code} without JSON.") from error
    if response.status_code >= 400:
        raise RuntimeError(safe_detail(body, response.status_code))
    return body


@mcp.tool()
def probe_source(url: str) -> str:
    """Check whether a public news website can be extracted and show a sample."""
    return json.dumps(request_api("POST", "/sources/probe", {"url": url}))


@mcp.tool()
def add_source(url: str) -> str:
    """Add a public news website after its extraction probe succeeds."""
    return json.dumps(request_api("POST", "/sources", {"url": url}))


@mcp.tool()
def list_sources() -> str:
    """List approved tech news websites."""
    return json.dumps(request_api("GET", "/sources"))


@mcp.tool()
def remove_source(source_id: str) -> str:
    """Remove a source and its indexed articles."""
    return json.dumps(request_api("DELETE", f"/sources/{source_id}"))


@mcp.tool()
def refresh_news() -> str:
    """Fetch new articles from approved sites and index them in Qdrant."""
    return json.dumps(request_api("POST", "/refresh"))


@mcp.tool()
def latest_news(limit: int = 20) -> str:
    """Get the latest indexed tech news articles."""
    return json.dumps(request_api("GET", "/articles/latest", {"limit": limit}))


@mcp.tool()
def search_news(query: str, limit: int = 8) -> str:
    """Search indexed tech news articles by meaning."""
    return json.dumps(request_api("GET", "/articles/search", {"query": query, "limit": limit}))


@mcp.tool()
def scrape_page(url: str) -> str:
    """Read one public HTTPS page with Firecrawl for a WhatsApp link question."""
    return json.dumps(request_api("POST", "/web/scrape", {"url": url}))


@mcp.tool()
def review_code(code: str, language: str = "", question: str = "") -> str:
    """Find coding guidelines and past bug reports relevant to a code snippet for a CodeGenius review."""
    return json.dumps(request_api("POST", "/review", {"code": code, "language": language, "question": question}))


@mcp.tool()
def github_read_file(repo: str, path: str = "", ref: str = "", token: str = "") -> str:
    """Read a file or list a directory in a GitHub repository (owner/name)."""
    return json.dumps(request_api("POST", "/github/read", {"repo": repo, "path": path, "ref": ref, "token": token}))


@mcp.tool()
def github_review_pr(repo: str, number: int, token: str = "") -> str:
    """Fetch a pull request's changed files and patches for a CodeGenius review."""
    return json.dumps(request_api("POST", "/github/pull", {"repo": repo, "number": number, "token": token}))


@mcp.tool()
def github_open_fix_pr(repo: str, path: str, content: str, branch: str, message: str, title: str, body: str = "", token: str = "") -> str:
    """Open a pull request with one fixed file on a new codegenius/fix-* branch. Only call after the user approved with /apply."""
    return json.dumps(request_api("POST", "/github/fix-pr", {"repo": repo, "path": path, "content": content, "branch": branch, "message": message, "title": title, "body": body, "token": token}))


@mcp.tool()
def github_user(token: str) -> str:
    """Check a GitHub token and return the login it belongs to."""
    return json.dumps(request_api("POST", "/github/user", {"token": token}))


if __name__ == "__main__":
    mcp.run()
