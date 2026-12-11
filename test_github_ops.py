import base64
import json
import sys
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
import requests
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

import github_ops
from api import create_app
from github_client import GitHub, GitHubError
from github_ops import (
    OPERATIONS,
    checks,
    commit_files,
    compare,
    create_branch,
    delete_branch,
    get_default_branch,
    get_tree,
    issue_assign,
    issue_close,
    issue_comment,
    issue_create,
    issue_get,
    issue_labels,
    issue_reopen,
    list_commits,
    list_prs,
    list_repos,
    pr_close,
    pr_edit,
    pr_get,
    pr_merge,
    pr_open,
    pr_reopen,
    pr_reply_comment,
    pr_resolve_thread,
    pr_review,
    pr_threads,
    read_files,
    redact,
    release_create,
    release_delete,
    releases_list,
    tag_delete,
)
from news_store import NewsStore
from sources import SourceRegistry


TOKEN = "test-token-value"
SHA = "a" * 40
BLOB = "b" * 40
TREE = "c" * 40
COMMIT = "d" * 40
HEAD = "e" * 40
GHP = "ghp_" + "A" * 36
PAT = "github_pat_" + "B" * 22 + "_" + "C" * 59
HEX = "ab" * 20
B64 = "Aa1+" * 12


def reply(status=200, body=None, headers=None):
    raw = b"" if body is None else json.dumps(body).encode()
    return Mock(status_code=status, content=raw, headers=headers or {})


def assert_http(call, token=TOKEN):
    assert call.args[1].startswith("https://api.github.com/")
    assert call.kwargs["timeout"] == 20
    assert call.kwargs["allow_redirects"] is False
    assert token not in call.args[1]
    dumped = json.dumps(call.kwargs.get("json")) if call.kwargs.get("json") is not None else ""
    assert token not in dumped
    assert call.kwargs["headers"]["Authorization"] == f"Bearer {token}"
    assert call.kwargs["headers"]["Accept"] == "application/vnd.github+json"
    assert call.kwargs["headers"]["User-Agent"] == "p1-codegenius"


def sent(send, token=TOKEN):
    rows = []
    for call in send.call_args_list:
        assert_http(call, token)
        path = call.args[1].split("https://api.github.com", 1)[1]
        rows.append((call.args[0], path, call.kwargs.get("json"), call.kwargs.get("params")))
    return rows


def test_redact_strips_github_tokens_hex_and_base64():
    text = f"keep gho_{'d' * 20} {GHP} {PAT} {HEX} {B64} tail"
    cleaned = redact(text)
    for secret in (GHP, PAT, HEX, B64, "gho_" + "d" * 20):
        assert secret not in cleaned
    assert cleaned.startswith("keep ") and cleaned.endswith(" tail")
    assert redact("print('ok')\n") == "print('ok')\n"
    for prefix in ("ghu_", "ghs_", "ghr_"):
        token = prefix + "e" * 20
        assert token not in redact(f"x {token} y")


def test_commit_files_request_shape_updates_existing_branch_and_deletes():
    calls = [
        reply(body={"default_branch": "main"}),
        reply(body={"object": {"sha": SHA}}),
        reply(body={"sha": SHA, "tree": {"sha": TREE}}),
        reply(body={"sha": BLOB}),
        reply(body={"sha": TREE}),
        reply(body={"sha": COMMIT}),
        reply(body={"object": {"sha": COMMIT}}),
    ]
    files = [{"path": "src/a.py", "content": "print(1)\n"}, {"path": "old.txt", "content": None}]
    with patch("github_ops.requests.request", side_effect=calls) as send:
        result = commit_files(TOKEN, "octo/demo", "feature/foo-bar", "ship it", files)
    assert result == {"sha": COMMIT, "branch": "feature/foo-bar"}
    rows = sent(send)
    assert rows[0][0:2] == ("GET", "/repos/octo/demo")
    assert rows[1][0:2] == ("GET", "/repos/octo/demo/git/ref/heads/feature%2Ffoo-bar")
    assert rows[2][0:2] == ("GET", f"/repos/octo/demo/git/commits/{SHA}")
    assert rows[3] == ("POST", "/repos/octo/demo/git/blobs", {"content": "print(1)\n", "encoding": "utf-8"}, None)
    assert rows[4][0:2] == ("POST", "/repos/octo/demo/git/trees")
    assert rows[4][2]["base_tree"] == TREE
    assert {"path": "src/a.py", "mode": "100644", "type": "blob", "sha": BLOB} in rows[4][2]["tree"]
    assert {"path": "old.txt", "mode": "100644", "type": "blob", "sha": None} in rows[4][2]["tree"]
    assert rows[5] == ("POST", "/repos/octo/demo/git/commits", {"message": "ship it", "tree": TREE, "parents": [SHA]}, None)
    assert rows[6] == ("PATCH", "/repos/octo/demo/git/refs/heads/feature%2Ffoo-bar", {"sha": COMMIT}, None)
    assert all(row[0] != "DELETE" for row in rows)


