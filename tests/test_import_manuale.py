import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory

from import_manuale import (
    DATABASE_COLUMNS,
    LEGACY_WORKBOOK_HEADERS,
    TRANSACTION_SOURCE,
    WORKBOOK_HEADERS,
    VALIDATION_COLUMN,
    _build_transaction,
    read_transactions,
)


class ManualImportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.values = (
            1,
            2,
            "ABC",
            "BUY",
            date(2026, 8, 11),
            Decimal("2.00"),
            Decimal("10.000"),
            Decimal("20.00"),
            Decimal("0"),
            Decimal("0"),
            Decimal("-20.00"),
            "Nota personale",
        )

    def test_manual_source_is_set_by_importer_and_notes_are_not_fingerprinted(self) -> None:
        first = _build_transaction(self.values, 3)
        changed_note = _build_transaction(
            self.values[:-1] + ("Nota aggiornata",), 3
        )

        self.assertEqual(first.source, "import manuale")
        self.assertEqual(first.source, TRANSACTION_SOURCE)
        self.assertEqual(first.notes, "Nota personale")
        self.assertNotEqual(first.notes, changed_note.notes)
        self.assertEqual(first.import_fingerprint, changed_note.import_fingerprint)

    def test_manual_tax_moves_gross_amount_into_taxes(self) -> None:
        tax = _build_transaction(
            (
                1,
                2,
                None,
                "TAX",
                date(2026, 8, 11),
                None,
                None,
                Decimal("5.00"),
                Decimal("0"),
                Decimal("0"),
                Decimal("-5.00"),
                "Bollo",
            ),
            3,
        )

        self.assertEqual(tax.gross_amount, Decimal(0))
        self.assertEqual(tax.taxes, Decimal("5.00"))

    def test_manual_workbook_headers_omit_source(self) -> None:
        self.assertNotIn("source", WORKBOOK_HEADERS)
        self.assertIn("source", LEGACY_WORKBOOK_HEADERS)
        self.assertEqual(WORKBOOK_HEADERS[-1], VALIDATION_COLUMN)
        self.assertIn("import_fingerprint", DATABASE_COLUMNS)

    def test_workbook_source_is_ignored_when_present_or_absent(self) -> None:
        import openpyxl

        with TemporaryDirectory() as directory:
            fingerprints = []
            for index, headers in enumerate(
                (WORKBOOK_HEADERS, LEGACY_WORKBOOK_HEADERS)
            ):
                workbook = openpyxl.Workbook()
                sheet = workbook.active
                sheet.title = "portfolio_transactions"
                workbook.create_sheet("Regole_e_Valori")
                sheet.append(headers)
                sheet.append(["descrizione"] * len(headers))
                data = [
                    1,
                    2,
                    "ABC",
                    "BUY",
                    date(2026, 8, 11),
                    Decimal("2.00"),
                    Decimal("10.000"),
                    Decimal("20.00"),
                    Decimal("0"),
                    Decimal("0"),
                    Decimal("-20.00"),
                    "Nota personale",
                    "OK",
                ]
                if headers == LEGACY_WORKBOOK_HEADERS:
                    data.insert(11, "source Excel ignorata")
                sheet.append(data)
                path = Path(directory) / f"manual-{index}.xlsx"
                workbook.save(path)
                workbook.close()

                transaction = read_transactions(path)[0]
                self.assertEqual(transaction.source, TRANSACTION_SOURCE)
                self.assertEqual(transaction.notes, "Nota personale")
                fingerprints.append(transaction.import_fingerprint)

            self.assertEqual(fingerprints[0], fingerprints[1])


if __name__ == "__main__":
    unittest.main()
