# Copyright: Ankitects Pty Ltd and contributors
# License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

"""The tools an assistant gets: each one reads or changes the user's collection
through the same library desktop Anki uses."""

from __future__ import annotations

import html as html_lib
import json
import re
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from anki.cards import Card
from anki.collection import Collection
from anki.notes import Note
from anki.scheduler_pb2 import CardAnswer

from .store import UserError

MAX_FIELD = 400
MAX_ROWS = 500
SQL_SECONDS = 10

QUEUE = {-3: "buried", -2: "buried", -1: "suspended", 0: "new", 1: "learning", 2: "review", 3: "learning", 4: "preview"}


@dataclass
class Tool:
    name: str
    description: str
    schema: dict[str, Any]
    fn: Callable[[Collection, dict[str, Any]], Any]
    writes: bool = False
    destructive: bool = False

    def prepare(self, args: Any) -> dict[str, Any]:
        """Checks arguments against the schema, and repairs the shapes clients
        commonly send instead: JSON or space/comma separated strings for
        lists, numbers and booleans as strings."""
        if not isinstance(args, dict):
            raise UserError("arguments must be an object")
        props = self.schema.get("properties", {})
        out = {}
        for key, value in args.items():
            spec = props.get(key)
            if spec is None:
                raise UserError(f"unknown argument {key!r}; this tool takes {sorted(props)}")
            if value is not None:
                value = _coerce(key, spec, value)
                if "enum" in spec and value not in spec["enum"]:
                    raise UserError(f"{key} must be one of {spec['enum']}")
            out[key] = value
        missing = [key for key in self.schema.get("required", []) if out.get(key) is None]
        if missing:
            raise UserError(f"missing required argument(s): {', '.join(missing)}")
        return out

    def describe(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": {"type": "object", "additionalProperties": False, **self.schema},
            "annotations": {
                "readOnlyHint": not self.writes,
                "destructiveHint": self.destructive,
                "idempotentHint": False,
                "openWorldHint": False,
            },
        }


def _coerce(key: str, spec: dict[str, Any], value: Any) -> Any:
    kind = spec.get("type")
    if kind == "array" and isinstance(value, str):
        text = value.strip()
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, list):
            value = parsed
        elif spec.get("items", {}).get("type") == "object":
            raise UserError(f"{key} must be a list of objects")
        else:
            value = [part for part in re.split(r"[,\s]+", text) if part]
    if kind == "array" and not isinstance(value, list):
        raise UserError(f"{key} must be a list")
    items = spec.get("items", {})
    if kind == "array" and items.get("type") == "object" and "properties" in items:
        allowed = set(items["properties"])
        for i, item in enumerate(value):
            if not isinstance(item, dict):
                raise UserError(f"{key}[{i}] must be an object")
            unknown = sorted(set(item) - allowed)
            if unknown:
                raise UserError(f"{key}[{i}] has unknown key(s) {unknown}; allowed: {sorted(allowed)}")
            missing = [k for k in items.get("required", []) if item.get(k) is None]
            if missing:
                raise UserError(f"{key}[{i}] is missing {missing}")
    if kind == "array" and spec.get("items", {}).get("type") == "integer":
        try:
            return [int(item) for item in value]
        except (TypeError, ValueError):
            raise UserError(f"{key} must be a list of whole numbers") from None
    if kind == "integer":
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise UserError(f"{key} must be a whole number") from None
        if not number.is_integer():
            raise UserError(f"{key} must be a whole number")
        return int(number)
    if kind == "number":
        try:
            return float(value)
        except (TypeError, ValueError):
            raise UserError(f"{key} must be a number") from None
    if kind == "boolean" and isinstance(value, str):
        return value.strip().lower() in ("true", "1", "yes")
    if kind == "string" and not isinstance(value, str):
        return str(value)
    return value


TOOLS: dict[str, Tool] = {}


def tool(name: str, description: str, schema: dict[str, Any], *, writes: bool = False, destructive: bool = False):
    def register(fn: Callable[[Collection, dict[str, Any]], Any]):
        TOOLS[name] = Tool(name, description, schema, fn, writes, destructive)
        return fn

    return register


