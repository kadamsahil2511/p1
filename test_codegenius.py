import json
import sys
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

from api import create_app
from codegenius import COLLECTION, CodeStore, load_entries
from mcp_server import review_code
from news_store import NewsStore
from sources import SourceRegistry


BUGGY = 'DB_PASSWORD = "admin123"\ndef find(cursor, name):\n    cursor.execute("SELECT * FROM users WHERE name = \'" + name + "\'")\n'


def test_knowledge_base_has_guidelines_and_demo_bug_reports():
    entries = load_entries()
    assert len(entries) >= 30
    assert len({entry["id"] for entry in entries}) == len(entries)
    reports = [entry for entry in entries if entry["kind"] == "bug_report"]
    assert len(reports) >= 10 and all(entry.get("demo") for entry in reports)


def test_seeding_is_idempotent_and_separate_from_news(tmp_path):
    news = NewsStore(tmp_path / "qdrant")
    store = CodeStore(news.client)
    count = store.count()
    CodeStore(news.client)
    assert store.count() == count == len(load_entries())
    assert news.latest() == []
    assert news.client.collection_exists(COLLECTION)


def test_review_endpoint_retrieves_relevant_guidelines(tmp_path):
    store = NewsStore(tmp_path / "qdrant")
    client = TestClient(create_app(SourceRegistry(tmp_path / "sources.json"), store, "secret"))
    assert client.post("/review", json={"code": BUGGY}).status_code == 401
    headers = {"Authorization": "Bearer secret"}
    assert client.post("/review", json={"code": "  "}, headers=headers).status_code == 400
    result = client.post("/review", json={"code": BUGGY, "language": "python"}, headers=headers).json()
    ids = [match["id"] for match in result["matches"]]
    assert len(ids) == 4
    assert "sec-sql-injection" in ids
    assert any(match_id in ids for match_id in ("sec-hardcoded-secrets", "bug-leaked-db-password", "bug-login-sqli"))


def test_mcp_review_code_calls_review_api():
    response = Mock(status_code=200, json=lambda: {"matches": [{"id": "sec-sql-injection"}]})
    with patch("mcp_server.requests.request", return_value=response) as send:
        result = json.loads(review_code("print(1)", "python", "ok?"))
    assert result["matches"][0]["id"] == "sec-sql-injection"
    assert send.call_args.args[:2] == ("POST", "http://127.0.0.1:8765/review") or send.call_args.args[1].endswith("/review")
    assert send.call_args.kwargs["json"] == {"code": "print(1)", "language": "python", "question": "ok?"}
