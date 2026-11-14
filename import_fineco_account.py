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
TRANSACTION_SOURCE = "fineco_account_xlsx"
BROKER_NAME = "Fineco"
MONEY_ZERO = Decimal("0")
DATABASE_SCALE = Decimal("0.00000001")
TAX_OPERATION = "Riten.ETF armoniz.Post 44/2014"
TRADE_OPERATION = "Compravendita Titoli"
IMPORT_REFERENCE_PATTERN = re.compile(r"^import_ref=(.+?):rows=([\d,]+)\s*\|")
TRADE_TITLE_PATTERN = re.compile(
    r"^Compravendita Titoli\s+(.+?)\s+Qta/Val\.nom\.", re.IGNORECASE
)


@dataclass(frozen=True)
class Instrument:
    ticker: str


@dataclass(frozen=True)
class StatementRow:
    number: int
    operation_date: date
    value_date: date
    operation_type: str
    description: str
    amount: Decimal | None
    status: str


@dataclass(frozen=True)
class OrderRow:
    number: int
    operation_date: date
    value_date: date
    description: str
    title: str
    isin: str
    side: str
    quantity: Decimal
    currency: str
    unit_price: Decimal
    gross_amount: Decimal
    fees: Decimal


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


@dataclass
class TradeCandidate:
    transaction_date: date
    transaction_type: str
    ticker: str
    quantity: Decimal
    unit_price: Decimal
    gross_amount: Decimal
    fees: Decimal
    net_cash_amount: Decimal
    statement_rows: list[StatementRow]
    order_rows: list[OrderRow]
    tax_rows: list[StatementRow]


@dataclass(frozen=True)
class UnsupportedRow:
    source_filename: str
    number: int
    operation_type: str
    amount: Decimal | None
    transaction_date: date | None
    description: str


def parse_euro_amount(value: object) -> Decimal | None:
    if value is None:
        return None
    raw_value = str(value).strip()
    if not raw_value:
        return None
    raw_value = raw_value.replace("EUR", "").replace("€", "").replace(" ", "")
    if "," in raw_value:
        raw_value = raw_value.replace(".", "").replace(",", ".")
    try:
        amount = Decimal(raw_value)
    except InvalidOperation as error:
        raise ValueError(f"Importo non valido: {raw_value!r}") from error
    if not amount.is_finite():
        raise ValueError(f"Importo non finito: {raw_value!r}")
    return amount


def parse_date(value: object, row_number: int) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value

    try:
        from openpyxl.utils.datetime import from_excel
    except ModuleNotFoundError as error:
        if error.name != "openpyxl":
            raise
        raise RuntimeError(
            "La libreria openpyxl non è installata. "
            "Esegui 'python -m pip install -r requirements.txt'."
        ) from error

    if isinstance(value, (int, float)):
        try:
            converted = from_excel(value)
        except (OverflowError, TypeError, ValueError) as error:
            raise ValueError(
                f"Data non valida alla riga {row_number}: {value!r}."
            ) from error
        if isinstance(converted, datetime):
            return converted.date()
        if isinstance(converted, date):
            return converted
    if isinstance(value, str):
        for date_format in ("%d/%m/%Y", "%d-%m-%Y", "%Y-%m-%d"):
            try:
                return datetime.strptime(value.strip(), date_format).date()
            except ValueError:
                pass
    raise ValueError(f"Data non valida alla riga {row_number}: {value!r}.")


def _read_workbook_rows(path: Path) -> list[tuple[int, tuple[object, ...]]]:
    try:
        from openpyxl import load_workbook
    except ModuleNotFoundError as error:
        if error.name != "openpyxl":
            raise
        raise RuntimeError(
            "La libreria openpyxl non è installata. "
            "Esegui 'python -m pip install -r requirements.txt'."
        ) from error

    workbook = load_workbook(path, data_only=True, read_only=True)
    try:
        if not workbook.worksheets:
            raise ValueError(f"Il file {path} non contiene fogli.")
        sheet = workbook.worksheets[0]
        return [
            (row_number, values)
            for row_number, values in enumerate(
                sheet.iter_rows(values_only=True), 1
            )
        ]
    finally:
        workbook.close()


def _find_header(
    rows: list[tuple[int, tuple[object, ...]]],
    required_columns: tuple[str, ...],
    path: Path,
) -> tuple[int, dict[str, int]]:
    for row_number, values in rows:
        header = {
            str(value).strip(): index
            for index, value in enumerate(values)
            if value is not None and str(value).strip()
        }
        if set(required_columns).issubset(header):
            return row_number, header
    raise ValueError(
        f"Intestazione {', '.join(required_columns)} non trovata nel file {path}."
    )


