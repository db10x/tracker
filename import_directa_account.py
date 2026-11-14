import argparse
import csv
import os
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path

from dotenv import load_dotenv

from instruments_db import load_instrument_mappings, load_psycopg2

ROOT = Path(__file__).resolve().parent
TRANSACTION_SOURCE = "directa_account_csv"
BROKER_NAME = "Directa"
MONEY_ZERO = Decimal("0")
DATABASE_SCALE = Decimal("0.00000001")
IMPORT_REFERENCE_PATTERN = re.compile(r"^import_ref=(.+?):rows=([\d,]+)\s*\|")

PURCHASE = "Acquisto"
COMMISSION = "Commissioni"
PURCHASE_TAX_ADJUSTMENT = "Rit.credito disaggio"
ACCRUED_INTEREST = {"Ratei pass.obb.", "Rit.ratei pass.obb."}
COUPON = "Cedola obb."
COUPON_WITHHOLDING = "Rit.cedola obb."
IGNORED_OPERATIONS = {
    "Finanziamento urgente",
    "Chiu.finanziamento urgent",
}


@dataclass(frozen=True)
class Instrument:
    ticker: str
    kind: str


@dataclass(frozen=True)
class StatementRow:
    number: int
    transaction_date: date
    operation_type: str
    ticker: str
    isin: str
    protocol: str
    description: str
    quantity: Decimal
    amount: Decimal | None
    currency: str
    order_reference: str


@dataclass(frozen=True)
class Transaction:
    transaction_date: date
    transaction_type: str
    ticker: str | None
    quantity: Decimal | None
    unit_price: Decimal | None
    gross_amount: Decimal
    fees: Decimal
    taxes: Decimal
    net_cash_amount: Decimal | None
    import_reference: str
    notes: str
    source_rows: tuple[int, ...]


@dataclass(frozen=True)
class UnsupportedRow:
    number: int
    operation_type: str
    amount: Decimal | None
    transaction_date: date | None
    description: str


def parse_euro_amount(value: str) -> Decimal | None:
    value = value.strip()
    if not value:
        return None
    if "," in value:
        value = value.replace(".", "").replace(",", ".")
    try:
        amount = Decimal(value)
    except InvalidOperation as error:
        raise ValueError(f"Importo non valido: {value!r}") from error
    if not amount.is_finite():
        raise ValueError(f"Importo non finito: {value!r}")
    return amount


def _column_index(header: list[str], name: str) -> int:
    matches = [index for index, value in enumerate(header) if value.strip() == name]
    if len(matches) != 1:
        raise ValueError(
            f"Il CSV deve contenere una sola colonna {name!r}; "
            f"trovate {len(matches)}."
        )
    return matches[0]


def read_statement(path: Path) -> list[StatementRow]:
    required_columns = (
        "Data operazione",
        "Tipo operazione",
        "Ticker",
        "Isin",
        "Protocollo",
        "Descrizione",
        "Quantità",
        "Importo euro",
        "Divisa",
        "Riferimento ordine",
    )
    with path.open(encoding="utf-8-sig", newline="") as file:
        reader = csv.reader(file, delimiter=";")
        for header in reader:
            if "Data operazione" in header and "Tipo operazione" in header:
                break
        else:
            raise ValueError(
                f"Intestazione dei movimenti Directa non trovata nel file {path}."
            )

        indexes = {name: _column_index(header, name) for name in required_columns}
        statement_rows = []
        for values in reader:
            line_number = reader.line_num
            if not values or not any(value.strip() for value in values):
                continue

            def value_at(name: str) -> str:
                index = indexes[name]
                return values[index].strip() if index < len(values) else ""

            raw_date = value_at("Data operazione")
            operation_type = value_at("Tipo operazione")
            if not raw_date and not operation_type and not any(
                value.strip() for value in values
            ):
                continue
            if not raw_date:
                raise ValueError(f"Data operazione mancante alla riga {line_number}.")
            try:
                transaction_date = datetime.strptime(raw_date, "%d-%m-%Y").date()
            except ValueError as error:
                raise ValueError(
                    f"Data non valida alla riga {line_number}: {raw_date!r}."
                ) from error

            currency = value_at("Divisa").upper()
            if currency and currency != "EUR":
                raise ValueError(
                    f"Valuta non supportata alla riga {line_number}: {currency!r}."
                )
            try:
                amount = parse_euro_amount(value_at("Importo euro"))
                quantity = parse_euro_amount(value_at("Quantità"))
            except ValueError as error:
                raise ValueError(f"Riga {line_number}: {error}") from error

            statement_rows.append(
                StatementRow(
                    number=line_number,
                    transaction_date=transaction_date,
                    operation_type=operation_type,
                    ticker=value_at("Ticker"),
                    isin=value_at("Isin").upper(),
                    protocol=value_at("Protocollo"),
                    description=value_at("Descrizione"),
                    quantity=quantity if quantity is not None else MONEY_ZERO,
                    amount=amount,
                    currency=currency,
                    order_reference=value_at("Riferimento ordine"),
                )
            )
    return statement_rows


