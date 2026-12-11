from html.parser import HTMLParser
from pathlib import Path
import re
import unittest


REPO_ROOT = Path(__file__).resolve().parents[4]
HTML_PATH = REPO_ROOT / "public" / "index.html"


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []
        self.hrefs = []
        self.images = []
        self.text = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        self.tags.append(tag)
        if href := attributes.get("href"):
            self.hrefs.append(href)
        if tag == "img":
            self.images.append(attributes)

    def handle_data(self, data):
        if data.strip():
            self.text.append(data.strip())


class PublicSiteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = HTML_PATH.read_text(encoding="utf-8")
        cls.page = PageParser()
        cls.page.feed(cls.source)
        cls.visible_text = " ".join(cls.page.text).lower()

    def test_semantic_one_page_structure(self):
        for tag in ("header", "nav", "main", "footer"):
            self.assertIn(tag, self.page.tags)
        self.assertGreaterEqual(self.page.tags.count("section"), 5)
        self.assertEqual(self.page.tags.count("h1"), 1)

    def test_primary_links_are_present(self):
        self.assertIn(
            "https://wa.me/919136093485?text=%2Fhelp", self.page.hrefs
        )
        self.assertIn("https://github.com/kadamsahil2511/p1", self.page.hrefs)
        self.assertIn("https://console.groq.com/keys", self.page.hrefs)

    def test_distinct_whatsapp_proof_screenshots_are_used(self):
        expected_sources = {
            "assets/p1-answer-proof.png",
            "assets/p1-digest-proof.png",
        }
        proof_images = [image for image in self.page.images if image.get("src") in expected_sources]
        self.assertEqual({image["src"] for image in proof_images}, expected_sources)
        self.assertTrue(all(image.get("alt", "").strip() for image in proof_images))
        for source in expected_sources:
            self.assertTrue((HTML_PATH.parent / source).is_file())

    def test_phone_wraps_native_screenshot_ratio_without_cropping(self):
        self.assertRegex(
            self.source,
            r"\.phone\s*\{[^}]*aspect-ratio:\s*auto",
        )
        self.assertRegex(
            self.source,
            r"\.phone-screen\s*\{[^}]*height:\s*auto[^}]*aspect-ratio:\s*1080\s*/\s*2392",
        )
        self.assertRegex(
            self.source,
            r"\.screen-crop img\s*\{[^}]*position:\s*static[^}]*width:\s*100%[^}]*height:\s*auto",
        )
        self.assertNotIn(".screen-crop--digest img", self.source)
        self.assertNotIn(".screen-crop--answer img", self.source)

    def test_proof_caption_does_not_cover_the_screenshot(self):
        self.assertRegex(
            self.source,
            r"\.proof-caption\s*\{[^}]*position:\s*static",
        )

    def test_security_and_cost_copy_is_explicit(self):
        for phrase in (
            "bring your own groq key",
            "ten minutes",
            "encrypted",
            "provider charges",
            "when the evidence isn't there, p1 doesn't invent an answer",
        ):
            self.assertIn(phrase, self.visible_text)

    def test_architecture_keeps_retrieval_and_generation_separate(self):
        self.assertIn("<strong>Qdrant</strong>", self.source)
        self.assertIn("<strong>Groq</strong>", self.source)

    def test_motion_has_an_accessible_fallback(self):
        self.assertIn("prefers-reduced-motion: reduce", self.source)

    def test_phone_mockup_has_no_third_party_wordmark(self):
        self.assertNotIn("samsung", self.source.lower())

    def test_guest_try_section_is_wired(self):
        self.assertRegex(self.source, r'<section class="section" id="try"')
        self.assertIn("#try", self.page.hrefs)
        self.assertIn("try guest chat", self.visible_text)
        self.assertRegex(self.source, r'href="#try"[^>]*>\s*Try guest chat')
        self.assertIn("https://setup.p1.kadamsahil.com/guest/chat", self.source)
        self.assertIn("p1-guest-id", self.source)
        self.assertIn("p1-guest-thread", self.source)
        self.assertNotIn("GUEST_GROQ_API_KEY", self.source)


if __name__ == "__main__":
    unittest.main()