# Helpers
##########################################################################

IDS = {"type": "array", "items": {"type": "integer"}}
STRINGS = {"type": "array", "items": {"type": "string"}}


def _short(text: str, limit: int = MAX_FIELD) -> str:
    return text if len(text) <= limit else text[:limit] + f"... [{len(text) - limit} more characters]"


def _text(html: str) -> str:
    html = re.sub(r"<img[^>]*?src=[\"']?([^\"' >]+)[^>]*>", r"[image: \1]", html, flags=re.I)
    html = re.sub(r"<br\s*/?>|</(div|p|li|tr|h\d)>", "\n", html, flags=re.I)
    html = re.sub(r"<(style|script)[^>]*>.*?</\1>", "", html, flags=re.I | re.S)
    html = re.sub(r"<[^>]+>", "", html)
    text = html_lib.unescape(html)
    return re.sub(r"\n\s*\n+", "\n", text).strip()


def _deck_id(col: Collection, name: str, create: bool = False) -> int:
    """create also means cards go there, which a filtered deck can't take."""
    if not isinstance(name, str) or not name.strip():
        raise UserError("deck name can't be empty")
    did = col.decks.id_for_name(name)
    if did is None:
        if not create:
            raise UserError(f"No deck named {name!r}. Decks: {', '.join(d.name for d in col.decks.all_names_and_ids())}")
        did = col.decks.id(name, create=True)
    elif create and col.decks.get(did).get("dyn"):
        raise UserError(f"{name!r} is a filtered deck, which can't hold new or moved cards. Pick a normal deck.")
    return did


def _note_type(col: Collection, name: str):
    nt = col.models.by_name(name)
    if not nt:
        raise UserError(f"No note type named {name!r}. Note types: {', '.join(n.name for n in col.models.all_names_and_ids())}")
    return nt


def _card(col: Collection, card: Card) -> dict[str, Any]:
    out: dict[str, Any] = {
        "card_id": card.id,
        "note_id": card.nid,
        "deck": col.decks.name(card.did),
        "template": _template_name(card),
        "state": QUEUE.get(card.queue, str(card.queue)),
        "reviews": card.reps,
        "lapses": card.lapses,
    }
    if card.type == 2 or card.queue in (2, 3):
        out["interval_days"] = card.ivl
        out["due_in_days"] = card.due - col.sched.today if card.odid == 0 else card.odue - col.sched.today
    elif card.queue == 1:
        out["due_in_minutes"] = max(0, round((card.due - time.time()) / 60))
    elif card.type == 0:
        out["new_position"] = card.due
    if card.memory_state:
        out["stability_days"] = round(card.memory_state.stability, 1)
        out["difficulty"] = round(card.memory_state.difficulty, 2)
    elif card.factor:
        out["ease"] = card.factor / 1000
    if card.user_flag():
        out["flag"] = card.user_flag()
    return out


def _template_name(card: Card) -> str:
    try:
        return card.template()["name"]
    except Exception:
        return ""


def _note(col: Collection, note: Note, full: bool, cards: bool = True) -> dict[str, Any]:
    nt = note.note_type() or {}
    out: dict[str, Any] = {
        "note_id": note.id,
        "note_type": nt.get("name", ""),
        "fields": {k: (v if full else _short(v)) for k, v in note.items()},
        "tags": note.tags,
    }
    if cards:
        out["cards"] = [_card(col, c) for c in note.cards()]
    return out


# Empty id lists reach the backend as "every note" in some calls (find and
# replace), so callers return early when nothing matched.


def _card_ids(col: Collection, args: dict[str, Any]) -> list[int]:
    if args.get("card_ids"):
        # only ids that exist, so counts are real
        return list(col.find_cards("cid:" + ",".join(str(int(c)) for c in args["card_ids"])))
    if args.get("query"):
        return list(col.find_cards(args["query"]))
    raise UserError("Pass card_ids or query.")


def _note_ids(col: Collection, args: dict[str, Any]) -> list[int]:
    if args.get("note_ids"):
        return list(col.find_notes("nid:" + ",".join(str(int(n)) for n in args["note_ids"])))
    if args.get("query"):
        return list(col.find_notes(args["query"]))
    raise UserError("Pass note_ids or query.")


