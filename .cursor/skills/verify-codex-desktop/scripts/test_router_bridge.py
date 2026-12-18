"""Unit tests for router_bridge.py usage normalization, bounded SSE streaming, and query guards."""

from __future__ import annotations

import sys

sys.dont_write_bytecode = True

import io
import json
import tempfile
import unittest
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

import router_bridge  # noqa: E402


class TestUsageNormalization(unittest.TestCase):
    def test_null_anthropic_cache_keys_do_not_fold_openai_cached_tokens(self) -> None:
        usage = {
            "input_tokens": 10000,
            "input_tokens_details": {"cached_tokens": 8000},
            "cache_read_input_tokens": None,
            "cache_creation_input_tokens": None,
            "output_tokens": 100,
            "total_tokens": 10100,
        }
        changed = router_bridge._normalize_usage_object(usage)
        self.assertFalse(changed)
        self.assertEqual(usage["input_tokens"], 10000)
        self.assertEqual(usage["input_tokens_details"]["cached_tokens"], 8000)
        self.assertEqual(usage["total_tokens"], 10100)

    def test_explicit_zero_cached_tokens_replaced_by_cache_read(self) -> None:
        usage = {
            "input_tokens": 100,
            "input_tokens_details": {"cached_tokens": 0},
            "cache_read_input_tokens": 5000,
            "output_tokens": 50,
        }
        changed = router_bridge._normalize_usage_object(usage)
        self.assertTrue(changed)
        self.assertEqual(usage["input_tokens_details"]["cached_tokens"], 5000)
        self.assertEqual(usage["input_tokens"], 5100)
        self.assertEqual(usage["total_tokens"], 5150)

    def test_nonzero_uncached_total_tokens_updated_after_folding(self) -> None:
        usage = {
            "input_tokens": 100,
            "cache_read_input_tokens": 400,
            "cache_creation_input_tokens": 50,
            "output_tokens": 25,
            "total_tokens": 125,
        }
        changed = router_bridge._normalize_usage_object(usage)
        self.assertTrue(changed)
        self.assertEqual(usage["input_tokens"], 550)
        self.assertEqual(usage["total_tokens"], 575)

    def test_normalize_non_sse_response_usage(self) -> None:
        top_level = {
            "id": "resp_1",
            "object": "response",
            "usage": {
                "prompt_tokens": 120,
                "completion_tokens": 30,
                "cache_read_input_tokens": 80,
                "total_tokens": 150,
            },
        }
        self.assertTrue(router_bridge.normalize_non_sse_response_usage(top_level))
        self.assertEqual(top_level["usage"]["input_tokens"], 200)
        self.assertEqual(top_level["usage"]["output_tokens"], 30)
        self.assertEqual(top_level["usage"]["input_tokens_details"]["cached_tokens"], 80)
        self.assertEqual(top_level["usage"]["total_tokens"], 230)

        nested = {
            "response": {
                "usage": {
                    "input_tokens": 40,
                    "cache_read_input_tokens": 60,
                    "output_tokens": 10,
                    "total_tokens": 0,
                }
            }
        }
        self.assertTrue(router_bridge.normalize_non_sse_response_usage(nested))
        self.assertEqual(nested["response"]["usage"]["input_tokens"], 100)
        self.assertEqual(nested["response"]["usage"]["total_tokens"], 110)

        self.assertFalse(router_bridge.normalize_non_sse_response_usage({"id": "no_usage"}))
        self.assertFalse(router_bridge.normalize_non_sse_response_usage("not-a-dict"))