def test_commit_files_creates_missing_branch_from_base_branch():
    calls = [
        reply(body={"default_branch": "main"}),
        reply(404, {"message": "Not Found"}),
        reply(body={"object": {"sha": SHA}}),
        reply(201, {"ref": "refs/heads/feature"}),
        reply(body={"sha": SHA, "tree": {"sha": TREE}}),
        reply(body={"sha": BLOB}),
        reply(body={"sha": TREE}),
        reply(body={"sha": COMMIT}),
        reply(body={"object": {"sha": COMMIT}}),
    ]
    with patch("github_ops.requests.request", side_effect=calls) as send:
        result = commit_files(TOKEN, "octo/demo", "feature", "msg", [{"path": "a.py", "content": "x"}], base_branch="develop")
    assert result["sha"] == COMMIT and result["branch"] == "feature"
    rows = sent(send)
    assert rows[1][0:2] == ("GET", "/repos/octo/demo/git/ref/heads/feature")
    assert rows[2][0:2] == ("GET", "/repos/octo/demo/git/ref/heads/develop")
    assert rows[3] == ("POST", "/repos/octo/demo/git/refs", {"ref": "refs/heads/feature", "sha": SHA}, None)


def test_commit_files_refuses_default_branch_unless_allowed():
    with patch("github_ops.requests.request", return_value=reply(body={"default_branch": "main"})) as send:
        with pytest.raises(GitHubError, match="default branch") as refused:
            commit_files(TOKEN, "octo/demo", "main", "msg", [{"path": "a.py", "content": "x"}])
    assert refused.value.status == 400
    assert [call.args[0] for call in send.call_args_list] == ["GET"]
    calls = [
        reply(body={"default_branch": "main"}),
        reply(body={"object": {"sha": SHA}}),
        reply(body={"sha": SHA, "tree": {"sha": TREE}}),
        reply(body={"sha": BLOB}),
        reply(body={"sha": TREE}),
        reply(body={"sha": COMMIT}),
        reply(body={"object": {"sha": COMMIT}}),
    ]
    with patch("github_ops.requests.request", side_effect=calls) as send:
        assert commit_files(TOKEN, "octo/demo", "main", "msg", [{"path": "a.py", "content": "x"}], allow_default=True)["branch"] == "main"
    assert "PATCH" in [call.args[0] for call in send.call_args_list]


def test_commit_files_caps_count_size_and_paths():
    too_many = [{"path": f"f{i}.txt", "content": "x"} for i in range(21)]
    with patch("github_ops.requests.request") as send:
        with pytest.raises(GitHubError, match="20"):
            commit_files(TOKEN, "octo/demo", "feature", "msg", too_many)
        with pytest.raises(GitHubError, match="200 KB"):
            commit_files(TOKEN, "octo/demo", "feature", "msg", [{"path": "a.txt", "content": "a" * 200_001}])
        with pytest.raises(GitHubError, match="Invalid file path"):
            commit_files(TOKEN, "octo/demo", "feature", "msg", [{"path": "../secret", "content": "x"}])
        with pytest.raises(GitHubError, match="owner/name"):
            commit_files(TOKEN, "not a repo", "feature", "msg", [{"path": "a.txt", "content": "x"}])
    assert send.call_count == 0
    calls = [reply(body={"default_branch": "main"}), reply(body={"object": {"sha": SHA}}), reply(body={"tree": {"sha": TREE}})]
    calls += [reply(body={"sha": BLOB}) for _ in range(20)]
    calls += [reply(body={"sha": TREE}), reply(body={"sha": COMMIT}), reply(body={})]
    files = [{"path": f"f{i}.txt", "content": "x"} for i in range(20)]
    with patch("github_ops.requests.request", side_effect=calls) as send:
        commit_files(TOKEN, "octo/demo", "feature", "msg", files)
    blobs = [call for call in send.call_args_list if call.args[1].endswith("/git/blobs")]
    assert len(blobs) == 20


