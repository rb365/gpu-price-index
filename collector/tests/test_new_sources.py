"""Offline unit tests for the Oracle, RunPod, Crusoe and Vast.ai parsers and for main().

Fixtures in fixtures/ are trimmed copies of raw responses saved on Dec 16, 2026
at about 9:12 PM PT. Vast.ai fixtures keep only the fields the parser reads.
No network is used: get and requests.post are replaced with fakes.

Run from the repository root:
    python -m unittest discover -s collector/tests -v
"""

from __future__ import annotations

import csv
import importlib.util
import io
import json
import tempfile
import unittest
import urllib.parse
from contextlib import redirect_stderr, redirect_stdout
from decimal import Decimal
from pathlib import Path
from unittest import mock

from bs4 import BeautifulSoup

HERE = Path(__file__).resolve().parent
FIX = HERE / "fixtures"

spec = importlib.util.spec_from_file_location("gpu_prices", HERE.parent / "gpu_prices.py")
gp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gp)

FETCHED = "2026-12-16 21:12 PST"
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
CSRF_ERROR = json.dumps({"errors": [{"message": "blocked as a potential CSRF"}]}).encode()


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


def fixture_json(name: str):
    return json.loads(fixture(name))


class Base(unittest.TestCase):
    def assert_schema(self, rows):
        for r in rows:
            self.assertEqual(list(r.keys()), SCHEMA)
            self.assertEqual(r["fetched_at_pt"], FETCHED)
            self.assertTrue(r["source_url"].startswith("https://"))
            if r["price_usd_per_gpu_hour"]:
                float(r["price_usd_per_gpu_hour"])


class PriceFormatTests(unittest.TestCase):
    def test_keeps_published_decimals_and_at_least_two_places(self):
        cases = {
            10: "10.00",
            "10.75": "10.75",
            1.275: "1.275",
            "4.5": "4.50",
            Decimal("3.400"): "3.40",
            "0.5": "0.50",
        }
        for value, want in cases.items():
            self.assertEqual(gp._fmt_price(value), want, value)


class OracleTests(Base):
    def oracle_with(self, data):
        return mock.patch.object(gp, "get", lambda url: FakeResponse(json.dumps(data).encode()))

    def test_prices_from_fixture(self):
        with mock.patch.object(gp, "get", lambda url: FakeResponse(fixture("oci.json"))):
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
        h100 = next(r for r in rows if r["sku"] == "Oracle Cloud H100")
        self.assertIn("partNumber=B98415", h100["notes"])

    def test_three_decimal_price_is_not_rounded(self):
        data = fixture_json("oci.json")
        for it in data["items"]:
            if it["displayName"] == "OCI - Compute - GPU - H200":
                it["currencyCodeLocalizations"][0]["prices"][0]["value"] = 10.125
        with self.oracle_with(data):
            rows = gp.fetch_oracle(FETCHED)
        h200 = next(r for r in rows if r["sku"] == "Oracle Cloud H200")
        self.assertEqual(h200["price_usd_per_gpu_hour"], "10.125")

    def test_missing_plain_h100_is_partial_and_ai_enterprise_does_not_fill_it(self):
        data = fixture_json("oci.json")
        data["items"] = [
            it
            for it in data["items"]
            if it["displayName"] != "Oracle Cloud Infrastructure - Compute - GPU - H100"
        ]
        with self.oracle_with(data):
            with self.assertRaises(gp.PartialSourceError) as cm:
                gp.fetch_oracle(FETCHED)
        skus = {r["sku"] for r in cm.exception.rows}
        self.assertNotIn("Oracle Cloud H100", skus)
        self.assertEqual(len(skus), 5)

    def test_conflicting_duplicate_display_name_raises(self):
        data = fixture_json("oci.json")
        dup = json.loads(json.dumps(next(it for it in data["items"] if it["displayName"] == "OCI - Compute - GPU - B200")))
        dup["partNumber"] = "B999999"
        dup["currencyCodeLocalizations"][0]["prices"][0]["value"] = 12
        data["items"].append(dup)
        with self.oracle_with(data):
            with self.assertRaises(RuntimeError) as cm:
                gp.fetch_oracle(FETCHED)
        self.assertIn("conflicting duplicate", str(cm.exception))

    def test_identical_duplicate_display_name_is_accepted(self):
        data = fixture_json("oci.json")
        dup = json.loads(json.dumps(next(it for it in data["items"] if it["displayName"] == "OCI - Compute - GPU - B200")))
        data["items"].append(dup)
        with self.oracle_with(data):
            rows = gp.fetch_oracle(FETCHED)
        self.assertEqual(next(r for r in rows if r["sku"] == "Oracle Cloud B200")["price_usd_per_gpu_hour"], "14.00")

    def test_bad_shape_raises(self):
        with mock.patch.object(gp, "get", lambda url: FakeResponse(b'{"unexpected": true}')):
            with self.assertRaises(RuntimeError):
                gp.fetch_oracle(FETCHED)

    def test_network_error_propagates(self):
        def boom(url):
            raise OSError("timeout")

        with mock.patch.object(gp, "get", boom):
            with self.assertRaises(OSError):
                gp.fetch_oracle(FETCHED)