def _cell(values: tuple[object, ...], indexes: dict[str, int], name: str) -> object:
    index = indexes[name]
    return values[index] if index < len(values) else None


def read_statement(path: Path) -> list[StatementRow]:
    rows = _read_workbook_rows(path)
    header_row, indexes = _find_header(
        rows,
        (
            "Data_Operazione",
            "Data_Valuta",
            "Entrate",
            "Uscite",
            "Descrizione",
            "Descrizione_Completa",
            "Stato",
        ),
        path,
    )
    statement_rows = []
    for row_number, values in rows:
        if row_number <= header_row or not any(value is not None for value in values):
            continue
        operation_type = str(_cell(values, indexes, "Descrizione") or "").strip()
        description = str(
            _cell(values, indexes, "Descrizione_Completa") or ""
        ).strip()
        raw_operation_date = _cell(values, indexes, "Data_Operazione")
        raw_value_date = _cell(values, indexes, "Data_Valuta")
        if not operation_type and not description and raw_operation_date is None:
            continue

        operation_date = parse_date(raw_operation_date, row_number)
        value_date = parse_date(raw_value_date, row_number)
        income = parse_euro_amount(_cell(values, indexes, "Entrate"))
        expenses = parse_euro_amount(_cell(values, indexes, "Uscite"))
        if income is not None and expenses is not None:
            raise ValueError(
                f"Entrate e Uscite valorizzate entrambe alla riga {row_number}."
            )
        amount = income if income is not None else expenses
        if income is not None and income < MONEY_ZERO:
            amount = abs(income)
        elif expenses is not None and expenses > MONEY_ZERO:
            amount = -expenses

        statement_rows.append(
            StatementRow(
                number=row_number,
                operation_date=operation_date,
                value_date=value_date,
                operation_type=operation_type,
                description=description,
                amount=amount,
                status=str(_cell(values, indexes, "Stato") or "").strip(),
            )
        )
    return statement_rows


def read_orders(path: Path) -> list[OrderRow]:
    rows = _read_workbook_rows(path)
    header_row, indexes = _find_header(
        rows,
        (
            "Operazione",
            "Data valuta",
            "Descrizione",
            "Titolo",
            "Isin",
            "Segno",
            "Quantita",
            "Divisa",
            "Prezzo",
            "Controvalore",
            "Commissioni amministrato",
        ),
        path,
    )
    orders = []
    for row_number, values in rows:
        if row_number <= header_row or not any(value is not None for value in values):
            continue
        description = str(_cell(values, indexes, "Descrizione") or "").strip()
        title = str(_cell(values, indexes, "Titolo") or "").strip()
        if not description and not title:
            continue
        operation_date = parse_date(_cell(values, indexes, "Operazione"), row_number)
        value_date = parse_date(_cell(values, indexes, "Data valuta"), row_number)
        if description.casefold() != "compravendita titoli":
            continue

        quantity = parse_euro_amount(_cell(values, indexes, "Quantita"))
        unit_price = parse_euro_amount(_cell(values, indexes, "Prezzo"))
        gross_amount = parse_euro_amount(_cell(values, indexes, "Controvalore"))
        fees = parse_euro_amount(
            _cell(values, indexes, "Commissioni amministrato")
        )
        if (
            quantity is None
            or quantity <= MONEY_ZERO
            or unit_price is None
            or unit_price <= MONEY_ZERO
            or gross_amount is None
            or gross_amount <= MONEY_ZERO
        ):
            raise ValueError(
                f"Quantità, prezzo o controvalore non validi "
                f"alla riga {row_number} di {path.name}."
            )
        orders.append(
            OrderRow(
                number=row_number,
                operation_date=operation_date,
                value_date=value_date,
                description=description,
                title=title,
                isin=str(_cell(values, indexes, "Isin") or "").strip().upper(),
                side=str(_cell(values, indexes, "Segno") or "").strip().upper(),
                quantity=quantity,
                currency=str(_cell(values, indexes, "Divisa") or "").strip().upper(),
                unit_price=unit_price,
                gross_amount=gross_amount,
                fees=fees or MONEY_ZERO,
            )
        )
    return orders


def _normalized_title(title: str) -> str:
    return " ".join(title.casefold().split())


def _trade_title(description: str, row_number: int) -> str:
    match = TRADE_TITLE_PATTERN.search(description)
    if not match:
        raise ValueError(
            f"Titolo non riconosciuto alla riga {row_number}: {description!r}."
        )
    return match.group(1).strip()