def _tags(value: Any) -> list[str]:
    """Tags as a list; clients also send one space-separated string, or a list
    encoded as a JSON string."""
    if value is None:
        return []
    if isinstance(value, str):
        text = value.strip()
        if text.startswith("["):
            try:
                return _tags(json.loads(text))
            except ValueError:
                pass
        return text.split()
    if isinstance(value, list):
        return [tag for item in value for tag in str(item).split()]
    raise UserError("tags must be a list of strings")


def _num(args: dict[str, Any], key: str, default: float) -> float:
    """An optional number; clients send null for "not given"."""
    value = args.get(key)
    if value is None:
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        raise UserError(f"{key} must be a number") from None


def _fill(note: Note, fields: dict[str, str] | list[str]) -> None:
    if isinstance(fields, list):
        if len(fields) > len(note.keys()):
            raise UserError(f"Too many fields: this note type has {note.keys()}")
        for i, value in enumerate(fields):
            note.fields[i] = "" if value is None else str(value)
        return
    for key, value in fields.items():
        if key not in note:
            raise UserError(f"No field {key!r}; this note type has {note.keys()}")
        note[key] = "" if value is None else str(value)


SEARCH_HELP = (
    "Anki search syntax: deck:Name (deck:\"A B\", deck:A::B), tag:x, note:\"Basic\", is:due, is:new, "
    "is:review, is:suspended, is:buried, flag:1, prop:ivl>=30, prop:lapses>3, rated:7, rated:1:1 "
    "(failed today), added:7, introduced:1, front:*text*, \"exact phrase\", re:regex, -negate, "
    "a OR b, (grouping). An empty query lists everything."
)


# Reading
##########################################################################


@tool("get_overview", "Start here. Lists every deck with today's new/learning/review counts, card and note totals, note types with their fields, the first 300 tags, and today's study summary.", {"properties": {}})
def get_overview(col: Collection, args: dict[str, Any]):
    decks = []

    def walk(node):
        for child in node.children:
            decks.append({
                "name": col.decks.name(child.deck_id),
                "deck_id": child.deck_id,
                "new": child.new_count,
                "learning": child.learn_count,
                "review": child.review_count,
                "cards": col.decks.card_count(child.deck_id, include_subdecks=False),
            })
            walk(child)

    walk(col.sched.deck_due_tree())
    tags = col.tags.all()
    return {
        "notes": col.note_count(),
        "cards": col.card_count(),
        "decks": decks,
        "note_types": [{"name": m["name"], "fields": [f["name"] for f in m["flds"]], "cloze": m["type"] == 1} for m in col.models.all()],
        "tags": tags[:300],
        "tags_total": len(tags),
        "studied_today": _text(col.studied_today()),
        "fsrs": bool(col.get_config("fsrs", False)),
    }


@tool(
    "search",
    "Finds notes (default) or cards with Anki search syntax. Fields are cut to 400 characters; use get_notes for full text. " + SEARCH_HELP,
    {
        "properties": {
            "query": {"type": "string"},
            "kind": {"type": "string", "enum": ["notes", "cards"], "default": "notes"},
            "limit": {"type": "integer", "default": 50, "maximum": MAX_ROWS},
            "offset": {"type": "integer", "default": 0},
        },
        "required": ["query"],
    },
)
def search(col: Collection, args: dict[str, Any]):
    limit = min(int(_num(args, "limit", 50)), MAX_ROWS)
    offset = int(_num(args, "offset", 0))
    limit = max(1, limit)
    offset = max(0, offset)
    if args.get("kind") == "cards":
        ids = col.find_cards(args["query"], order=True)
        items = []
        for cid in ids[offset : offset + limit]:
            card = col.get_card(cid)
            item = _card(col, card)
            item["question"] = _short(_text(card.question()), 200)
            items.append(item)
    else:
        ids = col.find_notes(args["query"])
        items = [_note(col, col.get_note(nid), full=False) for nid in ids[offset : offset + limit]]
    return {"total": len(ids), "offset": offset, "items": items}


