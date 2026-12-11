"""CodeGenius knowledge base: coding guidelines and resolved bug reports in Qdrant."""

import json
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from qdrant_client import QdrantClient, models

from news_store import sparse_vector


COLLECTION = "codegenius"
KB_PATH = Path(__file__).with_name("codegenius_kb.json")


def load_entries(path: Path = KB_PATH) -> list[dict]:
    return json.loads(Path(path).read_text())


class CodeStore:
    """Separate collection that shares the local Qdrant client with the news index."""

    def __init__(self, client: QdrantClient, entries: list[dict] | None = None):
        self.client = client
        self.seed(load_entries() if entries is None else entries)

    def seed(self, entries: list[dict]) -> int:
        if not self.client.collection_exists(COLLECTION):
            self.client.create_collection(COLLECTION, vectors_config={}, sparse_vectors_config={"text": models.SparseVectorParams()})
        if not entries:
            return 0
        points = [
            models.PointStruct(
                id=str(uuid5(NAMESPACE_URL, f"codegenius:{entry['id']}")),
                vector={"text": sparse_vector(f"{entry['title']} {entry['language']} {entry['text']}")},
                payload=entry,
            )
            for entry in entries
        ]
        # Stable ids make re-seeding on every start an overwrite, not a duplicate.
        self.client.upsert(COLLECTION, points)
        return len(points)

    def count(self) -> int:
        return self.client.count(COLLECTION).count if self.client.collection_exists(COLLECTION) else 0

    def search(self, code: str, language: str = "", question: str = "", limit: int = 4) -> list[dict]:
        vector = sparse_vector(f"{language} {question} {code[:6000]}")
        if not vector.indices:
            return []
        hits = self.client.query_points(COLLECTION, query=vector, using="text", limit=limit, with_payload=True).points
        return [{**hit.payload, "score": round(hit.score, 4)} for hit in hits]