class RunPodTests(Base):
    def test_secure_cloud_prices(self):
        seen = {}

        def post(url, json=None, headers=None, timeout=None):
            seen.update(url=url, query=(json or {}).get("query", ""), headers=headers or {}, timeout=timeout)
            return FakeResponse(fixture("runpod_secure.json"))

        with mock.patch.object(gp.requests, "post", post):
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
        self.assertIn("secureCloud", seen["query"])
        self.assertEqual(seen["headers"].get("Content-Type"), "application/json")
        self.assertEqual(seen["timeout"], gp.TIMEOUT)

    def test_secure_cloud_false_with_positive_price_is_skipped(self):
        data = fixture_json("runpod_secure.json")
        for g in data["data"]["gpuTypes"]:
            if g["id"] == "NVIDIA B200":
                g["secureCloud"] = False
                g["securePrice"] = 0.5  # placeholder price seen on non-Secure GPUs
        with mock.patch.object(gp.requests, "post", lambda *a, **k: FakeResponse(json.dumps(data).encode())):
            with redirect_stderr(io.StringIO()):
                with self.assertRaises(gp.PartialSourceError) as cm:
                    gp.fetch_runpod(FETCHED)
        skus = {r["sku"] for r in cm.exception.rows}
        self.assertNotIn("NVIDIA B200", skus)
        self.assertEqual(len(skus), 3)

    def test_missing_secure_cloud_field_is_skipped(self):
        data = fixture_json("runpod_secure.json")
        for g in data["data"]["gpuTypes"]:
            g.pop("secureCloud", None)
        with mock.patch.object(gp.requests, "post", lambda *a, **k: FakeResponse(json.dumps(data).encode())):
            with redirect_stderr(io.StringIO()):
                with self.assertRaises(RuntimeError) as cm:
                    gp.fetch_runpod(FETCHED)
        self.assertNotIsInstance(cm.exception, gp.PartialSourceError)

    def test_zero_secure_price_is_gap(self):
        data = fixture_json("runpod_secure.json")
        for g in data["data"]["gpuTypes"]:
            if g["id"] == "NVIDIA H200":
                g["securePrice"] = 0
        with mock.patch.object(gp.requests, "post", lambda *a, **k: FakeResponse(json.dumps(data).encode())):
            with self.assertRaises(gp.PartialSourceError) as cm:
                gp.fetch_runpod(FETCHED)
        self.assertNotIn("NVIDIA H200 SXM", {r["sku"] for r in cm.exception.rows})

    def test_graphql_errors_raise(self):
        with mock.patch.object(gp.requests, "post", lambda *a, **k: FakeResponse(CSRF_ERROR)):
            with self.assertRaises(RuntimeError):
                gp.fetch_runpod(FETCHED)


def crusoe_soup() -> BeautifulSoup:
    return BeautifulSoup(fixture("crusoe.html").decode("utf-8"), "html.parser")


def crusoe_lists(soup):
    block = next(b for b in soup.select(".pricing-item") if b.select(".gpu-row"))
    lists = block.select(".w-dyn-items")
    names = next(l for l in lists if l.select("[data-sort-name]"))
    prices = next(l for l in lists if l.select(".gpu-row"))
    return names, prices