def test_branch_commit_tree_and_read_shapes():
    with patch("github_ops.requests.request", side_effect=[reply(body={"sha": SHA}), reply(201, {"ref": "refs/heads/feature"})]) as send:
        created = create_branch(TOKEN, "octo/demo", "feature", from_ref="develop")
    assert created == {"name": "feature", "sha": SHA, "ref": "refs/heads/feature"}
    rows = sent(send)
    assert rows[0][0:2] == ("GET", "/repos/octo/demo/commits/develop")
    assert rows[1] == ("POST", "/repos/octo/demo/git/refs", {"ref": "refs/heads/feature", "sha": SHA}, None)
    with patch("github_ops.requests.request", side_effect=[reply(body={"default_branch": "main"}), reply(body={"sha": SHA}), reply(201, {"ref": "refs/heads/topic"})]) as send:
        create_branch(TOKEN, "octo/demo", "topic")
    assert sent(send)[1][0:2] == ("GET", "/repos/octo/demo/commits/main")
    with patch("github_ops.requests.request", side_effect=[reply(body={"default_branch": "main"}), reply(204)]) as send:
        assert delete_branch(TOKEN, "octo/demo", "feature/foo-bar") == {"deleted": True, "name": "feature/foo-bar"}
    assert sent(send)[1][0:2] == ("DELETE", "/repos/octo/demo/git/refs/heads/feature%2Ffoo-bar")
    with patch("github_ops.requests.request", return_value=reply(body={"default_branch": "main"})) as send:
        with pytest.raises(GitHubError, match="default branch"):
            delete_branch(TOKEN, "octo/demo", "main")
    assert [call.args[0] for call in send.call_args_list] == ["GET"]
    with patch("github_ops.requests.request", return_value=reply(body={"default_branch": "main"})) as send:
        assert get_default_branch(TOKEN, "octo/demo") == {"default_branch": "main"}
    assert sent(send) == [("GET", "/repos/octo/demo", None, None)]
    with patch("github_ops.requests.request", return_value=reply(body=[{"full_name": "octo/demo", "private": True, "default_branch": "main", "description": "Demo"}])) as send:
        assert list_repos(TOKEN)["repos"] == [{"full_name": "octo/demo", "private": True, "default_branch": "main", "description": "Demo"}]
    assert sent(send) == [("GET", "/user/repos", None, {"per_page": 100, "sort": "updated"})]
    commits = [{"sha": SHA, "commit": {"message": "Add login", "author": {"name": "Sam", "date": "2026-01-01T00:00:00Z"}}}]
    with patch("github_ops.requests.request", return_value=reply(body=commits)) as send:
        listed = list_commits(TOKEN, "octo/demo", ref="feature", limit=2)
    assert listed["commits"][0]["message"] == "Add login" and listed["commits"][0]["sha"] == SHA
    assert sent(send) == [("GET", "/repos/octo/demo/commits", None, {"per_page": 2, "sha": "feature"})]
    with patch("github_ops.requests.request") as send:
        with pytest.raises(GitHubError, match="1 to 30"):
            list_commits(TOKEN, "octo/demo", limit=31)
    assert send.call_count == 0
    with patch("github_ops.requests.request", return_value=reply(body={"files": [{"filename": "a.py", "status": "modified", "additions": 2, "deletions": 1, "patch": "+x"}]})) as send:
        diff = compare(TOKEN, "octo/demo", "release/1.0", "feature/x")
    assert diff["files"] == [{"filename": "a.py", "status": "modified", "additions": 2, "deletions": 1, "patch": "+x"}]
    assert diff["truncated"] is False
    assert sent(send)[0][0:2] == ("GET", "/repos/octo/demo/compare/release%2F1.0...feature%2Fx")
    tree = {"truncated": False, "tree": [{"path": f"f{i}.py", "type": "blob"} for i in range(2001)]}
    with patch("github_ops.requests.request", return_value=reply(body=tree)) as send:
        listed = get_tree(TOKEN, "octo/demo", ref="main")
    assert listed["paths"] == [f"f{i}.py" for i in range(2000)] and listed["truncated"] is True
    assert sent(send) == [("GET", "/repos/octo/demo/git/trees/main", None, {"recursive": "1"})]
    encoded = base64.b64encode(b"print(1)\n").decode()
    with patch("github_ops.requests.request", return_value=reply(body={"type": "file", "sha": SHA, "size": 9, "content": encoded, "encoding": "base64"})) as send:
        loaded = read_files(TOKEN, "octo/demo", ["src/a.py"], ref="main")
    assert loaded["files"][0]["content"] == "print(1)\n" and loaded["files"][0]["path"] == "src/a.py"
    assert sent(send) == [("GET", "/repos/octo/demo/contents/src/a.py", None, {"ref": "main"})]
    with patch("github_ops.requests.request") as send:
        with pytest.raises(GitHubError, match="10"):
            read_files(TOKEN, "octo/demo", [f"f{i}.py" for i in range(11)])
        with pytest.raises(GitHubError, match="Invalid file path"):
            read_files(TOKEN, "octo/demo", ["../secret"])
    assert send.call_count == 0


def test_compare_caps_patches_and_oversized_bodies_are_not_decoded(monkeypatch):
    monkeypatch.setattr(github_ops, "MAX_DIFF_CHARS", 4)
    body = {"files": [{"filename": "a.py", "status": "modified", "additions": 1, "deletions": 0, "patch": "abcdef"}]}
    with patch("github_ops.requests.request", return_value=reply(body=body)):
        diff = compare(TOKEN, "octo/demo", "main", "feature")
    assert diff["files"][0]["patch"] == "abcd" and diff["truncated"] is True
    raw = b'{"default_branch":"main"' + b" " * 1_000_000 + b"TAILMARKER}"
    response = Mock(status_code=200, content=raw, headers={})
    response.json = Mock(side_effect=AssertionError("decoded"))
    with patch("github_ops.requests.request", return_value=response):
        with pytest.raises(GitHubError, match="1 MB") as capped:
            get_default_branch(TOKEN, "octo/demo")
    assert capped.value.status == 413 and "TAILMARKER" not in str(capped.value)


