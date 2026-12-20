"""BP Studio Python Plugin SDK (bidirectional NDJSON JSON-RPC 2.0 over stdio).

Zero third-party dependencies — uses only the Python 3 standard library.
Any Python plugin can import this module and call ``serve_plugin(...)`` to speak
the exact same protocol as Node.js, Rust, Go, or native binary plugins.
"""

from __future__ import annotations

import base64
import copy
import json
import os
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional


# ---------------------------------------------------------------- helpers


def pin(
    pin_id: str,
    label: str,
    port_type: str,
    multiple: Optional[bool] = None,
) -> Dict[str, Any]:
    out: Dict[str, Any] = {"id": pin_id, "label": label, "type": port_type}
    if multiple is not None:
        out["multiple"] = bool(multiple)
    return out


def field(
    field_id: str,
    label: str,
    port_type: str = "Text",
    editor: str = "text",
    **extra: Any,
) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "id": field_id,
        "label": label,
        "type": port_type,
        "editor": editor,
    }
    out.update(extra)
    return out


def action(
    outputs: Optional[Dict[str, Any]] = None,
    next_pin: Optional[str] = "done",
    preview: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    out: Dict[str, Any] = {"outputs": outputs or {}}
    if next_pin is not None:
        out["next"] = next_pin
    if preview is not None:
        out["preview"] = preview
    return out


# ---------------------------------------------------------------- binary framing


def encode_bytes(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        return {"__bpBytes": base64.b64encode(raw).decode("ascii")}
    if isinstance(value, list):
        return [encode_bytes(item) for item in value]
    if isinstance(value, dict):
        return {k: encode_bytes(v) for k, v in value.items()}
    return value


def decode_bytes(value: Any) -> Any:
    if isinstance(value, list):
        return [decode_bytes(item) for item in value]
    if isinstance(value, dict):
        if len(value) == 1 and isinstance(value.get("__bpBytes"), str):
            return base64.b64decode(value["__bpBytes"])
        return {k: decode_bytes(v) for k, v in value.items()}
    return value


# ---------------------------------------------------------------- host services


class HostServiceError(RuntimeError):
    """Raised when the BP Studio host rejects a ``host.*`` service call."""


class HostServices:
    """Capability-gated host services backed by bidirectional JSON-RPC callbacks."""

    def __init__(self, server: "PluginServer", exec_id: str, permissions: set[str], demo: bool) -> None:
        self._server = server
        self._exec_id = exec_id
        self._permissions = permissions
        self.demo = demo
        self.durable_artifacts = True

    def _call(self, method: str, perm: str, params: Dict[str, Any]) -> Any:
        if perm not in self._permissions:
            raise HostServiceError(f"当前插件未声明「{perm}」权限，无法调用 {method}")
        payload = {"execId": self._exec_id, **params}
        return decode_bytes(self._server.host_call(method, payload))

    def read_text(self, path_or_ref: Any) -> str:
        path = path_or_ref.get("path", "") if isinstance(path_or_ref, dict) else str(path_or_ref or "")
        return str(self._call("host.readText", "fs", {"path": path}))

    def read_binary(self, path_or_ref: Any) -> bytes:
        path = path_or_ref.get("path", "") if isinstance(path_or_ref, dict) else str(path_or_ref or "")
        res = self._call("host.readBinary", "fs", {"path": path})
        return res if isinstance(res, bytes) else bytes(res or b"")

    def write_text(self, path_or_ref: Any, text: str) -> Dict[str, Any]:
        path = path_or_ref.get("path", "") if isinstance(path_or_ref, dict) else str(path_or_ref or "")
        return self._call("host.writeText", "fs", {"path": path, "text": str(text)})

    def write_binary(self, path_or_ref: Any, data: bytes) -> Dict[str, Any]:
        path = path_or_ref.get("path", "") if isinstance(path_or_ref, dict) else str(path_or_ref or "")
        return self._call("host.writeBinary", "fs", {"path": path, "bytes": bytes(data)})

    def list_dir(
        self,
        dir_path: str = "",
        extensions: Optional[List[str]] = None,
        recursive: bool = False,
    ) -> List[Dict[str, Any]]:
        params: Dict[str, Any] = {"dir": dir_path, "recursive": bool(recursive)}
        if extensions is not None:
            params["extensions"] = extensions
        return self._call("host.listDir", "fs", params)

    def save_artifact(self, filename: str, data: bytes) -> str:
        return str(self._call(
            "host.saveArtifact",
            "fs",
            {"filename": str(filename or "artifact.bin"), "bytes": bytes(data)},
        ))

    def exec(
        self,
        command: str,
        args: Optional[List[str]] = None,
        cwd: Optional[str] = None,
        timeout_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {"command": command, "args": args or []}
        if cwd is not None:
            params["cwd"] = cwd
        if timeout_ms is not None:
            params["timeoutMs"] = int(timeout_ms)
        return self._call("host.exec", "exec", params)

    def http(
        self,
        url: str,
        method: str = "GET",
        headers: Optional[Dict[str, str]] = None,
        body: Any = None,
        timeout_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {"method": method, "url": url}
        if headers is not None:
            params["headers"] = headers
        if body is not None:
            params["body"] = body
        if timeout_ms is not None:
            params["timeoutMs"] = int(timeout_ms)
        return self._call("host.http", "network", params)

    def run_worker(self, request: Dict[str, Any], files=None) -> Dict[str, Any]:
        return self._call("host.runWorker", "ui", {"request": request, "files": files or []})


class PluginContext:
    """Execution context passed to each node's ``run(ctx)`` callback."""

    def __init__(
        self,
        server: "PluginServer",
        params: Dict[str, Any],
        cancel_event: threading.Event,
    ) -> None:
        self._server = server
        self._exec_id: str = str(params.get("execId") or "")
        self._inputs: Dict[str, Any] = params.get("inputs") or {}
        self._cancel = cancel_event
        self.node: Dict[str, Any] = {
            "id": params.get("nodeId", ""),
            "typeId": params.get("typeId", ""),
            "config": params.get("config") or {},
            "custom": params.get("custom") or [],
        }
        if params.get("nodeName"):
            self.node["name"] = params["nodeName"]
        self.document: Dict[str, Any] = {
            "name": (params.get("document") or {}).get("name", ""),
            "demo": bool(params.get("demo", False)),
        }
        self.run_id: str = str(params.get("runId") or "")
        self.activation_id: str = str(params.get("activationId") or "")
        self.plugin_config: Dict[str, Any] = dict(params.get("pluginConfig") or {})
        self.trigger: Any = params.get("trigger")
        perms = set(params.get("permissions") or [])
        self.services = HostServices(server, self._exec_id, perms, self.document["demo"])

    @property
    def cancelled(self) -> bool:
        return self._cancel.is_set()

    def check_cancelled(self) -> None:
        if self._cancel.is_set():
            raise RuntimeError("运行已停止")

    def input(self, pin_id: str, fallback: Any = None) -> Any:
        self.check_cancelled()
        if pin_id not in self._inputs or self._inputs[pin_id] is None:
            return fallback
        return copy.deepcopy(self._inputs[pin_id])

    def log(self, message: str, level: str = "info") -> None:
        self._server.notify("log", {"execId": self._exec_id, "message": str(message), "level": level})

    def trace(self, entry: Dict[str, Any]) -> None:
        self._server.notify("trace", {"execId": self._exec_id, "entry": entry or {}})

    def step(
        self,
        step_id: str,
        work: Callable[[Callable[[str], None]], Any],
        describe: Optional[Callable[[Any], str]] = None,
    ) -> Any:
        self.check_cancelled()
        self._server.notify("step", {"execId": self._exec_id, "stepId": step_id, "phase": "running"})

        def report(detail: str) -> None:
            self._server.notify(
                "step",
                {"execId": self._exec_id, "stepId": step_id, "phase": "detail", "detail": str(detail)},
            )

        result = work(report)
        self.check_cancelled()
        payload: Dict[str, Any] = {"execId": self._exec_id, "stepId": step_id, "phase": "completed"}
        if describe is not None:
            payload["detail"] = str(describe(result))
        self._server.notify("step", payload)
        return result


class TriggerContext:
    """Lifecycle context passed to custom trigger drivers."""

    def __init__(self, server: "PluginServer", params: Dict[str, Any], stop_event: threading.Event) -> None:
        self._server = server
        self._watch_id: str = str(params.get("watchId") or "")
        self._stop_event = stop_event
        self._cleanups_lock = threading.Lock()
        self._cleanups: List[Callable[[], None]] = []
        self._review_handler: Optional[Callable[[Any, Dict[str, Any], threading.Event], Any]] = None
        self.plugin_config: Dict[str, Any] = dict(params.get("pluginConfig") or {})
        self.workspace: Optional[str] = params.get("workspace")

    @property
    def stopped(self) -> bool:
        return self._stop_event.is_set()

    def wait_stop(self, timeout: Optional[float] = None) -> bool:
        return self._stop_event.wait(timeout)

    def fire(self, payload: Optional[Dict[str, Any]] = None) -> None:
        self._server.notify("trigger.fire", {"watchId": self._watch_id, "payload": payload or {}})

    def update_status(self, patch: Dict[str, Any]) -> None:
        self._server.notify("trigger.status", {"watchId": self._watch_id, "patch": patch or {}})

    def log(self, message: str, level: str = "info") -> None:
        self._server.notify("trigger.log", {"watchId": self._watch_id, "message": str(message), "level": level})

    def on_review(self, fn: Callable[[Any, Dict[str, Any], threading.Event], Any]) -> None:
        """Register a handler for `plugin.triggerReview`: `(payload, request, cancel_event) -> decision`."""
        self._review_handler = fn

    def on_stop(self, fn: Callable[[], None]) -> None:
        run_now = False
        with self._cleanups_lock:
            if self._stop_event.is_set():
                run_now = True
            else:
                self._cleanups.append(fn)
        if run_now:
            try:
                fn()
            except Exception:
                pass

    def _drain_cleanups(self) -> List[Callable[[], None]]:
        with self._cleanups_lock:
            items = list(self._cleanups)
            self._cleanups.clear()
            return items


# ---------------------------------------------------------------- RPC server


class PluginServer:
    """Bidirectional NDJSON JSON-RPC 2.0 server for a Python BP Studio plugin."""

    def __init__(self, definition: Dict[str, Any], manifest_path: Optional[str] = None) -> None:
        # NDJSON uses UTF-8 even when the process inherits a Windows code page.
        for stream in (sys.stdin, sys.stdout):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8")
        self._raw_out = sys.stdout
        # Redirect incidental print() output to stderr so stdout carries only JSON-RPC frames.
        sys.stdout = sys.stderr

        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._next_host_id = 1
        self._pending_host: Dict[str, Dict[str, Any]] = {}
        self._executions: Dict[str, threading.Event] = {}
        self._watches: Dict[str, tuple[threading.Event, TriggerContext]] = {}
        self._reviews: Dict[str, tuple[str, threading.Event]] = {}
        self._shutdown_event = threading.Event()

        self._disk_manifest: Dict[str, Any] = {}
        if manifest_path and os.path.isfile(manifest_path):
            try:
                with open(manifest_path, "r", encoding="utf-8-sig") as fh:
                    self._disk_manifest = json.load(fh)
            except Exception:
                pass

        self._def = definition
        self._nodes: Dict[str, Dict[str, Any]] = {
            n["id"]: n for n in (definition.get("nodes") or []) if isinstance(n, dict) and n.get("id")
        }
        self._probes: Dict[str, Dict[str, Any]] = {
            p["id"]: p for p in (definition.get("probes") or []) if isinstance(p, dict) and p.get("id")
        }
        self._triggers: Dict[str, Callable[..., Any]] = {
            k: v for k, v in (definition.get("triggers") or {}).items() if callable(v)
        }

    def send(self, msg: Dict[str, Any]) -> None:
        line = json.dumps(msg, ensure_ascii=False, separators=(",", ":")) + "\n"
        with self._write_lock:
            self._raw_out.write(line)
            self._raw_out.flush()

    def notify(self, method: str, params: Dict[str, Any]) -> None:
        self.send({"jsonrpc": "2.0", "method": method, "params": encode_bytes(params)})

    def host_call(self, method: str, params: Dict[str, Any], timeout: float = 120.0) -> Any:
        evt = threading.Event()
        slot: Dict[str, Any] = {"event": evt, "ok": False, "result": None, "error": None}
        with self._state_lock:
            req_id = f"pyh{self._next_host_id}"
            self._next_host_id += 1
            self._pending_host[req_id] = slot
        self.send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": encode_bytes(params)})
        if not evt.wait(timeout):
            with self._state_lock:
                self._pending_host.pop(req_id, None)
            raise HostServiceError(f"宿主服务调用超时：{method}")
        if not slot["ok"]:
            raise HostServiceError(str(slot["error"] or f"宿主服务调用失败：{method}"))
        return slot["result"]

    def _serialize_node(self, node: Dict[str, Any]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in node.items():
            if k in ("run", "inspect"):
                continue
            if k == "fileImport" and isinstance(v, dict):
                fi = {fk: fv for fk, fv in v.items() if fk != "matchJson"}
                if callable(v.get("matchJson")):
                    fi["matchJson"] = True
                out[k] = fi
            elif not callable(v):
                out[k] = v
        if callable(node.get("inspect")):
            out["inspectable"] = True
        return out

    def _manifest_payload(self) -> Dict[str, Any]:
        dm = self._disk_manifest
        defn = self._def
        return {
            "id": defn.get("id") or dm.get("id") or "python-plugin",
            "name": defn.get("name") or dm.get("name") or defn.get("id") or "Python Plugin",
            "version": defn.get("version") or dm.get("version") or "0.1.0",
            "namespace": defn.get("namespace") or dm.get("namespace") or defn.get("id") or "py",
            "description": defn.get("description") or dm.get("description") or "",
            "permissions": list(defn.get("permissions") or dm.get("permissions") or []),
            "group": defn.get("group") or dm.get("name") or "",
            "nodes": [self._serialize_node(n) for n in self._nodes.values()],
            "types": [t for t in (defn.get("types") or []) if isinstance(t, dict)],
            "settings": [s for s in (defn.get("settings") or []) if isinstance(s, dict)],
            "probes": [{"id": p["id"], "label": p.get("label") or p["id"]} for p in self._probes.values()],
            "triggers": list(self._triggers.keys()),
        }

    def _handle_request(self, req_id: Any, method: str, params: Dict[str, Any]) -> None:
        try:
            result = self._dispatch(method, params)
            self.send({"jsonrpc": "2.0", "id": req_id, "result": encode_bytes(result)})
        except Exception as exc:
            self.send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}})

    def _dispatch(self, method: str, p: Dict[str, Any]) -> Any:
        if method == "plugin.manifest":
            return self._manifest_payload()

        if method == "plugin.execute":
            type_id = str(p.get("typeId") or "")
            spec = self._nodes.get(type_id)
            if not spec or not callable(spec.get("run")):
                raise RuntimeError(f"插件未实现节点：{type_id}")
            exec_id = str(p.get("execId") or "")
            cancel_event = threading.Event()
            with self._state_lock:
                self._executions[exec_id] = cancel_event
            try:
                ctx = PluginContext(self, p, cancel_event)
                res = spec["run"](ctx) or {}
                ctx.check_cancelled()
                out: Dict[str, Any] = {"outputs": res.get("outputs") or {}}
                if "next" in res and res["next"] is not None:
                    out["next"] = res["next"]
                if "preview" in res and res["preview"] is not None:
                    out["preview"] = res["preview"]
                return out
            finally:
                with self._state_lock:
                    self._executions.pop(exec_id, None)

        if method == "plugin.inspect":
            spec = self._nodes.get(str(p.get("typeId") or ""))
            fn = spec.get("inspect") if spec else None
            if not callable(fn):
                return None
            return fn(p.get("config") or {}, p.get("context") or {})

        if method == "plugin.probe":
            probe_id = str(p.get("probeId") or "")
            probe = self._probes.get(probe_id)
            if not probe or not callable(probe.get("run")):
                raise RuntimeError(f"未找到连通性探测：{probe_id}")
            started = time.time()
            try:
                res = probe["run"](dict(p.get("settings") or {})) or {}
                return {"ok": res.get("ok", True) is not False, "latencyMs": int((time.time() - started) * 1000), **res}
            except Exception as exc:
                return {"ok": False, "latencyMs": int((time.time() - started) * 1000), "message": str(exc)}

        if method == "plugin.matchFile":
            type_id = str(p.get("typeId") or "")
            spec = self._nodes.get(type_id)
            fi = spec.get("fileImport") if spec else None
            matcher = fi.get("matchJson") if isinstance(fi, dict) else None
            if not callable(matcher):
                return None
            res = matcher(p.get("json"), str(p.get("filename") or ""))
            return {"typeId": type_id, **res} if isinstance(res, dict) else None

        if method == "plugin.triggerStart":
            kind = str(p.get("kind") or "")
            driver = self._triggers.get(kind)
            if not driver:
                raise RuntimeError(f"插件未实现触发器驱动：{kind}")
            watch_id = str(p.get("watchId") or "")
            stop_event = threading.Event()
            tctx = TriggerContext(self, p, stop_event)
            with self._state_lock:
                self._watches[watch_id] = (stop_event, tctx)
            item = {
                "nodeId": p.get("nodeId", ""),
                "typeId": p.get("typeId", ""),
                "kind": kind,
                "label": p.get("label", ""),
                "config": p.get("config") or {},
            }
            try:
                handle = driver(item, tctx)
                if callable(handle):
                    tctx.on_stop(handle)
            except Exception:
                self._stop_watch(watch_id)
                raise
            return True

        if method == "plugin.triggerReview":
            watch_id = str(p.get("watchId") or "")
            with self._state_lock:
                entry = self._watches.get(watch_id)
            if not entry:
                raise RuntimeError("此监听未注册核查处理器")
            stop_event, tctx = entry
            handler = tctx._review_handler
            if not callable(handler):
                raise RuntimeError("此监听未注册核查处理器")
            req = p.get("request") if isinstance(p.get("request"), dict) else {}
            pause_id = str(req.get("pauseId") or "")
            cancel_event = threading.Event()
            with self._state_lock:
                if watch_id not in self._watches or stop_event.is_set():
                    raise RuntimeError("此监听已停止")
                self._reviews[pause_id] = (watch_id, cancel_event)
            try:
                reply = handler(p.get("payload"), req, cancel_event)
                if not isinstance(reply, dict):
                    raise RuntimeError("核查处理器必须返回包含 action 的字典")
                out = dict(reply)
                out["pauseId"] = pause_id
                return out
            finally:
                with self._state_lock:
                    self._reviews.pop(pause_id, None)

        if method == "plugin.shutdown":
            self._stop_all_watches()
            self._shutdown_event.set()
            return True

        raise RuntimeError(f"不支持的方法：{method}")

    def _stop_watch(self, watch_id: str) -> None:
        with self._state_lock:
            entry = self._watches.pop(watch_id, None)
            review_events = [ev for wid, ev in self._reviews.values() if wid == watch_id]
        for ev in review_events:
            ev.set()
        if not entry:
            return
        stop_event, tctx = entry
        stop_event.set()
        for fn in tctx._drain_cleanups():
            try:
                fn()
            except Exception:
                pass

    def _stop_all_watches(self) -> None:
        with self._state_lock:
            ids = list(self._watches.keys())
        for wid in ids:
            self._stop_watch(wid)

    def serve_forever(self) -> None:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue

            # Response to a host.* service call initiated by a worker thread.
            if "method" not in msg and "id" in msg:
                req_id = str(msg["id"])
                with self._state_lock:
                    slot = self._pending_host.pop(req_id, None)
                if slot is not None:
                    if "error" in msg and msg["error"] is not None:
                        err = msg["error"]
                        slot["ok"] = False
                        slot["error"] = err.get("message") if isinstance(err, dict) else str(err)
                    else:
                        slot["ok"] = True
                        slot["result"] = msg.get("result")
                    slot["event"].set()
                continue

            method = msg.get("method")
            params = msg.get("params") or {}
            if not isinstance(method, str):
                continue

            # Notification (no id)
            if "id" not in msg or msg["id"] is None:
                if method == "plugin.cancel":
                    exec_id = str(params.get("execId") or "")
                    with self._state_lock:
                        ev = self._executions.get(exec_id)
                    if ev is not None:
                        ev.set()
                elif method == "plugin.reviewClose":
                    pause_id = str(params.get("pauseId") or "")
                    with self._state_lock:
                        slot = self._reviews.get(pause_id)
                    if slot is not None:
                        slot[1].set()
                elif method == "plugin.triggerStop":
                    self._stop_watch(str(params.get("watchId") or ""))
                continue

            # Request from host: run on a worker thread so host.* calls never deadlock stdin.
            req_id = msg["id"]
            if method == "plugin.shutdown":
                self._handle_request(req_id, method, params)
                break
            worker = threading.Thread(
                target=self._handle_request,
                args=(req_id, method, params),
                daemon=True,
            )
            worker.start()

        self._stop_all_watches()


def serve_plugin(definition: Dict[str, Any], manifest_path: Optional[str] = None) -> None:
    """Start serving a BP Studio plugin over stdio NDJSON JSON-RPC 2.0."""
    if manifest_path is None:
        caller_file = sys.argv[0] if sys.argv else ""
        if caller_file:
            candidate = os.path.join(os.path.dirname(os.path.abspath(caller_file)), "manifest.json")
            if os.path.isfile(candidate):
                manifest_path = candidate
    PluginServer(definition, manifest_path=manifest_path).serve_forever()