class CrusoeTests(Base):
    def run_with(self, html: str):
        with mock.patch.object(gp, "get", lambda url: FakeResponse(html.encode("utf-8"))):
            return gp.fetch_crusoe(FETCHED)

    def prices(self, rows):
        return {r["sku"]: r["price_usd_per_gpu_hour"] for r in rows}

    EXPECTED = {
        "NVIDIA H100 HGX": "4.50",
        "NVIDIA H200 HGX": "5.40",
        "NVIDIA B200 HGX": "8.50",
        "NVIDIA B300 HGX": "9.90",
        "NVIDIA GB200 NVL72": "",  # Contact sales
        "NVIDIA GB300 NVL72": "",  # Contact sales
    }

    def test_prices_from_fixture(self):
        rows = self.run_with(fixture("crusoe.html").decode("utf-8"))
        self.assert_schema(rows)
        self.assertEqual(self.prices(rows), self.EXPECTED)

    def test_swapped_name_order_is_sorted_back_by_sort_order(self):
        soup = crusoe_soup()
        names, _ = crusoe_lists(soup)
        items = names.find_all(recursive=False)
        for it in reversed(items):
            names.append(it.extract())  # reverse the DOM order of the GPU names
        self.assertNotEqual(
            [i.get("data-sort-order") for i in names.find_all(recursive=False)],
            [i.get("data-sort-order") for i in items],
        )
        rows = self.run_with(str(soup))
        self.assertEqual(self.prices(rows), self.EXPECTED)

    def test_two_names_swapped_is_sorted_back(self):
        soup = crusoe_soup()
        names, _ = crusoe_lists(soup)
        items = names.find_all(recursive=False)
        a, b = items[2].extract(), items[6].extract()  # B300 and H100
        items[1].insert_after(b)
        items[5].insert_after(a)
        rows = self.run_with(str(soup))
        self.assertEqual(self.prices(rows), self.EXPECTED)

    def test_cms_item_id_mismatch_raises(self):
        soup = crusoe_soup()
        _, prices = crusoe_lists(soup)
        cell = prices.select(".gpu-row")[1]  # GB300, Contact sales, carries an itemId
        node = cell if cell.has_attr("data-wf-cms-context") else cell.find(attrs={"data-wf-cms-context": True})
        self.assertIsNotNone(node)
        node["data-wf-cms-context"] = json.dumps([{"collectionId": "x", "itemId": "deadbeef"}])
        with self.assertRaises(RuntimeError) as cm:
            self.run_with(str(soup))
        self.assertIn("CMS item mismatch", str(cm.exception))

    def test_other_form_factor_is_not_taken_as_hgx(self):
        soup = crusoe_soup()
        names, prices = crusoe_lists(soup)
        items = names.find_all(recursive=False)
        h100 = next(i for i in items if i.get("data-sort-name") == "NVIDIA H100")
        clone = BeautifulSoup(str(h100), "html.parser").find()
        clone["data-sort-order"] = "65"  # sorts before H100 HGX (70)
        for tag in clone.select(".pricing-tag"):
            if tag.get_text(strip=True) == "HGX":
                tag.string = "PCIe"
        h100.insert_before(clone)
        pclone = BeautifulSoup(str(prices.select(".gpu-row")[6]), "html.parser").find()
        pclone.clear()
        pclone.append("$3.10 / GPU-hr")
        prices.select(".gpu-row")[6].insert_before(pclone)
        rows = self.run_with(str(soup))
        self.assertEqual(self.prices(rows), self.EXPECTED)

    def test_unparseable_price_cell_raises(self):
        soup = crusoe_soup()
        _, prices = crusoe_lists(soup)
        cell = prices.select(".gpu-row")[6]  # H100
        cell.clear()
        cell.append("From $4.50 / GPU-hr")
        with self.assertRaises(RuntimeError) as cm:
            self.run_with(str(soup))
        self.assertIn("unexpected price cell", str(cm.exception))

    def test_price_without_gpu_hr_unit_raises(self):
        soup = crusoe_soup()
        _, prices = crusoe_lists(soup)
        cell = prices.select(".gpu-row")[6]
        cell.clear()
        cell.append("$36.00 / hr")
        with self.assertRaises(RuntimeError):
            self.run_with(str(soup))

    def test_missing_section_heading_raises(self):
        html = fixture("crusoe.html").decode("utf-8").replace("GPU instances pricing", "GPU pricing")
        with self.assertRaises(RuntimeError) as cm:
            self.run_with(html)
        self.assertIn("GPU instances pricing", str(cm.exception))

    def test_wrong_column_header_raises(self):
        soup = crusoe_soup()
        header = soup.select_one(".pricing-table-heading")
        cols = header.find_all(recursive=False)
        cols[1].string = "Reserved"
        with self.assertRaises(RuntimeError) as cm:
            self.run_with(str(soup))
        self.assertIn("On-demand", str(cm.exception))

    def test_layout_change_raises(self):
        with self.assertRaises(RuntimeError):
            self.run_with("<html><body>redesigned</body></html>")

    def test_mismatched_list_lengths_raise(self):
        soup = crusoe_soup()
        _, prices = crusoe_lists(soup)
        prices.select(".gpu-row")[0].decompose()
        with self.assertRaises(RuntimeError):
            self.run_with(str(soup))

    def test_all_contact_sales_raises(self):
        soup = crusoe_soup()
        _, prices = crusoe_lists(soup)
        for cell in prices.select(".gpu-row"):
            cell.clear()
            cell.append("Contact sales")
        with self.assertRaises(RuntimeError):
            self.run_with(str(soup))


