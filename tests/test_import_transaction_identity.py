import unittest
from datetime import date
from decimal import Decimal

from import_degiro_account import StatementRow as DegiroRow
from import_degiro_account import _make_transaction as make_degiro_transaction
from import_directa_account import StatementRow as DirectaRow
from import_directa_account import _make_transaction as make_directa_transaction
from import_fineco_account import StatementRow as FinecoRow
from import_fineco_account import _make_transaction as make_fineco_transaction
from import_transaction_identity import content_fingerprint


class ContentFingerprintTests(unittest.TestCase):
    def setUp(self) -> None:
        self.record = (
            "ABC",
            "BUY",
            date(2026, 8, 11),
            Decimal("2.00"),
            Decimal("10.000"),
            Decimal("20.00"),
            Decimal("1.00"),
            Decimal("0"),
            Decimal("-21.00"),
        )

    def test_fingerprint_changes_when_transaction_content_changes(self) -> None:
        changed_record = self.record[:7] + (Decimal("2"),) + self.record[8:]

        self.assertNotEqual(
            content_fingerprint(self.record), content_fingerprint(changed_record)
        )

    def test_fingerprint_is_stable_for_equivalent_decimal_values(self) -> None:
        equivalent_record = (
            "ABC",
            "BUY",
            date(2026, 8, 11),
            Decimal("2"),
            Decimal("10"),
            Decimal("20"),
            Decimal("1"),
            Decimal("0.000"),
            Decimal("-21"),
        )

        self.assertEqual(
            content_fingerprint(self.record), content_fingerprint(equivalent_record)
        )

    def test_fingerprint_rejects_notes_or_other_extra_fields(self) -> None:
        with self.assertRaises(ValueError):
            content_fingerprint(self.record + ("nota utente",))

    def test_tax_fingerprint_uses_zero_gross_and_preserves_tax_amount(self) -> None:
        from_file = (
            None,
            "TAX",
            date(2026, 8, 11),
            None,
            None,
            Decimal("5.00"),
            Decimal("0"),
            Decimal("5.00"),
            Decimal("-5.00"),
        )
        normalized = from_file[:5] + (
            Decimal("0"),
            Decimal("0"),
            Decimal("5"),
            Decimal("-5"),
        )

        self.assertEqual(
            content_fingerprint(from_file), content_fingerprint(normalized)
        )

    def test_broker_import_fingerprints_ignore_source_row_numbers(self) -> None:
        transaction_date = date(2026, 8, 11)
        amount = Decimal("50")
        degiro_references = []
        directa_references = []
        fineco_references = []

        for row_number in (10, 100):
            degiro_references.append(
                make_degiro_transaction(
                    rows=(
                        DegiroRow(
                            row_number,
                            transaction_date,
                            "Deposito flatex",
                            "",
                            amount,
                            "",
                        ),
                    ),
                    transaction_type="DEPOSIT",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=amount,
                    net_cash_amount=amount,
                ).import_fingerprint
            )
            directa_references.append(
                make_directa_transaction(
                    rows=(
                        DirectaRow(
                            row_number,
                            transaction_date,
                            "Conferimento",
                            "",
                            "",
                            "",
                            "Deposito",
                            Decimal("0"),
                            amount,
                            "EUR",
                            "",
                        ),
                    ),
                    transaction_type="DEPOSIT",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=amount,
                    net_cash_amount=amount,
                ).import_fingerprint
            )
            fineco_references.append(
                make_fineco_transaction(
                    rows=(
                        FinecoRow(
                            row_number,
                            transaction_date,
                            transaction_date,
                            "Bonifico in entrata",
                            "Bonifico in entrata",
                            amount,
                            "",
                        ),
                    ),
                    transaction_date=transaction_date,
                    transaction_type="DEPOSIT",
                    ticker=None,
                    quantity=None,
                    unit_price=None,
                    gross_amount=amount,
                    net_cash_amount=amount,
                ).import_fingerprint
            )

        self.assertEqual(degiro_references[0], degiro_references[1])
        self.assertEqual(directa_references[0], directa_references[1])
        self.assertEqual(fineco_references[0], fineco_references[1])


if __name__ == "__main__":
    unittest.main()
