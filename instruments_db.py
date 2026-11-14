import importlib


def load_psycopg2():
    try:
        return importlib.import_module("psycopg2")
    except ModuleNotFoundError as error:
        if error.name != "psycopg2":
            raise
        raise RuntimeError(
            "La libreria psycopg2 non è installata. "
            "Esegui 'python -m pip install -r requirements.txt'."
        ) from error


def load_instrument_mappings(database_url, db_driver):
    connection = db_driver.connect(database_url)
    try:
        with connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    """
                    SELECT ticker, isin, tipo
                    FROM public.instruments
                    ORDER BY ticker;
                    """
                )
                rows = cursor.fetchall()
    finally:
        connection.close()

    if not rows:
        raise ValueError(
            "La tabella public.instruments non contiene strumenti. "
            "Aggiungi l'anagrafica direttamente in Supabase."
        )

    instruments = {}
    for row_number, (ticker, isin, tipo) in enumerate(rows, start=1):
        ticker = (ticker or "").strip()
        isin = (isin or "").strip().upper()
        kind = (tipo or "").strip()
        if not ticker:
            raise ValueError(
                f"Ticker vuoto in public.instruments alla riga {row_number}"
            )
        if not isin:
            continue
        instrument = (ticker, kind)
        previous = instruments.get(isin)
        if previous is not None and previous != instrument:
            raise ValueError(
                f"ISIN {isin!r} associato a strumenti diversi "
                "in public.instruments."
            )
        instruments[isin] = instrument
    return instruments


def load_instruments(database_url, db_driver):
    connection = db_driver.connect(database_url)
    try:
        with connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    """
                    SELECT ticker, ticker_yf, ticker_eodhd, isin_stfi, description, tipo
                    FROM public.instruments
                    ORDER BY ticker;
                    """
                )
                rows = cursor.fetchall()
    finally:
        connection.close()

    if not rows:
        raise ValueError(
            "La tabella public.instruments non contiene strumenti. "
            "Aggiungi l'anagrafica direttamente in Supabase."
        )

    instruments = []
    seen_tickers = set()
    for row_number, row in enumerate(rows, start=1):
        ticker, yahoo_ticker, eodhd_ticker, stfi_isin, description, tipo = row
        ticker = (ticker or "").strip()
        yahoo_ticker = (yahoo_ticker or "").strip()
        eodhd_ticker = (eodhd_ticker or "").strip()
        stfi_isin = (stfi_isin or "").strip()
        if not ticker:
            raise ValueError(
                f"Ticker vuoto in public.instruments alla riga {row_number}"
            )
        if ticker in seen_tickers:
            raise ValueError(
                f"Ticker duplicato '{ticker}' in public.instruments"
            )
        seen_tickers.add(ticker)
        if not yahoo_ticker and not eodhd_ticker and not stfi_isin:
            print(
                f"Salto {ticker}: ticker_yf, ticker_eodhd e isin_stfi "
                "sono vuoti."
            )
            continue
        instruments.append(
            (
                ticker,
                yahoo_ticker,
                eodhd_ticker,
                stfi_isin,
                (description or "").strip() or None,
                (tipo or "").strip() or None,
            )
        )

    return instruments