def test_pull_request_shapes():
    with patch("github_ops.requests.request", return_value=reply(201, {"number": 7, "html_url": "https://github.com/octo/demo/pull/7", "state": "open"})) as send:
        opened = pr_open(TOKEN, "octo/demo", "feature", "main", "Add login", "notes")
    assert opened["number"] == 7
    assert sent(send)[0] == ("POST", "/repos/octo/demo/pulls", {"title": "Add login", "head": "feature", "base": "main", "body": "notes"}, None)
    pull = {"number": 7, "title": "Add login", "body": "notes", "state": "open", "mergeable": True, "html_url": "https://github.com/octo/demo/pull/7", "head": {"ref": "feature", "sha": HEAD}, "base": {"ref": "main", "sha": SHA}}
    with patch("github_ops.requests.request", return_value=reply(body=pull)) as send:
        loaded = pr_get(TOKEN, "octo/demo", 7)
    assert loaded["head"] == {"ref": "feature", "sha": HEAD} and loaded["base"]["ref"] == "main" and loaded["mergeable"] is True and loaded["state"] == "open"
    assert sent(send)[0][0:2] == ("GET", "/repos/octo/demo/pulls/7")
    with patch("github_ops.requests.request", return_value=reply(body={"number": 7, "title": "Renamed", "state": "open"})) as send:
        pr_edit(TOKEN, "octo/demo", 7, title="Renamed")
    assert sent(send)[0] == ("PATCH", "/repos/octo/demo/pulls/7", {"title": "Renamed"}, None)
    with patch("github_ops.requests.request", return_value=reply(body={"id": 5, "state": "APPROVED", "html_url": "https://github.com/octo/demo/pull/7#pullrequestreview-5"})) as send:
        reviewed = pr_review(TOKEN, "octo/demo", 7, "APPROVE", "LGTM")
    assert reviewed["id"] == 5
    assert sent(send)[0] == ("POST", "/repos/octo/demo/pulls/7/reviews", {"event": "APPROVE", "body": "LGTM"}, None)
    review_calls = [reply(body=pull), reply(body={"id": 6, "state": "CHANGES_REQUESTED", "html_url": "u"})]
    with patch("github_ops.requests.request", side_effect=review_calls) as send:
        pr_review(TOKEN, "octo/demo", 7, "REQUEST_CHANGES", "fix this", comments=[{"path": "a.py", "line": 3, "body": "nope"}])
    rows = sent(send)
    assert rows[0][0:2] == ("GET", "/repos/octo/demo/pulls/7")
    assert rows[1][2]["event"] == "REQUEST_CHANGES" and rows[1][2]["commit_id"] == HEAD
    assert rows[1][2]["comments"] == [{"path": "a.py", "line": 3, "side": "RIGHT", "body": "nope"}]
    with patch("github_ops.requests.request") as send:
        with pytest.raises(GitHubError, match="APPROVE"):
            pr_review(TOKEN, "octo/demo", 7, "REJECT", "no")
    assert send.call_count == 0
    with patch("github_ops.requests.request", return_value=reply(body={"id": 9, "body": "thanks"})) as send:
        assert pr_reply_comment(TOKEN, "octo/demo", 7, 9, "thanks")["id"] == 9
    assert sent(send)[0] == ("POST", "/repos/octo/demo/pulls/7/comments/9/replies", {"body": "thanks"}, None)
    for method in ("squash", "merge", "rebase"):
        with patch("github_ops.requests.request", return_value=reply(body={"sha": COMMIT, "merged": True, "message": "merged"})) as send:
            merged = pr_merge(TOKEN, "octo/demo", 7, method, sha=SHA if method == "squash" else None)
        assert merged["merged"] is True and merged["sha"] == COMMIT
        payload = {"merge_method": method}
        if method == "squash":
            payload["sha"] = SHA
        assert sent(send)[0] == ("PUT", "/repos/octo/demo/pulls/7/merge", payload, None)
    with patch("github_ops.requests.request") as send:
        with pytest.raises(GitHubError, match="squash"):
            pr_merge(TOKEN, "octo/demo", 7, "force")
    assert send.call_count == 0
    with patch("github_ops.requests.request", return_value=reply(body={"number": 7, "state": "closed"})) as send:
        assert pr_close(TOKEN, "octo/demo", 7)["state"] == "closed"
    assert sent(send)[0] == ("PATCH", "/repos/octo/demo/pulls/7", {"state": "closed"}, None)
    with patch("github_ops.requests.request", return_value=reply(body={"number": 7, "state": "open"})) as send:
        assert pr_reopen(TOKEN, "octo/demo", 7)["state"] == "open"
    assert sent(send)[0] == ("PATCH", "/repos/octo/demo/pulls/7", {"state": "open"}, None)


def test_pull_request_threads_use_graphql_resolve_and_unresolve():
    nodes = [{"id": "PRRT_abc", "isResolved": False, "path": "a.py", "line": 4, "comments": {"nodes": [{"body": "nit"}]}}]
    payload = {"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": nodes}}}}}
    with patch("github_ops.requests.request", return_value=reply(body=payload)) as send:
        threads = pr_threads(TOKEN, "octo/demo", 7)
    assert threads == [{"id": "PRRT_abc", "path": "a.py", "line": 4, "isResolved": False, "first_comment": "nit"}]
    query = sent(send)[0]
    assert query[0:2] == ("POST", "/graphql")
    assert query[2]["variables"] == {"owner": "octo", "name": "demo", "number": 7}
    assert "reviewThreads" in query[2]["query"]
    with patch("github_ops.requests.request", return_value=reply(body={"data": {"resolveReviewThread": {"thread": {"id": "PRRT_abc", "isResolved": True}}}})) as send:
        resolved = pr_resolve_thread(TOKEN, "PRRT_abc", True)
    assert resolved == {"id": "PRRT_abc", "isResolved": True}
    body = sent(send)[0][2]
    assert body["variables"] == {"id": "PRRT_abc"}
    assert "resolveReviewThread" in body["query"] and "unresolveReviewThread" not in body["query"]
    with patch("github_ops.requests.request", return_value=reply(body={"data": {"unresolveReviewThread": {"thread": {"id": "PRRT_abc", "isResolved": False}}}})) as send:
        pr_resolve_thread(TOKEN, "PRRT_abc", False)
    unresolved = sent(send)[0][2]["query"]
    assert "unresolveReviewThread" in unresolved
    with patch("github_ops.requests.request", return_value=reply(body={"errors": [{"message": f"boom {GHP}"}]})):
        with pytest.raises(GitHubError, match="HTTP 422") as failed:
            pr_threads(TOKEN, "octo/demo", 7)
    assert failed.value.status == 422 and GHP not in str(failed.value) and "boom" not in str(failed.value)


