import unittest
from datetime import date
from decimal import Decimal

from import_degiro_account import StatementRow as DegiroRow
from import_degiro_account import _make_transaction as make_degiro_transaction
from import_directa_account import StatementRow as DirectaRow
from import_directa_account import _make_transaction as make_directa_transaction
from import_fineco_account import StatementRow as FinecoRow
from import_fineco_account import _make_transaction as make_fineco_transaction
from import_transaction_identity import content_reference


class ContentReferenceTests(unittest.TestCase):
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
            "import_ref=old.csv:rows=10,11 | Ordine=123 | Acquisto ABC",
        )

    def test_reference_ignores_source_row_numbers_and_order_row_metadata(self) -> None:
        updated_record = self.record[:-1] + (
            "import_ref=new.csv:rows=16,17 | "
            "orders=Fineco Ordini.xlsx:rows=44,45 | "
            "Ordine=123 | Acquisto ABC",
        )

        self.assertEqual(
            content_reference(self.record), content_reference(updated_record)
        )

    def test_reference_changes_when_transaction_content_changes(self) -> None:
        changed_record = self.record[:7] + (Decimal("2"),) + self.record[8:]

        self.assertNotEqual(
            content_reference(self.record), content_reference(changed_record)
        )

    def test_reference_is_stable_for_equivalent_decimal_values(self) -> None:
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
            "Acquisto ABC | Ordine=123 | import_ref=other.csv:rows=2,3",
        )

        self.assertEqual(
            content_reference(self.record), content_reference(equivalent_record)
        )

    def test_broker_import_references_ignore_source_row_numbers(self) -> None:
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
                ).import_reference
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
                ).import_reference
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
                ).import_reference
            )

        self.assertEqual(degiro_references[0], degiro_references[1])
        self.assertEqual(directa_references[0], directa_references[1])
        self.assertEqual(fineco_references[0], fineco_references[1])


if __name__ == "__main__":
    unittest.main()
