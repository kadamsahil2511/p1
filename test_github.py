import base64
import json
import sys
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

from api import create_app
from github_client import GitHub, GitHubError, check_repo
from mcp_server import github_open_fix_pr, github_read_file
from news_store import NewsStore
from sources import SourceRegistry


def reply(status=200, body=None):
    return Mock(status_code=status, content=b"x", json=lambda: body if body is not None else {})


def test_reads_file_and_directory_and_sends_token():
    content = base64.b64encode(b"print('hi')\n").decode()
    with patch("github_client.requests.request", return_value=reply(body={"type": "file", "path": "app.py", "sha": "abc", "size": 12, "content": content})) as send:
        result = GitHub("tok").read("octo/demo", "app.py", "main")
    assert result["content"] == "print('hi')\n" and result["sha"] == "abc"
    assert send.call_args.args[1] == "https://api.github.com/repos/octo/demo/contents/app.py"
    assert send.call_args.kwargs["headers"]["Authorization"] == "Bearer tok"
    assert send.call_args.kwargs["params"] == {"ref": "main"}
    with patch("github_client.requests.request", return_value=reply(body=[{"name": "src", "path": "src", "type": "dir", "size": 0}])) as send:
        listing = GitHub().read("octo/demo")
    assert listing["type"] == "dir" and listing["entries"][0]["path"] == "src"
    assert "Authorization" not in send.call_args.kwargs["headers"]


def test_rejects_large_files_bad_repos_and_traversal():
    with patch("github_client.requests.request", return_value=reply(body={"type": "file", "size": 90000, "content": ""})):
        with pytest.raises(GitHubError, match="up to"):
            GitHub().read("octo/demo", "big.py")
    with pytest.raises(GitHubError):
        check_repo("not a repo")
    with pytest.raises(GitHubError):
        GitHub().read("octo/demo", "../secret")


def test_pull_request_files_are_collected():
    calls = [reply(body={"title": "Add login", "html_url": "https://github.com/octo/demo/pull/7", "state": "open"}),
             reply(body=[{"filename": "a.py", "status": "modified", "additions": 2, "deletions": 1, "patch": "+x = 1"}])]
    with patch("github_client.requests.request", side_effect=calls):
        pull = GitHub("tok").pull("octo/demo", 7)
    assert pull["title"] == "Add login" and pull["files"][0]["patch"] == "+x = 1"


def test_fix_pr_uses_new_branch_and_never_the_default_branch():
    calls = [reply(body={"default_branch": "main"}), reply(body={"object": {"sha": "base"}}), reply(201, {"ref": "x"}),
             reply(body={"sha": "filesha"}), reply(body={"commit": {}}), reply(201, {"html_url": "https://github.com/octo/demo/pull/9", "number": 9})]
    with patch("github_client.requests.request", side_effect=calls) as send:
        result = GitHub("tok").open_fix_pr("octo/demo", "app.py", "fixed\n", "codegenius/fix-ab12cd34", "fix: x", "fix: x", "notes")
    assert result["url"].endswith("/pull/9")
    methods = [(call.args[0], call.args[1].split("api.github.com")[1]) for call in send.call_args_list]
    assert ("POST", "/repos/octo/demo/git/refs") in methods and ("POST", "/repos/octo/demo/pulls") in methods
    put = send.call_args_list[4]
    assert put.args[0] == "PUT" and put.kwargs["json"]["branch"] == "codegenius/fix-ab12cd34" and put.kwargs["json"]["sha"] == "filesha"
    assert all(call.args[0] != "DELETE" for call in send.call_args_list)
    with pytest.raises(GitHubError):
        GitHub("tok").open_fix_pr("octo/demo", "app.py", "x", "main", "m", "t", "b")


def test_api_github_routes_need_auth_and_map_errors(tmp_path):
    client = TestClient(create_app(SourceRegistry(tmp_path / "sources.json"), NewsStore(tmp_path / "qdrant"), "secret"))
    assert client.post("/github/read", json={"repo": "octo/demo"}).status_code == 401
    headers = {"Authorization": "Bearer secret"}
    with patch("github_client.requests.request", return_value=reply(404, {"message": "Not Found"})):
        response = client.post("/github/read", json={"repo": "octo/demo", "path": "x.py"}, headers=headers)
    assert response.status_code == 404
    assert client.post("/github/fix-pr", json={"repo": "octo/demo", "path": "a", "content": "b", "branch": "codegenius/fix-abcd", "message": "m", "title": "t"}, headers=headers).status_code == 400


def test_mcp_github_tools_call_private_api():
    response = Mock(status_code=200, json=lambda: {"type": "dir", "entries": []})
    with patch("mcp_server.requests.request", return_value=response) as send:
        assert json.loads(github_read_file("octo/demo"))["type"] == "dir"
    assert send.call_args.args[1].endswith("/github/read")
    with patch("mcp_server.requests.request", return_value=Mock(status_code=200, json=lambda: {"url": "u"})) as send:
        github_open_fix_pr("octo/demo", "a.py", "x", "codegenius/fix-abcd", "m", "t", token="tok")
    assert send.call_args.kwargs["timeout"] == 120