def _import_reference(filename: str, rows: tuple[int, ...]) -> str:
    row_numbers = ",".join(str(number) for number in sorted(rows))
    return f"{filename}:rows={row_numbers}"


def _make_transaction(
    *,
    filename: str,
    rows: tuple[StatementRow, ...],
    order_rows: tuple[OrderRow, ...] = (),
    transaction_date: date,
    transaction_type: str,
    ticker: str | None,
    quantity: Decimal | None,
    unit_price: Decimal | None,
    gross_amount: Decimal,
    fees: Decimal = MONEY_ZERO,
    taxes: Decimal = MONEY_ZERO,
    net_cash_amount: Decimal | None,
) -> Transaction:
    source_rows = tuple(sorted(row.number for row in rows))
    reference = _import_reference(filename, source_rows)
    details = [
        f"import_ref={reference}",
        f"orders=Fineco Ordini.xlsx:rows="
        f"{','.join(str(row.number) for row in sorted(order_rows, key=lambda x: x.number))}",
    ]
    descriptions = [
        f"{row.operation_type}: {row.description}".rstrip() for row in rows
    ]
    details.extend(descriptions)
    if order_rows:
        details.append(
            "Ordini: "
            + " / ".join(
                f"{row.title} ({row.isin}, {row.side})" for row in order_rows
            )
        )
    if transaction_type == "FEE":
        if fees == MONEY_ZERO:
            fees = abs(gross_amount)
        gross_amount = MONEY_ZERO
    elif transaction_type == "TAX":
        if taxes == MONEY_ZERO:
            taxes = abs(gross_amount)
        gross_amount = MONEY_ZERO
    elif transaction_type == "TRANSFER_OUT":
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


def _unsupported(
    row: StatementRow,
    reason: str | None = None,
    *,
    source_filename: str,
) -> UnsupportedRow:
    description = row.description or "(descrizione vuota)"
    if reason:
        description = f"{description} - {reason}"
    return UnsupportedRow(
        source_filename=source_filename,
        number=row.number,
        operation_type=row.operation_type or "(tipo operazione vuoto)",
        amount=row.amount,
        transaction_date=row.operation_date,
        description=description,
    )


def _candidate_to_transaction(
    candidate: TradeCandidate, filename: str
) -> Transaction:
    rows = tuple(candidate.statement_rows + candidate.tax_rows)
    return _make_transaction(
        filename=filename,
        rows=rows,
        order_rows=tuple(candidate.order_rows),
        transaction_date=candidate.transaction_date,
        transaction_type=candidate.transaction_type,
        ticker=candidate.ticker,
        quantity=candidate.quantity,
        unit_price=candidate.unit_price,
        gross_amount=candidate.gross_amount,
        fees=candidate.fees,
        taxes=sum(
            (abs(row.amount or MONEY_ZERO) for row in candidate.tax_rows),
            MONEY_ZERO,
        ),
        net_cash_amount=candidate.net_cash_amount
        + sum((row.amount or MONEY_ZERO for row in candidate.tax_rows), MONEY_ZERO),
    )


