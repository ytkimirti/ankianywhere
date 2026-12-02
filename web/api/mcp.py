# Copyright: Ankitects Pty Ltd and contributors
# License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

"""MCP server: lets an AI assistant (Claude, ChatGPT, ...) read and manage the
user's Anki collection on AnkiWeb. Streamable HTTP transport, stateless, JSON
responses only.

POST /mcp-link  {hkey, endpoint}  -> {url}   (called by the app's Preferences)
POST /mcp/<token>                            (the MCP endpoint itself; a
                                              Bearer token on /mcp also works)
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import traceback
from typing import Any
from urllib.parse import parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "_vendor"))
sys.path.insert(0, HERE)

from anki.errors import NotFoundError  # noqa: E402

from _ankimcp import store, tokens  # noqa: E402
from _ankimcp.tools import TOOLS  # noqa: E402

VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
MAX_BODY = 4 * 1024 * 1024

INSTRUCTIONS = """These tools manage the user's Anki flashcards (their AnkiWeb collection).
Every call syncs with AnkiWeb first and after a change, so changes reach Anki on all their devices.
Call get_overview first to learn their decks, note types and field names.
Use Anki search syntax for queries. Field values are HTML.
Ask before deleting notes or decks, and before changes that touch many cards.
For a study session: study_next shows a card; show only the question, wait for the user's answer, reveal the answer, then answer_card with their rating."""


async def _body(receive) -> bytes:
    chunks, size = [], 0
    while True:
        msg = await receive()
        chunk = msg.get("body", b"")
        size += len(chunk)
        if size > MAX_BODY:
            raise ValueError("request too large")
        chunks.append(chunk)
        if not msg.get("more_body"):
            return b"".join(chunks)


async def _send(send, status: int, payload: Any = None, headers: list[tuple[bytes, bytes]] | None = None) -> None:
    body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode()
    hdrs = [(b"content-type", b"application/json"), (b"cache-control", b"no-store")] + (headers or [])
    await send({"type": "http.response.start", "status": status, "headers": hdrs})
    await send({"type": "http.response.body", "body": body})


def _token(scope: dict[str, Any], headers: dict[str, str]) -> str:
    query = parse_qs(scope.get("query_string", b"").decode())
    if query.get("token"):
        return query["token"][0]
    path = scope.get("path", "")
    if path.startswith("/mcp/"):
        return path[len("/mcp/") :].strip("/")
    auth = headers.get("authorization", "")
    return auth[7:].strip() if auth.lower().startswith("bearer ") else ""


def _result(id_: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": id_, "result": result}


def _error(id_: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": id_, "error": {"code": code, "message": message}}


async def _call_tool(grant: tokens.Grant, params: dict[str, Any]) -> dict[str, Any]:
    name = params.get("name")
    tool = TOOLS.get(name) if isinstance(name, str) else None
    if not tool:
        return {"content": [{"type": "text", "text": f"Unknown tool {params.get('name')!r}"}], "isError": True}
    try:
        args = tool.prepare(params.get("arguments") or {})
        out = await asyncio.to_thread(store.run, grant, lambda col: tool.fn(col, args), writes=tool.writes)
        text = json.dumps(out, ensure_ascii=False, default=str)
        return {"content": [{"type": "text", "text": text}], "isError": False}
    except store.UserError as err:
        return {"content": [{"type": "text", "text": str(err)}], "isError": True}
    except NotFoundError as err:
        # the backend's text suggests Check Database, which misleads here
        detail = str(err).rsplit(". ", 1)[-1]
        return {"content": [{"type": "text", "text": f"Not found: {detail}"}], "isError": True}
    except Exception as err:
        traceback.print_exc()
        return {"content": [{"type": "text", "text": f"{type(err).__name__}: {err}"}], "isError": True}


async def _handle(grant: tokens.Grant, msg: Any) -> dict[str, Any] | None:
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or "method" not in msg:
        return _error(msg.get("id") if isinstance(msg, dict) else None, -32600, "Invalid request")
    id_, method, params = msg.get("id"), msg["method"], msg.get("params") or {}
    if "id" not in msg:
        return None  # notification
    if not isinstance(params, dict):
        return _error(id_, -32602, "params must be an object")
    if method == "initialize":
        asked = params.get("protocolVersion")
        return _result(
            id_,
            {
                "protocolVersion": asked if asked in VERSIONS else VERSIONS[0],
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "anki-anywhere", "title": "Anki Anywhere", "version": "1.0.0"},
                "instructions": INSTRUCTIONS,
            },
        )
    if method == "ping":
        return _result(id_, {})
    if method == "tools/list":
        return _result(id_, {"tools": [t.describe() for t in TOOLS.values()]})
    if method == "tools/call":
        return _result(id_, await _call_tool(grant, params))
    if method in ("resources/list", "prompts/list"):
        return _result(id_, {method.split("/")[0]: []})
    return _error(id_, -32601, f"Method not found: {method}")


async def _link(scope, receive, send, headers: dict[str, str]) -> None:
    try:
        data = json.loads(await _body(receive))
        token = tokens.issue(str(data.get("hkey", "")), str(data.get("endpoint") or ""))
    except (ValueError, json.JSONDecodeError):
        await _send(send, 400, {"error": "invalid sync key or endpoint"})
        return
    host = headers.get("x-forwarded-host") or headers.get("host", "")
    await _send(send, 200, {"url": f"https://{host}/mcp/{token}"})


async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        while True:
            msg = await receive()
            if msg["type"] == "lifespan.startup":
                await send({"type": "lifespan.startup.complete"})
            elif msg["type"] == "lifespan.shutdown":
                await send({"type": "lifespan.shutdown.complete"})
                return
    if scope["type"] != "http":
        return
    headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
    method = scope["method"]
    query = parse_qs(scope.get("query_string", b"").decode())
    if query.get("action") == ["link"] or scope.get("path", "").rstrip("/").endswith("mcp-link"):
        if method != "POST":
            await _send(send, 405, {"error": "use POST"})
            return
        await _link(scope, receive, send, headers)
        return
    if method != "POST":
        # no server-initiated messages, so no SSE stream (allowed by the spec)
        await _send(send, 405, {"error": "this MCP endpoint accepts POST only"}, [(b"allow", b"POST")])
        return
    grant = tokens.read(_token(scope, headers))
    if not grant:
        await _send(send, 404, {"error": "unknown connection link; create one in Anki Anywhere's Preferences"})
        return
    try:
        payload = json.loads(await _body(receive))
    except (ValueError, json.JSONDecodeError):
        await _send(send, 400, _error(None, -32700, "Parse error"))
        return
    if isinstance(payload, list):
        replies = [r for r in [await _handle(grant, m) for m in payload] if r is not None]
        await _send(send, 200 if replies else 202, replies or None)
        return
    reply = await _handle(grant, payload)
    await _send(send, 202 if reply is None else 200, reply)
