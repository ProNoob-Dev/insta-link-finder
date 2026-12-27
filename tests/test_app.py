import hashlib
import hmac
import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ["DB_PATH"] = os.path.join(tempfile.mkdtemp(), "test.db")
os.environ["WEBHOOK_VERIFY_TOKEN"] = "verify-me"
os.environ["IG_APP_SECRET"] = "test-secret"

import app as app_module  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

client = TestClient(app_module.app)


def signed_post(payload):
    body = json.dumps(payload).encode()
    sig = hmac.new(b"test-secret", body, hashlib.sha256).hexdigest()
    return client.post("/webhook", content=body,
                       headers={"x-hub-signature-256": f"sha256={sig}",
                                "content-type": "application/json"})


def dm_payload(mid="m1", text="", attachments=None, is_echo=False):
    message = {"mid": mid, "text": text, "is_echo": is_echo}
    if attachments:
        message["attachments"] = attachments
    return {"object": "instagram", "entry": [{"id": "123", "messaging": [
        {"sender": {"id": "user-1"}, "recipient": {"id": "page-1"},
         "message": message}]}]}


class TestWebhookVerify(unittest.TestCase):
    def test_verify_ok(self):
        r = client.get("/webhook", params={"hub.mode": "subscribe",
                                           "hub.verify_token": "verify-me",
                                           "hub.challenge": "42"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.text, "42")

    def test_verify_bad_token(self):
        r = client.get("/webhook", params={"hub.mode": "subscribe",
                                           "hub.verify_token": "nope",
                                           "hub.challenge": "42"})
        self.assertEqual(r.status_code, 403)

    def test_signature_unit(self):
        body = b'{"a":1}'
        sig = hmac.new(b"s", body, hashlib.sha256).hexdigest()
        self.assertTrue(app_module.verify_signature(body, f"sha256={sig}", "s"))
        self.assertFalse(app_module.verify_signature(body, "sha256=deadbeef", "s"))
        self.assertFalse(app_module.verify_signature(body, "", "s"))

    def test_post_bad_signature_rejected(self):
        r = client.post("/webhook", content=b"{}",
                        headers={"x-hub-signature-256": "sha256=deadbeef"})
        self.assertEqual(r.status_code, 403)


class TestParsing(unittest.TestCase):
    def test_extract_urls_and_shortcode(self):
        text = "look https://www.instagram.com/reel/ABC123_x/?igsh=zz and " \
               "https://www.instagram.com/p/XYZ-9/ ok"
        urls = app_module.extract_instagram_urls(text)
        self.assertEqual(len(urls), 2)
        self.assertEqual(app_module.shortcode_from_url(urls[0]), "ABC123_x")
        self.assertEqual(app_module.clean_ig_url(urls[0]),
                         "https://www.instagram.com/reel/ABC123_x/")

    def test_parse_text_message(self):
        events = app_module.parse_webhook(
            dm_payload(text="https://www.instagram.com/reel/ABC123/"))
        self.assertEqual(events[0]["urls"],
                         ["https://www.instagram.com/reel/ABC123/"])
        self.assertEqual(events[0]["sender_id"], "user-1")

    def test_parse_shared_attachments(self):
        for att_type in ("share", "reel", "story_mention"):
            events = app_module.parse_webhook(dm_payload(attachments=[
                {"type": att_type,
                 "payload": {"url": "https://www.instagram.com/reel/SHARED1/"}}]))
            self.assertEqual(events[0]["urls"],
                             ["https://www.instagram.com/reel/SHARED1/"], att_type)

    def test_echo_ignored(self):
        events = app_module.parse_webhook(dm_payload(
            text="https://www.instagram.com/reel/ABC123/", is_echo=True))
        self.assertEqual(events, [])


class TestDedupeAndFlow(unittest.TestCase):
    def test_claim_message_dedupe(self):
        self.assertTrue(app_module.claim_message("dup-1", "u"))
        self.assertFalse(app_module.claim_message("dup-1", "u"))

    def test_simulated_webhook_end_to_end_mocked(self):
        fake_result = {
            "id": "ABC123", "source_url": "https://www.instagram.com/reel/ABC123/",
            "caption": "", "author": "someone", "cached": False,
            "products": [{"name": "Neck massager", "brand": "", "confidence": 0.9,
                          "exact_clues": ["logo"], "search_query": "neck massager",
                          "source": "vision",
                          "links": [{"retailer": "Amazon", "kind": "direct",
                                     "label": "exact", "title": "Neck massager",
                                     "price": "₹999",
                                     "url": "https://www.amazon.in/x/dp/B0123"}]}],
        }
        payload = dm_payload(mid="flow-1",
                             text="https://www.instagram.com/reel/ABC123/")
        with patch.object(app_module, "process_url", return_value=fake_result), \
                patch.object(app_module, "send_dm", return_value=True) as send:
            r = signed_post(payload)
            self.assertEqual(r.status_code, 200)
            send.assert_called_once()
            sent_text = send.call_args[0][1]
            self.assertIn("amazon.in/x/dp/B0123", sent_text)
            self.assertIn("/r/ABC123", sent_text)
            # same message id again -> deduped, no second DM
            r2 = signed_post(payload)
            self.assertEqual(r2.status_code, 200)
            send.assert_called_once()


class TestRetailers(unittest.TestCase):
    def test_product_url_filtering(self):
        good = [
            "https://www.amazon.in/Some-Product/dp/B0ABC12345",
            "https://www.flipkart.com/shoes/p/itm123abc",
            "https://www.meesho.com/women-kurti/p/8abc12",
            "https://www.shopsy.in/shoes/p/itm456def",
            "https://www.myntra.com/shoes/nike/12345678/buy",
            "https://www.ajio.com/shirt/p/123456789_blue",
            "https://www.nykaa.com/lipstick/p/987654",
            "https://www.tatacliq.com/shirt/p-mp000000123",
            "https://www.snapdeal.com/product/shoes/123456789",
            "https://www.jiomart.com/p/groceries/rice/12345",
            "https://www.croma.com/phone/p/123456",
            "https://www.reliancedigital.in/tv/p/123456",
        ]
        for url in good:
            self.assertTrue(app_module.is_product_url(url), url)
        bad = [
            "https://www.amazon.in/s?k=shoes",
            "https://www.flipkart.com/search?q=shoes",
            "https://www.meesho.com/search?q=kurti",
            "https://www.shopsy.in/search?q=shoes",
            "https://www.myntra.com/shoes",
            "https://example.com/product/dp/B0123",
        ]
        for url in bad:
            self.assertFalse(app_module.is_product_url(url), url)

    def test_retailer_names_meesho_shopsy(self):
        self.assertEqual(app_module.retailer_of("https://www.meesho.com/x/p/1a2b"),
                         "Meesho")
        self.assertEqual(app_module.retailer_of("https://www.shopsy.in/x/p/itm1"),
                         "Shopsy")

    def test_affiliate_tagging(self):
        with patch.dict(app_module.cfg.affiliate_tags,
                        {"Amazon": "mytag-21", "Meesho": "seekho"}):
            self.assertIn("tag=mytag-21", app_module.add_affiliate(
                "https://www.amazon.in/x/dp/B0123"))
            self.assertIn("utm_source=seekho", app_module.add_affiliate(
                "https://www.meesho.com/x/p/1a2b"))
        self.assertEqual(app_module.add_affiliate("https://www.croma.com/x/p/123"),
                         "https://www.croma.com/x/p/123")

    def test_search_fallback_labelled(self):
        product = {"name": "shoes", "search_query": "running shoes"}
        with patch.object(app_module.cfg, "serper_api_key", ""), \
                patch.object(app_module.cfg, "brave_search_api_key", ""):
            links = app_module.find_links(product)
        self.assertTrue(links)
        self.assertTrue(all(l["kind"] == "search" for l in links))
        retailers = [l["retailer"] for l in links]
        self.assertIn("Meesho", retailers)
        self.assertIn("Shopsy", retailers)

    def test_exact_labelling_is_conservative(self):
        strong = {"name": "SiaaSoo Neck Massager", "confidence": 0.9,
                  "exact_clues": ["brand on box"]}
        self.assertEqual(app_module.label_for(strong, "SiaaSoo Neck Massager Pro"),
                         "exact")
        weak = {"name": "neck massager", "confidence": 0.4, "exact_clues": []}
        self.assertEqual(app_module.label_for(weak, "Neck Massager"), "similar")
        self.assertEqual(app_module.label_for(strong, "Unrelated item"), "similar")


class TestPages(unittest.TestCase):
    def test_health_and_pages(self):
        self.assertTrue(client.get("/health").json()["ok"])
        for path in ("/", "/privacy", "/terms", "/data-deletion"):
            self.assertEqual(client.get(path).status_code, 200, path)
        self.assertIn("seekho_with_jai", client.get("/").text)

    def test_result_page_grouped(self):
        app_module.cache_put({
            "id": "PAGE1", "source_url": "https://www.instagram.com/reel/PAGE1/",
            "caption": "", "author": "creator",
            "products": [{"name": "Kurti", "brand": "", "confidence": 0.5,
                          "exact_clues": [], "search_query": "kurti",
                          "source": "vision",
                          "links": [
                              {"retailer": "Meesho", "kind": "direct",
                               "label": "similar", "title": "Cotton Kurti",
                               "price": "₹499",
                               "url": "https://www.meesho.com/kurti/p/1a2b"},
                              {"retailer": "Shopsy", "kind": "search",
                               "label": "similar", "title": "", "price": "",
                               "url": "https://www.shopsy.in/search?q=kurti"}]}]})
        r = client.get("/r/PAGE1")
        self.assertEqual(r.status_code, 200)
        self.assertIn("Meesho", r.text)
        self.assertIn("Shopsy", r.text)
        self.assertIn("₹499", r.text)
        self.assertIn("Affiliate disclosure", r.text)

    def test_caption_fallback_low_confidence(self):
        products = app_module.identify_from_caption(
            "Best neck massager ever #gadgets @shop link in bio")
        self.assertEqual(len(products), 1)
        self.assertLessEqual(products[0]["confidence"], 0.2)
        self.assertEqual(products[0]["source"], "caption")


if __name__ == "__main__":
    unittest.main()