@tool("get_notes", "Full field contents (HTML), tags and per-card scheduling for the given notes.", {"properties": {"note_ids": IDS}, "required": ["note_ids"]})
def get_notes(col: Collection, args: dict[str, Any]):
    return [_note(col, col.get_note(nid), full=True) for nid in args["note_ids"][:MAX_ROWS]]


@tool("card_history", "Review history and statistics for one card: every answer with date, rating, interval and time taken.", {"properties": {"card_id": {"type": "integer"}}, "required": ["card_id"]})
def card_history(col: Collection, args: dict[str, Any]):
    card = col.get_card(args["card_id"])
    rows = col.db.all("select id, ease, ivl, lastIvl, time, type from revlog where cid = ? order by id", card.id)
    kinds = {0: "learn", 1: "review", 2: "relearn", 3: "filtered", 4: "manual", 5: "rescheduled"}
    out = _card(col, card)
    out["question"] = _short(_text(card.question()), 300)
    out["added"] = time.strftime("%Y-%m-%d", time.gmtime(card.nid / 1000))
    out["history"] = [
        {
            "date": time.strftime("%Y-%m-%d %H:%M", time.gmtime(r[0] / 1000)),
            "rating": {0: "manual", 1: "again", 2: "hard", 3: "good", 4: "easy"}.get(r[1], r[1]),
            "interval_days": r[2] if r[2] >= 0 else round(-r[2] / 86400, 3),
            "seconds": round(r[4] / 1000, 1),
            "kind": kinds.get(r[5], r[5]),
        }
        for r in rows
    ]
    return out


@tool(
    "review_stats",
    "Reviews per day for the last N days: count, minutes spent, and review_retention (share of review-card answers that were not Again). Optionally limited to cards matching a search.",
    {"properties": {"days": {"type": "integer", "default": 30, "maximum": 3650}, "query": {"type": "string"}}},
)
def review_stats(col: Collection, args: dict[str, Any]):
    days = max(1, min(int(_num(args, "days", 30)), 3650))
    cutoff = (col.sched.day_cutoff - days * 86400) * 1000
    where = ""
    if args.get("query"):
        cids = col.find_cards(args["query"])
        if not cids:
            return {"total_reviews": 0, "days_studied": 0, "per_day": [], "note": "no cards match"}
        where = f" and cid in ({','.join(str(c) for c in cids)})"
    rows = col.db.all(
        f"""select (? - id/1000 - 1) / 86400 as day, count(), sum(time)/1000,
        sum(case when type=1 and ease>1 then 1 else 0 end), sum(case when type=1 then 1 else 0 end)
        from revlog where id > ? and ease > 0 {where} group by day order by day""",
        col.sched.day_cutoff,
        cutoff,
    )
    per_day = [
        {
            "days_ago": int(r[0]),
            "reviews": r[1],
            "minutes": round((r[2] or 0) / 60, 1),
            "review_retention": round(r[3] / r[4], 3) if r[4] else None,
        }
        for r in rows
    ]
    total = sum(d["reviews"] for d in per_day)
    return {"total_reviews": total, "days_studied": len(per_day), "per_day": per_day}


def _cell(value: Any) -> Any:
    if isinstance(value, str):
        return _short(value, 300)
    if isinstance(value, bytes):
        return f"<{len(value)} bytes of binary data>"
    return value


SQL_HELP = (
    "Tables: notes(id, mid=note type id, mod, tags, flds = fields joined by \\x1f, sfld), "
    "cards(id, nid, did, ord, type 0new/1learn/2review/3relearn, queue -3..4, due, ivl, factor, reps, lapses, flags, odue, odid), "
    "revlog(id = ms timestamp, cid, ease 1-4, ivl, lastIvl, factor, time ms, type), decks(id, name), notetypes(id, name), "
    "fields(ntid, ord, name), tags(tag). Deck names use \\x1f between levels."
)


