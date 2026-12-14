#!/usr/bin/env python3
"""Deterministic NDJSON-over-stdio mock of `codex app-server` for verification."""

from __future__ import annotations

import sys

sys.dont_write_bytecode = True

import base64
import binascii
import copy
import errno
import fcntl
import json
import math
import os
import pty
import select
import signal
import struct
import subprocess
import termios
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from plugins_fixture import (  # noqa: E402
    PluginsFixture,
    RpcInvalidRequestError,
    _config_validation_error,
    _deep_merge_dicts,
    _parse_key_path,
)

# Emulates `-c model=...` from the shell's provider overrides (see router_bridge.py).
DEFAULT_MODEL = os.environ.get("CODEX_FAKE_DEFAULT_MODEL") or "gpt-5.3-codex"
_DEFERRED_REPLY = object()
DEFAULT_COMMAND_EXEC_TIMEOUT_S = 60.0
_MAX_I64 = 2**63 - 1


def _parse_positive_int(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return None
        try:
            val = int(stripped, 10)
        except ValueError:
            return None
    else:
        return None
    return val if 0 < val <= _MAX_I64 else None


def _decode_output(data: bytes | str | None) -> str:
    if data is None:
        return ""
    if isinstance(data, bytes):
        return data.decode("utf-8", errors="replace")
    return data


def _truncate_utf8_bytes(text: str, cap: int | None) -> str:
    if cap is None:
        return text
    if cap <= 0 or not text:
        return ""
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= cap:
        return text
    return raw[:cap].decode("utf-8", errors="ignore")


def _terminate_process_group(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    try:
        if hasattr(os, "killpg"):
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass


def _kill_process_group(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    try:
        if hasattr(os, "killpg"):
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


class _SigtermInterrupt(BaseException):
    """Internal signal exception raised from blocking stdin read on SIGTERM."""


class MethodNotFoundError(Exception):
    """Raised when a JSON-RPC method is not implemented by the fake server."""


class FakeCodexServer:
    def __init__(self, codex_home: Path, launch_cwd: str) -> None:
        self.codex_home = codex_home
        self.codex_home.mkdir(parents=True, exist_ok=True)
        self.state_path = self.codex_home / "state.json"
        self.trace_path = self.codex_home / "rpc-trace.jsonl"
        self.launch_cwd = launch_cwd

        self.io_lock = threading.Lock()
        self.state_lock = threading.RLock()
        self.exec_lock = threading.RLock()
        self.pending_lock = threading.RLock()
        self.pending_cond = threading.Condition(self.pending_lock)
        self.pending_server_requests: dict[str, dict[str, Any]] = {}
        self.active_turns: dict[str, threading.Event] = {}
        self.active_exec_procs: set[subprocess.Popen[Any]] = set()
        self.exec_sessions: dict[str, dict[str, Any]] = {}
        self.worker_threads: set[threading.Thread] = set()
        self.eof_ev = threading.Event()
        self.req_seq = 0
        self.item_seq = 0
        self.turn_seq = 0
        self.thread_seq = 0

        self.state = self._load_or_seed_state()
        self._seed_sequences_from_state()
        launch_root = Path(self.launch_cwd).resolve()
        self.plugins = PluginsFixture(
            self.codex_home,
            self.state,
            lambda: self._write_state_unlocked(self.state),
            lock=self.state_lock,
            allowed_read_roots=[launch_root, launch_root.parent],
        )

    def _effective_context_window(self) -> int | None:
        with self.state_lock:
            overrides = self.state.get("config_overrides")
            if isinstance(overrides, dict) and "model_context_window" in overrides:
                raw_override = overrides["model_context_window"]
                if raw_override is None:
                    return None
                override_val = _parse_positive_int(raw_override)
                if override_val is not None:
                    return override_val
        env_val = _parse_positive_int(os.environ.get("CODEX_FAKE_CONTEXT_WINDOW"))
        if env_val is not None:
            return env_val
        return 200000

    def _next_num(self, kind: str) -> int:
        with self.state_lock:
            if kind == "req":
                self.req_seq += 1
                return self.req_seq
            if kind == "item":
                self.item_seq += 1
                return self.item_seq
            if kind == "turn":
                self.turn_seq += 1
                return self.turn_seq
            self.thread_seq += 1
            return self.thread_seq

    def _seed_sequences_from_state(self) -> None:
        threads = self.state.get("threads")
        if not isinstance(threads, dict):
            return
        max_thread_seq = len(threads)
        max_turn_seq = 0
        max_item_seq = 0
        for tid, record in threads.items():
            if isinstance(tid, str):
                parts = tid.rsplit("-", 1)
                if len(parts) == 2 and parts[1].isdigit():
                    max_thread_seq = max(max_thread_seq, int(parts[1]))
            if not isinstance(record, dict):
                continue
            turns = record.get("turns")
            if not isinstance(turns, list):
                continue
            max_turn_seq += len(turns)
            for turn in turns:
                if not isinstance(turn, dict):
                    continue
                turn_id = turn.get("id")
                if isinstance(turn_id, str):
                    t_parts = turn_id.rsplit("-", 1)
                    if len(t_parts) == 2 and t_parts[1].isdigit():
                        max_turn_seq = max(max_turn_seq, int(t_parts[1]))
                items = turn.get("items")
                if isinstance(items, list):
                    for item in items:
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            tail = item["id"].rsplit("-", 1)[-1]
                            digits = "".join(ch for ch in tail if ch.isdigit())
                            if digits:
                                max_item_seq = max(max_item_seq, int(digits))
        self.thread_seq = max(self.thread_seq, max_thread_seq)
        self.turn_seq = max(self.turn_seq, max_turn_seq)
        self.item_seq = max(self.item_seq, max_item_seq)

    def _load_or_seed_state(self) -> dict[str, Any]:
        if self.state_path.exists():
            try:
                data = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and isinstance(data.get("threads"), dict):
                    return data
            except Exception:
                pass

        now = int(time.time())
        seed_threads = {
            "thr-seed-audit": {
                "thread": self._make_thread_obj(
                    thread_id="thr-seed-audit",
                    cwd=self.launch_cwd,
                    preview="Audit workspace",
                    created_at=now - 1200,
                    updated_at=now - 1100,
                ),
                "model": DEFAULT_MODEL,
                "effort": None,
                "permissionProfile": ":workspace",
                "archived": False,
                "turns": [
                    {
                        "id": "turn-seed-audit-1",
                        "items": [
                            {
                                "type": "userMessage",
                                "id": "item-seed-audit-u1",
                                "clientId": None,
                                "content": [
                                    {"type": "text", "text": "Audit workspace", "text_elements": []}
                                ],
                            },
                            {
                                "type": "agentMessage",
                                "id": "item-seed-audit-a1",
                                "text": "Workspace audit completed. Checked README.md and src/hello.ts.",
                                "phase": "final_answer",
                                "memoryCitation": None,
                            },
                        ],
                        "itemsView": "full",
                        "status": "completed",
                        "error": None,
                        "startedAt": now - 1200,
                        "completedAt": now - 1100,
                        "durationMs": 420,
                    }
                ],
            },
            "thr-seed-fix": {
                "thread": self._make_thread_obj(
                    thread_id="thr-seed-fix",
                    cwd=self.launch_cwd,
                    preview="Fix streaming bug",
                    created_at=now - 2400,
                    updated_at=now - 2300,
                ),
                "model": DEFAULT_MODEL,
                "effort": "medium",
                "permissionProfile": ":workspace",
                "archived": False,
                "turns": [
                    {
                        "id": "turn-seed-fix-1",
                        "items": [
                            {
                                "type": "userMessage",
                                "id": "item-seed-fix-u1",
                                "clientId": None,
                                "content": [
                                    {"type": "text", "text": "Fix streaming bug", "text_elements": []}
                                ],
                            },
                            {
                                "type": "agentMessage",
                                "id": "item-seed-fix-a1",
                                "text": "Streaming delta handling verified.",
                                "phase": "final_answer",
                                "memoryCitation": None,
                            },
                        ],
                        "itemsView": "full",
                        "status": "completed",
                        "error": None,
                        "startedAt": now - 2400,
                        "completedAt": now - 2300,
                        "durationMs": 610,
                    }
                ],
            },
        }
        raw_extra = os.environ.get("VERIFY_EXTRA_WORKSPACES", "").strip()
        if raw_extra:
            try:
                extra_folders = json.loads(raw_extra)
            except Exception as exc:
                sys.stderr.write(f"[fake-codex] warning: malformed VERIFY_EXTRA_WORKSPACES: {exc}\n")
                sys.stderr.flush()
                extra_folders = []
            else:
                if not isinstance(extra_folders, list):
                    sys.stderr.write(
                        "[fake-codex] warning: VERIFY_EXTRA_WORKSPACES must be a JSON array, "
                        f"got {type(extra_folders).__name__}\n"
                    )
                    sys.stderr.flush()
                    extra_folders = []
            for idx, folder in enumerate(extra_folders):
                if not isinstance(folder, str):
                    sys.stderr.write(
                        f"[fake-codex] warning: ignoring non-string VERIFY_EXTRA_WORKSPACES[{idx}]: {folder!r}\n"
                    )
                    sys.stderr.flush()
                    continue
                clean_folder = folder.strip()
                if not clean_folder:
                    sys.stderr.write(
                        f"[fake-codex] warning: ignoring empty VERIFY_EXTRA_WORKSPACES[{idx}]\n"
                    )
                    sys.stderr.flush()
                    continue
                try:
                    is_dir = Path(clean_folder).is_dir()
                except OSError:
                    is_dir = False
                if not is_dir:
                    sys.stderr.write(
                        f"[fake-codex] warning: VERIFY_EXTRA_WORKSPACES directory missing: {clean_folder}\n"
                    )
                    sys.stderr.flush()
                tid = f"thr-seed-extra-{idx + 1:02d}"
                ts = now - 3600 - (idx * 60)
                folder_name = Path(clean_folder).name or clean_folder
                preview = f"Seed chat in {folder_name}"
                seed_threads[tid] = {
                    "thread": self._make_thread_obj(
                        thread_id=tid,
                        cwd=clean_folder,
                        preview=preview,
                        created_at=ts,
                        updated_at=ts,
                    ),
                    "model": DEFAULT_MODEL,
                    "effort": None,
                    "permissionProfile": ":workspace",
                    "archived": False,
                    "turns": [
                        {
                            "id": f"turn-seed-extra-{idx + 1:02d}-1",
                            "items": [
                                {
                                    "type": "userMessage",
                                    "id": f"item-seed-extra-{idx + 1:02d}-u1",
                                    "clientId": None,
                                    "content": [
                                        {"type": "text", "text": preview, "text_elements": []}
                                    ],
                                },
                                {
                                    "type": "agentMessage",
                                    "id": f"item-seed-extra-{idx + 1:02d}-a1",
                                    "text": "Seeded extra workspace chat.",
                                    "phase": "final_answer",
                                    "memoryCitation": None,
                                },
                            ],
                            "itemsView": "full",
                            "status": "completed",
                            "error": None,
                            "startedAt": ts,
                            "completedAt": ts,
                            "durationMs": 420,
                        }
                    ],
                }
        state = {"threads": seed_threads}
        self._write_state_unlocked(state)
        return state

    def _make_thread_obj(
        self,
        *,
        thread_id: str,
        cwd: str,
        preview: str,
        created_at: int,
        updated_at: int,
        name: str | None = None,
    ) -> dict[str, Any]:
        return {
            "id": thread_id,
            "sessionId": f"sess-{thread_id}",
            "forkedFromId": None,
            "parentThreadId": None,
            "preview": preview,
            "ephemeral": False,
            "modelProvider": "openai",
            "createdAt": created_at,
            "updatedAt": updated_at,
            "recencyAt": updated_at,
            "status": {"type": "idle"},
            "path": str(self.codex_home / f"{thread_id}.jsonl"),
            "cwd": cwd,
            "cliVersion": "0.142.5",
            "source": "appServer",
            "threadSource": None,
            "agentNickname": None,
            "agentRole": None,
            "gitInfo": None,
            "name": name,
            "turns": [],
        }

    def _write_state_unlocked(self, state: dict[str, Any]) -> None:
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
        tmp.replace(self.state_path)

    def _save_state(self) -> None:
        with self.state_lock:
            self._write_state_unlocked(self.state)

    def _trace(self, direction: str, payload: dict[str, Any]) -> None:
        entry = {
            "ts": time.time(),
            "dir": direction,
            "msg": payload,
        }
        line = json.dumps(entry, separators=(",", ":"))
        with self.io_lock:
            try:
                with self.trace_path.open("a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
            except OSError:
                pass

    def _send(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, separators=(",", ":"))
        trace_line = json.dumps(
            {"ts": time.time(), "dir": "out", "msg": payload}, separators=(",", ":")
        )
        with self.io_lock:
            try:
                with self.trace_path.open("a", encoding="utf-8") as fh:
                    fh.write(trace_line + "\n")
            except OSError:
                pass
            try:
                sys.stdout.write(line + "\n")
                sys.stdout.flush()
            except (BrokenPipeError, ValueError, OSError):
                pass

    def _notify(self, method: str, params: dict[str, Any]) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _item_started(self, thread_id: str, turn_id: str, item: dict[str, Any]) -> None:
        self._notify(
            "item/started",
            {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": item,
                "startedAtMs": int(time.time() * 1000),
            },
        )

    def _item_completed(self, thread_id: str, turn_id: str, item: dict[str, Any]) -> None:
        self._notify(
            "item/completed",
            {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": item,
                "completedAtMs": int(time.time() * 1000),
            },
        )

    def _reply(self, req_id: Any, result: Any) -> None:
        self._send({"jsonrpc": "2.0", "id": req_id, "result": result})

    def _reply_error(
        self,
        req_id: Any,
        code: int,
        message: str,
        data: dict[str, Any] | None = None,
    ) -> None:
        err: dict[str, Any] = {"code": code, "message": message}
        if data is not None:
            err["data"] = data
        self._send({"jsonrpc": "2.0", "id": req_id, "error": err})

    def _server_request(
        self,
        req_id: str,
        method: str,
        params: dict[str, Any],
        timeout: float = 120.0,
        on_sent: Callable[[], None] | None = None,
        interrupt_ev: threading.Event | None = None,
    ) -> dict[str, Any]:
        if (interrupt_ev is not None and interrupt_ev.is_set()) or self.eof_ev.is_set():
            return {"interrupted": True}

        box: dict[str, Any] = {}
        thread_id = str(params.get("threadId") or "")
        entry: dict[str, Any] = {
            "box": box,
            "thread_id": thread_id,
            "resolved_emitted": False,
        }
        with self.pending_cond:
            self.pending_server_requests[req_id] = entry

        try:
            self._send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
            if on_sent is not None:
                on_sent()

            def _ready() -> bool:
                return (
                    "result" in box
                    or "error" in box
                    or (interrupt_ev is not None and interrupt_ev.is_set())
                    or self.eof_ev.is_set()
                )

            with self.pending_cond:
                woke = self.pending_cond.wait_for(_ready, timeout=timeout)
                if "result" in box or "error" in box:
                    self.pending_server_requests.pop(req_id, None)
                    return box

                popped = self.pending_server_requests.pop(req_id, None)
                interrupted = (
                    (interrupt_ev is not None and interrupt_ev.is_set())
                    or self.eof_ev.is_set()
                )
                should_emit_resolved = (
                    interrupted
                    and popped is not None
                    and not popped.get("resolved_emitted", False)
                )
                if should_emit_resolved and popped is not None:
                    popped["resolved_emitted"] = True

            if interrupted:
                if should_emit_resolved and thread_id:
                    self._notify(
                        "serverRequest/resolved",
                        {"threadId": thread_id, "requestId": req_id},
                    )
                return {"interrupted": True}

            if not woke:
                return {"error": {"code": -32000, "message": "approval request timed out"}}
            return box
        except BaseException:
            with self.pending_cond:
                self.pending_server_requests.pop(req_id, None)
            raise

    def _cleanup_exec_sessions(self, grace_s: float = 0.15) -> None:
        with self.exec_lock:
            exec_procs = list(self.active_exec_procs)
            sessions = list(self.exec_sessions.values())

        procs_by_pid: dict[int, subprocess.Popen[Any]] = {}
        for proc in exec_procs:
            if proc is not None:
                procs_by_pid[proc.pid] = proc
        for session in sessions:
            s_proc = session.get("proc")
            if s_proc is not None:
                procs_by_pid.setdefault(s_proc.pid, s_proc)

        my_pid = os.getpid()
        try:
            my_sid = os.getsid(0)
        except OSError:
            my_sid = -1

        extra_pgids: set[int] = set()
        session_sids: set[int] = set()

        for session in sessions:
            stop_read_ev = session.get("stop_read_ev")
            if stop_read_ev is not None:
                stop_read_ev.set()
            session["terminated"] = True
            mfd = session.get("master_fd")
            if mfd is not None and hasattr(os, "tcgetpgrp"):
                try:
                    fg = os.tcgetpgrp(mfd)
                    if fg > 0 and fg != my_pid:
                        extra_pgids.add(fg)
                except OSError:
                    pass

        for proc in procs_by_pid.values():
            if proc.poll() is None and hasattr(os, "getsid"):
                try:
                    sid = os.getsid(proc.pid)
                    if sid > 0 and sid != my_sid and sid == proc.pid:
                        session_sids.add(sid)
                except OSError:
                    pass

        any_live = any(proc.poll() is None for proc in procs_by_pid.values()) or bool(extra_pgids)

        for proc in procs_by_pid.values():
            _terminate_process_group(proc)
        for pgid in extra_pgids:
            try:
                os.killpg(pgid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError, OSError):
                pass

        if any_live and grace_s > 0:
            deadline = time.monotonic() + grace_s
            while time.monotonic() < deadline:
                if all(proc.poll() is not None for proc in procs_by_pid.values()):
                    break
                time.sleep(0.01)

        for proc in procs_by_pid.values():
            _kill_process_group(proc)
        for pgid in extra_pgids:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass

        if session_sids and hasattr(os, "getsid"):
            try:
                for entry in os.listdir("/proc"):
                    if not entry.isdigit():
                        continue
                    pid = int(entry)
                    if pid <= 1 or pid == my_pid:
                        continue
                    try:
                        if os.getsid(pid) in session_sids:
                            os.kill(pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError, OSError):
                        pass
            except OSError:
                pass

        for proc in procs_by_pid.values():
            if proc.poll() is None:
                try:
                    proc.wait(timeout=0.2)
                except Exception:
                    pass

        for session in sessions:
            stop_read_ev = session.get("stop_read_ev")
            if stop_read_ev is not None:
                stop_read_ev.set()
            for rt in session.get("reader_threads", ()):
                if rt is not threading.current_thread():
                    rt.join(timeout=0.2)
            write_lock = session.get("write_lock")
            if write_lock is not None:
                with write_lock:
                    session["closed"] = True
                    mfd = session.get("master_fd")
                    if mfd is not None:
                        try:
                            os.close(mfd)
                        except OSError:
                            pass
                        session["master_fd"] = None
                    spipe = session.get("stdin_pipe")
                    if spipe is not None:
                        try:
                            spipe.close()
                        except Exception:
                            pass
                        session["stdin_pipe"] = None

    def run(self) -> None:
        on_main_thread = threading.current_thread() is threading.main_thread()
        prev_sigterm: Any = None
        reading_stdin = False
        sigterm_handled = False

        def _handle_sigterm(_signum: int, _frame: Any) -> None:
            nonlocal sigterm_handled
            if sigterm_handled:
                return
            sigterm_handled = True
            self.eof_ev.set()
            with self.pending_cond:
                self.pending_cond.notify_all()
            self._cleanup_exec_sessions(grace_s=0.15)
            if reading_stdin:
                raise _SigtermInterrupt()

        if on_main_thread:
            prev_sigterm = signal.getsignal(signal.SIGTERM)
            signal.signal(signal.SIGTERM, _handle_sigterm)

        try:
            try:
                while not self.eof_ev.is_set():
                    reading_stdin = True
                    try:
                        if self.eof_ev.is_set():
                            break
                        raw_line = sys.stdin.readline()
                    finally:
                        reading_stdin = False
                    if not raw_line:
                        break
                    line = raw_line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except Exception as exc:
                        sys.stderr.write(f"[fake-codex] bad json: {exc}\n")
                        sys.stderr.flush()
                        continue

                    if not isinstance(msg, dict):
                        continue

                    self._trace("in", msg)

                    # Client response to a server-initiated request
                    if "method" not in msg:
                        if msg.get("id") is not None:
                            key = str(msg["id"])
                            with self.pending_cond:
                                entry = self.pending_server_requests.pop(key, None)
                                if entry is not None:
                                    box = entry["box"]
                                    if "error" in msg:
                                        box["error"] = msg["error"]
                                    else:
                                        box["result"] = msg.get("result")
                                    self.pending_cond.notify_all()
                        continue

                    method = msg.get("method")
                    req_id = msg.get("id")
                    params = msg.get("params")
                    if not isinstance(params, dict):
                        params = {}

                    if req_id is None:
                        # Notification (e.g., `initialized`)
                        continue

                    try:
                        result = self._dispatch(str(method), params, req_id=req_id)
                        if result is not _DEFERRED_REPLY:
                            self._reply(req_id, result)
                    except MethodNotFoundError as exc:
                        self._reply_error(req_id, -32601, f"Method not found: {exc}")
                    except RpcInvalidRequestError as exc:
                        self._reply_error(req_id, -32600, str(exc), data=exc.data)
                    except KeyError as exc:
                        self._reply_error(req_id, -32602, f"not found: {exc}")
                    except Exception as exc:
                        self._reply_error(req_id, -32603, str(exc))
            except _SigtermInterrupt:
                pass
        finally:
            if on_main_thread:
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
            self.eof_ev.set()
            with self.pending_cond:
                self.pending_cond.notify_all()
            self._cleanup_exec_sessions(grace_s=0.15)
            with self.state_lock:
                workers = list(self.worker_threads)
            deadline = time.monotonic() + 2.0
            for worker in workers:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                worker.join(timeout=remaining)
            self._cleanup_exec_sessions(grace_s=0.05)
            with self.exec_lock:
                self.exec_sessions.clear()
                self.active_exec_procs.clear()
            if on_main_thread and prev_sigterm is not None:
                signal.signal(signal.SIGTERM, prev_sigterm)

    def _apply_config_edit_unlocked(
        self,
        key_path: str,
        value: Any,
        merge_strategy: str = "upsert",
    ) -> None:
        if not isinstance(merge_strategy, str) or merge_strategy not in ("upsert", "replace"):
            raise _config_validation_error(f"invalid mergeStrategy: {merge_strategy}")
        segs = _parse_key_path(key_path)
        if self.plugins.apply_config_write(key_path, value, merge_strategy=merge_strategy):
            return
        if segs[0] == "desktop":
            if len(segs) == 1:
                if value is None:
                    self.state.pop("desktop_config", None)
                elif isinstance(value, dict):
                    existing = self.state.get("desktop_config")
                    if merge_strategy == "upsert" and isinstance(existing, dict):
                        self.state["desktop_config"] = _deep_merge_dicts(existing, value)
                    else:
                        self.state["desktop_config"] = copy.deepcopy(value)
                else:
                    raise _config_validation_error("desktop must be an object")
            else:
                subpath = segs[1:]
                if value is None:
                    desktop_cfg = self.state.get("desktop_config")
                    if isinstance(desktop_cfg, dict):
                        cur: Any = desktop_cfg
                        for seg in subpath[:-1]:
                            nxt = cur.get(seg)
                            if not isinstance(nxt, dict):
                                cur = None
                                break
                            cur = nxt
                        if isinstance(cur, dict) and subpath[-1] in cur:
                            cur.pop(subpath[-1], None)
                            if not desktop_cfg:
                                self.state.pop("desktop_config", None)
                else:
                    desktop_cfg = self.state.setdefault("desktop_config", {})
                    if not isinstance(desktop_cfg, dict):
                        desktop_cfg = {}
                        self.state["desktop_config"] = desktop_cfg
                    cur = desktop_cfg
                    for seg in subpath[:-1]:
                        if not isinstance(cur.get(seg), dict):
                            cur[seg] = {}
                        cur = cur[seg]
                    leaf = subpath[-1]
                    if (
                        merge_strategy == "upsert"
                        and isinstance(cur.get(leaf), dict)
                        and isinstance(value, dict)
                    ):
                        cur[leaf] = _deep_merge_dicts(cur[leaf], value)
                    else:
                        cur[leaf] = copy.deepcopy(value)
        else:
            overrides = self.state.get("config_overrides")
            if not isinstance(overrides, dict):
                overrides = {}
                self.state["config_overrides"] = overrides
            canon_key = (
                segs[0]
                if len(segs) == 1
                and segs[0] in ("model_context_window", "model_auto_compact_token_limit")
                else key_path
            )
            if value is None:
                if canon_key in ("model_context_window", "model_auto_compact_token_limit"):
                    overrides[canon_key] = None
                else:
                    overrides.pop(key_path, None)
            else:
                overrides[canon_key] = copy.deepcopy(value)

    def _dispatch(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        req_id: Any = None,
    ) -> Any:
        if not isinstance(params, dict):
            params = {}
        if method == "initialize":
            return {
                "userAgent": "fake-codex-app-server/0.142.5-verify",
                "codexHome": str(self.codex_home),
                "platformOs": sys.platform,
                "platformFamily": "windows" if sys.platform.startswith("win") else "unix",
            }

        if method == "thread/start":
            now = int(time.time())
            cwd = str(params.get("cwd") or self.launch_cwd)
            model = str(params.get("model") or DEFAULT_MODEL)
            with self.state_lock:
                self.thread_seq += 1
                thread_id = f"thr-{now}-{self.thread_seq}"
                while thread_id in self.state["threads"]:
                    self.thread_seq += 1
                    thread_id = f"thr-{now}-{self.thread_seq}"
                thread_obj = self._make_thread_obj(
                    thread_id=thread_id,
                    cwd=cwd,
                    preview="",
                    created_at=now,
                    updated_at=now,
                )
                record = {
                    "thread": thread_obj,
                    "model": model,
                    "effort": params.get("effort"),
                    "permissionProfile": ":read-only",
                    "archived": False,
                    "turns": [],
                }
                self.state["threads"][thread_id] = record
                self._write_state_unlocked(self.state)
                started_thread = copy.deepcopy(thread_obj)
                payload = self._thread_session_payload(record)

            self._notify("thread/started", {"thread": started_thread})
            return payload

        if method == "thread/list":
            want_archived = bool(params.get("archived", False))
            filter_cwd = params.get("cwd")
            allowed_cwds: set[str] | None = None
            if isinstance(filter_cwd, list):
                if len(filter_cwd) > 0:
                    allowed_cwds = {str(c) for c in filter_cwd if isinstance(c, str)}
            elif isinstance(filter_cwd, str) and filter_cwd:
                allowed_cwds = {filter_cwd}
            filter_providers = params.get("modelProviders")
            filter_sources = params.get("sourceKinds")
            rows: list[dict[str, Any]] = []
            with self.state_lock:
                for record in self.state["threads"].values():
                    if bool(record.get("archived", False)) != want_archived:
                        continue
                    t = record["thread"]
                    if allowed_cwds is not None and t.get("cwd") not in allowed_cwds:
                        continue
                    if isinstance(filter_providers, list) and len(filter_providers) > 0:
                        if t.get("modelProvider") not in filter_providers:
                            continue
                    if isinstance(filter_sources, list) and len(filter_sources) > 0:
                        if t.get("source") not in filter_sources:
                            continue
                    row = copy.deepcopy(t)
                    row["turns"] = []
                    rows.append(row)
            rows.sort(key=lambda item: item.get("updatedAt", 0), reverse=True)
            return {"data": rows, "nextCursor": None}

        if method == "thread/read":
            thread_id = str(params.get("threadId") or "")
            include_turns = bool(params.get("includeTurns", False))
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                thread_copy = copy.deepcopy(record["thread"])
                thread_copy["turns"] = copy.deepcopy(record["turns"]) if include_turns else []
            return {"thread": thread_copy}

        if method == "thread/resume":
            thread_id = str(params.get("threadId") or "")
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                payload = self._thread_session_payload(record)
            # Mirrors codex-cli 0.142.5 where initialTurnsPage is empty so
            # App.tsx falls back to `thread/read { includeTurns: true }`.
            payload["initialTurnsPage"] = {"data": [], "nextCursor": None}
            return payload

        if method == "thread/name/set":
            thread_id = str(params.get("threadId") or "")
            name = params.get("name")
            if name is not None:
                name = str(name)
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                record["thread"]["name"] = name
                record["thread"]["updatedAt"] = int(time.time())
                self._write_state_unlocked(self.state)
            self._notify("thread/name/updated", {"threadId": thread_id, "threadName": name})
            return {}

        if method == "thread/archive":
            thread_id = str(params.get("threadId") or "")
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                record["archived"] = True
                self._write_state_unlocked(self.state)
            self._notify("thread/archived", {"threadId": thread_id})
            return {}

        if method == "thread/unarchive":
            thread_id = str(params.get("threadId") or "")
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                now = int(time.time())
                record["archived"] = False
                record["thread"]["updatedAt"] = now
                record["thread"]["recencyAt"] = now
                thread_copy = copy.deepcopy(record["thread"])
                thread_copy["turns"] = []
                self._write_state_unlocked(self.state)
            self._notify("thread/unarchived", {"threadId": thread_id})
            return {"thread": thread_copy}

        if method == "thread/fork":
            return self._handle_thread_fork(params)

        if method == "thread/search":
            return self._handle_thread_search(params)

        if method == "thread/goal/get":
            return self._handle_thread_goal_get(params)

        if method == "thread/goal/set":
            return self._handle_thread_goal_set(params)

        if method == "thread/goal/clear":
            return self._handle_thread_goal_clear(params)

        if method == "thread/backgroundTerminals/list":
            return self._handle_background_terminals_list(params)

        if method == "thread/backgroundTerminals/terminate":
            return self._handle_background_terminals_terminate(params)

        if method == "thread/backgroundTerminals/clean":
            return self._handle_background_terminals_clean(params)

        if method == "thread/delete":
            thread_id = str(params.get("threadId") or "")
            with self.state_lock:
                if thread_id not in self.state["threads"]:
                    raise KeyError(thread_id)
                del self.state["threads"][thread_id]
                self._write_state_unlocked(self.state)
            self._notify("thread/deleted", {"threadId": thread_id})
            return {}

        if method == "thread/settings/update":
            thread_id = str(params.get("threadId") or "")
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                if "model" in params and isinstance(params["model"], str):
                    record["model"] = params["model"]
                if "effort" in params:
                    record["effort"] = params["effort"]
                if "permissions" in params and isinstance(params["permissions"], str):
                    record["permissionProfile"] = params["permissions"]
                settings_obj = self._thread_settings_obj(record)
                self._write_state_unlocked(self.state)
            self._notify(
                "thread/settings/updated",
                {"threadId": thread_id, "threadSettings": settings_obj},
            )
            return {}

        if method == "model/list":
            return {
                "data": [
                    {
                        "id": "gpt-5.3-codex",
                        "model": "gpt-5.3-codex",
                        "upgrade": None,
                        "upgradeInfo": None,
                        "availabilityNux": None,
                        "displayName": "GPT-5.3 Codex",
                        "description": "Default coding model",
                        "hidden": False,
                        "supportedReasoningEfforts": [
                            {"reasoningEffort": "low", "description": "Fast responses"},
                            {"reasoningEffort": "medium", "description": "Balanced reasoning"},
                            {"reasoningEffort": "high", "description": "Deep reasoning"},
                        ],
                        "defaultReasoningEffort": "medium",
                        "inputModalities": ["text", "image"],
                        "supportsPersonality": True,
                        "additionalSpeedTiers": [],
                        "serviceTiers": [],
                        "defaultServiceTier": None,
                        "isDefault": True,
                    },
                    {
                        "id": "gpt-5.2",
                        "model": "gpt-5.2",
                        "upgrade": None,
                        "upgradeInfo": None,
                        "availabilityNux": None,
                        "displayName": "GPT-5.2",
                        "description": "Fast general model",
                        "hidden": False,
                        "supportedReasoningEfforts": [
                            {"reasoningEffort": "low", "description": "Fast responses"},
                            {"reasoningEffort": "medium", "description": "Balanced reasoning"},
                        ],
                        "defaultReasoningEffort": "low",
                        "inputModalities": ["text"],
                        "supportsPersonality": False,
                        "additionalSpeedTiers": [],
                        "serviceTiers": [],
                        "defaultServiceTier": None,
                        "isDefault": False,
                    },
                ],
                "nextCursor": None,
            }

        if method == "permissionProfile/list":
            return {
                "data": [
                    {"id": ":read-only", "description": None, "allowed": True},
                    {"id": ":workspace", "description": None, "allowed": True},
                    {"id": ":danger-full-access", "description": None, "allowed": True},
                ]
            }

        if method == "config/read":
            with self.state_lock:
                overrides = copy.deepcopy(self.state.get("config_overrides", {}))
                desktop_raw = self.state.get("desktop_config")
                desktop_val = (
                    copy.deepcopy(desktop_raw)
                    if isinstance(desktop_raw, dict)
                    else None
                )
                mcp_servers = self.plugins.mcp_servers_config()
            config_obj: dict[str, Any] = {
                "model": DEFAULT_MODEL,
                "review_model": None,
                "model_context_window": None,
                "model_auto_compact_token_limit": None,
                "model_auto_compact_token_limit_scope": None,
                "model_provider": None,
                "approval_policy": "on-request",
                "approvals_reviewer": None,
                "sandbox_mode": "workspace-write",
                "sandbox_workspace_write": None,
                "forced_chatgpt_workspace_id": None,
                "forced_login_method": None,
                "web_search": None,
                "tools": None,
                "instructions": None,
                "developer_instructions": None,
                "compact_prompt": None,
                "model_reasoning_effort": None,
                "model_reasoning_summary": None,
                "model_verbosity": None,
                "service_tier": None,
                "analytics": None,
                "apps": None,
                "desktop": desktop_val,
                "computer_use": None,
                "browser_use": None,
                "mcp_servers": mcp_servers,
            }
            if not isinstance(overrides, dict) or "model_context_window" not in overrides:
                env_ctx = _parse_positive_int(os.environ.get("CODEX_FAKE_CONTEXT_WINDOW"))
                if env_ctx is not None:
                    config_obj["model_context_window"] = env_ctx
            if (
                not isinstance(overrides, dict)
                or "model_auto_compact_token_limit" not in overrides
            ):
                env_compact = _parse_positive_int(
                    os.environ.get("CODEX_FAKE_AUTO_COMPACT_TOKEN_LIMIT")
                )
                if env_compact is not None:
                    config_obj["model_auto_compact_token_limit"] = env_compact
            if isinstance(overrides, dict):
                config_obj.update(overrides)
            return {
                "config": config_obj,
                "origins": {},
                "layers": None,
            }

        if method == "configRequirements/read":
            with self.state_lock:
                reqs = copy.deepcopy(self.state.get("config_requirements"))
            return {"requirements": reqs}

        if method == "config/value/write":
            raw_key_path = params.get("keyPath")
            key_path = "" if raw_key_path is None else raw_key_path
            value = params.get("value")
            raw_strategy = params.get("mergeStrategy")
            merge_strategy = "upsert" if raw_strategy is None else raw_strategy
            with self.state_lock:
                snapshot = copy.deepcopy(self.state)
                orig_save = self.plugins.save
                self.plugins.save = lambda: None
                try:
                    self._apply_config_edit_unlocked(key_path, value, merge_strategy)
                    self._write_state_unlocked(self.state)
                except Exception:
                    self.state.clear()
                    self.state.update(snapshot)
                    raise
                finally:
                    self.plugins.save = orig_save
            return {
                "status": "ok",
                "version": "1",
                "filePath": str(self.codex_home / "config.toml"),
                "overriddenMetadata": None,
            }

        if method == "config/batchWrite":
            edits = params.get("edits")
            if not isinstance(edits, list):
                raise _config_validation_error("edits must be an array")
            with self.state_lock:
                snapshot = copy.deepcopy(self.state)
                orig_save = self.plugins.save
                self.plugins.save = lambda: None
                try:
                    for edit in edits:
                        if not isinstance(edit, dict):
                            raise _config_validation_error("each edit must be an object")
                        if "keyPath" not in edit:
                            raise _config_validation_error("edit is missing keyPath")
                        if "value" not in edit:
                            raise _config_validation_error("edit is missing value")
                        raw_key_path = edit.get("keyPath")
                        if not isinstance(raw_key_path, str):
                            raise _config_validation_error("keyPath must be a string")
                        raw_strategy = edit.get("mergeStrategy")
                        merge_strategy = "upsert" if raw_strategy is None else raw_strategy
                        self._apply_config_edit_unlocked(
                            raw_key_path, edit["value"], merge_strategy
                        )
                    self._write_state_unlocked(self.state)
                except Exception:
                    self.state.clear()
                    self.state.update(snapshot)
                    raise
                finally:
                    self.plugins.save = orig_save
            return {
                "status": "ok",
                "version": "1",
                "filePath": str(self.codex_home / "config.toml"),
                "overriddenMetadata": None,
            }

        if method == "fuzzyFileSearch":
            return self._fuzzy_search(params)

        if method == "turn/start":
            thread_id = str(params.get("threadId") or "")
            started_at = int(time.time())
            interrupt_ev = threading.Event()
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if not record:
                    raise KeyError(thread_id)
                cwd = str(record["thread"]["cwd"])
                existing_turn_ids = {
                    t.get("id") for t in record.get("turns", []) if isinstance(t, dict)
                }
                self.turn_seq += 1
                turn_id = f"turn-{started_at}-{self.turn_seq}"
                while turn_id in existing_turn_ids or turn_id in self.active_turns:
                    self.turn_seq += 1
                    turn_id = f"turn-{started_at}-{self.turn_seq}"
                turn_stub = {
                    "id": turn_id,
                    "items": [],
                    "itemsView": "full",
                    "status": "inProgress",
                    "error": None,
                    "startedAt": started_at,
                    "completedAt": None,
                    "durationMs": None,
                }
                self.active_turns[turn_id] = interrupt_ev
                inputs = copy.deepcopy(params.get("input")) if isinstance(params.get("input"), list) else []
                worker = threading.Thread(
                    target=self._run_turn,
                    args=(thread_id, cwd, turn_id, started_at, inputs, interrupt_ev),
                    daemon=True,
                )
                self.worker_threads.add(worker)
            worker.start()
            return {"turn": turn_stub}

        if method == "thread/compact/start":
            thread_id = str(params.get("threadId") or "")
            with self.state_lock:
                if thread_id not in self.state["threads"]:
                    raise KeyError(thread_id)
            worker = threading.Thread(target=self._run_compaction, args=(thread_id,), daemon=True)
            with self.state_lock:
                self.worker_threads.add(worker)
            worker.start()
            return {}

        if method == "turn/interrupt":
            turn_id = str(params.get("turnId") or "")
            with self.state_lock:
                ev = self.active_turns.get(turn_id)
            if ev is not None:
                ev.set()
                with self.pending_cond:
                    self.pending_cond.notify_all()
            return {}

        if method == "command/exec":
            return self._handle_command_exec(params, req_id=req_id)

        if method == "command/exec/write":
            return self._handle_command_exec_write(params)

        if method == "command/exec/resize":
            return self._handle_command_exec_resize(params)

        if method == "command/exec/terminate":
            return self._handle_command_exec_terminate(params)

        if self.plugins.handles(method):
            return self.plugins.handle(method, params)

        raise MethodNotFoundError(f"unsupported method: {method}")

    def _parse_terminal_size(self, raw_size: Any) -> tuple[int, int]:
        if not isinstance(raw_size, dict):
            raise RpcInvalidRequestError("size must be an object")
        rows = raw_size.get("rows")
        cols = raw_size.get("cols")
        if (
            isinstance(rows, bool)
            or not isinstance(rows, int)
            or rows < 1
            or rows > 65535
            or isinstance(cols, bool)
            or not isinstance(cols, int)
            or cols < 1
            or cols > 65535
        ):
            raise RpcInvalidRequestError(
                "command/exec size rows and cols must be greater than 0"
            )
        return (rows, cols)

    def _handle_command_exec(self, params: dict[str, Any], req_id: Any) -> Any:
        command = params.get("command")
        if (
            not isinstance(command, list)
            or len(command) == 0
            or not all(isinstance(arg, str) and "\x00" not in arg for arg in command)
        ):
            raise RpcInvalidRequestError("command must be a non-empty list of strings")

        raw_cwd = params.get("cwd")
        if raw_cwd is not None and (not isinstance(raw_cwd, str) or "\x00" in raw_cwd):
            raise RpcInvalidRequestError("cwd must be a string")
        if isinstance(raw_cwd, str) and raw_cwd:
            effective_cwd = (
                raw_cwd
                if os.path.isabs(raw_cwd)
                else os.path.join(self.launch_cwd, raw_cwd)
            )
        else:
            effective_cwd = self.launch_cwd

        raw_env = params.get("env")
        env_overrides: dict[str, str | None] = {}
        if raw_env is not None:
            if not isinstance(raw_env, dict):
                raise RpcInvalidRequestError("env must be an object")
            for k, v in raw_env.items():
                if not isinstance(k, str) or not k or "\x00" in k or "=" in k:
                    raise RpcInvalidRequestError("env keys must be non-empty strings")
                if v is not None and (not isinstance(v, str) or "\x00" in v):
                    raise RpcInvalidRequestError(f"env[{k!r}] must be a string or null")
                env_overrides[k] = v

        disable_timeout = params.get("disableTimeout")
        if disable_timeout is None:
            disable_timeout = False
        elif not isinstance(disable_timeout, bool):
            raise RpcInvalidRequestError("disableTimeout must be a boolean")

        timeout_ms = params.get("timeoutMs")
        if timeout_ms is not None:
            if (
                isinstance(timeout_ms, bool)
                or not isinstance(timeout_ms, (int, float))
                or not math.isfinite(timeout_ms)
                or timeout_ms < 0
            ):
                raise RpcInvalidRequestError("timeoutMs must be a non-negative number")

        if disable_timeout and timeout_ms is not None:
            raise RpcInvalidRequestError(
                "disableTimeout cannot be combined with timeoutMs"
            )

        disable_output_cap = params.get("disableOutputCap")
        if disable_output_cap is None:
            disable_output_cap = False
        elif not isinstance(disable_output_cap, bool):
            raise RpcInvalidRequestError("disableOutputCap must be a boolean")

        output_bytes_cap = params.get("outputBytesCap")
        if output_bytes_cap is not None:
            if (
                isinstance(output_bytes_cap, bool)
                or not isinstance(output_bytes_cap, int)
                or output_bytes_cap < 0
            ):
                raise RpcInvalidRequestError(
                    "outputBytesCap must be a non-negative integer"
                )

        if disable_output_cap and output_bytes_cap is not None:
            raise RpcInvalidRequestError(
                "disableOutputCap cannot be combined with outputBytesCap"
            )

        sandbox_policy = params.get("sandboxPolicy")
        if sandbox_policy is not None and not isinstance(sandbox_policy, dict):
            raise RpcInvalidRequestError("sandboxPolicy must be an object")

        tty = params.get("tty")
        if tty is None:
            tty = False
        elif not isinstance(tty, bool):
            raise RpcInvalidRequestError("tty must be a boolean")

        stream_stdin = params.get("streamStdin")
        if stream_stdin is None:
            stream_stdin = False
        elif not isinstance(stream_stdin, bool):
            raise RpcInvalidRequestError("streamStdin must be a boolean")

        stream_stdout_stderr = params.get("streamStdoutStderr")
        if stream_stdout_stderr is None:
            stream_stdout_stderr = False
        elif not isinstance(stream_stdout_stderr, bool):
            raise RpcInvalidRequestError("streamStdoutStderr must be a boolean")

        raw_process_id = params.get("processId")
        process_id: str | None = None
        if raw_process_id is not None:
            if not isinstance(raw_process_id, str) or not raw_process_id.strip():
                raise RpcInvalidRequestError("processId must be a non-empty string")
            process_id = raw_process_id

        if (tty or stream_stdin or stream_stdout_stderr) and process_id is None:
            raise RpcInvalidRequestError(
                "command/exec tty or streaming requires a client-supplied processId"
            )

        raw_size = params.get("size")
        term_size: tuple[int, int] | None = None
        if raw_size is not None:
            if not tty:
                raise RpcInvalidRequestError("command/exec size requires tty: true")
            term_size = self._parse_terminal_size(raw_size)
        elif tty:
            term_size = (24, 80)

        if disable_timeout:
            timeout_s: float | None = None
        elif timeout_ms is not None:
            timeout_s = float(timeout_ms) / 1000.0
        else:
            timeout_s = DEFAULT_COMMAND_EXEC_TIMEOUT_S

        cap_bytes: int | None = None if disable_output_cap else output_bytes_cap

        effective_stream_stdin = tty or stream_stdin
        effective_stream_output = tty or stream_stdout_stderr
        is_streaming_mode = tty or effective_stream_stdin or effective_stream_output

        session: dict[str, Any] | None = None
        if process_id is not None:
            session = {
                "process_id": process_id,
                "command": " ".join(command),
                "cwd": effective_cwd,
                "tty": tty,
                "stream_stdin": effective_stream_stdin,
                "stream_output": effective_stream_output,
                "proc": None,
                "master_fd": None,
                "stdin_pipe": None,
                "write_lock": threading.RLock(),
                "stop_read_ev": threading.Event(),
                "reader_threads": [],
                "closed": False,
                "stdin_closed": not effective_stream_stdin,
                "terminated": False,
            }
            with self.exec_lock:
                if process_id in self.exec_sessions:
                    raise RpcInvalidRequestError(
                        f'duplicate active command/exec process id: "{process_id}"'
                    )
                self.exec_sessions[process_id] = session

        if is_streaming_mode:
            assert process_id is not None and session is not None
            return self._start_streaming_command_exec(
                req_id=req_id,
                process_id=process_id,
                session=session,
                command=list(command),
                cwd=effective_cwd,
                env_overrides=env_overrides,
                timeout_s=timeout_s,
                cap_bytes=cap_bytes,
                tty=tty,
                stream_stdin=effective_stream_stdin,
                stream_output=effective_stream_output,
                term_size=term_size,
            )

        worker = threading.Thread(
            target=self._run_command_exec,
            args=(
                req_id,
                list(command),
                effective_cwd,
                env_overrides,
                timeout_s,
                cap_bytes,
                process_id,
            ),
            daemon=True,
        )
        with self.state_lock:
            self.worker_threads.add(worker)
        try:
            worker.start()
        except Exception:
            if process_id is not None:
                with self.exec_lock:
                    self.exec_sessions.pop(process_id, None)
            with self.state_lock:
                self.worker_threads.discard(worker)
            raise
        return _DEFERRED_REPLY

    def _start_streaming_command_exec(
        self,
        *,
        req_id: Any,
        process_id: str,
        session: dict[str, Any],
        command: list[str],
        cwd: str,
        env_overrides: dict[str, str | None],
        timeout_s: float | None,
        cap_bytes: int | None,
        tty: bool,
        stream_stdin: bool,
        stream_output: bool,
        term_size: tuple[int, int] | None,
    ) -> Any:
        proc_env = os.environ.copy()
        proc_env["PYTHONDONTWRITEBYTECODE"] = "1"
        for key, val in env_overrides.items():
            if val is None:
                proc_env.pop(key, None)
            else:
                proc_env[key] = val
        if tty and "TERM" not in proc_env and "TERM" not in env_overrides:
            proc_env["TERM"] = "xterm-256color"

        proc: subprocess.Popen[bytes] | None = None
        master_fd: int | None = None
        slave_fd: int | None = None
        stdout_buf = bytearray()
        stderr_buf = bytearray()

        try:
            with self.exec_lock:
                if self.eof_ev.is_set():
                    self.exec_sessions.pop(process_id, None)
                    return {
                        "exitCode": 143,
                        "stdout": "",
                        "stderr": ""
                        if stream_output
                        else _truncate_utf8_bytes("Server shutting down", cap_bytes),
                    }

                if tty:
                    master_fd, slave_fd = pty.openpty()
                    rows, cols = term_size or (24, 80)
                    fcntl.ioctl(
                        slave_fd,
                        termios.TIOCSWINSZ,
                        struct.pack("HHHH", rows, cols, 0, 0),
                    )

                    def _pty_preexec() -> None:
                        os.setsid()
                        fcntl.ioctl(0, termios.TIOCSCTTY, 0)

                    proc = subprocess.Popen(
                        command,
                        cwd=cwd,
                        env=proc_env,
                        stdin=slave_fd,
                        stdout=slave_fd,
                        stderr=slave_fd,
                        close_fds=True,
                        preexec_fn=_pty_preexec,
                    )
                    session["master_fd"] = master_fd
                else:
                    proc = subprocess.Popen(
                        command,
                        cwd=cwd,
                        env=proc_env,
                        stdin=subprocess.PIPE if stream_stdin else subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        close_fds=True,
                        start_new_session=True,
                    )
                    session["stdin_pipe"] = proc.stdin

                session["proc"] = proc
                self.active_exec_procs.add(proc)
        except (FileNotFoundError, OSError) as exc:
            with self.exec_lock:
                self.exec_sessions.pop(process_id, None)
            if master_fd is not None:
                try:
                    os.close(master_fd)
                except OSError:
                    pass
            msg = str(exc)
            if stream_output:
                self._notify(
                    "command/exec/outputDelta",
                    {
                        "processId": process_id,
                        "stream": "stdout" if tty else "stderr",
                        "deltaBase64": base64.b64encode((msg + "\n").encode("utf-8")).decode("ascii"),
                        "capReached": False,
                    },
                )
                return {"exitCode": 127, "stdout": "", "stderr": ""}
            return {
                "exitCode": 127,
                "stdout": "",
                "stderr": _truncate_utf8_bytes(msg, cap_bytes),
            }
        except Exception:
            with self.exec_lock:
                self.exec_sessions.pop(process_id, None)
            if master_fd is not None:
                try:
                    os.close(master_fd)
                except OSError:
                    pass
            raise
        finally:
            if slave_fd is not None:
                try:
                    os.close(slave_fd)
                except OSError:
                    pass

        stop_read_ev: threading.Event = session["stop_read_ev"]

        def _read_fd(fd: int, stream_name: str, buf: bytearray | None) -> None:
            observed = 0
            cap_hit = False
            poller = select.poll()
            poller.register(fd, select.POLLIN)
            while not stop_read_ev.is_set():
                try:
                    events = poller.poll(100)
                except OSError as exc:
                    if exc.errno == errno.EINTR:
                        continue
                    break
                if not events:
                    continue
                try:
                    chunk = os.read(fd, 4096)
                except OSError as exc:
                    if exc.errno in (errno.EIO, errno.EBADF):
                        break
                    if exc.errno == errno.EINTR:
                        continue
                    break
                if not chunk:
                    break
                if stream_output:
                    if cap_bytes is not None:
                        if cap_hit:
                            continue
                        remaining = max(0, cap_bytes - observed)
                        chunk_to_emit = chunk[:remaining]
                        observed += len(chunk_to_emit)
                        cap_reached = observed >= cap_bytes
                        if cap_reached:
                            cap_hit = True
                    else:
                        chunk_to_emit = chunk
                        cap_reached = False
                    if chunk_to_emit or cap_reached:
                        self._notify(
                            "command/exec/outputDelta",
                            {
                                "processId": process_id,
                                "stream": stream_name,
                                "deltaBase64": base64.b64encode(chunk_to_emit).decode("ascii"),
                                "capReached": cap_reached,
                            },
                        )
                elif buf is not None:
                    if cap_bytes is None:
                        buf.extend(chunk)
                    elif len(buf) < cap_bytes:
                        buf.extend(chunk[: cap_bytes - len(buf)])

        reader_threads: list[threading.Thread] = []
        if tty:
            assert master_fd is not None
            rt = threading.Thread(
                target=_read_fd,
                args=(master_fd, "stdout", None),
                daemon=True,
            )
            reader_threads.append(rt)
        else:
            if proc.stdout is not None:
                reader_threads.append(
                    threading.Thread(
                        target=_read_fd,
                        args=(proc.stdout.fileno(), "stdout", stdout_buf),
                        daemon=True,
                    )
                )
            if proc.stderr is not None:
                reader_threads.append(
                    threading.Thread(
                        target=_read_fd,
                        args=(proc.stderr.fileno(), "stderr", stderr_buf),
                        daemon=True,
                    )
                )

        session["reader_threads"] = reader_threads
        for rt in reader_threads:
            rt.start()

        def _wait_and_reply() -> None:
            assert proc is not None
            timed_out = False
            rc: int | None = None
            try:
                exec_deadline = None if timeout_s is None else (time.monotonic() + timeout_s)
                while True:
                    if self.eof_ev.is_set():
                        _terminate_process_group(proc)
                        try:
                            rc = proc.wait(timeout=0.15)
                        except subprocess.TimeoutExpired:
                            _kill_process_group(proc)
                            try:
                                rc = proc.wait(timeout=0.5)
                            except subprocess.TimeoutExpired:
                                rc = -signal.SIGKILL
                        stop_read_ev.set()
                        break
                    if exec_deadline is not None:
                        remaining = exec_deadline - time.monotonic()
                        if remaining <= 0:
                            timed_out = True
                            _kill_process_group(proc)
                            try:
                                rc = proc.wait(timeout=1.0)
                            except subprocess.TimeoutExpired:
                                rc = 124
                            break
                        step = min(0.15, max(0.005, remaining))
                    else:
                        step = 0.15
                    try:
                        rc = proc.wait(timeout=step)
                        break
                    except subprocess.TimeoutExpired:
                        continue

                drain_deadline = time.monotonic() + (0.2 if self.eof_ev.is_set() else 2.0)
                for rt in reader_threads:
                    rem = drain_deadline - time.monotonic()
                    if rem > 0:
                        rt.join(timeout=rem)
                if any(rt.is_alive() for rt in reader_threads):
                    stop_read_ev.set()
                    for rt in reader_threads:
                        rt.join(timeout=0.5)

                with session["write_lock"]:
                    session["closed"] = True
                    mfd = session.get("master_fd")
                    if mfd is not None:
                        try:
                            os.close(mfd)
                        except OSError:
                            pass
                        session["master_fd"] = None
                    spipe = session.get("stdin_pipe")
                    if spipe is not None:
                        try:
                            spipe.close()
                        except Exception:
                            pass
                        session["stdin_pipe"] = None
                for pipe in (proc.stdout, proc.stderr):
                    if pipe is not None:
                        try:
                            pipe.close()
                        except Exception:
                            pass

                with self.exec_lock:
                    self.active_exec_procs.discard(proc)
                    self.exec_sessions.pop(process_id, None)

                if timed_out:
                    exit_code = 124
                elif rc is None:
                    exit_code = 1
                elif rc < 0:
                    exit_code = 128 + (-rc)
                else:
                    exit_code = rc

                result = {
                    "exitCode": exit_code,
                    "stdout": ""
                    if stream_output
                    else _truncate_utf8_bytes(
                        stdout_buf.decode("utf-8", errors="replace"), cap_bytes
                    ),
                    "stderr": ""
                    if stream_output
                    else _truncate_utf8_bytes(
                        stderr_buf.decode("utf-8", errors="replace"), cap_bytes
                    ),
                }
                self._reply(req_id, result)
            except Exception as exc:
                self._reply_error(req_id, -32603, str(exc))
            finally:
                stop_read_ev.set()
                with session["write_lock"]:
                    session["closed"] = True
                    mfd = session.get("master_fd")
                    if mfd is not None:
                        try:
                            os.close(mfd)
                        except OSError:
                            pass
                        session["master_fd"] = None
                    spipe = session.get("stdin_pipe")
                    if spipe is not None:
                        try:
                            spipe.close()
                        except Exception:
                            pass
                        session["stdin_pipe"] = None
                with self.exec_lock:
                    self.active_exec_procs.discard(proc)
                    self.exec_sessions.pop(process_id, None)
                with self.state_lock:
                    self.worker_threads.discard(threading.current_thread())

        worker = threading.Thread(target=_wait_and_reply, daemon=True)
        with self.state_lock:
            self.worker_threads.add(worker)
        try:
            worker.start()
        except Exception:
            with self.state_lock:
                self.worker_threads.discard(worker)
            stop_read_ev.set()
            _kill_process_group(proc)
            with self.exec_lock:
                self.active_exec_procs.discard(proc)
                self.exec_sessions.pop(process_id, None)
            raise
        return _DEFERRED_REPLY

    def _handle_command_exec_write(self, params: dict[str, Any]) -> dict[str, Any]:
        process_id = params.get("processId")
        if not isinstance(process_id, str) or not process_id.strip():
            raise RpcInvalidRequestError("processId must be a non-empty string")

        delta_b64 = params.get("deltaBase64")
        close_stdin = params.get("closeStdin")
        if close_stdin is None:
            close_stdin = False
        elif not isinstance(close_stdin, bool):
            raise RpcInvalidRequestError("closeStdin must be a boolean")

        if delta_b64 is None and not close_stdin:
            raise RpcInvalidRequestError(
                "command/exec/write requires deltaBase64 or closeStdin"
            )

        raw_bytes = b""
        if delta_b64 is not None:
            if not isinstance(delta_b64, str):
                raise RpcInvalidRequestError("deltaBase64 must be a string")
            try:
                raw_bytes = base64.b64decode(delta_b64, validate=True)
            except (ValueError, binascii.Error) as exc:
                raise RpcInvalidRequestError(f"invalid deltaBase64: {exc}") from exc

        with self.exec_lock:
            session = self.exec_sessions.get(process_id)
        if session is None:
            raise RpcInvalidRequestError(
                f'no active command/exec for process id "{process_id}"'
            )
        if not session.get("stream_stdin"):
            raise RpcInvalidRequestError(
                "stdin streaming is not enabled for this command/exec"
            )

        with session["write_lock"]:
            if session.get("closed"):
                raise RpcInvalidRequestError(
                    f'command/exec "{process_id}" is no longer running'
                )
            if session.get("stdin_closed"):
                raise RpcInvalidRequestError("stdin is already closed")
            proc = session.get("proc")
            if proc is not None and proc.poll() is not None:
                raise RpcInvalidRequestError(
                    f'command/exec "{process_id}" is no longer running'
                )
            if session.get("tty"):
                master_fd = session.get("master_fd")
                if master_fd is None:
                    raise RpcInvalidRequestError(
                        f'command/exec "{process_id}" is no longer running'
                    )
                if raw_bytes:
                    view = memoryview(raw_bytes)
                    written = 0
                    while written < len(view):
                        try:
                            n = os.write(master_fd, view[written:])
                        except OSError as exc:
                            if exc.errno == errno.EINTR:
                                continue
                            raise RpcInvalidRequestError(
                                f'command/exec "{process_id}" is no longer running'
                            ) from exc
                        if n <= 0:
                            break
                        written += n
                if close_stdin:
                    session["stdin_closed"] = True
            else:
                stdin_pipe = session.get("stdin_pipe")
                if stdin_pipe is None:
                    raise RpcInvalidRequestError("stdin is already closed")
                if raw_bytes:
                    try:
                        stdin_pipe.write(raw_bytes)
                        stdin_pipe.flush()
                    except (BrokenPipeError, ValueError, OSError) as exc:
                        raise RpcInvalidRequestError(
                            f'command/exec "{process_id}" is no longer running'
                        ) from exc
                if close_stdin:
                    try:
                        stdin_pipe.close()
                    except OSError:
                        pass
                    session["stdin_pipe"] = None
                    session["stdin_closed"] = True
        return {}

    def _handle_command_exec_resize(self, params: dict[str, Any]) -> dict[str, Any]:
        process_id = params.get("processId")
        if not isinstance(process_id, str) or not process_id.strip():
            raise RpcInvalidRequestError("processId must be a non-empty string")
        rows, cols = self._parse_terminal_size(params.get("size"))

        with self.exec_lock:
            session = self.exec_sessions.get(process_id)
        if session is None:
            raise RpcInvalidRequestError(
                f'no active command/exec for process id "{process_id}"'
            )
        if not session.get("tty"):
            raise RpcInvalidRequestError("process is not attached to a PTY")

        with session["write_lock"]:
            master_fd = session.get("master_fd")
            proc = session.get("proc")
            if session.get("closed") or master_fd is None:
                raise RpcInvalidRequestError(
                    f'command/exec "{process_id}" is no longer running'
                )
            if proc is not None and proc.poll() is not None:
                raise RpcInvalidRequestError(
                    f'command/exec "{process_id}" is no longer running'
                )
            try:
                fcntl.ioctl(
                    master_fd,
                    termios.TIOCSWINSZ,
                    struct.pack("HHHH", rows, cols, 0, 0),
                )
            except OSError as exc:
                raise RpcInvalidRequestError(f"failed to resize PTY: {exc}") from exc
            if proc is not None and proc.poll() is None:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGWINCH)
                except (ProcessLookupError, PermissionError, OSError):
                    pass
        return {}

    def _handle_command_exec_terminate(self, params: dict[str, Any]) -> dict[str, Any]:
        process_id = params.get("processId")
        if not isinstance(process_id, str) or not process_id.strip():
            raise RpcInvalidRequestError("processId must be a non-empty string")

        with self.exec_lock:
            session = self.exec_sessions.get(process_id)
            if session is None:
                raise RpcInvalidRequestError(
                    f'no active command/exec for process id "{process_id}"'
                )
            session["terminated"] = True
            proc = session.get("proc")

        if proc is not None:
            _terminate_process_group(proc)
            deadline = time.monotonic() + 0.05
            while proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.005)
            if proc.poll() is None:
                _kill_process_group(proc)
        return {}

    def _run_command_exec(
        self,
        req_id: Any,
        command: list[str],
        cwd: str,
        env_overrides: dict[str, str | None],
        timeout_s: float | None,
        cap_bytes: int | None,
        process_id: str | None = None,
    ) -> None:
        proc: subprocess.Popen[str] | None = None
        try:
            proc_env = os.environ.copy()
            proc_env["PYTHONDONTWRITEBYTECODE"] = "1"
            for key, val in env_overrides.items():
                if val is None:
                    proc_env.pop(key, None)
                else:
                    proc_env[key] = val

            try:
                shutting_down = False
                with self.exec_lock:
                    if self.eof_ev.is_set():
                        shutting_down = True
                    else:
                        proc = subprocess.Popen(
                            command,
                            cwd=cwd,
                            env=proc_env,
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            text=True,
                            encoding="utf-8",
                            errors="replace",
                            start_new_session=True,
                        )
                        self.active_exec_procs.add(proc)
                        if process_id is not None and process_id in self.exec_sessions:
                            self.exec_sessions[process_id]["proc"] = proc
                if shutting_down:
                    result = {
                        "exitCode": 143,
                        "stdout": "",
                        "stderr": _truncate_utf8_bytes(
                            "Server shutting down", cap_bytes
                        ),
                    }
                else:
                    assert proc is not None
                    if self.eof_ev.is_set():
                        _terminate_process_group(proc)
                    stdout_text, stderr_text = proc.communicate(timeout=timeout_s)
                    returncode = proc.returncode if proc.returncode is not None else 1
                    result = {
                        "exitCode": returncode,
                        "stdout": _truncate_utf8_bytes(stdout_text or "", cap_bytes),
                        "stderr": _truncate_utf8_bytes(stderr_text or "", cap_bytes),
                    }
            except subprocess.TimeoutExpired as exc:
                partial_stdout = _decode_output(exc.stdout)
                partial_stderr = _decode_output(exc.stderr)
                if proc is not None:
                    _kill_process_group(proc)
                    try:
                        rem_out, rem_err = proc.communicate(timeout=1.0)
                        if rem_out:
                            partial_stdout = rem_out
                        if rem_err:
                            partial_stderr = rem_err
                    except Exception:
                        try:
                            proc.kill()
                            proc.wait(timeout=0.5)
                        except Exception:
                            pass
                result = {
                    "exitCode": 124,
                    "stdout": _truncate_utf8_bytes(partial_stdout, cap_bytes),
                    "stderr": _truncate_utf8_bytes(
                        partial_stderr or "Command timed out", cap_bytes
                    ),
                }
            except (FileNotFoundError, OSError) as exc:
                result = {
                    "exitCode": 127,
                    "stdout": "",
                    "stderr": _truncate_utf8_bytes(str(exc), cap_bytes),
                }

            with self.exec_lock:
                if proc is not None:
                    self.active_exec_procs.discard(proc)
                if process_id is not None:
                    self.exec_sessions.pop(process_id, None)
            self._reply(req_id, result)
        except Exception as exc:
            self._reply_error(req_id, -32603, str(exc))
        finally:
            with self.exec_lock:
                if proc is not None:
                    self.active_exec_procs.discard(proc)
                if process_id is not None:
                    self.exec_sessions.pop(process_id, None)
            if proc is not None:
                for pipe in (proc.stdout, proc.stderr):
                    if pipe is not None:
                        try:
                            pipe.close()
                        except Exception:
                            pass
            with self.state_lock:
                self.worker_threads.discard(threading.current_thread())

    def _thread_settings_obj(self, record: dict[str, Any]) -> dict[str, Any]:
        cwd = record["thread"]["cwd"]
        perm_id = record.get("permissionProfile") or ":workspace"
        return {
            "cwd": cwd,
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": {
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": False,
                "excludeTmpdirEnvVar": False,
                "excludeSlashTmp": False,
            },
            "activePermissionProfile": {"id": perm_id, "extends": None} if perm_id else None,
            "model": record.get("model") or DEFAULT_MODEL,
            "modelProvider": "openai",
            "serviceTier": None,
            "effort": record.get("effort"),
            "summary": None,
            "collaborationMode": "default",
            "multiAgentMode": "explicitRequestOnly",
            "personality": None,
        }

    def _thread_session_payload(self, record: dict[str, Any]) -> dict[str, Any]:
        perm_id = record.get("permissionProfile") or ":read-only"
        thread_copy = copy.deepcopy(record["thread"])
        thread_copy["turns"] = []
        return {
            "thread": thread_copy,
            "model": record.get("model") or DEFAULT_MODEL,
            "modelProvider": "openai",
            "serviceTier": None,
            "cwd": record["thread"]["cwd"],
            "runtimeWorkspaceRoots": [record["thread"]["cwd"]],
            "instructionSources": [],
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandbox": {
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": False,
                "excludeTmpdirEnvVar": False,
                "excludeSlashTmp": False,
            },
            "activePermissionProfile": {"id": perm_id, "extends": None} if perm_id else None,
            "reasoningEffort": record.get("effort"),
            "multiAgentMode": "explicitRequestOnly",
        }

    def _fuzzy_search(self, params: dict[str, Any]) -> dict[str, Any]:
        query = str(params.get("query") or "").strip().lower()
        roots = params.get("roots")
        if not query or not isinstance(roots, list):
            return {"files": []}
        results: list[dict[str, Any]] = []
        for root_entry in roots:
            if not isinstance(root_entry, str) or not root_entry:
                continue
            root_path = Path(root_entry)
            if not root_path.exists():
                continue
            for dirpath, dirnames, filenames in os.walk(root_path):
                dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", "target")]
                for fname in filenames:
                    full = Path(dirpath) / fname
                    rel = full.relative_to(root_path).as_posix()
                    low = rel.lower()
                    if query in low or _subsequence_match(query, low):
                        score = 100 if query in low else 50
                        results.append(
                            {
                                "root": str(root_path),
                                "path": rel,
                                "match_type": "file",
                                "file_name": fname,
                                "score": score,
                                "indices": [],
                            }
                        )
        results.sort(key=lambda r: (-r["score"], r["path"]))
        return {"files": results[:40]}

    def _require_thread_id(self, params: dict[str, Any]) -> str:
        raw_tid = params.get("threadId")
        if not isinstance(raw_tid, str) or not raw_tid.strip():
            raise RpcInvalidRequestError("threadId must be a non-empty string")
        return raw_tid.strip()

    def _handle_thread_fork(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = str(params.get("threadId") or "")
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            now = int(time.time())
            self.thread_seq += 1
            new_id = f"t-fork-{now}-{self.thread_seq}"
            while new_id in self.state["threads"]:
                self.thread_seq += 1
                new_id = f"t-fork-{now}-{self.thread_seq}"

            src_thread = record["thread"]
            raw_name = src_thread.get("name")
            raw_preview = src_thread.get("preview")
            base_name = (
                raw_name.strip()
                if isinstance(raw_name, str) and raw_name.strip()
                else raw_preview.strip()
                if isinstance(raw_preview, str) and raw_preview.strip()
                else thread_id
            )

            raw_cwd = params.get("cwd")
            fork_cwd = (
                raw_cwd.strip()
                if isinstance(raw_cwd, str) and raw_cwd.strip()
                else str(src_thread.get("cwd") or self.launch_cwd)
            )
            raw_model = params.get("model")
            fork_model = (
                raw_model.strip()
                if isinstance(raw_model, str) and raw_model.strip()
                else str(record.get("model") or DEFAULT_MODEL)
            )
            raw_perms = params.get("permissions")
            fork_perms = (
                raw_perms
                if isinstance(raw_perms, str) and raw_perms
                else record.get("permissionProfile") or ":read-only"
            )

            new_thread = copy.deepcopy(src_thread)
            new_thread["id"] = new_id
            new_thread["sessionId"] = f"sess-{new_id}"
            new_thread["forkedFromId"] = thread_id
            new_thread["cwd"] = fork_cwd
            new_thread["createdAt"] = now
            new_thread["updatedAt"] = now
            new_thread["recencyAt"] = now
            new_thread["status"] = {"type": "idle"}
            new_thread["path"] = str(self.codex_home / f"{new_id}.jsonl")
            new_thread["name"] = f"{base_name} (Fork)"
            new_thread["turns"] = []
            if isinstance(params.get("ephemeral"), bool):
                new_thread["ephemeral"] = params["ephemeral"]

            new_record: dict[str, Any] = {
                "thread": new_thread,
                "model": fork_model,
                "effort": record.get("effort"),
                "permissionProfile": fork_perms,
                "archived": False,
                "turns": copy.deepcopy(record.get("turns", [])),
            }
            self.state["threads"][new_id] = new_record
            self._write_state_unlocked(self.state)
            started_thread = copy.deepcopy(new_thread)
            started_thread["turns"] = []
            payload = self._thread_session_payload(new_record)
            if not params.get("excludeTurns"):
                payload["thread"]["turns"] = copy.deepcopy(new_record["turns"])

        self._notify("thread/started", {"thread": started_thread})
        return payload

    def _handle_thread_search(self, params: dict[str, Any]) -> dict[str, Any]:
        raw_term = params.get("searchTerm")
        search_term = raw_term.strip() if isinstance(raw_term, str) else ""
        if not search_term:
            return {"data": [], "nextCursor": None, "backwardsCursor": None}
        needle = search_term.lower()

        want_archived = bool(params.get("archived", False))
        filter_sources = params.get("sourceKinds")

        matches: list[dict[str, Any]] = []
        with self.state_lock:
            for record in self.state["threads"].values():
                if bool(record.get("archived", False)) != want_archived:
                    continue
                t = record["thread"]
                if isinstance(filter_sources, list) and len(filter_sources) > 0:
                    if t.get("source") not in filter_sources:
                        continue

                name_val = t.get("name")
                name_str = name_val if isinstance(name_val, str) else ""
                preview_val = t.get("preview")
                preview_str = preview_val if isinstance(preview_val, str) else ""
                cwd_val = t.get("cwd")
                cwd_str = cwd_val if isinstance(cwd_val, str) else ""

                turn_texts: list[str] = []
                for turn in record.get("turns", []):
                    if not isinstance(turn, dict):
                        continue
                    for item in turn.get("items", []):
                        if not isinstance(item, dict):
                            continue
                        itype = item.get("type")
                        if itype == "userMessage":
                            content = item.get("content")
                            if isinstance(content, list):
                                for part in content:
                                    if (
                                        isinstance(part, dict)
                                        and part.get("type") == "text"
                                        and isinstance(part.get("text"), str)
                                    ):
                                        turn_texts.append(part["text"])
                        elif itype == "agentMessage":
                            text_val = item.get("text")
                            if isinstance(text_val, str):
                                turn_texts.append(text_val)

                matched_snippet: str | None = None
                for candidate in (name_str, preview_str, *turn_texts, cwd_str):
                    if candidate and needle in candidate.lower():
                        matched_snippet = _build_search_snippet(candidate, needle)
                        break
                if matched_snippet is None:
                    continue
                if not matched_snippet:
                    matched_snippet = preview_str or name_str or ""

                thread_copy = copy.deepcopy(t)
                thread_copy["turns"] = []
                matches.append({"thread": thread_copy, "snippet": matched_snippet})

        sort_key_param = params.get("sortKey")
        sort_field = (
            "updatedAt"
            if sort_key_param == "updated_at"
            else "recencyAt"
            if sort_key_param == "recency_at"
            else "createdAt"
        )
        reverse = params.get("sortDirection") != "asc"
        matches.sort(
            key=lambda item: item["thread"].get(sort_field)
            or item["thread"].get("updatedAt", 0),
            reverse=reverse,
        )
        limit = _parse_positive_int(params.get("limit"))
        if limit is not None:
            matches = matches[:limit]
        return {"data": matches, "nextCursor": None, "backwardsCursor": None}

    def _handle_thread_goal_get(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = self._require_thread_id(params)
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            goal = copy.deepcopy(record.get("goal"))
        return {"goal": goal}

    def _handle_thread_goal_set(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = self._require_thread_id(params)
        valid_statuses = {
            "active",
            "paused",
            "blocked",
            "usageLimited",
            "budgetLimited",
            "complete",
        }
        raw_status = params.get("status")
        if raw_status is not None and (
            not isinstance(raw_status, str) or raw_status not in valid_statuses
        ):
            raise RpcInvalidRequestError(f"invalid goal status: {raw_status!r}")
        raw_objective = params.get("objective")
        if raw_objective is not None and not isinstance(raw_objective, str):
            raise RpcInvalidRequestError("objective must be a string")
        raw_budget = params.get("tokenBudget")
        if raw_budget is not None and (
            isinstance(raw_budget, bool)
            or not isinstance(raw_budget, int)
            or raw_budget <= 0
        ):
            raise RpcInvalidRequestError("tokenBudget must be a positive integer or null")

        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            existing = record.get("goal")
            existing_dict = existing if isinstance(existing, dict) else None
            if raw_objective is not None:
                objective = raw_objective.strip()
                if not objective:
                    raise RpcInvalidRequestError("objective must not be empty")
            elif existing_dict is not None and isinstance(existing_dict.get("objective"), str):
                objective = existing_dict["objective"]
            else:
                raise RpcInvalidRequestError("objective must not be empty")

            status = (
                raw_status
                if raw_status is not None
                else (
                    existing_dict.get("status")
                    if existing_dict and isinstance(existing_dict.get("status"), str)
                    else "active"
                )
            )
            if raw_budget is not None:
                token_budget: int | None = raw_budget
            else:
                token_budget = existing_dict.get("tokenBudget") if existing_dict else None

            now = int(time.time())
            created_at = (
                int(existing_dict["createdAt"])
                if existing_dict and isinstance(existing_dict.get("createdAt"), int)
                else now
            )
            tokens_used = (
                int(existing_dict["tokensUsed"])
                if existing_dict and isinstance(existing_dict.get("tokensUsed"), int)
                else 0
            )
            time_used = (
                int(existing_dict["timeUsedSeconds"])
                if existing_dict and isinstance(existing_dict.get("timeUsedSeconds"), int)
                else 0
            )
            goal = {
                "threadId": thread_id,
                "objective": objective,
                "status": status,
                "tokenBudget": token_budget,
                "tokensUsed": tokens_used,
                "timeUsedSeconds": time_used,
                "createdAt": created_at,
                "updatedAt": now,
            }
            record["goal"] = goal
            self._write_state_unlocked(self.state)
            goal_copy = copy.deepcopy(goal)

        self._notify(
            "thread/goal/updated",
            {"threadId": thread_id, "turnId": None, "goal": copy.deepcopy(goal_copy)},
        )
        return {"goal": goal_copy}

    def _handle_thread_goal_clear(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = self._require_thread_id(params)
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            cleared = record.get("goal") is not None
            record["goal"] = None
            self._write_state_unlocked(self.state)
        if cleared:
            self._notify("thread/goal/cleared", {"threadId": thread_id})
        return {"cleared": cleared}

    def _handle_background_terminals_list(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = self._require_thread_id(params)
        rows: list[dict[str, Any]] = []
        seen_pids: set[str] = set()
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            thread_cwd = str(record["thread"].get("cwd") or "")
            bg_list = record.get("background_terminals")
            if isinstance(bg_list, list):
                for entry in bg_list:
                    if not isinstance(entry, dict) or entry.get("terminated"):
                        continue
                    pid_str = str(entry.get("processId") or "")
                    if not pid_str or pid_str in seen_pids:
                        continue
                    seen_pids.add(pid_str)
                    rows.append(
                        {
                            "itemId": str(entry.get("itemId") or f"item-{pid_str}"),
                            "processId": pid_str,
                            "command": str(entry.get("command") or ""),
                            "cwd": str(entry.get("cwd") or thread_cwd),
                            "osPid": entry.get("osPid"),
                            "cpuPercent": entry.get("cpuPercent"),
                            "rssKb": entry.get("rssKb"),
                        }
                    )

        real_thread_cwd = os.path.realpath(thread_cwd) if thread_cwd else ""
        with self.exec_lock:
            for pid_str, session in self.exec_sessions.items():
                if pid_str in seen_pids or session.get("terminated") or session.get("closed"):
                    continue
                proc = session.get("proc")
                if proc is None or proc.poll() is not None:
                    continue
                sess_cwd = str(session.get("cwd") or "")
                if real_thread_cwd and os.path.realpath(sess_cwd) != real_thread_cwd:
                    continue
                seen_pids.add(pid_str)
                rows.append(
                    {
                        "itemId": f"exec-{pid_str}",
                        "processId": pid_str,
                        "command": str(session.get("command") or ""),
                        "cwd": sess_cwd or thread_cwd,
                        "osPid": proc.pid,
                        "cpuPercent": None,
                        "rssKb": None,
                    }
                )

        limit = _parse_positive_int(params.get("limit"))
        if limit is not None:
            rows = rows[:limit]
        return {"data": rows, "nextCursor": None}

    def _handle_background_terminals_terminate(
        self, params: dict[str, Any]
    ) -> dict[str, Any]:
        thread_id = self._require_thread_id(params)
        raw_pid = params.get("processId")
        if not isinstance(raw_pid, str) or not raw_pid.strip():
            raise RpcInvalidRequestError("processId must be a non-empty string")
        process_id = raw_pid.strip()

        terminated = False
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            bg_list = record.get("background_terminals")
            if isinstance(bg_list, list):
                for entry in bg_list:
                    if (
                        isinstance(entry, dict)
                        and entry.get("processId") == process_id
                        and not entry.get("terminated")
                    ):
                        entry["terminated"] = True
                        terminated = True
            self._write_state_unlocked(self.state)

        proc_to_kill: subprocess.Popen[Any] | None = None
        with self.exec_lock:
            session = self.exec_sessions.get(process_id)
            if session is not None and not session.get("terminated"):
                session["terminated"] = True
                proc_to_kill = session.get("proc")
                terminated = True

        if proc_to_kill is not None:
            _terminate_process_group(proc_to_kill)
            deadline = time.monotonic() + 0.05
            while proc_to_kill.poll() is None and time.monotonic() < deadline:
                time.sleep(0.005)
            if proc_to_kill.poll() is None:
                _kill_process_group(proc_to_kill)

        return {"terminated": terminated}

    def _handle_background_terminals_clean(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = self._require_thread_id(params)
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if not record:
                raise KeyError(thread_id)
            record["background_terminals"] = []
            self._write_state_unlocked(self.state)
        return {}

    def _run_turn(
        self,
        thread_id: str,
        cwd: str,
        turn_id: str,
        started_at: int,
        inputs: list[Any],
        interrupt_ev: threading.Event,
    ) -> None:
        try:
            self._run_turn_impl(thread_id, cwd, turn_id, started_at, inputs, interrupt_ev)
        finally:
            with self.state_lock:
                self.active_turns.pop(turn_id, None)
                self.worker_threads.discard(threading.current_thread())

    def _run_turn_impl(
        self,
        thread_id: str,
        cwd: str,
        turn_id: str,
        started_at: int,
        inputs: list[Any],
        interrupt_ev: threading.Event,
    ) -> None:
        start_perf = time.monotonic()
        prompt_parts: list[str] = []
        content_items: list[dict[str, Any]] = []
        for part in inputs:
            if isinstance(part, dict):
                content_items.append(copy.deepcopy(part))
                if part.get("type") == "text" and isinstance(part.get("text"), str):
                    prompt_parts.append(part["text"])
        prompt = "\n".join(prompt_parts).strip()
        attachment_parts = [p for p in content_items if p.get("type") != "text"]

        preview_text = prompt
        if not preview_text and attachment_parts:
            first = attachment_parts[0]
            first_label = (
                first.get("name")
                or (Path(str(first["path"])).name if isinstance(first.get("path"), str) else None)
                or f"{len(attachment_parts)} attachment(s)"
            )
            preview_text = str(first_label)

        with self.state_lock:
            self.state["last_turn_input"] = copy.deepcopy(content_items)
            record = self.state["threads"].get(thread_id)
            if record is not None:
                if preview_text and not record["thread"].get("preview"):
                    record["thread"]["preview"] = preview_text
                now_sec = int(time.time())
                record["thread"]["updatedAt"] = now_sec
                record["thread"]["recencyAt"] = now_sec
            self._write_state_unlocked(self.state)

        turn_started_payload = {
            "id": turn_id,
            "items": [],
            "itemsView": "full",
            "status": "inProgress",
            "error": None,
            "startedAt": started_at,
            "completedAt": None,
            "durationMs": None,
        }
        self._notify("turn/started", {"threadId": thread_id, "turn": turn_started_payload})

        user_item = {
            "type": "userMessage",
            "id": f"item-{turn_id}-u{self._next_num('item')}",
            "clientId": None,
            "content": content_items or [{"type": "text", "text": prompt, "text_elements": []}],
        }
        self._item_started(thread_id, turn_id, user_item)
        self._item_completed(thread_id, turn_id, user_item)

        turn_items: list[dict[str, Any]] = [user_item]
        low_prompt = prompt.lower()
        final_status = "completed"
        turn_error: dict[str, Any] | None = None

        if "approve command" in low_prompt or "run command" in low_prompt:
            cmd_id = f"item-{turn_id}-cmd{self._next_num('item')}"
            cmd_start = time.monotonic()
            cmd_item = {
                "type": "commandExecution",
                "id": cmd_id,
                "command": "echo verified-command",
                "cwd": cwd,
                "processId": None,
                "source": "agent",
                "status": "inProgress",
                "commandActions": [],
                "aggregatedOutput": "",
                "exitCode": None,
                "durationMs": None,
            }
            self._item_started(thread_id, turn_id, cmd_item)
            req_id = f"apr-cmd-{self._next_num('req')}"
            resp = self._server_request(
                req_id,
                "item/commandExecution/requestApproval",
                {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "itemId": cmd_id,
                    "startedAtMs": int(time.time() * 1000),
                    "environmentId": None,
                    "reason": "Run command requested by user",
                    "command": "echo verified-command",
                    "cwd": cwd,
                    "commandActions": [],
                },
                interrupt_ev=interrupt_ev,
            )
            if resp.get("interrupted"):
                cmd_item["status"] = "declined"
                cmd_item["durationMs"] = max(1, int((time.monotonic() - cmd_start) * 1000))
                self._item_completed(thread_id, turn_id, cmd_item)
                turn_items.append(cmd_item)
                final_status = "interrupted"
            else:
                result_obj = resp.get("result") if isinstance(resp.get("result"), dict) else {}
                decision = result_obj.get("decision") if "result" in resp else "decline"
                if decision in ("accept", "acceptForSession"):
                    out = "\u001b[32mverified-command\u001b[0m\n"
                    self._notify(
                        "item/commandExecution/outputDelta",
                        {"threadId": thread_id, "turnId": turn_id, "itemId": cmd_id, "delta": out},
                    )
                    cmd_item["status"] = "completed"
                    cmd_item["aggregatedOutput"] = out
                    cmd_item["exitCode"] = 0
                    cmd_item["durationMs"] = 45
                    reply_text = "Command executed: verified-command"
                else:
                    cmd_item["status"] = "declined"
                    cmd_item["durationMs"] = 12
                    reply_text = "Command was declined."
                self._item_completed(thread_id, turn_id, cmd_item)
                turn_items.append(cmd_item)
                agent_item = self._stream_agent_message(
                    thread_id, turn_id, reply_text, interrupt_ev=interrupt_ev
                )
                turn_items.append(agent_item)
                if interrupt_ev.is_set():
                    final_status = "interrupted"

        elif "patch update" in low_prompt:
            file_id = f"item-{turn_id}-fc{self._next_num('item')}"
            target_path = str(Path(cwd) / "patched-by-update.txt")
            delayed_changes = [
                {
                    "path": target_path,
                    "kind": {"type": "add"},
                    "diff": "+patched via item/fileChange/patchUpdated\n",
                }
            ]
            fc_item = {
                "type": "fileChange",
                "id": file_id,
                "changes": [],
                "status": "inProgress",
            }
            self._item_started(thread_id, turn_id, fc_item)
            req_id = f"apr-patch-{self._next_num('req')}"

            patch_cancelled = threading.Event()
            patch_applied = threading.Event()
            timer_box: dict[str, threading.Timer | None] = {"timer": None}

            def send_patch_update() -> None:
                if patch_cancelled.is_set() or interrupt_ev.is_set() or self.eof_ev.is_set():
                    return
                patch_applied.set()
                self._notify(
                    "item/fileChange/patchUpdated",
                    {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "itemId": file_id,
                        "changes": delayed_changes,
                    },
                )

            def arm_patch_timer() -> None:
                if patch_cancelled.is_set() or interrupt_ev.is_set() or self.eof_ev.is_set():
                    return
                t = threading.Timer(0.5, send_patch_update)
                t.daemon = True
                timer_box["timer"] = t
                t.start()

            try:
                resp = self._server_request(
                    req_id,
                    "item/fileChange/requestApproval",
                    {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "itemId": file_id,
                        "startedAtMs": int(time.time() * 1000),
                        "reason": "Apply delayed patch to patched-by-update.txt",
                        "grantRoot": cwd,
                    },
                    on_sent=arm_patch_timer,
                    interrupt_ev=interrupt_ev,
                )
            finally:
                patch_cancelled.set()
                t = timer_box["timer"]
                if t is not None:
                    t.cancel()
                    t.join(timeout=1.0)

            if resp.get("interrupted"):
                if patch_applied.is_set():
                    fc_item["changes"] = delayed_changes
                fc_item["status"] = "declined"
                self._item_completed(thread_id, turn_id, fc_item)
                turn_items.append(fc_item)
                final_status = "interrupted"
            else:
                result_obj = resp.get("result") if isinstance(resp.get("result"), dict) else {}
                decision = result_obj.get("decision") if "result" in resp else "decline"
                if patch_applied.is_set() or decision in ("accept", "acceptForSession"):
                    fc_item["changes"] = delayed_changes
                if decision in ("accept", "acceptForSession"):
                    try:
                        Path(target_path).write_text(
                            "patched via item/fileChange/patchUpdated\n", encoding="utf-8"
                        )
                    except OSError as exc:
                        sys.stderr.write(f"[fake-codex] failed to write {target_path}: {exc}\n")
                        sys.stderr.flush()
                        fc_item["status"] = "failed"
                        reply_text = f"Failed to write patched-by-update.txt: {exc}"
                    else:
                        fc_item["status"] = "completed"
                        reply_text = "Applied delayed patch to patched-by-update.txt."
                else:
                    fc_item["status"] = "declined"
                    reply_text = "Delayed patch was declined."
                self._item_completed(thread_id, turn_id, fc_item)
                turn_items.append(fc_item)
                agent_item = self._stream_agent_message(
                    thread_id, turn_id, reply_text, interrupt_ev=interrupt_ev
                )
                turn_items.append(agent_item)
                if interrupt_ev.is_set():
                    final_status = "interrupted"

        elif "approve file" in low_prompt or "edit file" in low_prompt:
            file_id = f"item-{turn_id}-fc{self._next_num('item')}"
            target_path = str(Path(cwd) / "verified-output.txt")
            changes = [
                {
                    "path": target_path,
                    "kind": {"type": "add"},
                    "diff": "+created by verified turn\n",
                }
            ]
            fc_item = {
                "type": "fileChange",
                "id": file_id,
                "changes": changes,
                "status": "inProgress",
            }
            self._item_started(thread_id, turn_id, fc_item)
            req_id = f"apr-file-{self._next_num('req')}"
            resp = self._server_request(
                req_id,
                "item/fileChange/requestApproval",
                {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "itemId": file_id,
                    "startedAtMs": int(time.time() * 1000),
                    "reason": "Create verified-output.txt in workspace",
                    "grantRoot": cwd,
                },
                interrupt_ev=interrupt_ev,
            )
            if resp.get("interrupted"):
                fc_item["status"] = "declined"
                self._item_completed(thread_id, turn_id, fc_item)
                turn_items.append(fc_item)
                final_status = "interrupted"
            else:
                result_obj = resp.get("result") if isinstance(resp.get("result"), dict) else {}
                decision = result_obj.get("decision") if "result" in resp else "decline"
                if decision in ("accept", "acceptForSession"):
                    try:
                        Path(target_path).write_text("created by verified turn\n", encoding="utf-8")
                    except OSError as exc:
                        sys.stderr.write(f"[fake-codex] failed to write {target_path}: {exc}\n")
                        sys.stderr.flush()
                        fc_item["status"] = "failed"
                        reply_text = f"Failed to write verified-output.txt: {exc}"
                    else:
                        fc_item["status"] = "completed"
                        reply_text = "Created verified-output.txt."
                else:
                    fc_item["status"] = "declined"
                    reply_text = "File edit was declined."
                self._item_completed(thread_id, turn_id, fc_item)
                turn_items.append(fc_item)
                agent_item = self._stream_agent_message(
                    thread_id, turn_id, reply_text, interrupt_ev=interrupt_ev
                )
                turn_items.append(agent_item)
                if interrupt_ev.is_set():
                    final_status = "interrupted"

        elif "slow" in low_prompt:
            reason_id = f"item-{turn_id}-r{self._next_num('item')}"
            reason_item = {
                "type": "reasoning",
                "id": reason_id,
                "summary": [],
                "content": [],
            }
            self._item_started(thread_id, turn_id, reason_item)
            reason_text = "Analyzing slow request..."
            self._notify(
                "item/reasoning/summaryTextDelta",
                {"threadId": thread_id, "turnId": turn_id, "itemId": reason_id, "delta": reason_text, "summaryIndex": 0},
            )
            reason_item["summary"] = [reason_text]
            self._item_completed(thread_id, turn_id, reason_item)
            turn_items.append(reason_item)

            if interrupt_ev.is_set():
                final_status = "interrupted"
            else:
                agent_id = f"item-{turn_id}-a{self._next_num('item')}"
                agent_item = {
                    "type": "agentMessage",
                    "id": agent_id,
                    "text": "",
                    "phase": "final_answer",
                    "memoryCitation": None,
                }
                self._item_started(thread_id, turn_id, agent_item)
                accumulated = ""
                for step in range(15):
                    if interrupt_ev.wait(0.4):
                        final_status = "interrupted"
                        break
                    chunk = f"chunk-{step + 1} "
                    accumulated += chunk
                    self._notify(
                        "item/agentMessage/delta",
                        {"threadId": thread_id, "turnId": turn_id, "itemId": agent_id, "delta": chunk},
                    )
                agent_item["text"] = accumulated
                self._item_completed(thread_id, turn_id, agent_item)
                turn_items.append(agent_item)

        elif "auto resolve" in low_prompt:
            cmd_id = f"item-{turn_id}-cmd{self._next_num('item')}"
            cmd_start = time.monotonic()
            cmd_item = {
                "type": "commandExecution",
                "id": cmd_id,
                "command": "echo auto-resolved",
                "cwd": cwd,
                "processId": None,
                "source": "agent",
                "status": "inProgress",
                "commandActions": [],
                "aggregatedOutput": "",
                "exitCode": None,
                "durationMs": None,
            }
            self._item_started(thread_id, turn_id, cmd_item)
            req_id = f"apr-auto-{self._next_num('req')}"

            auto_cancelled = threading.Event()
            resolved_externally = threading.Event()
            timer_box: dict[str, threading.Timer | None] = {"timer": None}

            def auto_resolve_request() -> None:
                if auto_cancelled.is_set() or interrupt_ev.is_set() or self.eof_ev.is_set():
                    return
                with self.pending_cond:
                    if auto_cancelled.is_set() or interrupt_ev.is_set() or self.eof_ev.is_set():
                        return
                    entry = self.pending_server_requests.pop(req_id, None)
                    if entry is None:
                        return
                    entry["resolved_emitted"] = True
                    entry["box"]["result"] = {"decision": "decline", "_external": True}
                    resolved_externally.set()
                    self.pending_cond.notify_all()
                self._notify(
                    "serverRequest/resolved",
                    {"threadId": thread_id, "requestId": req_id},
                )

            def arm_auto_timer() -> None:
                if auto_cancelled.is_set() or interrupt_ev.is_set() or self.eof_ev.is_set():
                    return
                t = threading.Timer(1.2, auto_resolve_request)
                t.daemon = True
                timer_box["timer"] = t
                t.start()

            try:
                resp = self._server_request(
                    req_id,
                    "item/commandExecution/requestApproval",
                    {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "itemId": cmd_id,
                        "startedAtMs": int(time.time() * 1000),
                        "environmentId": None,
                        "reason": "Command waiting for external resolution",
                        "command": "echo auto-resolved",
                        "cwd": cwd,
                        "commandActions": [],
                    },
                    on_sent=arm_auto_timer,
                    interrupt_ev=interrupt_ev,
                )
            finally:
                auto_cancelled.set()
                t = timer_box["timer"]
                if t is not None:
                    t.cancel()
                    t.join(timeout=1.0)

            if resp.get("interrupted"):
                cmd_item["status"] = "declined"
                cmd_item["durationMs"] = max(1, int((time.monotonic() - cmd_start) * 1000))
                self._item_completed(thread_id, turn_id, cmd_item)
                turn_items.append(cmd_item)
                final_status = "interrupted"
            else:
                result_obj = resp.get("result") if isinstance(resp.get("result"), dict) else {}
                decision = result_obj.get("decision") if "result" in resp else "decline"
                if resolved_externally.is_set() or result_obj.get("_external"):
                    cmd_item["status"] = "declined"
                    cmd_item["durationMs"] = 1200
                    reply_text = "Approval resolved externally."
                elif decision in ("accept", "acceptForSession"):
                    out = "auto-resolved\n"
                    self._notify(
                        "item/commandExecution/outputDelta",
                        {"threadId": thread_id, "turnId": turn_id, "itemId": cmd_id, "delta": out},
                    )
                    cmd_item["status"] = "completed"
                    cmd_item["aggregatedOutput"] = out
                    cmd_item["exitCode"] = 0
                    cmd_item["durationMs"] = max(1, int((time.monotonic() - cmd_start) * 1000))
                    reply_text = "Command executed: auto-resolved"
                else:
                    cmd_item["status"] = "declined"
                    cmd_item["durationMs"] = max(1, int((time.monotonic() - cmd_start) * 1000))
                    reply_text = "Command was declined."
                self._item_completed(thread_id, turn_id, cmd_item)
                turn_items.append(cmd_item)
                agent_item = self._stream_agent_message(
                    thread_id, turn_id, reply_text, interrupt_ev=interrupt_ev
                )
                turn_items.append(agent_item)
                if interrupt_ev.is_set():
                    final_status = "interrupted"

        elif "trigger quota" in low_prompt:
            reset_ts = int(time.time()) + 7200
            self._notify(
                "account/rateLimits/updated",
                {
                    "rateLimits": {
                        "limitId": None,
                        "limitName": None,
                        "primary": {
                            "usedPercent": 100,
                            "windowDurationMins": 300,
                            "resetsAt": reset_ts,
                        },
                        "secondary": None,
                        "credits": None,
                        "individualLimit": None,
                        "planType": None,
                        "rateLimitReachedType": None,
                    }
                },
            )
            final_status = "failed"
            turn_error = {
                "message": "Quota exceeded for workspace",
                "codexErrorInfo": "usageLimitExceeded",
                "additionalDetails": "Try again after the reset window.",
            }

        elif low_prompt.startswith("bg-task ") or low_prompt == "bg-task" or " bg-task " in low_prompt:
            idx = low_prompt.find("bg-task")
            cmd_text = prompt[idx + len("bg-task") :].strip() or "sleep 60"
            item_id = f"item-{turn_id}-bg{self._next_num('item')}"
            process_id = f"bg-{uuid.uuid4().hex[:8]}"
            bg_entry = {
                "itemId": item_id,
                "processId": process_id,
                "command": cmd_text,
                "cwd": cwd,
                "osPid": 42420,
                "cpuPercent": 1.5,
                "rssKb": 16384,
                "terminated": False,
            }
            with self.state_lock:
                record = self.state["threads"].get(thread_id)
                if record is not None:
                    bg_list = record.setdefault("background_terminals", [])
                    if not isinstance(bg_list, list):
                        bg_list = []
                        record["background_terminals"] = bg_list
                    bg_list.append(bg_entry)
                    self._write_state_unlocked(self.state)
            reply_text = f"Started background process: {cmd_text}"
            agent_item = self._stream_agent_message(
                thread_id, turn_id, reply_text, interrupt_ev=interrupt_ev
            )
            turn_items.append(agent_item)
            if interrupt_ev.is_set():
                final_status = "interrupted"

        else:
            reason_id = f"item-{turn_id}-r{self._next_num('item')}"
            reason_item = {"type": "reasoning", "id": reason_id, "summary": [], "content": []}
            self._item_started(thread_id, turn_id, reason_item)
            summary = "Checked workspace context."
            self._notify(
                "item/reasoning/summaryTextDelta",
                {"threadId": thread_id, "turnId": turn_id, "itemId": reason_id, "delta": summary, "summaryIndex": 0},
            )
            reason_item["summary"] = [summary]
            self._item_completed(thread_id, turn_id, reason_item)
            turn_items.append(reason_item)

            if interrupt_ev.is_set():
                final_status = "interrupted"
            else:
                ws_id = f"item-{turn_id}-ws{self._next_num('item')}"
                ws_item = {
                    "type": "webSearch",
                    "id": ws_id,
                    "query": f"docs: {prompt[:40]}" if prompt else "codex docs",
                    "action": {"type": "search", "query": f"docs: {prompt[:40]}" if prompt else "codex docs"},
                }
                self._item_started(thread_id, turn_id, ws_item)
                self._item_completed(thread_id, turn_id, ws_item)
                turn_items.append(ws_item)

                if interrupt_ev.is_set():
                    final_status = "interrupted"
                else:
                    if "pong" in low_prompt:
                        reply_text = "pong"
                    elif prompt:
                        reply_text = f"Verified response for: {prompt}"
                    elif attachment_parts:
                        reply_text = f"Received {len(attachment_parts)} attachment(s)."
                    else:
                        reply_text = "Verified response."
                    agent_item = self._stream_agent_message(
                        thread_id, turn_id, reply_text, interrupt_ev=interrupt_ev
                    )
                    turn_items.append(agent_item)
                    if interrupt_ev.is_set():
                        final_status = "interrupted"

        duration_ms = max(1, int((time.monotonic() - start_perf) * 1000))
        completed_at = int(time.time())
        turn_completed = {
            "id": turn_id,
            "items": turn_items,
            "itemsView": "full",
            "status": final_status,
            "error": turn_error,
            "startedAt": started_at,
            "completedAt": completed_at,
            "durationMs": duration_ms,
        }

        with self.state_lock:
            self.active_turns.pop(turn_id, None)
            record = self.state["threads"].get(thread_id)
            if record is not None:
                record["turns"].append(copy.deepcopy(turn_completed))
                record["thread"]["updatedAt"] = completed_at
                record["thread"]["recencyAt"] = completed_at
                self._write_state_unlocked(self.state)

        if not (final_status == "failed" and turn_error is not None):
            self._notify(
                "thread/tokenUsage/updated",
                {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "tokenUsage": {
                        "total": {
                            "totalTokens": 120,
                            "inputTokens": 90,
                            "cachedInputTokens": 0,
                            "outputTokens": 30,
                            "reasoningOutputTokens": 10,
                        },
                        "last": {
                            "totalTokens": 48000,
                            "inputTokens": 90,
                            "cachedInputTokens": 0,
                            "outputTokens": 30,
                            "reasoningOutputTokens": 10,
                        },
                        "modelContextWindow": self._effective_context_window(),
                    },
                },
            )
        self._notify("turn/completed", {"threadId": thread_id, "turn": turn_completed})

    def _run_compaction(self, thread_id: str) -> None:
        """Emit the notifications the engine sends for a manual compaction."""
        time.sleep(1.2)  # keep the transient "Compacting context…" state observable
        started_at = int(time.time())
        with self.state_lock:
            self.turn_seq += 1
            turn_id = f"turn-{started_at}-{self.turn_seq}"
        base = {
            "id": turn_id,
            "items": [],
            "itemsView": "full",
            "status": "inProgress",
            "error": None,
            "startedAt": started_at,
            "completedAt": None,
            "durationMs": None,
        }
        self._notify("turn/started", {"threadId": thread_id, "turn": base})
        item = {"type": "contextCompaction", "id": f"item-{turn_id}-c{self._next_num('item')}"}
        self._item_started(thread_id, turn_id, item)
        self._item_completed(thread_id, turn_id, item)
        self._notify("thread/compacted", {"threadId": thread_id, "turnId": turn_id})
        usage = {
            "totalTokens": 12000,
            "inputTokens": 9000,
            "cachedInputTokens": 0,
            "outputTokens": 3000,
            "reasoningOutputTokens": 0,
        }
        self._notify(
            "thread/tokenUsage/updated",
            {
                "threadId": thread_id,
                "turnId": turn_id,
                "tokenUsage": {
                    "total": usage,
                    "last": usage,
                    "modelContextWindow": self._effective_context_window(),
                },
            },
        )
        done = dict(base, items=[item], status="completed", completedAt=int(time.time()), durationMs=1)
        with self.state_lock:
            record = self.state["threads"].get(thread_id)
            if record is not None:
                record["turns"].append(copy.deepcopy(done))
                self._write_state_unlocked(self.state)
        self._notify("turn/completed", {"threadId": thread_id, "turn": done})

    def _stream_agent_message(
        self,
        thread_id: str,
        turn_id: str,
        text: str,
        interrupt_ev: threading.Event | None = None,
    ) -> dict[str, Any]:
        agent_id = f"item-{turn_id}-a{self._next_num('item')}"
        agent_item = {
            "type": "agentMessage",
            "id": agent_id,
            "text": "",
            "phase": "final_answer",
            "memoryCitation": None,
        }
        self._item_started(thread_id, turn_id, agent_item)
        midpoint = max(1, len(text) // 2)
        accumulated = ""
        for chunk in (text[:midpoint], text[midpoint:]):
            if interrupt_ev is not None and interrupt_ev.is_set():
                break
            if chunk:
                self._notify(
                    "item/agentMessage/delta",
                    {"threadId": thread_id, "turnId": turn_id, "itemId": agent_id, "delta": chunk},
                )
                accumulated += chunk
                if interrupt_ev is not None:
                    if interrupt_ev.wait(0.02):
                        break
                else:
                    time.sleep(0.02)
        agent_item["text"] = accumulated
        self._item_completed(thread_id, turn_id, agent_item)
        return agent_item


def _subsequence_match(needle: str, haystack: str) -> bool:
    idx = 0
    for ch in haystack:
        if idx < len(needle) and ch == needle[idx]:
            idx += 1
    return idx == len(needle)


def _build_search_snippet(text: str, needle_low: str, max_len: int = 120) -> str:
    cleaned = " ".join(text.split())
    if not cleaned:
        return ""
    if not needle_low:
        return cleaned[:max_len] + ("…" if len(cleaned) > max_len else "")
    idx = cleaned.lower().find(needle_low)
    if idx == -1 or len(cleaned) <= max_len:
        return cleaned[:max_len] + ("…" if len(cleaned) > max_len else "")
    start = max(0, idx - 36)
    end = min(len(cleaned), idx + len(needle_low) + 64)
    snippet = cleaned[start:end]
    if start > 0:
        snippet = f"…{snippet}"
    if end < len(cleaned):
        snippet = f"{snippet}…"
    return snippet


def main() -> int:
    # Accept optional `-c key=value` pairs before `app-server` (matching provider.rs + rpc.rs)
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == "-c" and i + 1 < len(args):
            i += 2
        else:
            break
    if i >= len(args) or args[i] != "app-server":
        sys.stderr.write(f"fake-codex-server only supports `[ -c k=v ] app-server`, got: {args}\n")
        return 2

    codex_home = Path(os.environ.get("CODEX_HOME") or os.getcwd()).resolve()
    launch_cwd = os.getcwd()
    server = FakeCodexServer(codex_home=codex_home, launch_cwd=launch_cwd)
    server.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