def build_import_plan(
    statement_path: Path,
    orders_path: Path,
    instruments: dict[str, Instrument],
) -> tuple[list[Transaction], list[UnsupportedRow]]:
    statement_rows = read_statement(statement_path)
    order_rows = read_orders(orders_path)

    statement_trades: dict[tuple[date, str], list[StatementRow]] = defaultdict(list)
    orders_by_key: dict[tuple[date, str], list[OrderRow]] = defaultdict(list)
    tax_rows_by_date: dict[date, list[StatementRow]] = defaultdict(list)
    transactions: list[Transaction] = []
    unsupported_rows: list[UnsupportedRow] = []
    trade_candidates: list[TradeCandidate] = []
    unidentified_sale_dates: set[date] = set()

    for order in order_rows:
        key = (order.value_date, _normalized_title(order.title))
        orders_by_key[key].append(order)

    for row in statement_rows:
        operation = row.operation_type.strip()
        if row.status.casefold() != "contabilizzato":
            continue
        if row.amount is None or row.amount == MONEY_ZERO:
            continue
        if operation.casefold() == TRADE_OPERATION.casefold():
            try:
                title = _trade_title(row.description, row.number)
            except ValueError as error:
                unsupported_rows.append(
                    _unsupported(
                        row, str(error), source_filename=statement_path.name
                    )
                )
                if row.amount > MONEY_ZERO:
                    unidentified_sale_dates.add(row.value_date)
                continue
            statement_trades[
                (row.value_date, _normalized_title(title))
            ].append(row)
            continue
        if operation == TAX_OPERATION:
            if row.amount >= MONEY_ZERO:
                unsupported_rows.append(
                    _unsupported(
                        row,
                        "ritenuta con segno inatteso",
                        source_filename=statement_path.name,
                    )
                )
                continue
            tax_rows_by_date[row.value_date].append(row)
            continue
        if operation in {
            "Imposta bollo dossier titoli",
            "Imposta bollo conto corrente",
        }:
            if row.amount >= MONEY_ZERO:
                unsupported_rows.append(
                    _unsupported(
                        row,
                        "imposta con segno inatteso",
                        source_filename=statement_path.name,
                    )
                )
                continue
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(row,),
                    transaction_date=row.operation_date,
                    transaction_type="TAX",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=abs(row.amount),
                    taxes=abs(row.amount),
                    net_cash_amount=row.amount,
                )
            )
            continue
        if operation in {"Bonifico SEPA Italia", "Bonifico Istantaneo"}:
            transaction_type = "DEPOSIT" if row.amount > MONEY_ZERO else "WITHDRAWAL"
            transactions.append(
                _make_transaction(
                    filename=statement_path.name,
                    rows=(row,),
                    transaction_date=row.operation_date,
                    transaction_type=transaction_type,
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=abs(row.amount),
                    net_cash_amount=row.amount,
                )
            )
            continue
        unsupported_rows.append(_unsupported(row, source_filename=statement_path.name))

    all_trade_keys = set(statement_trades) | set(orders_by_key)
    for key in sorted(all_trade_keys, key=lambda item: (item[0], item[1])):
        movements = statement_trades.get(key, [])
        orders = orders_by_key.get(key, [])
        if not movements or not orders:
            if movements:
                reason = "nessun ordine trovato per data valuta e titolo"
                unsupported_rows.extend(
                    _unsupported(
                        row, reason, source_filename=statement_path.name
                    )
                    for row in movements
                )
            else:
                for order in orders:
                    unsupported_rows.append(
                        UnsupportedRow(
                            source_filename=orders_path.name,
                            number=order.number,
                            operation_type=order.description,
                            amount=order.gross_amount,
                            transaction_date=order.operation_date,
                            description=(
                                f"{order.title} ({order.isin}): "
                                "nessun movimento di conto trovato per data valuta"
                            ),
                        )
                    )
            continue

        reason = None
        isins = {order.isin for order in orders}
        sides = {order.side for order in orders}
        operation_dates = {order.operation_date for order in orders}
        currencies = {order.currency for order in orders}
        if len(isins) != 1 or not next(iter(isins), ""):
            reason = "ISIN degli ordini assente o non univoco"
        elif sides not in ({"A"}, {"V"}):
            reason = "segno degli ordini assente o non univoco"
        elif len(operation_dates) != 1:
            reason = "date operazione degli ordini non univoche"
        elif currencies != {"EUR"}:
            reason = "valuta degli ordini diversa da EUR o non univoca"
        elif any(row.status.casefold() != "contabilizzato" for row in movements):
            reason = "movimento di conto non contabilizzato"
        else:
            side = next(iter(sides))
            expected_sign = -1 if side == "A" else 1
            if any(
                row.amount is None or row.amount * expected_sign <= MONEY_ZERO
                for row in movements
            ):
                reason = "segno del movimento di conto non coerente con l'ordine"

        if reason is None:
            ticker = instruments.get(next(iter(isins), ""))
            if ticker is None:
                reason = (
                    f"ISIN {next(iter(isins), '')!r} non presente in "
                    "public.instruments"
                )

        quantity = sum((order.quantity for order in orders), MONEY_ZERO)
        gross_amount = sum((order.gross_amount for order in orders), MONEY_ZERO)
        fees = sum((order.fees for order in orders), MONEY_ZERO)
        net_cash_amount = sum(
            (row.amount or MONEY_ZERO for row in movements), MONEY_ZERO
        )
        expected_net = (
            -(gross_amount + fees)
            if sides == {"A"}
            else gross_amount - fees
        )
        if reason is None and abs(net_cash_amount - expected_net) > Decimal("0.02"):
            reason = (
                "controvalore degli ordini non coerente con il flusso "
                "del movimento di conto"
            )
        if reason is not None:
            unsupported_rows.extend(
                _unsupported(row, reason, source_filename=statement_path.name)
                for row in movements
            )
            continue

        order = orders[0]
        ticker = instruments[order.isin].ticker
        transaction_type = "BUY" if order.side == "A" else "SELL"
        trade_candidates.append(
            TradeCandidate(
                transaction_date=order.operation_date,
                transaction_type=transaction_type,
                ticker=ticker,
                quantity=quantity.quantize(
                    DATABASE_SCALE, rounding=ROUND_HALF_UP
                ),
                unit_price=(gross_amount / quantity).quantize(
                    DATABASE_SCALE, rounding=ROUND_HALF_UP
                ),
                gross_amount=gross_amount,
                fees=fees,
                net_cash_amount=net_cash_amount,
                statement_rows=movements,
                order_rows=orders,
                tax_rows=[],
            )
        )

    sales_by_value_date: dict[date, list[TradeCandidate]] = defaultdict(list)
    sold_titles_by_value_date: dict[date, set[str]] = defaultdict(set)
    for (value_date, title), orders in orders_by_key.items():
        if any(order.side == "V" for order in orders):
            sold_titles_by_value_date[value_date].add(title)
    for (value_date, title), movements in statement_trades.items():
        if any((row.amount or MONEY_ZERO) > MONEY_ZERO for row in movements):
            sold_titles_by_value_date[value_date].add(title)

    for candidate in trade_candidates:
        if candidate.transaction_type == "SELL":
            sale_date = candidate.order_rows[0].value_date
            sales_by_value_date[sale_date].append(candidate)

    for value_date, tax_rows in tax_rows_by_date.items():
        sales = sales_by_value_date.get(value_date, [])
        possible_titles = sold_titles_by_value_date.get(value_date, set())
        if (
            value_date not in unidentified_sale_dates
            and len(possible_titles) == 1
            and len(sales) == 1
            and _normalized_title(sales[0].order_rows[0].title)
            in possible_titles
        ):
            sales[0].tax_rows.extend(tax_rows)
        else:
            if value_date in unidentified_sale_dates:
                reason = (
                    "ritenuta non allocata: movimento di vendita con titolo "
                    "non riconosciuto nella stessa data valuta"
                )
            elif len(possible_titles) > 1:
                reason = (
                    "ritenuta non allocata: più titoli venduti nella stessa "
                    "data valuta ("
                    + ", ".join(sorted(possible_titles))
                    + ")"
                )
            elif not sales:
                reason = "nessuna vendita trovata nella stessa data valuta"
            else:
                reason = (
                    "ritenuta non allocata: vendita non abbinabile in modo "
                    "univoco nella data valuta"
                )
            unsupported_rows.extend(
                _unsupported(
                    row, reason, source_filename=statement_path.name
                )
                for row in tax_rows
            )

    transactions.extend(
        _candidate_to_transaction(candidate, statement_path.name)
        for candidate in trade_candidates
    )
    transactions.sort(key=lambda transaction: transaction.source_rows[0])
    return transactions, unsupported_rows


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
        description="Importa i movimenti Fineco in portfolio_transactions."
    )
    parser.add_argument(
        "--statement",
        type=Path,
        default=ROOT / "import" / "Fineco Movimenti.xlsx",
        help="Workbook movimenti (predefinito: import/Fineco Movimenti.xlsx).",
    )
    parser.add_argument(
        "--orders",
        type=Path,
        default=ROOT / "import" / "Fineco Ordini.xlsx",
        help="Workbook ordini (predefinito: import/Fineco Ordini.xlsx).",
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
            isin: Instrument(ticker=ticker)
            for isin, (ticker, _) in instrument_rows.items()
        }
        transactions, unsupported_rows = build_import_plan(
            args.statement, args.orders, instruments
        )
        if unsupported_rows:
            print(
                f"ATTENZIONE: {len(unsupported_rows)} righe non gestite; "
                "non verranno importate."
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
                    f"  {row.source_filename}, riga {row.number} "
                    f"({date_label}, {amount_label}, "
                    f"{row.operation_type}): {row.description}"
                )
        else:
            print("Nessuna riga con tipologia o abbinamento non gestito.")

        counts = Counter(
            transaction.transaction_type for transaction in transactions
        )
        print(
            f"Movimenti da importare: {len(transactions)} "
            f"({', '.join(f'{kind}={count}' for kind, count in sorted(counts.items()))})"
        )
        print(f"Righe non importate: {len(unsupported_rows)}")
        if not args.apply:
            print("Anteprima: nessuna scrittura eseguita. Aggiungi --apply per importare.")
            return 0

        inserted, already_imported = import_transactions(
            transactions, args.portfolio_id, database_url
        )
        print(
            f"Importazione completata: {inserted} inserite, "
            f"{already_imported} già presenti."
        )
        return 0
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Errore: {error}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
