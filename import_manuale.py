import argparse
import importlib
import os
import warnings
from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

from dotenv import load_dotenv

from import_transaction_identity import content_fingerprint

ROOT = Path(__file__).resolve().parent
WORKSHEET_NAME = "portfolio_transactions"
RULES_SHEET_NAME = "Regole_e_Valori"
VALIDATION_COLUMN = "STATO_VALIDAZIONE"
TRANSACTION_SOURCE = "import manuale"
TRANSACTION_TYPES = {
    "BUY",
    "SELL",
    "DIVIDEND",
    "FEE",
    "TAX",
    "DEPOSIT",
    "WITHDRAWAL",
    "TRANSFER_OUT",
    "TRANSFER_IN",
}
TICKER_REQUIRED_TYPES = {
    "BUY",
    "SELL",
    "DIVIDEND",
    "TRANSFER_OUT",
    "TRANSFER_IN",
}
TICKER_FORBIDDEN_TYPES = {"DEPOSIT", "WITHDRAWAL"}
QUANTITY_REQUIRED_TYPES = {"BUY", "SELL", "TRANSFER_OUT", "TRANSFER_IN"}
PRICE_REQUIRED_TYPES = {"BUY", "SELL"}
TRANSFER_TYPES = {"TRANSFER_OUT", "TRANSFER_IN"}
DATABASE_COLUMNS = (
    "portfolio_id",
    "broker_id",
    "ticker",
    "transaction_type",
    "transaction_date",
    "quantity",
    "unit_price",
    "gross_amount",
    "fees",
    "taxes",
    "net_cash_amount",
    "import_fingerprint",
    "source",
    "notes",
)
WORKBOOK_DATA_HEADERS = (
    "portfolio_id",
    "broker_id",
    "ticker",
    "transaction_type",
    "transaction_date",
    "quantity",
    "unit_price",
    "gross_amount",
    "fees",
    "taxes",
    "net_cash_amount",
    "notes",
)
WORKBOOK_HEADERS = WORKBOOK_DATA_HEADERS + (VALIDATION_COLUMN,)
LEGACY_WORKBOOK_HEADERS = (
    WORKBOOK_DATA_HEADERS[:-1] + ("source", "notes", VALIDATION_COLUMN)
)
MAX_NUMERIC_VALUE = Decimal("1000000000000")
MAX_DECIMAL_PLACES = 8


@dataclass(frozen=True)
class Transaction:
    portfolio_id: int
    broker_id: int
    ticker: str | None
    transaction_type: str
    transaction_date: date
    quantity: Decimal | None
    unit_price: Decimal | None
    gross_amount: Decimal
    fees: Decimal
    taxes: Decimal
    net_cash_amount: Decimal | None
    import_fingerprint: str
    source: str | None
    notes: str | None

    def database_values(self) -> tuple[object, ...]:
        return tuple(getattr(self, column) for column in DATABASE_COLUMNS)


def _is_empty(value: object) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _parse_id(value: object, column: str, row_number: int) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: {value!r}."
        )
    try:
        numeric_value = Decimal(str(value))
    except InvalidOperation as error:
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: {value!r}."
        ) from error
    if not numeric_value.is_finite() or numeric_value != numeric_value.to_integral_value():
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: "
            "deve essere un numero intero."
        )
    parsed_value = int(numeric_value)
    if parsed_value <= 0:
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: "
            "deve essere maggiore di zero."
        )
    return parsed_value


