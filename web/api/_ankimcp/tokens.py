# Copyright: Ankitects Pty Ltd and contributors
# License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

"""Connection links carry the user's AnkiWeb sync key, encrypted with a key only
the server holds, so the server keeps no list of users or keys."""

from __future__ import annotations

import base64
import json
import os
import re
import time
from dataclasses import dataclass

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

PREFIX = "aa1_"
ENDPOINT = re.compile(r"^https://([a-z0-9-]+\.)?ankiweb\.net/[a-zA-Z0-9/_-]*$")


@dataclass
class Grant:
    hkey: str
    endpoint: str  # empty for AnkiWeb's default server


def _key() -> bytes:
    raw = os.environ.get("MCP_TOKEN_KEY", "")
    key = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)) if raw else b""
    if len(key) != 32:
        raise RuntimeError("MCP_TOKEN_KEY must be 32 bytes, base64url encoded")
    return key


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def valid_endpoint(endpoint: str) -> bool:
    return endpoint == "" or bool(ENDPOINT.match(endpoint))


def issue(hkey: str, endpoint: str) -> str:
    if not hkey or len(hkey) > 512 or not valid_endpoint(endpoint):
        raise ValueError("invalid sync key or endpoint")
    nonce = os.urandom(12)
    payload = json.dumps({"k": hkey, "e": endpoint, "t": int(time.time())}).encode()
    return PREFIX + _b64(nonce + AESGCM(_key()).encrypt(nonce, payload, PREFIX.encode()))


def read(token: str) -> Grant | None:
    if not token.startswith(PREFIX) or len(token) > 2048:
        return None
    try:
        raw = token[len(PREFIX) :]
        data = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
        payload = json.loads(AESGCM(_key()).decrypt(data[:12], data[12:], PREFIX.encode()))
    except Exception:
        return None
    endpoint = payload.get("e", "")
    if not isinstance(payload.get("k"), str) or not valid_endpoint(endpoint):
        return None
    return Grant(hkey=payload["k"], endpoint=endpoint)