def _instrument_for_isin(
    isin: str, instruments: dict[str, Instrument], row_number: int
) -> Instrument:
    instrument = instruments.get(isin.upper())
    if instrument is None:
        raise ValueError(
            f"ISIN {isin!r} non presente in public.instruments "
            f"(riga {row_number})."
        )
    return instrument


def _unsupported(row: StatementRow, reason: str | None = None) -> UnsupportedRow:
    description = row.description or "(descrizione vuota)"
    if reason:
        description = f"{description} - {reason}"
    return UnsupportedRow(
        number=row.number,
        operation_type=row.operation_type or "(tipo operazione vuoto)",
        amount=row.amount,
        transaction_date=row.transaction_date,
        description=description,
    )


def _import_reference(filename: str, rows: tuple[int, ...]) -> str:
    row_numbers = ",".join(str(number) for number in sorted(rows))
    return f"{filename}:rows={row_numbers}"


def _make_transaction(
    *,
    filename: str,
    rows: tuple[StatementRow, ...],
    transaction_type: str,
    ticker: str | None,
    quantity: Decimal | None,
    unit_price: Decimal | None,
    gross_amount: Decimal,
    fees: Decimal = MONEY_ZERO,
    taxes: Decimal = MONEY_ZERO,
    net_cash_amount: Decimal | None,
    order_reference: str = "",
) -> Transaction:
    source_rows = tuple(sorted(row.number for row in rows))
    reference = _import_reference(filename, source_rows)
    transaction_date = rows[0].transaction_date
    if any(row.transaction_date != transaction_date for row in rows):
        raise ValueError(
            f"Movimenti con date operazione diverse alle righe {source_rows}."
        )

    details = [f"import_ref={reference}"]
    if order_reference:
        details.append(f"Riferimento ordine={order_reference}")
    protocols = sorted({row.protocol for row in rows if row.protocol})
    if protocols:
        details.append(f"Protocollo={','.join(protocols)}")
    details.extend(
        f"{row.operation_type}: {row.description}".rstrip()
        for row in rows
    )
    if transaction_type == "FEE":
        if fees == MONEY_ZERO:
            fees = abs(gross_amount)
        gross_amount = MONEY_ZERO
    elif transaction_type == "TAX":
        if taxes == MONEY_ZERO:
            taxes = abs(gross_amount)
        gross_amount = MONEY_ZERO
    if transaction_type == "TRANSFER_OUT":
        gross_amount = MONEY_ZERO
        fees = MONEY_ZERO
        taxes = MONEY_ZERO
        net_cash_amount = None
    return Transaction(
        transaction_date=transaction_date,
        transaction_type=transaction_type,
        ticker=ticker,
        quantity=quantity,
        unit_price=unit_price,
        gross_amount=gross_amount,
        fees=fees,
        taxes=taxes,
        net_cash_amount=net_cash_amount,
        import_reference=reference,
        notes=" | ".join(details),
        source_rows=source_rows,
    )


