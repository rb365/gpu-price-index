"""Offline unit tests for the Oracle, RunPod, Crusoe and Vast.ai parsers.

Fixtures in fixtures/ are raw responses saved on Dec 16, 2026 (Pacific):
Oracle, RunPod and Crusoe at about 8:35 PM PT, the six Vast.ai queries at
about 8:42 PM PT. No network is used: get and requests.post are replaced
with fakes that return the fixtures.

Run from the repository root:
    python -m unittest discover -s collector/tests -v
"""

from __future__ import annotations

import importlib.util
import json
import unittest
import urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIX = HERE / "fixtures"

spec = importlib.util.spec_from_file_location("gpu_prices", HERE.parent / "gpu_prices.py")
gp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gp)

FETCHED = "2026-12-16 20:35 PST"
SCHEMA = [
    "fetched_at_pt",
    "provider",
    "sku",
    "gpu_count",
    "billing",
    "price_usd_per_gpu_hour",
    "price_usd_per_instance_hour",
    "source_url",
    "notes",
]


class FakeResponse:
    def __init__(self, body: bytes, status: int = 200):
        self.content = body
        self.text = body.decode("utf-8")
        self.status_code = status

    def json(self):
        return json.loads(self.content)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def fixture(name: str) -> bytes:
    return (FIX / name).read_bytes()


CSRF_ERROR = json.dumps({"errors": [{"message": "blocked as a potential CSRF"}]}).encode()


class Base(unittest.TestCase):
    def setUp(self):
        self._get = gp.get
        self._post = gp.requests.post

    def tearDown(self):
        gp.get = self._get
        gp.requests.post = self._post

    def assert_schema(self, rows):
        for r in rows:
            self.assertEqual(list(r.keys()), SCHEMA)
            self.assertEqual(r["fetched_at_pt"], FETCHED)
            self.assertTrue(r["source_url"].startswith("https://"))
            if r["price_usd_per_gpu_hour"]:
                float(r["price_usd_per_gpu_hour"])


class OracleTests(Base):
    def test_prices_from_fixture(self):
        gp.get = lambda url: FakeResponse(fixture("oci.json"))
        rows = gp.fetch_oracle(FETCHED)
        self.assert_schema(rows)
        got = {r["sku"]: r["price_usd_per_gpu_hour"] for r in rows}
        self.assertEqual(
            got,
            {
                "Oracle Cloud H100": "10.00",
                "Oracle Cloud H200": "10.00",
                "Oracle Cloud B200": "14.00",
                "Oracle Cloud B300": "15.00",
                "Oracle Cloud GB200": "16.00",
                "Oracle Cloud GB300": "18.00",
            },
        )
        self.assertTrue(all(r["provider"] == "Oracle" for r in rows))
        # Plain H100 SKU, not the separate H100T SKU ($10.75).
        h100 = next(r for r in rows if r["sku"] == "Oracle Cloud H100")
        self.assertIn("partNumber=B98415", h100["notes"])

    def test_excludes_ai_enterprise_software_skus(self):
        data = json.loads(fixture("oci.json"))
        data["items"] = [
            it
            for it in data["items"]
            if it["displayName"] != "Oracle Cloud Infrastructure - Compute - GPU - H100"
        ]
        gp.get = lambda url: FakeResponse(json.dumps(data).encode())
        rows = gp.fetch_oracle(FETCHED)
        self.assertNotIn("Oracle Cloud H100", {r["sku"] for r in rows})
        self.assertEqual(len(rows), 5)

    def test_bad_shape_raises(self):
        gp.get = lambda url: FakeResponse(b'{"unexpected": true}')
        with self.assertRaises(RuntimeError):
            gp.fetch_oracle(FETCHED)

    def test_network_error_propagates(self):
        def boom(url):
            raise OSError("timeout")

        gp.get = boom
        with self.assertRaises(OSError):
            gp.fetch_oracle(FETCHED)


class RunPodTests(Base):
    def test_secure_cloud_prices(self):
        seen = {}

        def post(url, json=None, headers=None, timeout=None):
            seen.update(url=url, headers=headers or {}, timeout=timeout)
            return FakeResponse(fixture("runpod_gql_post.json"))

        gp.requests.post = post
        rows = gp.fetch_runpod(FETCHED)
        self.assert_schema(rows)
        got = {r["sku"]: r["price_usd_per_gpu_hour"] for r in rows}
        self.assertEqual(
            got,
            {
                "NVIDIA H100 SXM": "4.39",
                "NVIDIA H200 SXM": "5.29",
                "NVIDIA B200": "8.99",
                "NVIDIA B300": "9.29",
            },
        )
        self.assertTrue(all("Secure Cloud" in r["billing"] for r in rows))
        self.assertEqual(seen["headers"].get("Content-Type"), "application/json")
        self.assertIsNotNone(seen["timeout"])

    def test_zero_secure_price_is_gap(self):
        data = json.loads(fixture("runpod_gql_post.json"))
        for g in data["data"]["gpuTypes"]:
            if g["id"] == "NVIDIA B200":
                g["securePrice"] = 0
        gp.requests.post = lambda *a, **k: FakeResponse(json.dumps(data).encode())
        rows = gp.fetch_runpod(FETCHED)
        self.assertNotIn("NVIDIA B200", {r["sku"] for r in rows})

    def test_graphql_errors_raise(self):
        gp.requests.post = lambda *a, **k: FakeResponse(CSRF_ERROR)
        with self.assertRaises(RuntimeError):
            gp.fetch_runpod(FETCHED)


