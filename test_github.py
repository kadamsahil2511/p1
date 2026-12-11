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


def reply(status=200, body=None, headers=None):
    response = Mock(status_code=status, content=b"x", headers=headers or {})
    response.json = lambda: body if body is not None else {}
    return response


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


def test_github_errors_hide_tokens_and_distinguish_rate_limits():
    token = "ghp_supersecrettokenvalue1234567890"
    with patch("github_client.requests.request", return_value=reply(401, {"message": f"Bad credentials {token}"})):
        with pytest.raises(GitHubError, match="refused the token") as denied:
            GitHub(token).read("octo/demo", "a.py")
    assert denied.value.status == 401 and token not in str(denied.value)
    limited = reply(403, {"message": f"API rate limit exceeded {token}"}, {"X-RateLimit-Remaining": "0"})
    with patch("github_client.requests.request", return_value=limited):
        with pytest.raises(GitHubError, match="rate limit") as capped:
            GitHub(token).read("octo/demo", "a.py")
    assert capped.value.status == 429 and token not in str(capped.value)
    blocked = reply(403, {"message": "Resource not accessible by integration"}, {"X-RateLimit-Remaining": "50"})
    with patch("github_client.requests.request", return_value=blocked):
        with pytest.raises(GitHubError, match="refused access") as forbidden:
            GitHub(token).user()
    assert forbidden.value.status == 403
    binary = base64.b64encode(b"\x00\x01\xff").decode()
    with patch("github_client.requests.request", return_value=reply(body={"type": "file", "size": 3, "content": binary, "encoding": "base64"})):
        with pytest.raises(GitHubError, match="UTF-8"):
            GitHub().read("octo/demo", "a.bin")
    with patch("github_client.requests.request", return_value=reply(body={"type": "file", "size": 4, "content": "!!!!", "encoding": "base64"})):
        with pytest.raises(GitHubError, match="UTF-8"):
            GitHub().read("octo/demo", "bad.txt")
    wrapped = "\n".join(base64.b64encode(b"print(1)\n").decode()[i:i + 4] for i in range(0, 16, 4))
    with patch("github_client.requests.request", return_value=reply(body={"type": "file", "path": "a.py", "sha": "s", "size": 9, "content": wrapped, "encoding": "base64"})):
        assert GitHub().read("octo/demo", "a.py")["content"] == "print(1)\n"
    with patch("github_client.requests.request", return_value=reply(body={"type": "file", "path": "empty.txt", "sha": "e", "size": 0, "content": "", "encoding": "base64"})):
        assert GitHub().read("octo/demo", "empty.txt")["content"] == ""


def test_fix_pr_uses_default_sha_and_creates_a_missing_file():
    token = "ghp_supersecrettokenvalue1234567890"
    calls = [reply(body={"default_branch": "release/1.0"}), reply(body={"object": {"sha": "abc123"}}), reply(201, {"ref": "x"}),
             reply(404, {"message": "Not Found"}), reply(body={"content": {}}), reply(201, {"html_url": "https://github.com/octo/demo/pull/3", "number": 3})]
    with patch("github_client.requests.request", side_effect=calls) as send:
        result = GitHub(token).open_fix_pr("octo/demo", "new.py", "print(1)\n", "codegenius/fix-ab12cd34", "fix: x", "fix: x", "notes")
    assert result["base"] == "release/1.0" and result["url"].endswith("/pull/3")
    assert "/git/ref/heads/release%2F1.0" in send.call_args_list[1].args[1]
    assert send.call_args_list[2].kwargs["json"] == {"ref": "refs/heads/codegenius/fix-ab12cd34", "sha": "abc123"}
    put = send.call_args_list[4].kwargs["json"]
    assert put["branch"] == "codegenius/fix-ab12cd34" and "sha" not in put
    assert token not in json.dumps(put)
    exists = [reply(body={"default_branch": "main"}), reply(body={"object": {"sha": "base"}}), reply(422, {"message": "Reference already exists"}),
              reply(body={"sha": "filesha", "type": "file"}), reply(body={"commit": {}}), reply(422, {"message": "A pull request already exists"}),
              reply(body=[{"html_url": "https://github.com/octo/demo/pull/4", "number": 4}])]
    with patch("github_client.requests.request", side_effect=exists) as send:
        again = GitHub(token).open_fix_pr("octo/demo", "app.py", "fixed\n", "codegenius/fix-ab12cd34", "fix: x", "fix: x", "notes")
    assert again["url"].endswith("/pull/4")
    assert send.call_args_list[4].kwargs["json"]["sha"] == "filesha"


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


def test_post_review_is_comment_only_and_falls_back_without_inline_comments():
    calls = [reply(422, {"message": "Unprocessable Entity"}), reply(200, {"id": 5, "html_url": "https://github.com/o/r/pull/1#review-5"})]
    with patch("github_client.requests.request", side_effect=calls) as send:
        result = GitHub("tok").post_review("o/r", 1, "abc", "summary", [{"path": "a.py", "line": 3, "body": "x"}])
    first, second = send.call_args_list
    assert first.kwargs["json"]["event"] == "COMMENT" and first.kwargs["json"]["comments"][0]["side"] == "RIGHT"
    assert second.kwargs["json"]["comments"] == [] and result["inline"] == 0
    assert all(call.kwargs["json"]["event"] == "COMMENT" for call in send.call_args_list)


def test_hooks_compare_and_review_bodies():
    with patch("github_client.requests.request", return_value=reply(201, {"id": 77})) as send:
        assert GitHub("tok").create_hook("o/r", "https://example.com/github/webhook", "s" * 64)["id"] == 77
    config = send.call_args.kwargs["json"]
    assert config["events"] == ["pull_request"] and config["config"]["secret"] == "s" * 64
    with patch("github_client.requests.request", return_value=reply(403, {"message": "Resource not accessible by personal access token"})):
        with pytest.raises(GitHubError, match="Webhooks"):
            GitHub("tok").create_hook("o/r", "https://example.com/github/webhook", "s" * 64)
    with patch("github_client.requests.request", return_value=reply(404, {"message": "Not Found"})):
        assert GitHub("tok").delete_hook("o/r", 77) == {"deleted": True}
    with patch("github_client.requests.request", return_value=reply(200, {"files": [{"filename": "a.py"}, {"x": 1}]})):
        assert GitHub("tok").compare_files("o/r", "a" * 40, "b" * 40) == ["a.py"]
    with pytest.raises(GitHubError):
        GitHub("tok").compare_files("o/r", "main", "b" * 40)
    with patch("github_client.requests.request", return_value=reply(200, [{"body": "one"}, {"body": None}])):
        assert GitHub().review_bodies("o/r", 1) == ["one", ""]
