# Copyright: Ankitects Pty Ltd and contributors
# License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

"""The server keeps a copy of each user's collection and syncs it with AnkiWeb
around every tool call, the way a desktop Anki would. AnkiWeb stays the source
of truth: a cold instance downloads the collection again (a 21k-note collection
takes under a second), and two instances working at once merge through AnkiWeb
like two devices."""

from __future__ import annotations

import hashlib
import os
import shutil
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TypeVar

from anki.collection import Collection
from anki.errors import SyncError, SyncErrorKind
from anki.sync_pb2 import SyncAuth, SyncCollectionResponse

from .tokens import Grant

ROOT = os.environ.get("ANKIMCP_DIR", "/tmp/ankimcp")
MAX_OPEN = 8
# seconds between attempts while AnkiWeb is busy with another device; about 30s in all
RETRY_DELAYS = [0.5, 1, 2, 3, 5, 8, 10]
Changes = SyncCollectionResponse.ChangesRequired

T = TypeVar("T")


class UserError(Exception):
    """A failure the assistant should read and act on."""


@dataclass
class Entry:
    col: Collection
    auth: SyncAuth
    lock: threading.Lock = field(default_factory=threading.Lock)


_entries: OrderedDict[str, Entry] = OrderedDict()
_entries_lock = threading.Lock()


def _user_id(grant: Grant) -> str:
    return hashlib.sha256(grant.hkey.encode()).hexdigest()[:24]


def _entry(grant: Grant) -> Entry:
    uid = _user_id(grant)
    with _entries_lock:
        entry = _entries.get(uid)
        if entry:
            _entries.move_to_end(uid)
            return entry
        folder = os.path.join(ROOT, uid)
        # a copy left by an earlier process may be mid-write; AnkiWeb has everything
        shutil.rmtree(folder, ignore_errors=True)
        os.makedirs(folder)
        col = Collection(os.path.join(folder, "collection.anki2"))
        auth = SyncAuth(hkey=grant.hkey, endpoint=grant.endpoint or None, io_timeout_secs=30)
        entry = _entries[uid] = Entry(col=col, auth=auth)
        while len(_entries) > MAX_OPEN:
            old_uid, old = _entries.popitem(last=False)
            with old.lock:
                old.col.close()
            shutil.rmtree(os.path.join(ROOT, old_uid), ignore_errors=True)
        return entry


def _full_sync(entry: Entry, upload: bool) -> None:
    entry.col.close_for_full_sync()
    try:
        entry.col.full_upload_or_download(auth=entry.auth, server_usn=None, upload=upload)
    finally:
        entry.col.reopen(after_full_sync=True)


def _sync_once(entry: Entry) -> SyncCollectionResponse:
    """AnkiWeb turns a sync away while another device (the user's phone, or
    another instance of this server) is syncing, so retry for a while."""
    delays = RETRY_DELAYS
    while True:
        try:
            return entry.col.sync_collection(entry.auth, False)
        except SyncError as err:
            if err.kind == SyncErrorKind.AUTH:
                raise UserError(
                    "AnkiWeb rejected this connection's login (the password may have changed). "
                    "Create a new link in Anki Anywhere: Preferences > Syncing > AI assistants."
                ) from err
            if not delays:
                raise
            print(f"sync retry after: {err}", flush=True)
            time.sleep(delays[0])
            delays = delays[1:]


def _sync(entry: Entry) -> bool:
    """Brings the copy level with AnkiWeb, sending local changes. False when
    AnkiWeb forced a full download, which drops local changes."""
    out = _sync_once(entry)
    if out.new_endpoint:
        entry.auth.endpoint = out.new_endpoint
    if out.required in (Changes.NO_CHANGES, Changes.NORMAL_SYNC):
        return True
    if out.required == Changes.FULL_UPLOAD:
        # AnkiWeb holds no collection yet, so this copy becomes the first one
        _full_sync(entry, upload=True)
        return True
    # FULL_DOWNLOAD, or FULL_SYNC after another device changed the collection's
    # structure: this copy never makes such changes, so AnkiWeb's side wins
    _full_sync(entry, upload=False)
    return False


def run(grant: Grant, fn: Callable[[Collection], T], *, writes: bool) -> T:
    entry = _entry(grant)
    with entry.lock:
        try:
            _sync(entry)
        except SyncError as err:
            raise UserError(f"Syncing with AnkiWeb failed, nothing was changed: {err}") from err
        result = fn(entry.col)
        if not writes:
            return result
        try:
            synced = _sync(entry)
        except SyncError as err:
            raise UserError(
                f"The change was made but could not be sent to AnkiWeb yet ({err}). It is sent with the "
                "next request, so do not repeat it; call get_overview in a minute to send it."
            ) from err
        if not synced:
            raise UserError(
                "Another device changed your collection's structure at the same time, so AnkiWeb "
                "asked for a full sync and this change was dropped. Check the collection and retry."
            )
        return result