@tool("sql_query", "Runs one read-only SQL SELECT against the collection database, for questions the other tools can't answer. Returns at most 500 rows. " + SQL_HELP, {"properties": {"sql": {"type": "string"}}, "required": ["sql"]})
def sql_query(col: Collection, args: dict[str, Any]):
    conn = sqlite3.connect(f"file:{col.path}?mode=ro", uri=True)
    try:
        conn.execute("pragma query_only = 1")
        # no single value (a randomblob(), a huge concatenation) may eat the instance's memory
        conn.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 2_000_000)
        conn.create_collation("unicase", lambda a, b: (a.casefold() > b.casefold()) - (a.casefold() < b.casefold()))
        allowed = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}

        def authorize(action, *_):
            return sqlite3.SQLITE_OK if action in allowed else sqlite3.SQLITE_DENY

        conn.set_authorizer(authorize)
        give_up = time.time() + SQL_SECONDS
        conn.set_progress_handler(lambda: int(time.time() > give_up), 10_000)
        try:
            cur = conn.execute(args["sql"])
        except sqlite3.Error as err:
            raise UserError(f"SQL error: {err}") from err
        try:
            rows = cur.fetchmany(MAX_ROWS + 1)
        except sqlite3.OperationalError as err:
            raise UserError(f"SQL error (queries stop after {SQL_SECONDS}s): {err}") from err
        columns = [d[0] for d in cur.description or []]
        return {
            "columns": columns,
            "rows": [[_cell(v) for v in row] for row in rows[:MAX_ROWS]],
            "truncated": len(rows) > MAX_ROWS,
        }
    finally:
        conn.close()


# Changing notes
##########################################################################


@tool(
    "add_notes",
    "Adds notes (flashcards). Missing decks are created. fields is an object keyed by field name (or a list in field order); values are HTML. Cloze notes use {{c1::answer}} in the Text field. Duplicates of an existing first field are skipped unless allow_duplicates is true.",
    {
        "properties": {
            "notes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "deck": {"type": "string"},
                        "note_type": {"type": "string", "default": "Basic"},
                        "fields": {"anyOf": [{"type": "object", "additionalProperties": {"type": "string"}}, STRINGS]},
                        "tags": STRINGS,
                    },
                    "required": ["deck", "fields"],
                },
            },
            "allow_duplicates": {"type": "boolean", "default": False},
        },
        "required": ["notes"],
    },
    writes=True,
)
def add_notes(col: Collection, args: dict[str, Any]):
    results = []
    for spec in args["notes"]:
        try:
            if not isinstance(spec, dict) or not isinstance(spec.get("deck"), str) or not spec["deck"].strip():
                raise UserError("each note needs a deck name")
            if not isinstance(spec.get("fields"), (dict, list)):
                raise UserError("fields must be an object keyed by field name, or a list")
            note = col.new_note(_note_type(col, spec.get("note_type") or "Basic"))
            _fill(note, spec["fields"])
            note.tags = _tags(spec.get("tags"))
            state = note.fields_check()
            if state == 4:
                raise UserError("{{c1::...}} only works in a Cloze note type; set note_type to Cloze")
            if state == 5 and not note.cloze_numbers_in_fields():
                # Anki returns 5 (a cloze outside the cloze field) before its other checks
                state = 3
            if state == 1 or not note.fields[0].strip():
                raise UserError("the first field is empty")
            if state == 2 and not args.get("allow_duplicates"):
                raise UserError("a note with this first field already exists")
            if state == 3:
                raise UserError("cloze note has no {{c1::...}} deletion in its cloze field")
            col.add_note(note, _deck_id(col, spec["deck"], create=True))
            results.append({"note_id": note.id, "cards": len(note.card_ids())})
        except Exception as err:  # one bad note must not undo the others
            results.append({"error": str(err) if isinstance(err, UserError) else f"{type(err).__name__}: {err}"})
    return {"added": sum(1 for r in results if "note_id" in r), "results": results}