def build_import_plan(
    statement_path: Path, instruments: dict[str, Instrument]
) -> tuple[list[Transaction], int, list[UnsupportedRow]]:
    rows = read_statement(statement_path)
    purchases_by_order: dict[str, list[StatementRow]] = defaultdict(list)
    commissions_by_order: dict[str, list[StatementRow]] = defaultdict(list)
    disaggio_by_order: dict[str, list[StatementRow]] = defaultdict(list)
    accrued_by_order: dict[str, dict[str, list[StatementRow]]] = defaultdict(
        lambda: defaultdict(list)
    )
    coupons_by_key: dict[tuple[date, str], dict[str, list[StatementRow]]] = defaultdict(
        lambda: defaultdict(list)
    )
    transactions: list[Transaction] = []
    skipped_rows = 0
    unsupported_rows: list[UnsupportedRow] = []
    unimportable_orders: dict[str, str] = {}

    for row in rows:
        operation = row.operation_type
        amount = row.amount
        if operation in IGNORED_OPERATIONS:
            skipped_rows += 1
            continue

        if operation == PURCHASE:
            if amount is None or amount >= MONEY_ZERO:
                raise ValueError(
                    f"L'acquisto deve avere un importo negativo "
                    f"(riga {row.number})."
                )
            if row.quantity <= MONEY_ZERO:
                raise ValueError(
                    f"Quantità non valida nell'acquisto (riga {row.number})."
                )
            if not row.order_reference:
                raise ValueError(
                    f"Riferimento ordine mancante nell'acquisto "
                    f"(riga {row.number})."
                )
            try:
                _instrument_for_isin(row.isin, instruments, row.number)
            except ValueError as error:
                unsupported_rows.append(_unsupported(row, str(error)))
                unimportable_orders[row.order_reference] = str(error)
                continue
            purchases_by_order[row.order_reference].append(row)
            continue

        if operation in {COUPON, COUPON_WITHHOLDING}:
            if amount is None or amount == MONEY_ZERO:
                skipped_rows += 1
                continue
            expected_sign = 1 if operation == COUPON else -1
            if amount * expected_sign <= MONEY_ZERO:
                raise ValueError(
                    f"Importo non valido per {operation!r} "
                    f"(riga {row.number})."
                )
            try:
                _instrument_for_isin(row.isin, instruments, row.number)
            except ValueError as error:
                unsupported_rows.append(_unsupported(row, str(error)))
                continue
            coupons_by_key[(row.transaction_date, row.isin)][operation].append(row)
            continue

        if operation == COMMISSION or operation in {
            PURCHASE_TAX_ADJUSTMENT,
            *ACCRUED_INTEREST,
        }:
            if amount is None or amount == MONEY_ZERO:
                skipped_rows += 1
                continue
            if not row.order_reference:
                raise ValueError(
                    f"Riferimento ordine mancante per {operation!r} "
                    f"(riga {row.number})."
                )
            if operation == COMMISSION and amount >= MONEY_ZERO:
                raise ValueError(
                    f"La commissione deve avere un importo negativo "
                    f"(riga {row.number})."
                )
            if operation == PURCHASE_TAX_ADJUSTMENT and amount <= MONEY_ZERO:
                raise ValueError(
                    f"Rit.credito disaggio deve avere un importo positivo "
                    f"(riga {row.number})."
                )
            if operation == "Ratei pass.obb." and amount >= MONEY_ZERO:
                raise ValueError(
                    f"Ratei pass.obb. deve avere un importo negativo "
                    f"(riga {row.number})."
                )
            if operation == "Rit.ratei pass.obb." and amount <= MONEY_ZERO:
                raise ValueError(
                    f"Rit.ratei pass.obb. deve avere un importo positivo "
                    f"(riga {row.number})."
                )
            try:
                _instrument_for_isin(row.isin, instruments, row.number)
            except ValueError as error:
                unsupported_rows.append(_unsupported(row, str(error)))
                unimportable_orders[row.order_reference] = str(error)
                continue
            if operation == COMMISSION:
                commissions_by_order[row.order_reference].append(row)
            elif operation == PURCHASE_TAX_ADJUSTMENT:
                disaggio_by_order[row.order_reference].append(row)
            else:
                accrued_by_order[row.order_reference][operation].append(row)
            continue

        if operation not in {
            "Conferimento con bonifico",
            "Bollo portafoglio titoli*",
            "Int.passivi finanziamento",
        }:
            unsupported_rows.append(
                UnsupportedRow(
                    number=row.number,
                    operation_type=operation or "(tipo operazione vuoto)",
                    amount=amount,
                    transaction_date=row.transaction_date,
                    description=row.description,
                )
            )
            continue

        if amount is None or amount == MONEY_ZERO:
            skipped_rows += 1
            continue

        if operation == "Conferimento con bonifico":
            if amount <= MONEY_ZERO:
                raise ValueError(
                    f"Il conferimento deve avere un importo positivo "
                    f"(riga {row.number})."
                )
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(row,),
                    transaction_type="DEPOSIT",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=amount,
                    net_cash_amount=amount,
                )
            )
            continue

        if operation == "Bollo portafoglio titoli*":
            if amount >= MONEY_ZERO:
                raise ValueError(
                    f"Il bollo deve avere un importo negativo "
                    f"(riga {row.number})."
                )
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(row,),
                    transaction_type="TAX",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=abs(amount),
                    taxes=abs(amount),
                    net_cash_amount=amount,
                )
            )
            continue

        if operation == "Int.passivi finanziamento":
            if amount >= MONEY_ZERO:
                raise ValueError(
                    f"Gli interessi passivi devono avere un importo negativo "
                    f"(riga {row.number})."
                )
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(row,),
                    transaction_type="FEE",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=abs(amount),
                    fees=abs(amount),
                    net_cash_amount=amount,
                )
            )
            continue

    unmatched_commissions = set(commissions_by_order) - set(purchases_by_order)
    unmatched_disaggio = set(disaggio_by_order) - set(purchases_by_order)
    unmatched_accrued = set(accrued_by_order) - set(purchases_by_order)
    unmatched_orders = unmatched_commissions | unmatched_disaggio | unmatched_accrued
    for order_reference in sorted(unmatched_orders):
        related_rows = (
            commissions_by_order.get(order_reference, [])
            + disaggio_by_order.get(order_reference, [])
            + accrued_by_order.get(order_reference, {}).get("Ratei pass.obb.", [])
            + accrued_by_order.get(order_reference, {}).get(
                "Rit.ratei pass.obb.", []
            )
        )
        unsupported_rows.extend(
            _unsupported(
                row,
                f"nessun acquisto corrispondente per riferimento ordine "
                f"{order_reference!r}",
            )
            for row in related_rows
        )

    for order_reference, purchase_rows in purchases_by_order.items():
        commission_rows = commissions_by_order.get(order_reference, [])
        disaggio_rows = disaggio_by_order.get(order_reference, [])
        accrued_rows = accrued_by_order.get(order_reference, {})
        related_rows = (
            commission_rows
            + disaggio_rows
            + accrued_rows.get("Ratei pass.obb.", [])
            + accrued_rows.get("Rit.ratei pass.obb.", [])
        )
        if order_reference in unimportable_orders:
            reason = (
                "ordine non importato: "
                + unimportable_orders[order_reference]
            )
            unsupported_rows.extend(
                _unsupported(row, reason)
                for row in purchase_rows + related_rows
            )
            continue

        purchase_isins = {row.isin for row in purchase_rows}
        purchase_dates = {row.transaction_date for row in purchase_rows}
        instrument_values = {
            _instrument_for_isin(row.isin, instruments, row.number)
            for row in purchase_rows
        }
        if (
            len(purchase_isins) != 1
            or len(purchase_dates) != 1
            or len(instrument_values) != 1
        ):
            reason = (
                f"acquisti con strumenti o date diverse per riferimento "
                f"ordine {order_reference!r}"
            )
            unsupported_rows.extend(
                _unsupported(row, reason)
                for row in purchase_rows + related_rows
            )
            continue
        instrument = next(iter(instrument_values))
        mismatched_rows = [
            row
            for row in related_rows
            if (row.isin and row.isin not in purchase_isins)
            or row.transaction_date not in purchase_dates
        ]
        if mismatched_rows:
            reason = (
                f"commissione o movimento obbligazionario non abbinato "
                f"all'acquisto per riferimento ordine {order_reference!r}"
            )
            unsupported_rows.extend(
                _unsupported(row, reason)
                for row in purchase_rows + related_rows
            )
            continue

        quantity = sum((row.quantity for row in purchase_rows), MONEY_ZERO).quantize(
            DATABASE_SCALE, rounding=ROUND_HALF_UP
        )
        gross_amount = sum((abs(row.amount) for row in purchase_rows), MONEY_ZERO)
        quote_scale = (
            Decimal("100")
            if instrument.kind.casefold() == "bond"
            else Decimal("1")
        )
        unit_price = (gross_amount / quantity * quote_scale).quantize(
            DATABASE_SCALE, rounding=ROUND_HALF_UP
        )
        fees = sum((abs(row.amount) for row in commission_rows), MONEY_ZERO)
        taxes = sum((row.amount for row in disaggio_rows), MONEY_ZERO)
        net_cash_amount = sum(
            (row.amount for row in purchase_rows + commission_rows + disaggio_rows),
            MONEY_ZERO,
        )
        all_rows = tuple(purchase_rows + commission_rows + disaggio_rows)
        transactions.append(
            _make_transaction(
                filename=statement_path.name,
                rows=all_rows,
                transaction_type="BUY",
                ticker=instrument.ticker,
                quantity=quantity,
                unit_price=unit_price,
                gross_amount=gross_amount,
                fees=fees,
                taxes=taxes,
                net_cash_amount=net_cash_amount,
                order_reference=order_reference,
            )
        )

        ratei_rows = accrued_rows.get("Ratei pass.obb.", [])
        rit_ratei_rows = accrued_rows.get("Rit.ratei pass.obb.", [])
        unsupported_rows.extend(
            _unsupported(
                row,
                f"rateo non abbinato per riferimento ordine {order_reference!r}",
            )
            for row in ratei_rows[len(rit_ratei_rows) :]
            + rit_ratei_rows[len(ratei_rows) :]
        )
        for ratei_row, rit_ratei_row in zip(ratei_rows, rit_ratei_rows):
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(ratei_row, rit_ratei_row),
                    transaction_type="DIVIDEND",
                    ticker=instrument.ticker,
                    quantity=None,
                    unit_price=None,
                    gross_amount=abs(ratei_row.amount),
                    taxes=rit_ratei_row.amount,
                    net_cash_amount=ratei_row.amount + rit_ratei_row.amount,
                    order_reference=order_reference,
                )
            )

    for (transaction_date, isin), grouped_rows in coupons_by_key.items():
        coupon_rows = grouped_rows.get(COUPON, [])
        withholding_rows = grouped_rows.get(COUPON_WITHHOLDING, [])
        if len(coupon_rows) != len(withholding_rows):
            unsupported_rows.extend(
                _unsupported(
                    row,
                    f"cedola/ritenuta non abbinata per l'ISIN {isin!r} "
                    f"alla data {transaction_date.isoformat()}",
                )
                for row in coupon_rows[len(withholding_rows) :]
                + withholding_rows[len(coupon_rows) :]
            )
        for coupon_row, withholding_row in zip(coupon_rows, withholding_rows):
            instrument = _instrument_for_isin(isin, instruments, coupon_row.number)
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(coupon_row, withholding_row),
                    transaction_type="DIVIDEND",
                    ticker=instrument.ticker,
                    quantity=None,
                    unit_price=None,
                    gross_amount=coupon_row.amount,
                    taxes=abs(withholding_row.amount),
                    net_cash_amount=coupon_row.amount + withholding_row.amount,
                )
            )

    transactions.sort(key=lambda transaction: transaction.source_rows[0])
    return transactions, skipped_rows, unsupported_rows


