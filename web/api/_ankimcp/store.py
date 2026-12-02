# Copyright: Ankitects Pty Ltd and contributors
# License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

"""The server keeps a copy of each user's collection and syncs it with AnkiWeb
around every tool call, the way a desktop Anki would. AnkiWeb stays the source
of truth: a cold instance downloads the collection again (a 21k-note collection
takes under a second), and instances working at once merge through AnkiWeb
like separate devices.

A copy never keeps changes AnkiWeb lacks past the end of a call: when a change
can't be sent, or a tool fails partway, the copy is thrown away, which undoes
the change, and the assistant is told nothing changed. So an instance that is
frozen, killed, or drops a user from its cache loses nothing."""

from __future__ import annotations

import hashlib
import os
import random
import shutil
import tempfile
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TypeVar

from anki.collection import Collection
from anki.errors import NetworkError, SyncError, SyncErrorKind
from anki.sync_pb2 import SyncAuth, SyncCollectionResponse

from .tokens import Grant

ROOT = os.environ.get("ANKIMCP_DIR", "/tmp/ankimcp")
# copies kept per instance; large collections take 100+ MB of the ~500 MB /tmp
MAX_OPEN = 4
Changes = SyncCollectionResponse.ChangesRequired

# Seconds each step may spend retrying, so a call answers inside the
# function's 120s limit (vercel.json) instead of timing out mid-change; an
# attempt that starts near its deadline can still run IO_TIMEOUT past it.
LOCK_WAIT = 10
SYNC_BEFORE = 15
SYNC_AFTER = 25
IO_TIMEOUT = 20

# AnkiWeb's answers that clear up on their own: another device is syncing, or
# a server hiccup (rslib's Conflict and ServerError, as their English text)
RETRYABLE = ("Only one copy of Anki can sync", "AnkiWeb encountered a problem")

T = TypeVar("T")


class UserError(Exception):
    """A failure the assistant should read and act on."""


@dataclass
class Entry:
    uid: str
    folder: str  # unique to this copy, so a newer copy of the same user never shares it
    col: Collection
    auth: SyncAuth
    closed: bool = False
    # a send to AnkiWeb broke mid-way during this call, so it may have landed
    network_failed: bool = False
    lock: threading.Lock = field(default_factory=threading.Lock)


_entries: OrderedDict[str, Entry] = OrderedDict()
_entries_lock = threading.Lock()


def _user_id(grant: Grant) -> str:
    return hashlib.sha256(grant.hkey.encode()).hexdigest()[:24]


def _entry(grant: Grant) -> Entry:
    uid = _user_id(grant)
    evicted: list[Entry] = []
    with _entries_lock:
        entry = _entries.get(uid)
        if entry:
            _entries.move_to_end(uid)
            return entry
        os.makedirs(ROOT, exist_ok=True)
        folder = tempfile.mkdtemp(prefix=f"{uid}-", dir=ROOT)
        col = Collection(os.path.join(folder, "collection.anki2"))
        auth = SyncAuth(hkey=grant.hkey, endpoint=grant.endpoint or None, io_timeout_secs=IO_TIMEOUT)
        entry = _entries[uid] = Entry(uid=uid, folder=folder, col=col, auth=auth)
        while len(_entries) > MAX_OPEN:
            evicted.append(_entries.popitem(last=False)[1])
    # a call may hold an evicted copy's lock through a long sync, so close it
    # once that call ends, without making this request wait
    for old in evicted:
        threading.Thread(target=_close_when_free, args=(old,), daemon=True).start()
    return entry


def _close_when_free(entry: Entry) -> None:
    with entry.lock:
        _close(entry)


def _close(entry: Entry) -> None:
    """Throws the copy away. Callers hold entry.lock."""
    if entry.closed:
        return
    entry.closed = True
    with _entries_lock:
        if _entries.get(entry.uid) is entry:
            del _entries[entry.uid]
    try:
        entry.col.close()
    except Exception:
        pass
    shutil.rmtree(entry.folder, ignore_errors=True)


def _retryable(err: Exception) -> bool:
    return isinstance(err, NetworkError) or (
        isinstance(err, SyncError) and err.kind != SyncErrorKind.AUTH and any(text in str(err) for text in RETRYABLE)
    )