@tool(
    "update_notes",
    "Edits notes: set some fields (object keyed by field name, HTML values), replace all tags with tags, or add_tags/remove_tags. Fields you leave out are kept.",
    {
        "properties": {
            "notes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "note_id": {"type": "integer"},
                        "fields": {"type": "object", "additionalProperties": {"type": "string"}},
                        "tags": STRINGS,
                        "add_tags": STRINGS,
                        "remove_tags": STRINGS,
                    },
                    "required": ["note_id"],
                },
            }
        },
        "required": ["notes"],
    },
    writes=True,
)
def update_notes(col: Collection, args: dict[str, Any]):
    notes: dict[int, Note] = {}
    originals: dict[int, tuple[list[str], list[str]]] = {}
    for spec in args["notes"]:
        if not isinstance(spec, dict) or spec.get("note_id") is None:
            raise UserError("each item needs a note_id")
        nid = int(spec["note_id"])
        # the same note listed twice gets both edits
        note = notes.get(nid)
        if note is None:
            note = notes[nid] = col.get_note(nid)
            originals[nid] = (list(note.fields), sorted(note.tags))
        if spec.get("fields"):
            if not isinstance(spec["fields"], dict):
                raise UserError("fields must be an object keyed by field name")
            _fill(note, spec["fields"])
        if spec.get("tags") is not None:
            note.tags = _tags(spec["tags"])
        for tag in _tags(spec.get("add_tags")):
            note.add_tag(tag)
        for tag in _tags(spec.get("remove_tags")):
            note.remove_tag(tag)
    changed = [n for n in notes.values() if (n.fields, sorted(n.tags)) != originals[n.id]]
    if changed:
        col.update_notes(changed)
    return {"updated": len(changed), "unchanged": len(notes) - len(changed)}


@tool("delete_notes", "Deletes notes and all their cards and review history. Confirm with the user first.", {"properties": {"note_ids": IDS}, "required": ["note_ids"]}, writes=True, destructive=True)
def delete_notes(col: Collection, args: dict[str, Any]):
    nids = _note_ids(col, args) if args["note_ids"] else []
    if not nids:
        return {"deleted_notes": 0, "deleted_cards": 0}
    return {"deleted_notes": len(nids), "deleted_cards": col.remove_notes(nids).count}


@tool(
    "find_replace",
    "Find and replace text in the fields of notes matching note_ids or a search query. Optionally only in one field, with a regex.",
    {
        "properties": {
            "note_ids": IDS,
            "query": {"type": "string"},
            "find": {"type": "string"},
            "replace": {"type": "string"},
            "field": {"type": "string"},
            "regex": {"type": "boolean", "default": False},
            "match_case": {"type": "boolean", "default": False},
        },
        "required": ["find", "replace"],
    },
    writes=True,
)
def find_replace(col: Collection, args: dict[str, Any]):
    if not args["find"]:
        # an empty pattern matches between every character
        raise UserError("find can't be empty. To set whole fields, use update_notes.")
    nids = _note_ids(col, args)
    if not nids:
        return {"changed_notes": 0, "note": "no notes matched"}
    out = col.find_and_replace(
        note_ids=nids,
        search=args["find"],
        replacement=args["replace"],
        regex=bool(args.get("regex")),
        field_name=args.get("field") or None,
        match_case=bool(args.get("match_case")),
    )
    return {"changed_notes": out.count}


# Cards and scheduling
##########################################################################


@tool(
    "change_cards",
    "Acts on cards picked by card_ids or a search query. Actions: suspend, unsuspend, bury, unbury, forget (reset to new, keeping history), set_due (value like \"0\" today, \"3\", \"3-7\", \"5!\" also sets interval), move (value = deck name, created if missing), flag (value 0-7; 0 removes).",
    {
        "properties": {
            "action": {"type": "string", "enum": ["suspend", "unsuspend", "bury", "unbury", "forget", "set_due", "move", "flag"]},
            "card_ids": IDS,
            "query": {"type": "string"},
            "value": {"type": "string"},
        },
        "required": ["action"],
    },
    writes=True,
)
def change_cards(col: Collection, args: dict[str, Any]):
    cids = _card_ids(col, args)
    if not cids:
        return {"changed": 0}
    action, value = args["action"], args.get("value")
    if action == "suspend":
        col.sched.suspend_cards(cids)
    elif action == "unsuspend":
        col.sched.unsuspend_cards(cids)
    elif action == "bury":
        col.sched.bury_cards(cids)
    elif action == "unbury":
        col.sched.unbury_cards(cids)
    elif action == "forget":
        col.sched.schedule_cards_as_new(cids, restore_position=True, reset_counts=False)
    elif action == "set_due":
        if not value or not re.fullmatch(r"\d+(-\d+)?!?", value):
            raise UserError("set_due needs value like 0, 3, 3-7 or 5!")
        col.sched.set_due_date(cids, value)
    elif action == "move":
        if not value:
            raise UserError("move needs value = deck name")
        col.set_deck(cids, _deck_id(col, value, create=True))
    elif action == "flag":
        if value not in [str(i) for i in range(8)]:
            raise UserError("flag needs value 0-7")
        col.set_user_flag_for_cards(int(value), cids)
    return {"changed": len(cids)}