def _transaction_values(
    transaction: Transaction, portfolio_id: int, broker_id: int
) -> tuple[object, ...]:
    return (
        portfolio_id,
        broker_id,
        transaction.ticker,
        transaction.transaction_type,
        transaction.transaction_date,
        transaction.quantity,
        transaction.unit_price,
        transaction.gross_amount,
        transaction.fees,
        transaction.taxes,
        transaction.net_cash_amount,
        TRANSACTION_SOURCE,
        transaction.notes,
    )


def _reference_from_notes(notes: str | None) -> str | None:
    if not notes:
        return None
    match = IMPORT_REFERENCE_PATTERN.search(notes)
    if not match:
        return None
    return f"{match.group(1)}:rows={match.group(2)}"


def _reference_parts(reference: str) -> tuple[str, set[int]]:
    filename, raw_rows = reference.rsplit(":rows=", 1)
    return filename, {int(row) for row in raw_rows.split(",")}


def _validate_database_targets(
    cursor, portfolio_id: int, transactions: list[Transaction]
) -> int:
    cursor.execute("SELECT id FROM public.portfolios WHERE id = %s", (portfolio_id,))
    if cursor.fetchone() is None:
        raise ValueError(f"Portafoglio con ID {portfolio_id} non trovato.")

    cursor.execute(
        "SELECT id FROM public.brokers WHERE name = %s",
        (BROKER_NAME,),
    )
    broker_rows = cursor.fetchall()
    if not broker_rows:
        raise ValueError(f"Broker {BROKER_NAME!r} non trovato in public.brokers.")
    if len(broker_rows) > 1:
        raise ValueError(
            f"Trovati più broker con nome {BROKER_NAME!r} in public.brokers."
        )
    broker_id = broker_rows[0][0]

    tickers = sorted(
        {transaction.ticker for transaction in transactions if transaction.ticker}
    )
    cursor.execute(
        "SELECT ticker FROM public.instruments WHERE ticker = ANY(%s)",
        (tickers,),
    )
    available_tickers = {row[0] for row in cursor.fetchall()}
    missing_tickers = sorted(set(tickers) - available_tickers)
    if missing_tickers:
        raise ValueError(
            "Ticker non presenti in public.instruments: "
            + ", ".join(missing_tickers)
        )
    return broker_id