def test_issue_release_and_check_shapes():
    with patch("github_ops.requests.request", return_value=reply(201, {"number": 3, "html_url": "https://github.com/octo/demo/issues/3", "state": "open"})) as send:
        created = issue_create(TOKEN, "octo/demo", "Bug", "steps", labels=["bug"], assignees=["octocat"])
    assert created["number"] == 3
    assert sent(send)[0] == ("POST", "/repos/octo/demo/issues", {"title": "Bug", "body": "steps", "labels": ["bug"], "assignees": ["octocat"]}, None)
    issue = {"number": 3, "title": "Bug", "body": "steps", "state": "open", "labels": [{"name": "bug"}], "assignees": [{"login": "octocat"}]}
    comments = [{"id": 1, "body": "seen", "user": {"login": "octo"}}]
    with patch("github_ops.requests.request", side_effect=[reply(body=issue), reply(body=comments)]) as send:
        loaded = issue_get(TOKEN, "octo/demo", 3)
    assert loaded["labels"] == ["bug"] and loaded["assignees"] == ["octocat"] and loaded["body"] == "steps"
    assert loaded["comments"] == [{"id": 1, "body": "seen", "user": "octo"}]
    rows = sent(send)
    assert rows[0][0:2] == ("GET", "/repos/octo/demo/issues/3")
    assert rows[1] == ("GET", "/repos/octo/demo/issues/3/comments", None, {"per_page": 20})
    link = '<https://api.github.com/repos/octo/demo/issues/3/comments?per_page=20&page=2>; rel="last"'
    first = [{"id": index, "body": f"c{index}", "user": {"login": "octo"}} for index in range(20)]
    last = [{"id": 20 + index, "body": "latest" if index == 19 else "older", "user": {"login": "octo"}} for index in range(20)]
    with patch("github_ops.requests.request", side_effect=[reply(body=issue), reply(200, first, {"Link": link}), reply(body=last)]) as send:
        loaded = issue_get(TOKEN, "octo/demo", 3)
    assert loaded["comments"][-1]["body"] == "latest" and len(loaded["comments"]) == 20
    assert sent(send)[2][3] == {"per_page": 20, "page": 2}
    with patch("github_ops.requests.request", return_value=reply(body={"id": 8, "body": "note"})) as send:
        assert issue_comment(TOKEN, "octo/demo", 3, "note")["id"] == 8
    assert sent(send)[0] == ("POST", "/repos/octo/demo/issues/3/comments", {"body": "note"}, None)
    with patch("github_ops.requests.request", side_effect=[reply(body=[{"name": "bug"}]), reply(body=[{"name": "bug"}])]) as send:
        assert issue_labels(TOKEN, "octo/demo", 3, add=["bug"], remove=["wip"])["labels"] == ["bug"]
    rows = sent(send)
    assert rows[0][0:2] == ("DELETE", "/repos/octo/demo/issues/3/labels/wip")
    assert rows[1] == ("POST", "/repos/octo/demo/issues/3/labels", {"labels": ["bug"]}, None)
    with patch("github_ops.requests.request", return_value=reply(body={"assignees": [{"login": "octocat"}]})) as send:
        assert issue_assign(TOKEN, "octo/demo", 3, ["octocat"]) == {"assignees": ["octocat"]}
    assert sent(send)[0] == ("POST", "/repos/octo/demo/issues/3/assignees", {"assignees": ["octocat"]}, None)
    with patch("github_ops.requests.request", return_value=reply(body={"number": 3, "state": "closed"})) as send:
        assert issue_close(TOKEN, "octo/demo", 3)["state"] == "closed"
    assert sent(send)[0] == ("PATCH", "/repos/octo/demo/issues/3", {"state": "closed"}, None)
    with patch("github_ops.requests.request", return_value=reply(body={"number": 3, "state": "open"})) as send:
        assert issue_reopen(TOKEN, "octo/demo", 3)["state"] == "open"
    assert sent(send)[0] == ("PATCH", "/repos/octo/demo/issues/3", {"state": "open"}, None)
    status = {"state": "failure", "total_count": 2, "statuses": [{"context": "ci/circleci", "state": "failure"}, {"context": "lint", "state": "success"}]}
    runs = {"total_count": 2, "check_runs": [{"name": "test", "status": "completed", "conclusion": "failure"}, {"name": "build", "status": "in_progress", "conclusion": None}]}
    with patch("github_ops.requests.request", side_effect=[reply(body=status), reply(body=runs)]) as send:
        summary = checks(TOKEN, "octo/demo", "main")
    assert summary == {"state": "failure", "total": 4, "failing": ["ci/circleci", "test"]}
    rows = sent(send)
    assert rows[0][0:2] == ("GET", "/repos/octo/demo/commits/main/status")
    assert rows[1] == ("GET", "/repos/octo/demo/commits/main/check-runs", None, {"per_page": 100})
    with patch("github_ops.requests.request", return_value=reply(body=[{"id": 4, "tag_name": "v1.0.0", "name": "V1", "draft": False, "prerelease": True, "html_url": "https://github.com/octo/demo/releases/v1.0.0"}])) as send:
        listed = releases_list(TOKEN, "octo/demo")
    assert listed["releases"][0]["tag"] == "v1.0.0" and listed["releases"][0]["prerelease"] is True
    assert sent(send) == [("GET", "/repos/octo/demo/releases", None, {"per_page": 30})]
    with patch("github_ops.requests.request", return_value=reply(201, {"id": 4, "tag_name": "v1.0.0", "html_url": "https://github.com/octo/demo/releases/v1.0.0"})) as send:
        made = release_create(TOKEN, "octo/demo", "v1.0.0", "V1", "notes", target="main", draft=True, prerelease=False)
    assert made["id"] == 4
    assert sent(send)[0] == ("POST", "/repos/octo/demo/releases", {"tag_name": "v1.0.0", "name": "V1", "body": "notes", "draft": True, "prerelease": False, "target_commitish": "main"}, None)
    with patch("github_ops.requests.request", return_value=reply(204)) as send:
        assert release_delete(TOKEN, "octo/demo", 4) == {"deleted": True, "id": 4}
    assert sent(send)[0][0:2] == ("DELETE", "/repos/octo/demo/releases/4")
    with patch("github_ops.requests.request", return_value=reply(204)) as send:
        assert tag_delete(TOKEN, "octo/demo", "v1.0.0") == {"deleted": True, "tag": "v1.0.0"}
    assert sent(send)[0][0:2] == ("DELETE", "/repos/octo/demo/git/refs/tags/v1.0.0")