# Decks and tags
##########################################################################


@tool(
    "manage_decks",
    "Deck actions: create (name), rename (name, new_name; use A::B for subdecks), delete (name; deletes its cards too, confirm with the user first), options (name; shows daily limits and preset), set_limits (name, new_per_day and/or reviews_per_day; by default only for this deck, or scope \"preset\" to change the preset every deck in decks_using_preset shares).",
    {
        "properties": {
            "action": {"type": "string", "enum": ["create", "rename", "delete", "options", "set_limits"]},
            "name": {"type": "string"},
            "new_name": {"type": "string"},
            "new_per_day": {"type": "integer"},
            "reviews_per_day": {"type": "integer"},
            "scope": {"type": "string", "enum": ["deck", "preset"], "default": "deck"},
        },
        "required": ["action", "name"],
    },
    writes=True,
    destructive=True,
)
def manage_decks(col: Collection, args: dict[str, Any]):
    action, name = args["action"], args["name"]
    if action == "create":
        return {"deck_id": _deck_id(col, name, create=True)}
    did = _deck_id(col, name)
    if action == "rename":
        if not args.get("new_name"):
            raise UserError("rename needs new_name")
        if col.decks.id_for_name(args["new_name"]) not in (None, did):
            raise UserError(
                f"A deck named {args['new_name']!r} already exists. To merge, move the cards with "
                "change_cards (action move), then delete the empty deck."
            )
        col.decks.rename(did, args["new_name"])
        return {"renamed": True}
    if action == "delete":
        return {"deleted_cards": col.decks.remove([did]).count}
    if col.decks.get(did).get("dyn"):
        raise UserError(f"{name!r} is a filtered deck, which has no daily limits or preset.")
    conf = col.decks.config_dict_for_deck_id(did)
    if action == "set_limits":
        new, rev = args.get("new_per_day"), args.get("reviews_per_day")
        if new is None and rev is None:
            raise UserError("set_limits needs new_per_day and/or reviews_per_day")
        if any(v is not None and v < 0 for v in (new, rev)):
            raise UserError("limits can't be negative")
        if args.get("scope") == "preset":
            if new is not None:
                conf["new"]["perDay"] = int(new)
            if rev is not None:
                conf["rev"]["perDay"] = int(rev)
            col.decks.update_config(conf)
        else:
            deck = col.decks.get(did)
            if new is not None:
                deck["newLimit"] = int(new)
            if rev is not None:
                deck["reviewLimit"] = int(rev)
            col.decks.save(deck)
    deck = col.decks.get(did)
    shared = [d.name for d in col.decks.all_names_and_ids() if col.decks.config_dict_for_deck_id(d.id)["id"] == conf["id"]]
    return {
        "preset": conf["name"],
        "preset_new_per_day": conf["new"]["perDay"],
        "preset_reviews_per_day": conf["rev"]["perDay"],
        "deck_new_per_day": deck.get("newLimit"),
        "deck_reviews_per_day": deck.get("reviewLimit"),
        "decks_using_preset": shared,
    }