def _parse_decimal(
    value: object,
    column: str,
    row_number: int,
    *,
    required: bool,
    strictly_positive: bool = False,
    non_negative: bool = False,
) -> Decimal | None:
    if _is_empty(value):
        if required:
            raise ValueError(
                f"Il campo {column} è obbligatorio alla riga {row_number}."
            )
        return None
    if isinstance(value, bool):
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: {value!r}."
        )
    try:
        parsed_value = Decimal(str(value).strip())
    except (InvalidOperation, ValueError) as error:
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: {value!r}."
        ) from error
    if not parsed_value.is_finite():
        raise ValueError(
            f"Valore {column} non finito alla riga {row_number}: {value!r}."
        )
    if abs(parsed_value) >= MAX_NUMERIC_VALUE:
        raise ValueError(
            f"Valore {column} fuori dall'intervallo numeric(20, 8) "
            f"alla riga {row_number}."
        )
    if parsed_value.as_tuple().exponent < -MAX_DECIMAL_PLACES:
        raise ValueError(
            f"Valore {column} con più di 8 decimali alla riga {row_number}."
        )
    if strictly_positive and parsed_value <= 0:
        raise ValueError(
            f"Il campo {column} deve essere maggiore di zero "
            f"alla riga {row_number}."
        )
    if non_negative and parsed_value < 0:
        raise ValueError(
            f"Il campo {column} non può essere negativo alla riga {row_number}."
        )
    return parsed_value


def _parse_text(value: object, column: str, row_number: int) -> str | None:
    if _is_empty(value):
        return None
    if not isinstance(value, str) or value.lstrip().startswith("="):
        raise ValueError(
            f"Valore {column} non valido alla riga {row_number}: "
            "è richiesto testo semplice."
        )
    return value.strip()


def _parse_transaction_date(value: object, row_number: int) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value.strip())
        except ValueError:
            pass
    raise ValueError(
        f"Data transazione non valida alla riga {row_number}: {value!r}. "
        "Usare una data Excel o il formato YYYY-MM-DD."
    )


def _build_transaction(values: tuple[object, ...], row_number: int) -> Transaction:
    (
        portfolio_id,
        broker_id,
        ticker_value,
        transaction_type_value,
        transaction_date_value,
        quantity_value,
        unit_price_value,
        gross_amount_value,
        fees_value,
        taxes_value,
        net_cash_amount_value,
        notes_value,
    ) = values

    ticker = _parse_text(ticker_value, "ticker", row_number)
    transaction_type_text = _parse_text(
        transaction_type_value, "transaction_type", row_number
    )
    if transaction_type_text is None:
        raise ValueError(
            f"Il campo transaction_type è obbligatorio alla riga {row_number}."
        )
    transaction_type = transaction_type_text.upper()
    if transaction_type not in TRANSACTION_TYPES:
        raise ValueError(
            f"Tipo transazione non ammesso alla riga {row_number}: "
            f"{transaction_type_text!r}."
        )

    quantity = _parse_decimal(
        quantity_value,
        "quantity",
        row_number,
        required=transaction_type in QUANTITY_REQUIRED_TYPES,
        strictly_positive=not _is_empty(quantity_value),
    )
    unit_price = _parse_decimal(
        unit_price_value,
        "unit_price",
        row_number,
        required=transaction_type in PRICE_REQUIRED_TYPES,
        strictly_positive=not _is_empty(unit_price_value),
    )
    gross_amount = _parse_decimal(
        gross_amount_value,
        "gross_amount",
        row_number,
        required=True,
        non_negative=True,
    )
    fees = _parse_decimal(
        fees_value, "fees", row_number, required=True, non_negative=True
    )
    taxes = _parse_decimal(
        taxes_value, "taxes", row_number, required=True, non_negative=True
    )
    net_cash_amount = _parse_decimal(
        net_cash_amount_value,
        "net_cash_amount",
        row_number,
        required=transaction_type not in TRANSFER_TYPES,
    )

    if transaction_type in TICKER_REQUIRED_TYPES and ticker is None:
        raise ValueError(
            f"Il ticker è obbligatorio per {transaction_type} "
            f"alla riga {row_number}."
        )
    if transaction_type in TICKER_FORBIDDEN_TYPES and ticker is not None:
        raise ValueError(
            f"Il ticker deve essere vuoto per {transaction_type} "
            f"alla riga {row_number}."
        )
    if transaction_type in TRANSFER_TYPES and net_cash_amount is not None:
        raise ValueError(
            f"net_cash_amount deve essere vuoto per {transaction_type} "
            f"alla riga {row_number}."
        )

    portfolio_id = _parse_id(portfolio_id, "portfolio_id", row_number)
    broker_id = _parse_id(broker_id, "broker_id", row_number)
    transaction_date = _parse_transaction_date(transaction_date_value, row_number)
    notes = _parse_text(notes_value, "notes", row_number)
    if transaction_type == "FEE":
        if fees == 0:
            fees = abs(gross_amount)
        gross_amount = Decimal(0)
    elif transaction_type == "TAX":
        if taxes == 0:
            taxes = abs(gross_amount)
        gross_amount = Decimal(0)
    fingerprint = content_fingerprint(
        (
            ticker,
            transaction_type,
            transaction_date,
            quantity,
            unit_price,
            gross_amount,
            fees,
            taxes,
            net_cash_amount,
        )
    )
    return Transaction(
        portfolio_id=portfolio_id,
        broker_id=broker_id,
        ticker=ticker,
        transaction_type=transaction_type,
        transaction_date=transaction_date,
        quantity=quantity,
        unit_price=unit_price,
        gross_amount=gross_amount,
        fees=fees,
        taxes=taxes,
        net_cash_amount=net_cash_amount,
        import_fingerprint=fingerprint,
        source=TRANSACTION_SOURCE,
        notes=notes,
    )