def test_posted_text_is_redacted():
    secret = f"see {GHP} and {PAT} plus {HEX} and {B64}"
    calls = [
        reply(body={"default_branch": "main"}),
        reply(body={"object": {"sha": SHA}}),
        reply(body={"tree": {"sha": TREE}}),
        reply(body={"sha": BLOB}),
        reply(body={"sha": TREE}),
        reply(body={"sha": COMMIT}),
        reply(body={}),
    ]
    with patch("github_ops.requests.request", side_effect=calls) as send:
        commit_files(TOKEN, "octo/demo", "feature", secret, [{"path": "a.py", "content": secret}])
    posted = json.dumps([call.kwargs.get("json") for call in send.call_args_list])
    for hidden in (GHP, PAT, HEX, B64):
        assert hidden not in posted
    assert "[REDACTED]" in posted
    with patch("github_ops.requests.request", return_value=reply(201, {"number": 1, "html_url": "u", "state": "open"})) as send:
        pr_open(TOKEN, "octo/demo", "feature", "main", secret, secret)
    posted = json.dumps(send.call_args.kwargs["json"])
    for hidden in (GHP, PAT, HEX, B64):
        assert hidden not in posted


@pytest.mark.parametrize(
    ("status", "body", "headers", "expected", "snippet"),
    [
        (401, {"message": f"Bad credentials {GHP}"}, {}, 401, "refused the token"),
        (403, {"message": "Resource not accessible by integration"}, {"X-RateLimit-Remaining": "10"}, 403, "refused access"),
        (404, {"message": f"Not Found {GHP}"}, {}, 404, "Not found"),
        (422, {"message": f"Invalid request {PAT}"}, {}, 422, "HTTP 422"),
        (429, {"message": f"rate limit {GHP}"}, {}, 429, "rate limit"),
        (403, {"message": f"API rate limit exceeded {GHP}"}, {"X-RateLimit-Remaining": "0"}, 429, "rate limit"),
    ],
)
def test_errors_match_github_client_and_hide_raw_text(status, body, headers, expected, snippet):
    client_response = Mock(status_code=status, content=b"x", headers=headers)
    client_response.json = lambda: body
    with patch("github_client.requests.request", return_value=client_response):
        with pytest.raises(GitHubError) as left:
            GitHub(GHP).user()
    with patch("github_ops.requests.request", return_value=reply(status, body, headers)):
        with pytest.raises(GitHubError) as right:
            get_default_branch(GHP, "octo/demo")
    assert left.value.status == right.value.status == expected
    assert str(left.value) == str(right.value)
    assert snippet in str(right.value)
    assert GHP not in str(right.value) and PAT not in str(right.value)
    assert body["message"] not in str(right.value)


def test_network_failures_and_redirects_stay_generic():
    with patch("github_ops.requests.request", side_effect=requests.ConnectionError(f"down {GHP}")):
        with pytest.raises(GitHubError, match="unreachable") as failed:
            get_default_branch(TOKEN, "octo/demo")
    assert failed.value.status == 502 and GHP not in str(failed.value)
    with patch("github_ops.requests.request", return_value=reply(302, {"message": f"go to https://evil.example/{GHP}"})):
        with pytest.raises(GitHubError, match="redirect") as redirected:
            get_default_branch(TOKEN, "octo/demo")
    assert "evil" not in str(redirected.value) and GHP not in str(redirected.value)