def _sync_once(entry: Entry, deadline: float) -> SyncCollectionResponse:
    delay = 0.5
    while True:
        try:
            return entry.col.sync_collection(entry.auth, False)
        except (SyncError, NetworkError) as err:
            if isinstance(err, NetworkError):
                entry.network_failed = True
            if isinstance(err, SyncError) and err.kind == SyncErrorKind.AUTH:
                raise UserError(
                    "AnkiWeb rejected this connection's login (the password may have changed). "
                    "Create a new link in Anki Anywhere: Preferences > Synchronization > AI assistants."
                ) from err
            # random waits, so copies on other instances don't keep colliding
            wait = random.uniform(0.2, delay)
            if not _retryable(err) or time.time() + wait > deadline:
                raise
            print(f"sync retry in {wait:.1f}s: {err}", flush=True)
            time.sleep(wait)
            delay = min(delay * 1.7, 5)


def _full_sync(entry: Entry, upload: bool) -> None:
    entry.col.close_for_full_sync()
    try:
        entry.col.full_upload_or_download(auth=entry.auth, server_usn=None, upload=upload)
    finally:
        entry.col.reopen(after_full_sync=True)


class _Stale(Exception):
    """AnkiWeb wants this copy uploaded over an emptied collection."""


def _sync(entry: Entry, seconds: float) -> bool:
    """Brings the copy level with AnkiWeb, sending local changes. False when
    AnkiWeb forced a full download, which drops local changes."""
    out = _sync_once(entry, time.time() + seconds)
    if out.new_endpoint:
        entry.auth.endpoint = out.new_endpoint
    if out.required in (Changes.NO_CHANGES, Changes.NORMAL_SYNC):
        return True
    if out.required == Changes.FULL_UPLOAD:
        # AnkiWeb's collection lost its cards while this copy still has some;
        # uploading would bring back what the user emptied, so start over
        raise _Stale()
    # FULL_DOWNLOAD (this copy is new), or FULL_SYNC after another device
    # changed the collection's structure: this copy never makes such changes,
    # so AnkiWeb's side wins
    _full_sync(entry, upload=False)
    return False


def _locked_entry(grant: Grant) -> Entry:
    deadline = time.time() + LOCK_WAIT
    while True:
        entry = _entry(grant)
        if not entry.lock.acquire(timeout=max(0.1, deadline - time.time())):
            raise UserError("Another request for this account is still running. Nothing was changed; retry shortly.")
        if not entry.closed:
            return entry
        entry.lock.release()  # thrown away while we waited


def run(grant: Grant, fn: Callable[[Collection], T], *, writes: bool) -> T:
    for attempt in range(2):
        entry = _locked_entry(grant)
        try:
            return _run_locked(entry, fn, writes)
        except _Stale:
            _close(entry)
            if attempt:
                raise UserError("AnkiWeb asked this server to upload over your collection, which it never does. Nothing was changed.")
        finally:
            entry.lock.release()
    raise AssertionError("unreachable")


def _run_locked(entry: Entry, fn: Callable[[Collection], T], writes: bool) -> T:
    entry.network_failed = False
    try:
        _sync(entry, SYNC_BEFORE)
    except _Stale:
        raise
    except Exception as err:
        if isinstance(err, UserError):
            raise
        _close(entry)
        raise UserError(f"Couldn't sync with AnkiWeb, so nothing was changed: {err}") from err
    if not writes:
        return fn(entry.col)
    try:
        result = fn(entry.col)
    except Exception:
        # a tool that fails partway must not leave half its changes behind
        _close(entry)
        raise
    entry.network_failed = False
    try:
        synced = _sync(entry, SYNC_AFTER)
    except Exception as err:
        _close(entry)
        if entry.network_failed:
            # the connection broke, maybe after AnkiWeb took the change
            raise UserError(
                f"The connection to AnkiWeb broke while saving ({err}), so the change may or may not "
                "have been saved. Check (for example with search) before retrying."
            ) from err
        raise UserError(
            f"AnkiWeb didn't accept the change ({err}), so it was NOT saved and nothing changed. "
            "Wait a little and retry."
        ) from err
    if not synced:
        raise UserError(
            "Another device changed your collection's structure at the same time, so AnkiWeb "
            "asked for a full sync and this change was dropped. Check the collection and retry."
        )
    return result
