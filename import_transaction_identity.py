import hashlib
import json
from collections.abc import Sequence
from datetime import date, datetime
from decimal import Decimal


def _stable_value(value: object) -> object:
    if isinstance(value, Decimal):
        return "0" if value == 0 else format(value.normalize(), "f")
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return value


def content_fingerprint(record: Sequence[object]) -> str:
    if len(record) != 9:
        raise ValueError(
            "L'impronta richiede i 9 campi della transazione, esclusi source e notes."
        )
    normalized_record = list(record)
    if normalized_record[1] in {"FEE", "TAX"}:
        gross_amount = Decimal(str(normalized_record[5] or 0))
        amount_index = 6 if normalized_record[1] == "FEE" else 7
        if Decimal(str(normalized_record[amount_index] or 0)) == 0:
            normalized_record[amount_index] = abs(gross_amount)
        normalized_record[5] = Decimal(0)
    values = [_stable_value(value) for value in normalized_record]
    payload = json.dumps(values, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    return f"sha256:{digest}"
