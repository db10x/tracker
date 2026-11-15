import hashlib
import json
import re
from collections.abc import Sequence
from datetime import date, datetime
from decimal import Decimal

VOLATILE_NOTE_PATTERNS = (
    re.compile(r"^import_ref=.*$"),
    re.compile(r"^orders=.*:rows=[\d,]*$"),
)


def _stable_value(value: object) -> object:
    if isinstance(value, Decimal):
        return "0" if value == 0 else format(value.normalize(), "f")
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return value


def _stable_notes(notes: object) -> object:
    if notes is None:
        return None
    parts = [
        part.strip()
        for part in str(notes).split(" | ")
        if not any(pattern.fullmatch(part.strip()) for pattern in VOLATILE_NOTE_PATTERNS)
    ]
    return sorted(parts)


def content_reference(record: Sequence[object]) -> str:
    if len(record) != 10:
        raise ValueError(
            "Il riferimento di contenuto richiede i 10 campi della transazione."
        )
    values = [_stable_value(value) for value in record]
    values[-1] = _stable_notes(record[-1])
    payload = json.dumps(values, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    return f"sha256:{digest}"