def _existing_transactions(cursor, portfolio_id: int, broker_id: int):
    cursor.execute(
        """
        SELECT ticker, transaction_type, transaction_date, quantity, unit_price,
               gross_amount, fees, taxes, net_cash_amount, notes
        FROM public.portfolio_transactions
        WHERE portfolio_id = %s AND broker_id = %s AND source = %s
        """,
        (portfolio_id, broker_id, TRANSACTION_SOURCE),
    )
    existing = {}
    for record in cursor.fetchall():
        reference = _reference_from_notes(record[9])
        if reference is None:
            continue
        if reference in existing:
            raise ValueError(
                f"Riferimento di import duplicato già presente nel DB: {reference}."
            )
        existing[reference] = record
    return existing


def _database_record(transaction: Transaction) -> tuple[object, ...]:
    return (
        transaction.ticker,
        transaction.transaction_type,
        transaction.transaction_date,
        transaction.quantity,
        transaction.unit_price,
        transaction.gross_amount,
        transaction.fees,
        transaction.taxes,
        transaction.net_cash_amount,
        transaction.notes,
    )


def import_transactions(
    transactions: list[Transaction],
    portfolio_id: int,
    database_url: str,
) -> tuple[int, int]:
    db_driver = load_psycopg2()
    connection = db_driver.connect(database_url)
    try:
        with connection:
            with connection.cursor() as cursor:
                broker_id = _validate_database_targets(
                    cursor, portfolio_id, transactions
                )
                existing = _existing_transactions(cursor, portfolio_id, broker_id)
                pending = []
                already_imported = 0
                for transaction in transactions:
                    old_record = existing.get(transaction.import_reference)
                    if old_record is None:
                        filename, source_rows = _reference_parts(
                            transaction.import_reference
                        )
                        overlapping_references = []
                        for reference in existing:
                            existing_filename, existing_rows = _reference_parts(
                                reference
                            )
                            if (
                                existing_filename == filename
                                and existing_rows & source_rows
                            ):
                                overlapping_references.append(reference)
                        if overlapping_references:
                            raise ValueError(
                                "Le righe sorgenti "
                                f"{transaction.import_reference} risultano già "
                                "importate con un raggruppamento diverso "
                                f"({', '.join(sorted(overlapping_references))}). "
                                "Verificare e riconciliare i movimenti esistenti "
                                "prima di ripetere l'importazione."
                            )
                        pending.append(
                            _transaction_values(transaction, portfolio_id, broker_id)
                        )
                    elif tuple(old_record) != _database_record(transaction):
                        raise ValueError(
                            "Il riferimento di import esiste già con dati diversi "
                            f"nel DB: {transaction.import_reference}."
                        )
                    else:
                        already_imported += 1

                if pending:
                    cursor.executemany(
                        """
                        INSERT INTO public.portfolio_transactions (
                            portfolio_id, broker_id, ticker, transaction_type,
                            transaction_date, quantity, unit_price, gross_amount,
                            fees, taxes, net_cash_amount, source, notes
                        )
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                        """,
                        pending,
                    )
    finally:
        connection.close()
    return len(pending), already_imported