@tool(
    "manage_tags",
    "Tag actions: add or remove (tags on notes from note_ids or query), rename (tag -> new_name, also renames child tags), delete (removes tags from every note), clear_unused. AnkiWeb doesn't sync removals from the list of tag names, so a deleted tag's name can reappear in get_overview while no note carries it.",
    {
        "properties": {
            "action": {"type": "string", "enum": ["add", "remove", "rename", "delete", "clear_unused"]},
            "tags": STRINGS,
            "note_ids": IDS,
            "query": {"type": "string"},
            "tag": {"type": "string"},
            "new_name": {"type": "string"},
        },
        "required": ["action"],
    },
    writes=True,
)
def manage_tags(col: Collection, args: dict[str, Any]):
    action = args["action"]
    tags = " ".join(_tags(args.get("tags")))
    if action in ("add", "remove"):
        if not tags:
            raise UserError("pass tags")
        nids = _note_ids(col, args)
        if not nids:
            return {"changed_notes": 0, "note": "no notes matched"}
        fn = col.tags.bulk_add if action == "add" else col.tags.bulk_remove
        return {"changed_notes": fn(nids, tags).count}
    if action == "rename":
        if not args.get("tag") or not args.get("new_name"):
            raise UserError("rename needs tag and new_name")
        return {"changed_notes": col.tags.rename(args["tag"], args["new_name"]).count}
    if action == "delete":
        if not tags:
            raise UserError("pass tags")
        return {"changed_notes": col.tags.remove(tags).count}
    return {"removed": col.tags.clear_unused_tags().count}


# Studying
##########################################################################


def _buttons(col: Collection, states) -> dict[str, str]:
    labels = [label.replace("\u2068", "").replace("\u2069", "") for label in col.sched.describe_next_states(states)]
    return dict(zip(["again", "hard", "good", "easy"], labels))


@tool(
    "study_next",
    "Gets the next card due for review in a deck (or the current deck), as plain text: question, answer, and the next interval each rating would give. Show the question, let the user answer, then call answer_card.",
    {"properties": {"deck": {"type": "string"}}},
)
def study_next(col: Collection, args: dict[str, Any]):
    previous = col.decks.get_current_id()
    if args.get("deck") and _deck_id(col, args["deck"]) != previous:
        # the queue follows the current deck; put the user's choice back after
        col.decks.select(_deck_id(col, args["deck"]))
    try:
        queued = col.sched.get_queued_cards(fetch_limit=1)
        current = col.decks.get_current_id()
    finally:
        if col.decks.get_current_id() != previous:
            col.decks.select(previous)
    remaining = {"new": queued.new_count, "learning": queued.learning_count, "review": queued.review_count}
    if not queued.cards:
        return {"done": True, "deck": col.decks.name(current), "remaining": remaining}
    top = queued.cards[0]
    card = Card(col, backend_card=top.card)
    question = card.question()
    answer = card.answer()
    answer = re.split(r"<hr id=answer>", answer, maxsplit=1)[-1]
    return {
        "card_id": card.id,
        "deck": col.decks.name(card.did),
        "question": _text(question),
        "answer": _text(answer),
        "intervals": _buttons(col, top.states),
        "remaining": remaining,
    }


@tool(
    "answer_card",
    "Records the user's answer to a card from study_next, exactly like pressing a button in Anki: rating 1 again, 2 hard, 3 good, 4 easy.",
    {
        "properties": {
            "card_id": {"type": "integer"},
            "rating": {"type": "integer", "enum": [1, 2, 3, 4]},
            "seconds": {"type": "number", "default": 10, "description": "How long the user took to answer"},
        },
        "required": ["card_id", "rating"],
    },
    writes=True,
)
def answer_card(col: Collection, args: dict[str, Any]):
    card = col.get_card(args["card_id"])
    if card.queue < 0:
        raise UserError("This card is suspended or buried.")
    states = col._backend.get_scheduling_states(card.id)
    rating = int(args["rating"])
    new_state = {1: states.again, 2: states.hard, 3: states.good, 4: states.easy}[rating]
    col.sched.answer_card(
        CardAnswer(
            card_id=card.id,
            current_state=states.current,
            new_state=new_state,
            rating=rating - 1,
            answered_at_millis=int(time.time() * 1000),
            milliseconds_taken=int(min(max(_num(args, "seconds", 10), 1), 60) * 1000),
        )
    )
    after = col.get_card(card.id)
    return {"answered": True, "card": _card(col, after)}