class VastTests(Base):
    FILES = {
        "H100 SXM": "vast_H100_SXM.json",
        "H200": "vast_H200.json",
        "B200": "vast_B200.json",
        "B300": "vast_B300.json",
        "GB200": "vast_GB200.json",
        "GB300": "vast_GB300.json",
    }

    def router(self, fail=(), override=None, seen=None):
        def fake(url):
            q = json.loads(urllib.parse.unquote(url.split("?q=", 1)[1]))
            if seen is not None:
                seen.append(q)
            name = q["gpu_name"]["eq"]
            if name in fail:
                raise OSError("simulated failure")
            if override and name in override:
                return FakeResponse(json.dumps(override[name]).encode())
            return FakeResponse(fixture(self.FILES[name]))

        return fake

    def vast(self, **kw):
        with mock.patch.object(gp, "get", self.router(**kw)):
            return gp.fetch_vast(FETCHED)

    def test_query_asks_for_on_demand_verified_rentable(self):
        seen = []
        self.vast(seen=seen)
        self.assertEqual(len(seen), 6)
        for q in seen:
            self.assertEqual(q.get("type"), "on-demand")
            self.assertEqual(q.get("verified"), {"eq": True})
            self.assertEqual(q.get("rentable"), {"eq": True})

    def test_per_machine_medians_from_fixtures(self):
        rows = self.vast()
        self.assert_schema(rows)
        got = {}
        for r in rows:
            parts = [p.strip() for p in r["notes"].split(";")]
            counts = tuple(p for p in parts if p.startswith("offers=") or p.startswith("machines="))
            got[r["sku"]] = (r["price_usd_per_gpu_hour"],) + counts
        self.assertEqual(
            got,
            {
                "NVIDIA H100 SXM": ("3.0074", "offers=20", "machines=11"),
                "NVIDIA H200": ("4.7067", "offers=14", "machines=8"),
                "NVIDIA B200": ("8.7394", "offers=21", "machines=12"),
                "NVIDIA B300": ("9.5002", "offers=8", "machines=7"),
                "NVIDIA GB200": ("9.3789", "offers=3", "machines=2"),
                "NVIDIA GB300": ("9.0653", "offers=1", "machines=1"),
            },
        )
        self.assertTrue(all(r["billing"] == "on-demand marketplace median, per GPU-hour" for r in rows))

    def test_machine_slices_collapse_to_lowest_and_non_verified_dropped(self):
        offers = {
            "offers": [
                {"id": 1, "machine_id": 10, "gpu_name": "H200", "num_gpus": 1, "dph_total": 6.0, "verification": "verified", "rentable": True, "is_bid": False},
                {"id": 2, "machine_id": 10, "gpu_name": "H200", "num_gpus": 4, "dph_total": 16.0, "verification": "verified", "rentable": True, "is_bid": False},
                {"id": 3, "machine_id": 20, "gpu_name": "H200", "num_gpus": 2, "dph_total": 12.0, "verification": "verified", "rentable": True, "is_bid": False},
                {"id": 4, "machine_id": 30, "gpu_name": "H200", "num_gpus": 1, "dph_total": 1.0, "verification": "deverified", "rentable": True, "is_bid": False},
                {"id": 5, "machine_id": 40, "gpu_name": "H200", "num_gpus": 8, "dph_total": 8.0, "verification": "unverified", "rentable": True, "is_bid": False},
                {"id": 6, "machine_id": 50, "gpu_name": "H200", "num_gpus": 1, "dph_total": 0.5, "verification": "verified", "rentable": True, "is_bid": True},
                {"id": 7, "machine_id": 60, "gpu_name": "H100 NVL", "num_gpus": 1, "dph_total": 99.0, "verification": "verified", "rentable": True, "is_bid": False},
            ]
        }
        rows = self.vast(override={"H200": offers})
        h200 = next(r for r in rows if r["sku"] == "NVIDIA H200")
        # machines: 10 -> lowest of 6.00 and 4.00 = 4.00; 20 -> 6.00; median 5.00
        self.assertEqual(h200["price_usd_per_gpu_hour"], "5.0000")
        self.assertIn("offers=3; machines=2", h200["notes"])

    def test_possible_server_cap_is_flagged(self):
        offers = {
            "offers": [
                {"id": i, "machine_id": i, "gpu_name": "B200", "num_gpus": 1, "dph_total": 8.0, "verification": "verified", "rentable": True, "is_bid": False}
                for i in range(64)
            ],
            "truncated": False,
        }
        rows = self.vast(override={"B200": offers})
        b200 = next(r for r in rows if r["sku"] == "NVIDIA B200")
        self.assertIn("possible cap", b200["notes"])
        h200 = next(r for r in rows if r["sku"] == "NVIDIA H200")
        self.assertNotIn("possible cap", h200["notes"])

    def test_no_verified_offers_is_partial_gap(self):
        with self.assertRaises(gp.PartialSourceError) as cm:
            self.vast(override={"GB300": {"offers": []}})
        skus = {r["sku"] for r in cm.exception.rows}
        self.assertNotIn("NVIDIA GB300", skus)
        self.assertEqual(len(skus), 5)

    def test_partial_query_failure_keeps_other_gpus(self):
        with self.assertRaises(gp.PartialSourceError) as cm:
            self.vast(fail={"B200"})
        skus = {r["sku"] for r in cm.exception.rows}
        self.assertEqual(len(skus), 5)
        self.assertNotIn("NVIDIA B200", skus)

    def test_some_queries_fail_and_rest_empty_says_partial_not_all(self):
        empty = {g: {"offers": []} for g in self.FILES if g != "B200"}
        with self.assertRaises(gp.PartialSourceError) as cm:
            self.vast(fail={"B200"}, override=empty)
        self.assertIn("partial failure", str(cm.exception))
        self.assertNotIn("all queries failed", str(cm.exception))
        self.assertEqual(cm.exception.rows, [])

    def test_total_failure_raises(self):
        with self.assertRaises(RuntimeError) as cm:
            self.vast(fail=set(self.FILES))
        self.assertIn("all queries failed", str(cm.exception))