class TestContextOverflowNormalization(unittest.TestCase):
    def test_normalize_sse_context_overflow_error(self) -> None:
        sse_400 = (
            b'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error",'
            b'"message":"Prompt is too long: 220000 > 200000"}}\n\n'
        )
        normalized = router_bridge.normalize_sse_context_overflow_error(400, sse_400)
        self.assertIsNotNone(normalized)
        parsed = json.loads(normalized.decode("utf-8"))
        self.assertEqual(parsed["error"]["code"], "context_length_exceeded")
        self.assertEqual(parsed["error"]["type"], "invalid_request_error")
        self.assertEqual(parsed["error"]["message"], "Prompt is too long: 220000 > 200000")

        sse_coded_400 = (
            b'event: error\ndata: {"error":{"code":"context_length_exceeded",'
            b'"message":"Request too large"}}\n\n'
        )
        coded_norm = router_bridge.normalize_sse_context_overflow_error(400, sse_coded_400)
        self.assertIsNotNone(coded_norm)
        coded_parsed = json.loads(coded_norm.decode("utf-8"))
        self.assertEqual(coded_parsed["error"]["code"], "context_length_exceeded")
        self.assertEqual(coded_parsed["error"]["message"], "Request too large")

        sse_413 = (
            b'event: error\ndata: {"error":{"message":"maximum context length exceeded (250k > 200k)"}}\n\n'
        )
        norm_413 = router_bridge.normalize_sse_context_overflow_error(413, sse_413)
        self.assertIsNotNone(norm_413)

        unrelated = b'event: error\ndata: {"error":{"code":"rate_limit","message":"slow down"}}\n\n'
        self.assertIsNone(router_bridge.normalize_sse_context_overflow_error(400, unrelated))
        self.assertIsNone(router_bridge.normalize_sse_context_overflow_error(500, sse_400))


class TestBoundedSseStreaming(unittest.TestCase):
    def test_iter_bounded_sse_chunks_and_prefixed_lines_bound_reads(self) -> None:
        raw = (b"x" * 150) + b"\nnext\n"
        chunks = list(router_bridge._iter_bounded_sse_chunks(io.BytesIO(raw), max_line_bytes=64))
        self.assertEqual([len(c) for c in chunks], [65, 65, 21, 5])
        self.assertEqual(b"".join(chunks), raw)

        prefix = b"event: ping\ndata: par"
        rest = io.BytesIO(b"tial\n\n")
        prefixed = list(
            router_bridge._iter_prefixed_lines(prefix, rest, max_line_bytes=64)
        )
        self.assertEqual(prefixed, [b"event: ping\n", b"data: partial\n", b"\n"])

    def test_stream_sse_exact_boundary_64_bytes_does_not_leak(self) -> None:
        first_event = b"event: ping\ndata: " + (b"x" * 45) + b"\n\n"
        self.assertEqual(len(first_event), 65)
        second_event = b'data: {"type":"response.completed","usage":{"input_tokens":7}}\n\n'
        raw = first_event + second_event

        out_chunks: list[bytes] = []
        router_bridge._stream_sse_chunks(
            router_bridge._iter_bounded_sse_chunks(io.BytesIO(raw), max_line_bytes=64),
            out_chunks.append,
            is_responses_post=True,
            ns_map=router_bridge._NamespaceMap(),
            max_event_bytes=64,
        )
        decoded = b"".join(out_chunks).decode("utf-8")
        self.assertIn(first_event.decode("utf-8"), decoded)
        completed_line = next(
            line for line in decoded.splitlines() if line.startswith('data: {"type":"response.completed"')
        )
        parsed = json.loads(completed_line[len("data: ") :])
        self.assertEqual(parsed["usage"]["input_tokens"], 7)
        self.assertEqual(parsed["usage"]["output_tokens"], 0)
        self.assertEqual(parsed["usage"]["total_tokens"], 7)

    def test_stream_sse_oversized_line_and_split_crlf_keep_continuation_raw(self) -> None:
        oversized_line = b"data: " + (b"x" * 60) + b"\r\n"
        continuation_1 = b'data: {"type":"response.completed","usage":{"input_tokens":9}}\n'
        split_crlf_line = b"data: " + (b"y" * 59) + b"\r\n"
        self.assertEqual(len(split_crlf_line), 67)
        continuation_2 = b'data: {"type":"response.completed","usage":{"input_tokens":11}}\n'
        normal_event = b'data: {"type":"response.completed","usage":{"input_tokens":7}}\n\n'

        raw = (
            oversized_line
            + continuation_1
            + b"\n"
            + split_crlf_line
            + continuation_2
            + b"\n"
            + normal_event
        )
        out_chunks: list[bytes] = []
        router_bridge._stream_sse_chunks(
            router_bridge._iter_bounded_sse_chunks(io.BytesIO(raw), max_line_bytes=64),
            out_chunks.append,
            is_responses_post=True,
            ns_map=router_bridge._NamespaceMap(),
            max_event_bytes=64,
        )
        decoded = b"".join(out_chunks).decode("utf-8")
        self.assertIn(continuation_1.decode("utf-8"), decoded)
        self.assertIn(continuation_2.decode("utf-8"), decoded)
        self.assertNotIn('"total_tokens":9', decoded)
        self.assertNotIn('"total_tokens":11', decoded)
        self.assertIn('"total_tokens":7', decoded)