def _client(tmp_path):
    return TestClient(create_app(SourceRegistry(tmp_path / "sources.json"), NewsStore(tmp_path / "qdrant"), "secret"))


def _fake(method, url, **kwargs):
    path = url.split("https://api.github.com", 1)[1]
    payload = kwargs.get("json") if isinstance(kwargs.get("json"), dict) else {}
    query = payload.get("query", "")
    if path == "/graphql":
        if "unresolveReviewThread" in query:
            return reply(body={"data": {"unresolveReviewThread": {"thread": {"id": "PRRT_abc", "isResolved": False}}}})
        if "resolveReviewThread" in query:
            return reply(body={"data": {"resolveReviewThread": {"thread": {"id": "PRRT_abc", "isResolved": True}}}})
        return reply(body={"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": []}}}}})
    if path == "/user/repos":
        return reply(body=[{"full_name": "octo/demo", "private": False, "default_branch": "main", "description": ""}])
    if path == "/repos/octo/demo":
        return reply(body={"default_branch": "main"})
    if "/compare/" in path:
        return reply(body={"files": [{"filename": "a.py", "status": "added", "additions": 1, "deletions": 0, "patch": "+a"}]})
    if "/git/trees/" in path and method == "GET":
        return reply(body={"tree": [{"path": "a.py", "type": "blob"}], "truncated": False})
    if "/contents/" in path:
        return reply(body={"type": "file", "sha": SHA, "size": 2, "content": base64.b64encode(b"x\n").decode(), "encoding": "base64"})
    if path.endswith("/status"):
        return reply(body={"state": "success", "total_count": 0, "statuses": []})
    if path.endswith("/check-runs"):
        return reply(body={"total_count": 0, "check_runs": []})
    if "/git/ref/heads/" in path and method == "GET":
        return reply(body={"object": {"sha": SHA}})
    if "/git/commits/" in path and method == "GET":
        return reply(body={"sha": SHA, "tree": {"sha": TREE}})
    if path.endswith("/git/blobs"):
        return reply(body={"sha": BLOB})
    if path.endswith("/git/trees") and method == "POST":
        return reply(body={"sha": TREE})
    if path.endswith("/git/commits") and method == "POST":
        return reply(body={"sha": COMMIT})
    if path.endswith("/git/refs") and method == "POST":
        return reply(body={"ref": "refs/heads/feature", "object": {"sha": SHA}})
    if "/git/refs/" in path and method == "PATCH":
        return reply(body={"object": {"sha": COMMIT}})
    if method == "DELETE":
        return reply(204)
    if path.endswith("/commits") and method == "GET":
        return reply(body=[{"sha": SHA, "commit": {"message": "Add", "author": {"name": "Sam", "date": "2026-01-01T00:00:00Z"}}}])
    if "/commits/" in path and method == "GET":
        return reply(body={"sha": SHA})
    if path.endswith("/merge"):
        return reply(body={"sha": COMMIT, "merged": True, "message": "merged"})
    if path.endswith("/reviews"):
        return reply(body={"id": 5, "state": "APPROVED", "html_url": "u"})
    if path.endswith("/replies"):
        return reply(body={"id": 9, "body": "thanks"})
    if "/issues/" in path and path.endswith("/comments") and method == "POST":
        return reply(body={"id": 8, "body": "note"})
    if "/issues/" in path and path.endswith("/comments"):
        return reply(body=[])
    if "/issues/" in path and path.endswith("/labels") and method == "POST":
        return reply(body=[{"name": "bug"}])
    if "/issues/" in path and path.endswith("/labels"):
        return reply(body=[{"name": "bug"}])
    if path.endswith("/assignees"):
        return reply(body={"assignees": [{"login": "octocat"}]})
    if path.endswith("/releases") and method == "POST":
        return reply(body={"id": 4, "tag_name": "v1.0.0", "html_url": "u"})
    if path.endswith("/releases"):
        return reply(body=[])
    if path.endswith("/pulls") and method == "GET":
        return reply(body=[{"number": 7, "title": "Speed up startup", "state": "open", "html_url": "https://github.com/octo/demo/pull/7", "draft": False, "user": {"login": "octo"}, "head": {"ref": "feature"}, "base": {"ref": "main"}}])
    if "/pulls/" in path and method == "GET":
        return reply(body={"number": 1, "title": "T", "body": "B", "state": "open", "mergeable": False, "html_url": "u", "head": {"ref": "feature", "sha": HEAD}, "base": {"ref": "main", "sha": SHA}})
    if path.endswith("/pulls") and method == "POST":
        return reply(body={"number": 1, "html_url": "u", "state": "open"})
    if "/pulls/" in path and method == "PATCH":
        return reply(body={"number": 1, "title": "T", "state": payload.get("state", "open")})
    if path.endswith("/issues") and method == "POST":
        return reply(body={"number": 2, "html_url": "u", "state": "open"})
    if "/issues/" in path and method == "GET":
        return reply(body={"number": 2, "title": "T", "body": "B", "state": "open", "labels": [], "assignees": []})
    if "/issues/" in path and method == "PATCH":
        return reply(body={"number": 2, "state": payload.get("state", "open")})
    raise AssertionError(f"unhandled {method} {path}")