class RegistryTests(unittest.TestCase):
    def test_sources_registry_order(self):
        self.assertEqual(
            [n for n, _ in gp.SOURCES],
            ["Lambda", "Nebius", "CoreWeave", "Azure", "AWS", "Oracle", "RunPod", "Crusoe", "Vast.ai"],
        )


class MainTests(unittest.TestCase):
    """main() exit codes, isolation and the 9-column header, with every source faked."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    @staticmethod
    def fake(provider, n=2):
        def fn(fetched):
            return [
                gp.row(fetched_at_pt=fetched, provider=provider, sku=f"{provider} {i}", billing="on-demand list, per GPU-hour", price_usd_per_gpu_hour="1.00", source_url="https://example.com/")
                for i in range(n)
            ]

        return fn

    @staticmethod
    def failing(msg="boom"):
        def fn(fetched):
            raise RuntimeError(msg)

        return fn

    @staticmethod
    def partial(provider):
        def fn(fetched):
            raise gp.PartialSourceError(
                f"{provider}: target SKU(s) missing: x",
                [gp.row(fetched_at_pt=fetched, provider=provider, sku="kept", billing="on-demand list, per GPU-hour", price_usd_per_gpu_hour="2.00", source_url="https://example.com/")],
            )

        return fn

    def run_main(self, sources):
        argv = ["--out-dir", str(self.out)] if hasattr(gp, "parse_args") else None
        with mock.patch.object(gp, "SOURCES", sources):
            if argv is None:
                gp.OUT_DIR = self.out
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                rc = gp.main(argv) if argv is not None else gp.main()
        files = sorted(self.out.glob("gpu_prices_2*.csv"))
        rows = list(csv.reader(files[0].read_text().splitlines())) if files else None
        return rc, rows

    def test_all_sources_ok_exit_0_and_header(self):
        rc, rows = self.run_main([("A", self.fake("A")), ("B", self.fake("B", 1))])
        self.assertEqual(rc, 0)
        self.assertEqual(rows[0], SCHEMA)
        self.assertEqual(len(rows) - 1, 3)
        self.assertTrue(all(len(r) == 9 for r in rows))

    def test_one_source_fails_others_written_exit_2(self):
        rc, rows = self.run_main([("A", self.fake("A")), ("B", self.failing()), ("C", self.fake("C", 1))])
        self.assertEqual(rc, 2)
        self.assertEqual({r[1] for r in rows[1:]}, {"A", "C"})

    def test_partial_source_error_keeps_rows_exit_2(self):
        rc, rows = self.run_main([("A", self.fake("A", 1)), ("P", self.partial("P"))])
        self.assertEqual(rc, 2)
        self.assertIn(["P", "kept"], [[r[1], r[2]] for r in rows[1:]])

    def test_all_sources_fail_exit_1_no_csv(self):
        rc, rows = self.run_main([("A", self.failing()), ("B", self.failing())])
        self.assertEqual(rc, 1)
        self.assertIsNone(rows)


if __name__ == "__main__":
    unittest.main()