def read_transactions(workbook_path: Path) -> list[Transaction]:
    try:
        openpyxl = importlib.import_module("openpyxl")
    except ModuleNotFoundError as error:
        if error.name != "openpyxl":
            raise
        raise RuntimeError(
            "La libreria openpyxl non è installata. "
            "Esegui 'python -m pip install -r requirements.txt'."
        ) from error

    with warnings.catch_warnings():
        warnings.filterwarnings(
            "ignore",
            message="Data Validation extension is not supported and will be removed",
            category=UserWarning,
            module="openpyxl.worksheet._reader",
        )
        workbook = openpyxl.load_workbook(
            workbook_path, data_only=False, read_only=False
        )
    try:
        missing_sheets = {
            WORKSHEET_NAME,
            RULES_SHEET_NAME,
        } - set(workbook.sheetnames)
        if missing_sheets:
            raise ValueError(
                "Fogli mancanti nel workbook: " + ", ".join(sorted(missing_sheets))
            )
        worksheet = workbook[WORKSHEET_NAME]
        headers = tuple(
            worksheet.cell(row=1, column=column).value
            for column in range(1, worksheet.max_column + 1)
        )
        legacy_source_column = headers == LEGACY_WORKBOOK_HEADERS
        if headers != WORKBOOK_HEADERS and not legacy_source_column:
            raise ValueError(
                "Le intestazioni del foglio portfolio_transactions non "
                "corrispondono alla struttura attesa. Aggiornare insieme "
                "workbook e script dopo ogni modifica dello schema DB."
            )

        transactions = []
        for row_number, row in enumerate(
            worksheet.iter_rows(
                min_row=3, max_col=len(headers), values_only=True
            ),
            start=3,
        ):
            workbook_values = (
                row[: len(WORKBOOK_DATA_HEADERS) - 1] + (row[-2],)
                if legacy_source_column
                else row[: len(WORKBOOK_DATA_HEADERS)]
            )
            if all(_is_empty(value) for value in workbook_values):
                continue
            transactions.append(_build_transaction(workbook_values, row_number))
        return transactions
    finally:
        workbook.close()


def _validate_database_references(cursor, transactions: list[Transaction]) -> None:
    portfolio_ids = sorted({transaction.portfolio_id for transaction in transactions})
    broker_ids = sorted({transaction.broker_id for transaction in transactions})
    tickers = sorted(
        {transaction.ticker for transaction in transactions if transaction.ticker}
    )

    cursor.execute(
        "SELECT id FROM public.portfolios WHERE id = ANY(%s)", (portfolio_ids,)
    )
    missing_portfolios = set(portfolio_ids) - {row[0] for row in cursor.fetchall()}
    if missing_portfolios:
        raise ValueError(
            "ID portafoglio non presenti in public.portfolios: "
            + ", ".join(map(str, sorted(missing_portfolios)))
        )

    cursor.execute("SELECT id FROM public.brokers WHERE id = ANY(%s)", (broker_ids,))
    missing_brokers = set(broker_ids) - {row[0] for row in cursor.fetchall()}
    if missing_brokers:
        raise ValueError(
            "ID broker non presenti in public.brokers: "
            + ", ".join(map(str, sorted(missing_brokers)))
        )

    if tickers:
        cursor.execute(
            "SELECT ticker FROM public.instruments WHERE ticker = ANY(%s)",
            (tickers,),
        )
        missing_tickers = set(tickers) - {row[0] for row in cursor.fetchall()}
        if missing_tickers:
            raise ValueError(
                "Ticker non presenti in public.instruments: "
                + ", ".join(sorted(missing_tickers))
            )