def _load_database_url() -> str:
    load_dotenv(ROOT / ".env")
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        raise RuntimeError(
            "DATABASE_URL non è impostata nell'ambiente o nel file .env."
        )
    return database_url


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Importa i movimenti del CSV Directa in portfolio_transactions."
    )
    parser.add_argument(
        "--statement",
        type=Path,
        default=ROOT / "import" / "Directa Movimenti.csv",
        help="CSV dei movimenti (predefinito: import/Directa Movimenti.csv).",
    )
    parser.add_argument(
        "--portfolio-id",
        type=int,
        required=True,
        help="ID del portafoglio di destinazione.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Scrive nel database; senza questa opzione mostra solo il riepilogo.",
    )
    args = parser.parse_args()

    try:
        database_url = _load_database_url()
        db_driver = load_psycopg2()
        instrument_rows = load_instrument_mappings(database_url, db_driver)
        instruments = {
            isin: Instrument(ticker=ticker, kind=kind)
            for isin, (ticker, kind) in instrument_rows.items()
        }
        transactions, skipped_rows, unsupported_rows = build_import_plan(
            args.statement, instruments
        )
        if unsupported_rows:
            print(
                f"ATTENZIONE: {len(unsupported_rows)} righe non classificabili "
                "o non abbinabili; verranno ignorate."
            )
            for row in unsupported_rows:
                date_label = (
                    row.transaction_date.isoformat()
                    if row.transaction_date is not None
                    else "data mancante"
                )
                amount_label = (
                    f"{row.amount} EUR" if row.amount is not None else "importo vuoto"
                )
                print(
                    f"  Riga {row.number} ({date_label}, {amount_label}, "
                    f"{row.operation_type}): {row.description}"
                )
        else:
            print("Nessuna riga non classificabile o non abbinabile.")
        counts = Counter(transaction.transaction_type for transaction in transactions)
        print(
            f"Movimenti da importare: {len(transactions)} "
            f"({', '.join(f'{kind}={count}' for kind, count in sorted(counts.items()))})"
        )
        print(
            f"Righe ignorate secondo regole definite "
            f"(anticipi urgenti, importi zero/vuoti): {skipped_rows}"
        )
        if not args.apply:
            print("Anteprima: nessuna scrittura eseguita. Aggiungi --apply per importare.")
            return 0
        inserted, already_imported = import_transactions(
            transactions,
            args.portfolio_id,
            database_url,
        )
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Errore: {error}")
        return 1

    print(
        f"Import completato: {inserted} inseriti, "
        f"{already_imported} già presenti."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