class CrusoeTests(Base):
    def test_prices_from_fixture(self):
        gp.get = lambda url: FakeResponse(fixture("crusoe.html"))
        rows = gp.fetch_crusoe(FETCHED)
        self.assert_schema(rows)
        got = {r["sku"]: r["price_usd_per_gpu_hour"] for r in rows}
        self.assertEqual(
            got,
            {
                "NVIDIA H100 HGX": "4.50",
                "NVIDIA H200 HGX": "5.40",
                "NVIDIA B200 HGX": "8.50",
                "NVIDIA B300 HGX": "9.90",
                "NVIDIA GB200 NVL72": "",  # Contact sales
                "NVIDIA GB300 NVL72": "",  # Contact sales
            },
        )

    def test_layout_change_raises(self):
        gp.get = lambda url: FakeResponse(b"<html><body>redesigned</body></html>")
        with self.assertRaises(RuntimeError):
            gp.fetch_crusoe(FETCHED)

    def test_mismatched_columns_raise(self):
        html = fixture("crusoe.html").decode("utf-8")
        from bs4 import BeautifulSoup

        soup = BeautifulSoup(html, "html.parser")
        cells = soup.select(".gpu-row")
        self.assertGreater(len(cells), 1)
        cells[0].decompose()  # drop one price cell so names and prices no longer line up
        broken = str(soup)
        gp.get = lambda url: FakeResponse(broken.encode())
        with self.assertRaises(RuntimeError):
            gp.fetch_crusoe(FETCHED)


class VastTests(Base):
    FILES = {
        "H100 SXM": "vast_H100_SXM.json",
        "H200": "vast_H200.json",
        "B200": "vast_B200.json",
        "B300": "vast_B300.json",
        "GB200": "vast_GB200.json",
        "GB300": "vast_GB300.json",
    }

    def router(self, fail=(), override=None):
        def fake(url):
            q = json.loads(urllib.parse.unquote(url.split("?q=", 1)[1]))
            name = q["gpu_name"]["eq"]
            if name in fail:
                raise OSError("simulated failure")
            if override and name in override:
                return FakeResponse(json.dumps(override[name]).encode())
            return FakeResponse(fixture(self.FILES[name]))

        return fake

    def test_medians_from_fixtures(self):
        gp.get = self.router()
        rows = gp.fetch_vast(FETCHED)
        self.assert_schema(rows)
        got = {
            r["sku"]: (r["price_usd_per_gpu_hour"], r["notes"].split(";")[1].strip())
            for r in rows
        }
        self.assertEqual(
            got,
            {
                "NVIDIA H100 SXM": ("3.4007", "offer_count=15"),
                "NVIDIA H200": ("4.6058", "offer_count=17"),
                "NVIDIA B200": ("8.7401", "offer_count=17"),
                "NVIDIA B300": ("9.5627", "offer_count=10"),
                "NVIDIA GB200": ("9.3802", "offer_count=3"),
                "NVIDIA GB300": ("8.7521", "offer_count=2"),
            },
        )
        self.assertTrue(all("marketplace median" in r["billing"] for r in rows))
        self.assertTrue(all("spot" not in r["billing"].lower() for r in rows))

    def test_divides_by_gpu_count_and_skips_bids(self):
        offers = {
            "offers": [
                {"gpu_name": "H200", "num_gpus": 4, "dph_total": 16.0, "rentable": True, "is_bid": False},
                {"gpu_name": "H200", "num_gpus": 2, "dph_total": 12.0, "rentable": True, "is_bid": False},
                {"gpu_name": "H200", "num_gpus": 1, "dph_total": 0.5, "rentable": True, "is_bid": True},
                {"gpu_name": "H100 NVL", "num_gpus": 1, "dph_total": 99.0, "rentable": True, "is_bid": False},
            ]
        }
        gp.get = self.router(override={"H200": offers})
        rows = gp.fetch_vast(FETCHED)
        h200 = next(r for r in rows if r["sku"] == "NVIDIA H200")
        self.assertEqual(h200["price_usd_per_gpu_hour"], "5.0000")  # median of 4.00 and 6.00
        self.assertIn("offer_count=2", h200["notes"])

    def test_no_offers_is_gap(self):
        gp.get = self.router(override={"GB300": {"offers": []}})
        rows = gp.fetch_vast(FETCHED)
        self.assertNotIn("NVIDIA GB300", {r["sku"] for r in rows})
        self.assertEqual(len(rows), 5)

    def test_partial_failure_keeps_other_gpus(self):
        gp.get = self.router(fail={"B200"})
        with self.assertRaises(gp.PartialSourceError) as cm:
            gp.fetch_vast(FETCHED)
        skus = {r["sku"] for r in cm.exception.rows}
        self.assertEqual(len(skus), 5)
        self.assertNotIn("NVIDIA B200", skus)

    def test_total_failure_raises(self):
        gp.get = self.router(fail=set(self.FILES))
        with self.assertRaises(RuntimeError):
            gp.fetch_vast(FETCHED)


class RegistryTests(unittest.TestCase):
    def test_extra_sources_registered(self):
        self.assertEqual(
            [n for n, _ in gp.EXTRA_SOURCES], ["Oracle", "RunPod", "Crusoe", "Vast.ai"]
        )


if __name__ == "__main__":
    unittest.main()