def _existing_transactions(
    cursor, transactions: list[Transaction]
) -> Counter[tuple[int, int, str]]:
    portfolio_ids = sorted({transaction.portfolio_id for transaction in transactions})
    broker_ids = sorted({transaction.broker_id for transaction in transactions})
    cursor.execute(
        f"""
        SELECT portfolio_id, broker_id, import_fingerprint, ticker,
               transaction_type, transaction_date, quantity, unit_price,
               gross_amount, fees, taxes, net_cash_amount
        FROM public.portfolio_transactions
        WHERE portfolio_id = ANY(%s) AND broker_id = ANY(%s)
        """,
        (portfolio_ids, broker_ids),
    )
    return Counter(
        (
            row[0],
            row[1],
            (
                content_fingerprint(row[3:])
                if row[4] in {"FEE", "TAX"}
                else row[2] or content_fingerprint(row[3:])
            ),
        )
        for row in cursor.fetchall()
    )


def import_transactions(
    transactions: list[Transaction], database_url: str
) -> tuple[int, int]:
    try:
        db_driver = importlib.import_module("psycopg2")
    except ModuleNotFoundError as error:
        if error.name != "psycopg2":
            raise
        raise RuntimeError(
            "La libreria psycopg2 non è installata. "
            "Esegui 'python -m pip install -r requirements.txt'."
        ) from error

    connection = db_driver.connect(database_url)
    try:
        with connection:
            with connection.cursor() as cursor:
                _validate_database_references(cursor, transactions)
                existing = _existing_transactions(cursor, transactions)
                pending = []
                already_imported = 0
                for transaction in transactions:
                    key = (
                        transaction.portfolio_id,
                        transaction.broker_id,
                        transaction.import_fingerprint,
                    )
                    if existing[key]:
                        existing[key] -= 1
                        already_imported += 1
                    else:
                        pending.append(transaction.database_values())
                if pending:
                    placeholders = ", ".join(["%s"] * len(DATABASE_COLUMNS))
                    cursor.executemany(
                        f"""
                        INSERT INTO public.portfolio_transactions ({", ".join(DATABASE_COLUMNS)})
                        VALUES ({placeholders})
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
        description=(
            "Importa le righe del workbook manuale in "
            "public.portfolio_transactions."
        )
    )
    parser.add_argument(
        "--workbook",
        type=Path,
        default=ROOT / "import" / "import_manuale.xlsx",
        help="Workbook di importazione (predefinito: import/import_manuale.xlsx).",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Scrive nel database; senza questa opzione mostra solo l'anteprima.",
    )
    args = parser.parse_args()

    try:
        transactions = read_transactions(args.workbook)
        print(f"Movimenti validi nel workbook: {len(transactions)}")
        counts = Counter(
            transaction.transaction_type for transaction in transactions
        )
        if counts:
            print(
                "Per tipo: "
                + ", ".join(
                    f"{kind}={count}" for kind, count in sorted(counts.items())
                )
            )
        if not transactions:
            print("Nessuna riga da importare.")
            return 0
        if not args.apply:
            print(
                "Anteprima: nessuna scrittura eseguita. "
                "Aggiungi --apply per importare."
            )
            return 0
        inserted, already_imported = import_transactions(
            transactions, _load_database_url()
        )
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Errore: {error}")
        return 1

    print(
        f"Import completato: {inserted} inseriti, "
        f"{already_imported} già presenti."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