def test_list_prs_requests_state_and_rejects_unknown_state():
    body = [{"number": 7, "title": f"Ship {GHP}", "state": "open", "html_url": "https://github.com/octo/demo/pull/7", "draft": False, "user": {"login": "octo"}, "head": {"ref": "feature"}, "base": {"ref": "main"}}]
    with patch("github_ops.requests.request", return_value=reply(body=body)) as send:
        listed = list_prs(TOKEN, "octo/demo", "open")
    assert listed["pulls"] == [{"number": 7, "title": "Ship [REDACTED]", "state": "open", "url": "https://github.com/octo/demo/pull/7", "draft": False, "user": "octo", "head": "feature", "base": "main"}]
    assert GHP not in listed["pulls"][0]["title"]
    assert sent(send) == [("GET", "/repos/octo/demo/pulls", None, {"state": "open", "per_page": 30})]
    with patch("github_ops.requests.request", return_value=reply(body=body)) as send:
        assert list_prs(TOKEN, "Octo/Demo")["pulls"][0]["number"] == 7
    assert sent(send)[0][3]["state"] == "open"
    with patch("github_ops.requests.request") as send:
        with pytest.raises(GitHubError, match="state"):
            list_prs(TOKEN, "octo/demo", "merged")
    assert send.call_count == 0


def test_routes_require_bearer_and_hide_github_errors(tmp_path):
    client = _client(tmp_path)
    bodies = {
        "commit_files": {"repo": "octo/demo", "branch": "feature", "message": "msg", "files": [{"path": "a.py", "content": "x\n"}]},
        "create_branch": {"repo": "octo/demo", "name": "feature", "from_ref": "main"},
        "delete_branch": {"repo": "octo/demo", "name": "feature"},
        "get_default_branch": {"repo": "octo/demo"},
        "list_repos": {},
        "list_commits": {"repo": "octo/demo", "ref": "main", "limit": 2},
        "list_prs": {"repo": "octo/demo", "state": "open"},
        "compare": {"repo": "octo/demo", "base": "main", "head": "feature"},
        "get_tree": {"repo": "octo/demo", "ref": "main"},
        "read_files": {"repo": "octo/demo", "paths": ["a.py"], "ref": "main"},
        "pr_open": {"repo": "octo/demo", "head": "feature", "base": "main", "title": "T", "body": "B"},
        "pr_get": {"repo": "octo/demo", "number": 1},
        "pr_edit": {"repo": "octo/demo", "number": 1, "title": "T"},
        "pr_review": {"repo": "octo/demo", "number": 1, "event": "COMMENT", "body": "note"},
        "pr_reply_comment": {"repo": "octo/demo", "number": 1, "comment_id": 9, "body": "thanks"},
        "pr_threads": {"repo": "octo/demo", "number": 1},
        "pr_resolve_thread": {"thread_id": "PRRT_abc", "resolve": True},
        "pr_merge": {"repo": "octo/demo", "number": 1, "method": "merge"},
        "pr_close": {"repo": "octo/demo", "number": 1},
        "pr_reopen": {"repo": "octo/demo", "number": 1},
        "issue_create": {"repo": "octo/demo", "title": "T", "body": "B"},
        "issue_get": {"repo": "octo/demo", "number": 2},
        "issue_comment": {"repo": "octo/demo", "number": 2, "body": "B"},
        "issue_labels": {"repo": "octo/demo", "number": 2, "add": ["bug"], "remove": ["wip"]},
        "issue_assign": {"repo": "octo/demo", "number": 2, "assignees": ["octocat"]},
        "issue_close": {"repo": "octo/demo", "number": 2},
        "issue_reopen": {"repo": "octo/demo", "number": 2},
        "checks": {"repo": "octo/demo", "ref": "main"},
        "releases_list": {"repo": "octo/demo"},
        "release_create": {"repo": "octo/demo", "tag": "v1.0.0", "name": "V1", "body": "notes"},
        "release_delete": {"repo": "octo/demo", "id": 4},
        "tag_delete": {"repo": "octo/demo", "tag": "v1.0.0"},
    }
    assert set(bodies) == set(OPERATIONS)
    headers = {"Authorization": "Bearer secret"}
    with patch("github_ops.requests.request", side_effect=_fake):
        for name, body in bodies.items():
            denied = client.post(f"/github/ops/{name}", json={"token": TOKEN, **body})
            assert denied.status_code == 401, name
            allowed = client.post(f"/github/ops/{name}", json={"token": TOKEN, **body}, headers=headers)
            assert allowed.status_code == 200, (name, allowed.status_code, allowed.text)
    with patch("github_ops.requests.request", return_value=reply(401, {"message": f"Bad credentials {GHP}"})):
        response = client.post("/github/ops/get_default_branch", json={"token": GHP, "repo": "octo/demo"}, headers=headers)
    assert response.status_code == 401
    assert GHP not in response.text and "Bad credentials" not in response.text
    assert "refused the token" in response.text
    with patch("github_ops.requests.request", return_value=reply(body={"default_branch": "main"})):
        refused = client.post("/github/ops/commit_files", json={"token": TOKEN, "repo": "octo/demo", "branch": "main", "message": "m", "files": [{"path": "a.py", "content": "x"}]}, headers=headers)
    assert refused.status_code == 400 and "default branch" in refused.text