class TestProviderQueryCredentials(unittest.TestCase):
    def test_same_base_url_case_insensitive_host_allows_stored_key(self) -> None:
        base, key = router_bridge.resolve_provider_query_credentials(
            "https://router.mesosfer.cloud/v1",
            "  HTTPS://ROUTER.MESOSFER.CLOUD/v1/// ",
            None,
            "sk-stored-secret",
        )
        self.assertEqual(base, "HTTPS://ROUTER.MESOSFER.CLOUD/v1///")
        self.assertEqual(key, "sk-stored-secret")

    def test_custom_base_url_or_path_case_mismatch_requires_explicit_key(self) -> None:
        with self.assertRaises(router_bridge.BridgeError) as ctx:
            router_bridge.resolve_provider_query_credentials(
                "https://router.mesosfer.cloud/v1",
                "https://attacker.example/v1",
                "   ",
                "sk-stored-secret",
            )
        self.assertEqual(ctx.exception.code, "invalid_input")
        self.assertIn("custom base_url requires an explicit api_key", ctx.exception.message)

        with self.assertRaises(router_bridge.BridgeError) as case_ctx:
            router_bridge.resolve_provider_query_credentials(
                "https://router.mesosfer.cloud/v1",
                "https://router.mesosfer.cloud/V1",
                None,
                "sk-stored-secret",
            )
        self.assertEqual(case_ctx.exception.code, "invalid_input")

        base, key = router_bridge.resolve_provider_query_credentials(
            "https://router.mesosfer.cloud/v1",
            "https://custom.example/v1",
            "  sk-explicit  ",
            "sk-stored-secret",
        )
        self.assertEqual(base, "https://custom.example/v1")
        self.assertEqual(key, "sk-explicit")

        with self.assertRaises(router_bridge.BridgeError) as missing_ctx:
            router_bridge.resolve_provider_query_credentials(
                "https://router.mesosfer.cloud/v1",
                None,
                None,
                None,
            )
        self.assertEqual(missing_ctx.exception.code, "invalid_input")
        self.assertIn("no API key is stored", missing_ctx.exception.message)

    def test_provider_bridge_handle_rejects_custom_base_url_without_explicit_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bridge = router_bridge.ProviderBridge(
                Path(tmp),
                gate=True,
                base_url="https://router.mesosfer.cloud/v1",
            )
            try:
                bridge._write(
                    {
                        "baseUrl": "https://router.mesosfer.cloud/v1",
                        "apiKey": "sk-stored-secret",
                        "model": "auto",
                    }
                )
                for cmd in ("provider_list_models", "provider_list_web_models"):
                    with self.assertRaises(router_bridge.BridgeError) as exc:
                        bridge.handle(
                            cmd,
                            {"baseUrl": "https://attacker.example/v1", "apiKey": "   "},
                        )
                    self.assertEqual(exc.exception.code, "invalid_input")
                    self.assertIn(
                        "custom base_url requires an explicit api_key",
                        exc.exception.message,
                    )
            finally:
                bridge.close()


if __name__ == "__main__":
    unittest.main()
