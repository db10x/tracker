(function () {
    const DECIMAL_SCALE = new Decimal(1);
    Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN });

    const elements = {
        portfolio: document.getElementById('transaction-import-portfolio'),
        format: document.getElementById('transaction-import-format'),
        brokerField: document.getElementById('transaction-import-broker-field'),
        broker: document.getElementById('transaction-import-broker'),
        manualTemplate: document.getElementById('transaction-import-manual-template'),
        files: document.getElementById('transaction-import-files'),
        drop: document.getElementById('transaction-import-drop'),
        filesLabel: document.getElementById('transaction-import-files-label'),
        status: document.getElementById('transaction-import-status'),
        issues: document.getElementById('transaction-import-issues'),
        analyze: document.getElementById('transaction-import-analyze'),
        confirm: document.getElementById('transaction-import-confirm'),
        results: document.getElementById('transaction-import-results'),
        rows: document.getElementById('transaction-import-rows')
    };
    const importSources = {
        degiro: 'degiro_account_csv',
        directa: 'directa_account_csv',
        fineco: 'fineco_account_xlsx',
        manual: 'import manuale'
    };
    const emptyAmount = new Decimal(0);
    let supabaseClient;
    let instruments = new Map();
    let instrumentTickers = new Set();
    let brokers = [];
    let pendingRows = [];
    let analysisTarget = null;
    let portfolios = [];
    let previewSort = { key: 'transaction_date', direction: 'asc' };

    function setStatus(message, kind) {
        elements.status.textContent = message;
        elements.status.hidden = !message;
        elements.status.classList.toggle('is-error', kind === 'error');
        elements.status.classList.toggle('is-warning', kind === 'warning');
    }

    function setIssues(issues) {
        elements.issues.replaceChildren();
        issues.forEach(issue => {
            const item = document.createElement('li');
            item.textContent = issue;
            elements.issues.appendChild(item);
        });
        elements.issues.hidden = issues.length === 0;
    }

    function resetPreview() {
        pendingRows = [];
        analysisTarget = null;
        elements.results.hidden = true;
        elements.confirm.hidden = true;
        elements.rows.replaceChildren();
        setIssues([]);
        setStatus('');
    }

    function normalizedDecimal(value) {
        const decimal = value instanceof Decimal ? value : new Decimal(value);
        if (decimal.isZero()) return '0';
        const fixed = decimal.toFixed();
        return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
    }

    function parseDecimal(value, label, rowNumber, options) {
        const settings = options || {};
        if (value === null || value === undefined || String(value).trim() === '') {
            if (settings.required) throw new Error(`${label} obbligatorio alla riga ${rowNumber}.`);
            return null;
        }
        let normalized = String(value).trim().replace(/[€\s]/g, '');
        if (normalized.includes(',')) normalized = normalized.replace(/\./g, '').replace(',', '.');
        let number;
        try {
            number = new Decimal(normalized);
        } catch (error) {
            throw new Error(`${label} non valido alla riga ${rowNumber}: ${String(value)}.`);
        }
        if (!number.isFinite() || number.abs().gte('1000000000000')) {
            throw new Error(`${label} fuori dall'intervallo numeric(20, 8) alla riga ${rowNumber}.`);
        }
        if (number.decimalPlaces() > 8) {
            throw new Error(`${label} con più di 8 decimali alla riga ${rowNumber}.`);
        }
        if (settings.positive && !number.isPositive()) {
            throw new Error(`${label} deve essere maggiore di zero alla riga ${rowNumber}.`);
        }
        if (settings.nonNegative && number.isNegative()) {
            throw new Error(`${label} non può essere negativo alla riga ${rowNumber}.`);
        }
        return number;
    }

    function parseDate(value, rowNumber) {
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
            return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
        }
        const raw = String(value === null || value === undefined ? '' : value).trim();
        let match = raw.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
        if (match) return `${match[3]}-${match[2]}-${match[1]}`;
        match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (match) {
            const date = new Date(`${raw}T00:00:00Z`);
            if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === raw) return raw;
        }
        if (typeof value === 'number' && window.XLSX) {
            const parsed = XLSX.SSF.parse_date_code(value);
            if (parsed) return `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
        }
        throw new Error(`Data non valida alla riga ${rowNumber}: ${raw || '(vuota)'}.`);
    }

    function csvRows(text, delimiter) {
        const rows = [];
        let row = [];
        let cell = '';
        let quoted = false;
        const source = text.replace(/^\uFEFF/, '');
        for (let index = 0; index < source.length; index += 1) {
            const char = source[index];
            if (char === '"') {
                if (quoted && source[index + 1] === '"') {
                    cell += '"';
                    index += 1;
                } else {
                    quoted = !quoted;
                }
            } else if (char === delimiter && !quoted) {
                row.push(cell);
                cell = '';
            } else if ((char === '\n' || char === '\r') && !quoted) {
                if (char === '\r' && source[index + 1] === '\n') index += 1;
                row.push(cell);
                if (row.some(value => value.trim())) rows.push(row);
                row = [];
                cell = '';
            } else {
                cell += char;
            }
        }
        if (quoted) throw new Error('Il CSV contiene un campo tra virgolette non chiuso.');
        row.push(cell);
        if (row.some(value => value.trim())) rows.push(row);
        return rows;
    }

    async function readCsv(file, delimiter) {
        const text = await file.text();
        const rows = csvRows(text, delimiter);
        if (rows.length < 2) throw new Error(`Il file ${file.name} non contiene righe di dati.`);
        return rows;
    }

    async function readWorkbook(file) {
        if (!window.XLSX) throw new Error('La libreria per leggere i file Excel non è disponibile.');
        const bytes = await file.arrayBuffer();
        const workbook = XLSX.read(bytes, { type: 'array', cellDates: false });
        if (!workbook.SheetNames.length) throw new Error(`Il file ${file.name} non contiene fogli.`);
        return workbook.SheetNames.map(name => ({
            name,
            rows: XLSX.utils.sheet_to_json(workbook.Sheets[name], {
                header: 1,
                raw: true,
                defval: null
            })
        }));
    }

    function headerIndexes(header, names, filename) {
        const indexes = {};
        names.forEach(name => {
            const matching = [];
            header.forEach((value, index) => {
                if (String(value || '').trim() === name) matching.push(index);
            });
            if (matching.length !== 1) {
                throw new Error(`${filename}: è richiesta una sola colonna "${name}" (trovate ${matching.length}).`);
            }
            indexes[name] = matching[0];
        });
        return indexes;
    }

    function workbookHeader(rows, required, filename) {
        for (let index = 0; index < rows.length; index += 1) {
            const headers = new Map();
            (rows[index] || []).forEach((value, column) => {
                if (value !== null && String(value).trim()) headers.set(String(value).trim(), column);
            });
            if (required.every(name => headers.has(name))) {
                return { row: index, indexes: headers };
            }
        }
        throw new Error(`${filename}: intestazione non trovata (${required.join(', ')}).`);
    }

    function instrumentForIsin(isin, rowNumber) {
        const found = instruments.get(String(isin || '').trim().toUpperCase());
        if (!found) throw new Error(`ISIN "${isin}" non presente in public.instruments (riga ${rowNumber}).`);
        return found;
    }

    function decimalValue(value) {
        return value === null || value === undefined ? null : normalizedDecimal(value);
    }

    function normalizedTransactionAmounts(row) {
        let grossAmount = new Decimal(row.gross_amount || 0);
        let fees = new Decimal(row.fees || 0);
        let taxes = new Decimal(row.taxes || 0);
        if (row.transaction_type === 'FEE') {
            if (fees.isZero()) fees = grossAmount.abs();
            grossAmount = emptyAmount;
        } else if (row.transaction_type === 'TAX') {
            if (taxes.isZero()) taxes = grossAmount.abs();
            grossAmount = emptyAmount;
        }
        return { gross_amount: grossAmount, fees, taxes };
    }

    async function transactionFingerprint(row) {
        const amounts = normalizedTransactionAmounts(row);
        const hashRecord = [
            row.ticker || null,
            row.transaction_type,
            row.transaction_date,
            decimalValue(row.quantity),
            decimalValue(row.unit_price),
            normalizedDecimal(amounts.gross_amount),
            normalizedDecimal(amounts.fees),
            normalizedDecimal(amounts.taxes),
            decimalValue(row.net_cash_amount)
        ];
        const encoded = new TextEncoder().encode(JSON.stringify(hashRecord));
        if (!window.crypto || !crypto.subtle) {
            throw new Error('Il browser non supporta la firma sicura richiesta per identificare le transazioni.');
        }
        const hash = await crypto.subtle.digest('SHA-256', encoded);
        return `sha256:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
    }

    async function makeTransaction(data) {
        validateTransaction(data, 'importazione');
        const noteParts = (data.noteParts || []).filter(Boolean);
        const fingerprint = await transactionFingerprint(data);
        return {
            portfolio_id: Number(elements.portfolio.value),
            broker_id: Number(data.broker_id),
            ticker: data.ticker || null,
            transaction_type: data.transaction_type,
            transaction_date: data.transaction_date,
            quantity: decimalValue(data.quantity),
            unit_price: decimalValue(data.unit_price),
            gross_amount: normalizedDecimal(data.gross_amount),
            fees: normalizedDecimal(data.fees || emptyAmount),
            taxes: normalizedDecimal(data.taxes || emptyAmount),
            net_cash_amount: decimalValue(data.net_cash_amount),
            import_fingerprint: fingerprint,
            source: data.source,
            notes: noteParts.length ? noteParts.join(' | ') : null
        };
    }

    function makeBaseRecord(data, notes) {
        const amounts = normalizedTransactionAmounts(data);
        return {
            transaction_date: data.transaction_date,
            transaction_type: data.transaction_type,
            ticker: data.ticker || null,
            quantity: data.quantity === null ? null : new Decimal(data.quantity),
            unit_price: data.unit_price === null ? null : new Decimal(data.unit_price),
            gross_amount: amounts.gross_amount,
            fees: amounts.fees,
            taxes: amounts.taxes,
            net_cash_amount: data.net_cash_amount === null ? null : new Decimal(data.net_cash_amount),
            noteParts: notes,
            source: data.source === undefined ? importSources[elements.format.value] : data.source,
            broker_id: data.broker_id || selectedBrokerId()
        };
    }

    function manualText(value, field, rowNumber) {
        if (value === null || value === undefined || String(value).trim() === '') return null;
        if (typeof value !== 'string' || value.trimStart().startsWith('=')) {
            throw new Error(`Valore ${field} non valido alla riga ${rowNumber}: è richiesto testo semplice.`);
        }
        return value.trim();
    }

    function selectedBrokerId() {
        const kind = elements.format.value;
        const name = kind === 'degiro' ? 'Degiro' : kind === 'directa' ? 'Directa' : kind === 'fineco' ? 'Fineco' : '';
        const broker = name
            ? brokers.find(item => item.name === name)
            : brokers.find(item => String(item.id) === elements.broker.value);
        if (!broker) throw new Error(name ? `Intermediario "${name}" non presente in public.brokers.` : 'Seleziona un intermediario valido.');
        return broker.id;
    }

    function validateTransaction(row, rowNumber) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(row.transaction_date || '')) {
            throw new Error(`Data transazione non valida alla riga ${rowNumber}.`);
        }
        const tickerRequired = ['BUY', 'SELL', 'DIVIDEND', 'TRANSFER_OUT', 'TRANSFER_IN'].includes(row.transaction_type);
        const tickerForbidden = ['DEPOSIT', 'WITHDRAWAL'].includes(row.transaction_type);
        if (!['BUY', 'SELL', 'DIVIDEND', 'FEE', 'TAX', 'DEPOSIT', 'WITHDRAWAL', 'TRANSFER_OUT', 'TRANSFER_IN'].includes(row.transaction_type)) {
            throw new Error(`Tipo transazione non ammesso alla riga ${rowNumber}: ${row.transaction_type}.`);
        }
        if (tickerRequired && !row.ticker) throw new Error(`Ticker obbligatorio per ${row.transaction_type} (riga ${rowNumber}).`);
        if (tickerForbidden && row.ticker) throw new Error(`Ticker non ammesso per ${row.transaction_type} (riga ${rowNumber}).`);
        if (['BUY', 'SELL', 'TRANSFER_OUT', 'TRANSFER_IN'].includes(row.transaction_type) && (!row.quantity || !row.quantity.isPositive())) {
            throw new Error(`Quantità positiva obbligatoria per ${row.transaction_type} (riga ${rowNumber}).`);
        }
        if (['BUY', 'SELL'].includes(row.transaction_type) && (!row.unit_price || !row.unit_price.isPositive())) {
            throw new Error(`Prezzo positivo obbligatorio per ${row.transaction_type} (riga ${rowNumber}).`);
        }
        if (row.quantity && !row.quantity.isPositive()) {
            throw new Error(`quantity deve essere positiva alla riga ${rowNumber}.`);
        }
        if (row.unit_price && !row.unit_price.isPositive()) {
            throw new Error(`unit_price deve essere positivo alla riga ${rowNumber}.`);
        }
        if (row.net_cash_amount === null && !['TRANSFER_OUT', 'TRANSFER_IN'].includes(row.transaction_type)) {
            throw new Error(`Flusso netto obbligatorio per ${row.transaction_type} (riga ${rowNumber}).`);
        }
        if (row.net_cash_amount !== null && ['TRANSFER_OUT', 'TRANSFER_IN'].includes(row.transaction_type)) {
            throw new Error(`Il flusso netto deve essere vuoto per ${row.transaction_type} (riga ${rowNumber}).`);
        }
        ['gross_amount', 'fees', 'taxes'].forEach(column => {
            if (!row[column] || row[column].isNegative()) {
                throw new Error(`${column} deve essere valorizzato e non negativo (riga ${rowNumber}).`);
            }
        });
        if (row.ticker && !instrumentTickers.has(row.ticker)) {
            throw new Error(`Ticker "${row.ticker}" non presente in public.instruments (riga ${rowNumber}).`);
        }
    }

    async function parseManual(file, brokerId) {
        const workbook = await readWorkbook(file);
        const sheet = workbook.find(item => item.name === 'portfolio_transactions');
        if (!sheet || !workbook.some(item => item.name === 'Regole_e_Valori')) {
            throw new Error('Il workbook manuale deve contenere i fogli "portfolio_transactions" e "Regole_e_Valori".');
        }
        const headers = [
            'ticker', 'transaction_type', 'transaction_date', 'quantity', 'unit_price',
            'gross_amount', 'fees', 'taxes', 'net_cash_amount', 'notes'
        ];
        const actual = (sheet.rows[0] || []).map(value => value === null ? '' : String(value).trim());
        if (headers.some((name, index) => actual[index] !== name)) {
            throw new Error('Le intestazioni del foglio portfolio_transactions non corrispondono alla struttura richiesta.');
        }
        const result = [];
        for (let index = 2; index < sheet.rows.length; index += 1) {
            const values = sheet.rows[index] || [];
            if (headers.every((_, column) => values[column] === null || values[column] === undefined || String(values[column]).trim() === '')) continue;
            const line = index + 1;
            const type = (manualText(values[1], 'transaction_type', line) || '').toUpperCase();
            const quantity = parseDecimal(values[3], 'quantity', line, { positive: true });
            const unitPrice = parseDecimal(values[4], 'unit_price', line, { positive: true });
            const row = makeBaseRecord({
                transaction_date: parseDate(values[2], line),
                transaction_type: type,
                ticker: manualText(values[0], 'ticker', line),
                quantity,
                unit_price: unitPrice,
                gross_amount: parseDecimal(values[5], 'gross_amount', line, { required: true, nonNegative: true }),
                fees: parseDecimal(values[6], 'fees', line, { required: true, nonNegative: true }),
                taxes: parseDecimal(values[7], 'taxes', line, { required: true, nonNegative: true }),
                net_cash_amount: parseDecimal(values[8], 'net_cash_amount', line, { required: !['TRANSFER_IN', 'TRANSFER_OUT'].includes(type) }),
                source: importSources.manual,
                broker_id: brokerId,
            }, [manualText(values[9], 'notes', line)].filter(Boolean));
            validateTransaction(row, line);
            result.push(await makeTransaction(row));
        }
        return { rows: result, issues: [] };
    }

    async function parseDegiro(file, brokerId) {
        const rows = await readCsv(file, ',');
        const indexes = headerIndexes(rows[0], ['Data', 'ISIN', 'Descrizione', 'Variazioni', 'ID Ordine'], file.name);
        const amountIndex = indexes.Variazioni + 1;
        if (amountIndex >= rows[0].length) throw new Error('DEGIRO: manca la colonna dell’importo dopo "Variazioni".');
        const purchases = new Map();
        const commissions = new Map();
        const transactions = [];
        const issues = [];
        let skipped = 0;
        const lines = rows.slice(1).map((cells, index) => {
            const get = column => String(cells[column] || '').trim();
            const currency = get(indexes.Variazioni);
            if (currency && currency.toUpperCase() !== 'EUR') throw new Error(`Valuta non supportata alla riga ${index + 2}: ${currency}.`);
            const rawDate = get(indexes.Data);
            const date = rawDate ? parseDate(rawDate, index + 2) : null;
            const amount = parseDecimal(get(amountIndex), 'Importo', index + 2);
            return {
                number: index + 2,
                date,
                description: get(indexes.Descrizione),
                isin: get(indexes.ISIN).toUpperCase(),
                amount,
                orderId: get(indexes['ID Ordine'])
            };
        });
        const add = async (data, noteParts) => {
            data.source = importSources.degiro;
            data.broker_id = brokerId;
            transactions.push(await makeTransaction(makeBaseRecord(data, noteParts)));
        };
        for (const row of lines) {
            const description = row.description;
            const normalized = description.toLowerCase();
            if (!row.date && !row.amount && !row.isin && !row.orderId) { skipped += 1; continue; }
            if (normalized.startsWith('cambio di prodotto') || normalized.startsWith('degiro cash sweep transfer')) { skipped += 1; continue; }
            const transfer = description.match(/^TRASFERIMENTO IN USCITA\b.*?\bVendita\s+([\d.,]+)/i);
            if (transfer) {
                const quantity = parseDecimal(transfer[1], 'Quantità', row.number, { positive: true });
                let ticker;
                try {
                    ticker = instrumentForIsin(row.isin, row.number).ticker;
                } catch (error) {
                    issues.push(`DEGIRO riga ${row.number}: ${error.message}`);
                    continue;
                }
                const priceMatch = description.match(/@([\d.,]+)\s*EUR\b/i);
                const price = priceMatch ? parseDecimal(priceMatch[1], 'Prezzo', row.number, { positive: true }) : null;
                await add({
                    transaction_date: row.date,
                    transaction_type: 'TRANSFER_OUT',
                    ticker,
                    quantity,
                    unit_price: price,
                    gross_amount: emptyAmount,
                    fees: emptyAmount,
                    taxes: emptyAmount,
                    net_cash_amount: null
                }, [description]);
                continue;
            }
            if (!row.amount || row.amount.isZero()) {
                const ignored = ['deposito flatex', 'acquisto', 'degiro commissioni di transazione', 'degiro costi di transazione', 'degiro costi di connessione', 'flatex interest', 'degiro courtesy', 'trasferisci dal tuo conto deposito', 'trasferisci sul tuo conto deposito'];
                if (description && !ignored.some(prefix => normalized.startsWith(prefix))) issues.push(`DEGIRO riga ${row.number}: movimento non classificato (${description}).`);
                else skipped += 1;
                continue;
            }
            if (normalized.startsWith('deposito flatex')) {
                if (!row.amount.isPositive()) throw new Error(`Il deposito deve essere positivo (riga ${row.number}).`);
                await add({ transaction_date: row.date, transaction_type: 'DEPOSIT', ticker: null, quantity: null, unit_price: null, gross_amount: row.amount, net_cash_amount: row.amount }, [description]);
                continue;
            }
            const purchase = description.match(/^Acquisto\s+([\d.,]+)\s+.+?@([\d.,]+)\s*EUR\b/i);
            if (purchase) {
                if (!row.amount.isNegative()) throw new Error(`L’acquisto deve avere un importo negativo (riga ${row.number}).`);
                const order = row.orderId || `row-${row.number}`;
                const group = purchases.get(order) || [];
                group.push({ row, quantity: parseDecimal(purchase[1], 'Quantità', row.number, { positive: true }), price: parseDecimal(purchase[2], 'Prezzo', row.number, { positive: true }) });
                purchases.set(order, group);
                continue;
            }
            if (normalized.startsWith('degiro commissioni di transazione') || normalized.startsWith('degiro costi di transazione')) {
                if (!row.orderId) throw new Error(`Commissione senza ID Ordine alla riga ${row.number}.`);
                if (!row.amount.isNegative()) throw new Error(`La commissione deve essere negativa (riga ${row.number}).`);
                const group = commissions.get(row.orderId) || [];
                group.push(row);
                commissions.set(row.orderId, group);
                continue;
            }
            if (normalized.startsWith('degiro costi di connessione') || normalized.startsWith('flatex interest') || normalized.startsWith('degiro courtesy')) {
                await add({ transaction_date: row.date, transaction_type: 'FEE', ticker: null, quantity: null, unit_price: null, gross_amount: emptyAmount, fees: row.amount.abs(), taxes: emptyAmount, net_cash_amount: row.amount }, [description, ...(normalized.startsWith('degiro courtesy') ? ['Cashback DEGIRO courtesy'] : [])]);
                continue;
            }
            issues.push(`DEGIRO riga ${row.number}: movimento non classificato (${description}).`);
        }
        for (const [order, fees] of commissions) {
            if (!purchases.has(order)) fees.forEach(row => issues.push(`DEGIRO riga ${row.number}: commissione senza acquisto corrispondente (ID Ordine ${order}).`));
        }
        for (const [order, items] of purchases) {
            let ticker;
            try {
                const tickers = new Set(items.map(item => instrumentForIsin(item.row.isin, item.row.number).ticker));
                if (tickers.size !== 1 || new Set(items.map(item => item.row.date)).size !== 1) throw new Error(`ID Ordine ${order} con ticker/date diversi.`);
                ticker = [...tickers][0];
            } catch (error) {
                items.forEach(item => issues.push(`DEGIRO riga ${item.row.number}: ${error.message}`));
                continue;
            }
            const relatedFees = commissions.get(order) || [];
            const quantity = items.reduce((sum, item) => sum.plus(item.quantity), emptyAmount);
            const gross = items.reduce((sum, item) => sum.plus(item.row.amount.abs()), emptyAmount);
            const unitPrice = items.reduce((sum, item) => sum.plus(item.quantity.times(item.price)), emptyAmount).div(quantity);
            const fees = relatedFees.reduce((sum, row) => sum.plus(row.amount.abs()), emptyAmount);
            const net = items.reduce((sum, item) => sum.plus(item.row.amount), emptyAmount).plus(relatedFees.reduce((sum, row) => sum.plus(row.amount), emptyAmount));
            const orderNote = order.startsWith('row-') ? '' : `ID Ordine=${order}`;
            const detailRows = [...items.map(item => item.row), ...relatedFees];
            const protocols = [...new Set(detailRows.map(row => row.protocol).filter(Boolean))].sort();
            await add({
                transaction_date: items[0].row.date,
                transaction_type: 'BUY', ticker, quantity, unit_price: unitPrice,
                gross_amount: gross, fees, taxes: emptyAmount, net_cash_amount: net
            }, [
                orderNote,
                ...(protocols.length ? [`Protocollo=${protocols.join(',')}`] : []),
                [...items.map(item => item.row.description), ...relatedFees.map(row => row.description)].join(' / ')
            ].filter(Boolean));
        }
        if (skipped) issues.unshift(`DEGIRO: ${skipped} righe ignorate secondo le regole dello script.`);
        return { rows: transactions, issues };
    }

    async function parseDirecta(file, brokerId) {
        const rows = await readCsv(file, ';');
        const required = ['Data operazione', 'Tipo operazione', 'Ticker', 'Isin', 'Protocollo', 'Descrizione', 'Quantità', 'Importo euro', 'Divisa', 'Riferimento ordine'];
        const headerRow = rows.find(row => row.includes('Data operazione') && row.includes('Tipo operazione'));
        if (!headerRow) throw new Error('Intestazione dei movimenti Directa non trovata.');
        const indexes = headerIndexes(headerRow, required, file.name);
        const start = rows.indexOf(headerRow) + 1;
        const purchases = new Map();
        const feesByOrder = new Map();
        const disaggioByOrder = new Map();
        const accrued = new Map();
        const coupons = new Map();
        const transactions = [];
        const issues = [];
        const add = async (data, noteParts) => {
            data.source = importSources.directa;
            data.broker_id = brokerId;
            transactions.push(await makeTransaction(makeBaseRecord(data, noteParts)));
        };
        for (let i = start; i < rows.length; i += 1) {
            const cells = rows[i];
            const get = name => String(cells[indexes[name]] || '').trim();
            const number = i + 1;
            const date = parseDate(get('Data operazione'), number);
            const currency = get('Divisa').toUpperCase();
            if (currency && currency !== 'EUR') throw new Error(`Valuta non supportata alla riga ${number}: ${currency}.`);
            const operation = get('Tipo operazione');
            const amount = parseDecimal(get('Importo euro'), 'Importo', number);
            const quantity = parseDecimal(get('Quantità'), 'Quantità', number) || emptyAmount;
            const row = {
                number, date, operation, ticker: get('Ticker'), isin: get('Isin').toUpperCase(),
                protocol: get('Protocollo'), description: get('Descrizione'), quantity, amount,
                order: get('Riferimento ordine')
            };
            if (['Finanziamento urgente', 'Chiu.finanziamento urgent'].includes(operation)) continue;
            if (operation === 'Acquisto') {
                if (!amount || !amount.isNegative()) throw new Error(`L’acquisto deve avere un importo negativo (riga ${number}).`);
                if (!quantity.isPositive()) throw new Error(`Quantità non valida nell’acquisto (riga ${number}).`);
                if (!row.order) throw new Error(`Riferimento ordine mancante nell’acquisto (riga ${number}).`);
                try { instrumentForIsin(row.isin, number); } catch (error) { issues.push(`Directa riga ${number}: ${error.message}`); continue; }
                const group = purchases.get(row.order) || [];
                group.push(row);
                purchases.set(row.order, group);
                continue;
            }
            if (operation === 'Cedola obb.' || operation === 'Rit.cedola obb.') {
                if (!amount || amount.isZero()) continue;
                if ((operation === 'Cedola obb.' && !amount.isPositive()) || (operation === 'Rit.cedola obb.' && !amount.isNegative())) {
                    throw new Error(`Importo non valido per ${operation} (riga ${number}).`);
                }
                try { instrumentForIsin(row.isin, number); } catch (error) { issues.push(`Directa riga ${number}: ${error.message}`); continue; }
                const key = `${date}|${row.isin}`;
                const group = coupons.get(key) || { coupon: [], withholding: [] };
                group[operation === 'Cedola obb.' ? 'coupon' : 'withholding'].push(row);
                coupons.set(key, group);
                continue;
            }
            if (['Commissioni', 'Rit.credito disaggio', 'Ratei pass.obb.', 'Rit.ratei pass.obb.'].includes(operation)) {
                if (!amount || amount.isZero()) continue;
                if (!row.order) throw new Error(`Riferimento ordine mancante per ${operation} (riga ${number}).`);
                if (operation === 'Commissioni' && !amount.isNegative()) throw new Error(`La commissione deve essere negativa (riga ${number}).`);
                if (operation === 'Rit.credito disaggio' && !amount.isPositive()) throw new Error(`Rit.credito disaggio deve essere positivo (riga ${number}).`);
                if (operation === 'Ratei pass.obb.' && !amount.isNegative()) throw new Error(`Ratei pass.obb. deve essere negativo (riga ${number}).`);
                if (operation === 'Rit.ratei pass.obb.' && !amount.isPositive()) throw new Error(`Rit.ratei pass.obb. deve essere positivo (riga ${number}).`);
                try { instrumentForIsin(row.isin, number); } catch (error) { issues.push(`Directa riga ${number}: ${error.message}`); continue; }
                const target = operation === 'Commissioni' ? feesByOrder : operation === 'Rit.credito disaggio' ? disaggioByOrder : accrued;
                if (target === accrued) {
                    const group = target.get(row.order) || { 'Ratei pass.obb.': [], 'Rit.ratei pass.obb.': [] };
                    group[operation].push(row);
                    target.set(row.order, group);
                } else {
                    const group = target.get(row.order) || [];
                    group.push(row);
                    target.set(row.order, group);
                }
                continue;
            }
            if (!['Conferimento con bonifico', 'Bollo portafoglio titoli*', 'Int.passivi finanziamento'].includes(operation)) {
                issues.push(`Directa riga ${number}: operazione non classificata (${operation || '(vuota)'}).`);
                continue;
            }
            if (!amount || amount.isZero()) continue;
            if (operation === 'Conferimento con bonifico') {
                if (!amount.isPositive()) throw new Error(`Il conferimento deve essere positivo (riga ${number}).`);
                await add({ transaction_date: date, transaction_type: 'DEPOSIT', ticker: null, quantity: null, unit_price: null, gross_amount: amount, net_cash_amount: amount }, [operation, row.description]);
            } else if (operation === 'Bollo portafoglio titoli*') {
                if (!amount.isNegative()) throw new Error(`Il bollo deve essere negativo (riga ${number}).`);
                await add({ transaction_date: date, transaction_type: 'TAX', ticker: null, quantity: null, unit_price: null, gross_amount: amount.abs(), taxes: amount.abs(), net_cash_amount: amount }, [operation, row.description]);
            } else {
                if (!amount.isNegative()) throw new Error(`Gli interessi passivi devono essere negativi (riga ${number}).`);
                await add({ transaction_date: date, transaction_type: 'FEE', ticker: null, quantity: null, unit_price: null, gross_amount: emptyAmount, fees: amount.abs(), net_cash_amount: amount }, [operation, row.description]);
            }
        }
        for (const [order, rowsForOrder] of purchases) {
            const tickerData = rowsForOrder.map(row => instrumentForIsin(row.isin, row.number));
            if (new Set(rowsForOrder.map(row => row.isin)).size !== 1 || new Set(tickerData.map(item => item.ticker)).size !== 1 || new Set(rowsForOrder.map(row => row.date)).size !== 1) {
                issues.push(`Directa: acquisti con strumenti o date diversi per riferimento ${order}.`);
                continue;
            }
            const charges = [...(feesByOrder.get(order) || []), ...(disaggioByOrder.get(order) || [])];
            const accruedRows = accrued.get(order) || { 'Ratei pass.obb.': [], 'Rit.ratei pass.obb.': [] };
            const allRows = [...charges, ...accruedRows['Ratei pass.obb.'], ...accruedRows['Rit.ratei pass.obb.']];
            if (allRows.some(item => item.date !== rowsForOrder[0].date || (item.isin && item.isin !== rowsForOrder[0].isin))) {
                issues.push(`Directa: commissioni o ratei non abbinabili all’ordine ${order}.`);
                continue;
            }
            const q = rowsForOrder.reduce((sum, row) => sum.plus(row.quantity), emptyAmount);
            const gross = rowsForOrder.reduce((sum, row) => sum.plus(row.amount.abs()), emptyAmount);
            const fee = (feesByOrder.get(order) || []).reduce((sum, row) => sum.plus(row.amount.abs()), emptyAmount);
            const taxRows = disaggioByOrder.get(order) || [];
            const tax = taxRows.reduce((sum, row) => sum.plus(row.amount), emptyAmount);
            const net = [...rowsForOrder, ...charges].reduce((sum, row) => sum.plus(row.amount), emptyAmount);
            const inst = tickerData[0];
            const quoteScale = String(inst.kind || '').toLowerCase() === 'bond' ? new Decimal(100) : new Decimal(1);
            const price = gross.div(q).times(quoteScale).toDecimalPlaces(8);
            const detailRows = [...rowsForOrder, ...(feesByOrder.get(order) || []), ...(disaggioByOrder.get(order) || [])];
            const protocols = [...new Set(detailRows.map(row => row.protocol).filter(Boolean))].sort();
            const details = [
                ...(protocols.length ? [`Protocollo=${protocols.join(',')}`] : []),
                ...detailRows.map(row => `${row.operation}: ${row.description}`.trimEnd())
            ];
            await add({ transaction_date: rowsForOrder[0].date, transaction_type: 'BUY', ticker: inst.ticker, quantity: q.toDecimalPlaces(8), unit_price: price, gross_amount: gross, fees: fee, taxes: tax, net_cash_amount: net }, [`Riferimento ordine=${order}`, ...details]);
            const interest = accruedRows['Ratei pass.obb.'];
            const withholding = accruedRows['Rit.ratei pass.obb.'];
            for (let j = 0; j < Math.min(interest.length, withholding.length); j += 1) {
                await add({ transaction_date: interest[j].date, transaction_type: 'DIVIDEND', ticker: inst.ticker, quantity: null, unit_price: null, gross_amount: interest[j].amount.abs(), taxes: withholding[j].amount, net_cash_amount: interest[j].amount.plus(withholding[j].amount) }, [`Riferimento ordine=${order}`, interest[j].description, withholding[j].description]);
            }
            [...interest.slice(withholding.length), ...withholding.slice(interest.length)].forEach(row => issues.push(`Directa riga ${row.number}: rateo non abbinato per ordine ${order}.`));
        }
        for (const [key, grouped] of coupons) {
            for (let i = 0; i < Math.min(grouped.coupon.length, grouped.withholding.length); i += 1) {
                const coupon = grouped.coupon[i];
                const withholding = grouped.withholding[i];
                const inst = instrumentForIsin(coupon.isin, coupon.number);
                await add({ transaction_date: coupon.date, transaction_type: 'DIVIDEND', ticker: inst.ticker, quantity: null, unit_price: null, gross_amount: coupon.amount, taxes: withholding.amount.abs(), net_cash_amount: coupon.amount.plus(withholding.amount) }, [coupon.operation, coupon.description, withholding.operation, withholding.description]);
            }
            [...grouped.coupon.slice(grouped.withholding.length), ...grouped.withholding.slice(grouped.coupon.length)].forEach(row => issues.push(`Directa riga ${row.number}: cedola/ritenuta non abbinata (${key}).`));
        }
        for (const order of [...feesByOrder.keys(), ...disaggioByOrder.keys(), ...accrued.keys()]) {
            if (!purchases.has(order)) issues.push(`Directa: movimenti accessori senza acquisto per riferimento ordine ${order}.`);
        }
        return { rows: transactions, issues };
    }

    function finecoAmount(value, rowNumber) {
        if (value === null || value === undefined || String(value).trim() === '') return null;
        return parseDecimal(value, 'Importo', rowNumber);
    }

    async function parseFineco(statementFile, ordersFile, brokerId) {
        const [statementWorkbook, orderWorkbook] = await Promise.all([readWorkbook(statementFile), readWorkbook(ordersFile)]);
        const statementSheet = statementWorkbook[0];
        const ordersSheet = orderWorkbook[0];
        const statementRequired = ['Data_Operazione', 'Data_Valuta', 'Entrate', 'Uscite', 'Descrizione', 'Descrizione_Completa', 'Stato'];
        const ordersRequired = ['Operazione', 'Data valuta', 'Descrizione', 'Titolo', 'Isin', 'Segno', 'Quantita', 'Divisa', 'Prezzo', 'Controvalore', 'Commissioni amministrato'];
        const sh = workbookHeader(statementSheet.rows, statementRequired, statementFile.name);
        const oh = workbookHeader(ordersSheet.rows, ordersRequired, ordersFile.name);
        const cell = (row, indexes, key) => row[indexes.get(key)];
        const statement = [];
        for (let i = sh.row + 1; i < statementSheet.rows.length; i += 1) {
            const values = statementSheet.rows[i] || [];
            if (!values.some(value => value !== null)) continue;
            const operation = String(cell(values, sh.indexes, 'Descrizione') || '').trim();
            const description = String(cell(values, sh.indexes, 'Descrizione_Completa') || '').trim();
            const rawDate = cell(values, sh.indexes, 'Data_Operazione');
            if (!operation && !description && rawDate === null) continue;
            const line = i + 1;
            const operationDate = parseDate(rawDate, line);
            const valueDate = parseDate(cell(values, sh.indexes, 'Data_Valuta'), line);
            const income = finecoAmount(cell(values, sh.indexes, 'Entrate'), line);
            const expenses = finecoAmount(cell(values, sh.indexes, 'Uscite'), line);
            if (income && expenses) throw new Error(`Entrate e Uscite valorizzate entrambe alla riga ${line}.`);
            let amount = income || expenses;
            if (income && income.isNegative()) amount = income.abs();
            if (expenses && expenses.isPositive()) amount = expenses.negated();
            statement.push({ number: line, operationDate, valueDate, operation, description, amount, status: String(cell(values, sh.indexes, 'Stato') || '').trim() });
        }
        const orders = [];
        for (let i = oh.row + 1; i < ordersSheet.rows.length; i += 1) {
            const values = ordersSheet.rows[i] || [];
            if (!values.some(value => value !== null)) continue;
            const description = String(cell(values, oh.indexes, 'Descrizione') || '').trim();
            const title = String(cell(values, oh.indexes, 'Titolo') || '').trim();
            if (!description && !title) continue;
            const line = i + 1;
            const operationDate = parseDate(cell(values, oh.indexes, 'Operazione'), line);
            const valueDate = parseDate(cell(values, oh.indexes, 'Data valuta'), line);
            if (description.toLowerCase() !== 'compravendita titoli') continue;
            const quantity = finecoAmount(cell(values, oh.indexes, 'Quantita'), line);
            const unitPrice = finecoAmount(cell(values, oh.indexes, 'Prezzo'), line);
            const gross = finecoAmount(cell(values, oh.indexes, 'Controvalore'), line);
            const fees = finecoAmount(cell(values, oh.indexes, 'Commissioni amministrato'), line) || emptyAmount;
            if (!quantity || !quantity.isPositive() || !unitPrice || !unitPrice.isPositive() || !gross || !gross.isPositive()) {
                throw new Error(`Quantità, prezzo o controvalore non validi alla riga ${line} di ${ordersFile.name}.`);
            }
            orders.push({ number: line, operationDate, valueDate, title, isin: String(cell(values, oh.indexes, 'Isin') || '').trim().toUpperCase(), side: String(cell(values, oh.indexes, 'Segno') || '').trim().toUpperCase(), quantity, currency: String(cell(values, oh.indexes, 'Divisa') || '').trim().toUpperCase(), unitPrice, gross, fees });
        }
        const normalizedTitle = title => title.toLowerCase().trim().split(/\s+/).join(' ');
        const tradeTitle = row => {
            const match = row.description.match(/^Compravendita Titoli\s+(.+?)\s+Qta\/Val\.nom\./i);
            return match ? match[1].trim() : null;
        };
        const statementTrades = new Map();
        const orderGroups = new Map();
        const taxByDate = new Map();
        const transactions = [];
        const issues = [];
        const unsupported = (row, reason) => issues.push(`Fineco ${statementFile.name}, riga ${row.number}: ${reason || row.operation} (${row.description}).`);
        const add = async (record, notes) => {
            record.source = importSources.fineco;
            record.broker_id = brokerId;
            transactions.push(await makeTransaction(makeBaseRecord(record, notes)));
        };
        for (const order of orders) {
            const key = `${order.valueDate}|${normalizedTitle(order.title)}`;
            const group = orderGroups.get(key) || [];
            group.push(order);
            orderGroups.set(key, group);
        }
        const unidentifiedSales = new Set();
        for (const row of statement) {
            if (row.status.toLowerCase() !== 'contabilizzato' || !row.amount || row.amount.isZero()) continue;
            if (row.operation.toLowerCase() === 'compravendita titoli') {
                const title = tradeTitle(row);
                if (!title) {
                    unsupported(row, 'titolo della compravendita non riconosciuto');
                    if (row.amount.isPositive()) unidentifiedSales.add(row.valueDate);
                    continue;
                }
                const key = `${row.valueDate}|${normalizedTitle(title)}`;
                const group = statementTrades.get(key) || [];
                group.push(row);
                statementTrades.set(key, group);
            } else if (row.operation === 'Riten.ETF armoniz.Post 44/2014') {
                if (!row.amount.isNegative()) unsupported(row, 'ritenuta con segno inatteso');
                else {
                    const group = taxByDate.get(row.valueDate) || [];
                    group.push(row);
                    taxByDate.set(row.valueDate, group);
                }
            } else if (['Imposta bollo dossier titoli', 'Imposta bollo conto corrente'].includes(row.operation)) {
                if (!row.amount.isNegative()) unsupported(row, 'imposta con segno inatteso');
                else await add({ transaction_date: row.operationDate, transaction_type: 'TAX', ticker: null, quantity: null, unit_price: null, gross_amount: row.amount.abs(), taxes: row.amount.abs(), net_cash_amount: row.amount }, [`${row.operation}: ${row.description}`]);
            } else if (['Bonifico SEPA Italia', 'Bonifico Istantaneo'].includes(row.operation)) {
                await add({ transaction_date: row.operationDate, transaction_type: row.amount.isPositive() ? 'DEPOSIT' : 'WITHDRAWAL', ticker: null, quantity: null, unit_price: null, gross_amount: row.amount.abs(), net_cash_amount: row.amount }, [`${row.operation}: ${row.description}`]);
            } else unsupported(row);
        }
        const allKeys = new Set([...statementTrades.keys(), ...orderGroups.keys()]);
        const candidates = [];
        for (const key of allKeys) {
            const movements = statementTrades.get(key) || [];
            const relatedOrders = orderGroups.get(key) || [];
            if (!movements.length || !relatedOrders.length) {
                movements.forEach(row => unsupported(row, 'nessun ordine trovato per data valuta e titolo'));
                relatedOrders.forEach(order => issues.push(`Fineco ${ordersFile.name}, riga ${order.number}: ${order.title} (${order.isin}), nessun movimento di conto per data valuta.`));
                continue;
            }
            let reason = null;
            const isins = new Set(relatedOrders.map(order => order.isin));
            const sides = new Set(relatedOrders.map(order => order.side));
            const operationDates = new Set(relatedOrders.map(order => order.operationDate));
            const currencies = new Set(relatedOrders.map(order => order.currency));
            if (isins.size !== 1 || ![...isins][0]) reason = 'ISIN degli ordini assente o non univoco';
            else if (!(['A', 'V'].includes([...sides][0]) && sides.size === 1)) reason = 'segno degli ordini assente o non univoco';
            else if (operationDates.size !== 1) reason = 'date operazione degli ordini non univoche';
            else if (currencies.size !== 1 || !currencies.has('EUR')) reason = 'valuta diversa da EUR o non univoca';
            else if (movements.some(row => row.status.toLowerCase() !== 'contabilizzato')) reason = 'movimento di conto non contabilizzato';
            const side = [...sides][0];
            const sign = side === 'A' ? -1 : 1;
            if (!reason && movements.some(row => !row.amount || row.amount.times(sign).lte(0))) reason = 'segno del flusso non coerente con l’ordine';
            let instrument = null;
            if (!reason) {
                try { instrument = instrumentForIsin([...isins][0], relatedOrders[0].number); }
                catch (error) { reason = error.message; }
            }
            const quantity = relatedOrders.reduce((sum, order) => sum.plus(order.quantity), emptyAmount);
            const gross = relatedOrders.reduce((sum, order) => sum.plus(order.gross), emptyAmount);
            const fees = relatedOrders.reduce((sum, order) => sum.plus(order.fees), emptyAmount);
            const net = movements.reduce((sum, row) => sum.plus(row.amount), emptyAmount);
            const expected = side === 'A' ? gross.plus(fees).negated() : gross.minus(fees);
            if (!reason && net.minus(expected).abs().gt('0.02')) reason = 'controvalore degli ordini non coerente con il flusso del movimento';
            if (reason) {
                movements.forEach(row => unsupported(row, reason));
                continue;
            }
            candidates.push({ transaction_date: relatedOrders[0].operationDate, transaction_type: side === 'A' ? 'BUY' : 'SELL', ticker: instrument.ticker, quantity: quantity.toDecimalPlaces(8), unit_price: gross.div(quantity).toDecimalPlaces(8), gross_amount: gross, fees, net_cash_amount: net, movements, orders: relatedOrders, valueDate: relatedOrders[0].valueDate, taxes: [] });
        }
        const salesByDate = new Map();
        const titlesByDate = new Map();
        for (const [key, group] of orderGroups) {
            if (group.some(order => order.side === 'V')) {
                const date = group[0].valueDate;
                const titles = titlesByDate.get(date) || new Set();
                titles.add(key.slice(key.indexOf('|') + 1));
                titlesByDate.set(date, titles);
            }
        }
        candidates.filter(item => item.transaction_type === 'SELL').forEach(item => {
            const group = salesByDate.get(item.valueDate) || [];
            group.push(item);
            salesByDate.set(item.valueDate, group);
        });
        for (const [date, taxRows] of taxByDate) {
            const sales = salesByDate.get(date) || [];
            const titles = titlesByDate.get(date) || new Set();
            if (!unidentifiedSales.has(date) && titles.size === 1 && sales.length === 1) {
                sales[0].taxes.push(...taxRows);
            } else taxRows.forEach(row => unsupported(row, 'ritenuta non abbinabile in modo univoco alla vendita nella data valuta'));
        }
        for (const candidate of candidates) {
            const taxAmount = candidate.taxes.reduce((sum, row) => sum.plus(row.amount.abs()), emptyAmount);
            const netAmount = candidate.net_cash_amount.minus(taxAmount);
            const noteParts = candidate.movements.map(row => `${row.operation}: ${row.description}`);
            candidate.taxes.forEach(row => noteParts.push(`${row.operation}: ${row.description}`));
            if (candidate.orders.length) noteParts.push(`Ordini: ${candidate.orders.map(order => `${order.title} (${order.isin}, ${order.side})`).join(' / ')}`);
            await add({ transaction_date: candidate.transaction_date, transaction_type: candidate.transaction_type, ticker: candidate.ticker, quantity: candidate.quantity, unit_price: candidate.unit_price, gross_amount: candidate.gross_amount, fees: candidate.fees, taxes: taxAmount, net_cash_amount: netAmount }, noteParts);
        }
        return { rows: transactions, issues };
    }

    function updatePreviewSortIndicators() {
        document.querySelectorAll('[data-import-sort]').forEach(button => {
            const isActive = button.dataset.importSort === previewSort.key;
            const direction = isActive ? previewSort.direction : 'none';
            button.setAttribute('aria-sort', direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : 'none');
            button.querySelector('.table-sort-indicator').textContent = direction === 'asc' ? '↑' : direction === 'desc' ? '↓' : '';
        });
    }

    function renderPreview(rows) {
        const fragment = document.createDocumentFragment();
        const numericColumns = new Set(['quantity', 'unit_price', 'gross_amount', 'fees', 'taxes', 'net_cash_amount']);
        const orderedRows = [...rows].sort((left, right) => {
            const leftValue = left[previewSort.key];
            const rightValue = right[previewSort.key];
            if (leftValue === null || leftValue === undefined) return rightValue === null || rightValue === undefined ? 0 : 1;
            if (rightValue === null || rightValue === undefined) return -1;
            let comparison;
            if (numericColumns.has(previewSort.key)) {
                comparison = new Decimal(leftValue).comparedTo(rightValue);
            } else {
                comparison = String(leftValue).localeCompare(String(rightValue), 'it', { numeric: true, sensitivity: 'base' });
            }
            return previewSort.direction === 'asc' ? comparison : -comparison;
        });
        orderedRows.forEach(row => {
            const tr = document.createElement('tr');
            const values = [
                row.transaction_date, row.transaction_type, row.ticker || '—', row.quantity || '—',
                row.unit_price || '—', row.gross_amount, row.fees, row.taxes,
                row.net_cash_amount === null ? '—' : row.net_cash_amount, row.notes || '—'
            ];
            values.forEach((value, index) => {
                const td = document.createElement('td');
                td.textContent = String(value);
                if (index >= 3 && index <= 8) td.classList.add('numeric-cell');
                tr.appendChild(td);
            });
            fragment.appendChild(tr);
        });
        elements.rows.replaceChildren(fragment);
        elements.results.hidden = false;
        updatePreviewSortIndicators();
    }

    document.querySelectorAll('[data-import-sort]').forEach(button => {
        button.addEventListener('click', () => {
            const key = button.dataset.importSort;
            previewSort = {
                key,
                direction: previewSort.key === key && previewSort.direction === 'asc' ? 'desc' : 'asc'
            };
            if (pendingRows.length) renderPreview(pendingRows);
            else updatePreviewSortIndicators();
        });
    });

    function rowKey(row) {
        return JSON.stringify([row.portfolio_id, row.broker_id, row.import_fingerprint]);
    }

    async function getExistingRows(portfolioId, brokerId) {
        const existing = [];
        const pageSize = 1000;
        for (let offset = 0; ; offset += pageSize) {
            const { data, error } = await supabaseClient
                .from('portfolio_transactions')
                .select('portfolio_id, broker_id, ticker, transaction_type, transaction_date, quantity, unit_price, gross_amount, fees, taxes, net_cash_amount, import_fingerprint')
                .eq('portfolio_id', portfolioId)
                .eq('broker_id', brokerId)
                .range(offset, offset + pageSize - 1);
            if (error) throw new Error(`Impossibile controllare le transazioni già presenti: ${error.message}`);
            existing.push(...data);
            if (data.length < pageSize) break;
        }
        return existing;
    }

    async function analyze() {
        resetPreview();
        elements.analyze.disabled = true;
        elements.portfolio.disabled = true;
        elements.format.disabled = true;
        elements.broker.disabled = true;
        elements.files.disabled = true;
        setStatus('Analisi dei file e confronto con le transazioni esistenti…');
        try {
            const portfolioId = Number(elements.portfolio.value);
            const portfolio = portfolios.find(item => Number(item.id) === portfolioId);
            if (!portfolio) throw new Error('Seleziona un portafoglio accessibile.');
            const kind = elements.format.value;
            const brokerId = selectedBrokerId();
            const files = Array.from(elements.files.files || []);
            const requiredFileCount = kind === 'fineco' ? 2 : 1;
            if (files.length !== requiredFileCount) {
                throw new Error(kind === 'fineco'
                    ? 'Seleziona esattamente i due file Fineco: Movimenti e Ordini.'
                    : 'Seleziona un solo file per il formato scelto.');
            }
            const parsed = kind === 'manual'
                ? await parseManual(files[0], brokerId)
                : kind === 'degiro'
                    ? await parseDegiro(files[0], brokerId)
                    : kind === 'directa'
                        ? await parseDirecta(files[0], brokerId)
                        : await parseFineco(files[0], files[1], brokerId);
            const existing = await getExistingRows(portfolioId, brokerId);
            const existingCounts = new Map();
            const existingKeys = await Promise.all(existing.map(async row => {
                const normalizedCost = ['FEE', 'TAX'].includes(row.transaction_type);
                const fingerprint = normalizedCost || !row.import_fingerprint
                    ? await transactionFingerprint(row)
                    : row.import_fingerprint;
                return rowKey({ ...row, import_fingerprint: fingerprint });
            }));
            existingKeys.forEach(key => existingCounts.set(key, (existingCounts.get(key) || 0) + 1));
            pendingRows = parsed.rows.filter(row => {
                const key = rowKey(row);
                const count = existingCounts.get(key) || 0;
                if (count) {
                    existingCounts.set(key, count - 1);
                    return false;
                }
                return true;
            });
            analysisTarget = { portfolioId, brokerId, kind };
            renderPreview(pendingRows);
            setIssues(parsed.issues);
            const alreadyPresent = parsed.rows.length - pendingRows.length;
            if (!pendingRows.length) {
                elements.confirm.hidden = true;
                setStatus(`Nessuna nuova transazione da importare. ${alreadyPresent} già presente/i.`, 'warning');
            } else {
                elements.confirm.hidden = false;
                setStatus(`${pendingRows.length} nuova/e transazione/i. ${alreadyPresent} già presente/i. ${parsed.issues.length ? 'Controlla anche le segnalazioni prima di confermare.' : ''}`, parsed.issues.length ? 'warning' : '');
            }
        } catch (error) {
            console.error('Errore durante l’analisi dell’importazione:', error);
            setStatus(error.message || 'Impossibile analizzare i file.', 'error');
        } finally {
            elements.portfolio.disabled = portfolios.length === 0;
            elements.format.disabled = false;
            elements.broker.disabled = false;
            elements.files.disabled = false;
            elements.analyze.disabled = !elements.portfolio.value || elements.files.files.length === 0;
        }
    }

    async function confirmImport() {
        if (!analysisTarget || !pendingRows.length) return;
        if (Number(elements.portfolio.value) !== analysisTarget.portfolioId || elements.format.value !== analysisTarget.kind) {
            resetPreview();
            setStatus('Le opzioni di importazione sono cambiate. Analizza nuovamente i file.', 'error');
            return;
        }
        elements.confirm.disabled = true;
        elements.portfolio.disabled = true;
        elements.format.disabled = true;
        elements.broker.disabled = true;
        elements.files.disabled = true;
        setStatus('Scrittura delle transazioni nel database…');
        try {
            const { data: sessionData, error: sessionError } = await supabaseClient.auth.getSession();
            if (sessionError) throw new Error(`Impossibile verificare la sessione: ${sessionError.message}`);
            if (!sessionData.session) throw new Error('La sessione è scaduta. Accedi nuovamente.');
            const { error } = await supabaseClient
                .from('portfolio_transactions')
                .insert(pendingRows);
            if (error) throw new Error(`Scrittura non completata: ${error.message}`);
            const importedCount = pendingRows.length;
            const importedPortfolioId = analysisTarget.portfolioId;
            pendingRows = [];
            elements.confirm.hidden = true;
            elements.results.hidden = true;
            elements.files.value = '';
            updateFileLabel();
            setStatus(`Importazione completata: ${importedCount} transazioni inserite.`);
            if (typeof window.onTransactionsImported === 'function') window.onTransactionsImported(importedPortfolioId);
            analysisTarget = null;
        } catch (error) {
            console.error('Errore durante la scrittura delle transazioni:', error);
            setStatus(error.message || 'Impossibile salvare le transazioni.', 'error');
        } finally {
            elements.portfolio.disabled = portfolios.length === 0;
            elements.format.disabled = false;
            elements.broker.disabled = false;
            elements.files.disabled = false;
            elements.confirm.disabled = false;
        }
    }

    function updateFileLabel() {
        const kind = elements.format.value;
        const label = kind === 'fineco'
            ? 'Seleziona i due workbook Fineco: prima Movimenti, poi Ordini.'
            : kind === 'manual'
                ? 'Trascina il workbook XLSX manuale o selezionalo dal dispositivo.'
                : `Trascina qui il CSV ${kind === 'degiro' ? 'DEGIRO' : 'Directa'} o selezionalo dal dispositivo.`;
        const selected = Array.from(elements.files.files || []);
        elements.filesLabel.textContent = selected.length ? selected.map(file => file.name).join(' · ') : label;
        elements.files.accept = kind === 'degiro' || kind === 'directa' ? '.csv,text/csv' : '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        elements.files.multiple = kind === 'fineco';
        elements.analyze.disabled = !elements.portfolio.value || selected.length !== (kind === 'fineco' ? 2 : 1);
        resetPreview();
    }

    elements.format.addEventListener('change', () => {
        elements.files.value = '';
        const isManual = elements.format.value === 'manual';
        elements.brokerField.hidden = !isManual;
        elements.manualTemplate.hidden = !isManual;
        updateFileLabel();
    });
    elements.portfolio.addEventListener('change', () => {
        updateFileLabel();
    });
    elements.files.addEventListener('change', updateFileLabel);
    elements.analyze.addEventListener('click', analyze);
    elements.confirm.addEventListener('click', confirmImport);
    ['dragenter', 'dragover'].forEach(eventName => elements.drop.addEventListener(eventName, event => {
        event.preventDefault();
        elements.drop.classList.add('is-dragging');
    }));
    ['dragleave', 'drop'].forEach(eventName => elements.drop.addEventListener(eventName, event => {
        event.preventDefault();
        elements.drop.classList.remove('is-dragging');
        if (eventName === 'drop') {
            const files = Array.from(event.dataTransfer.files);
            const transfer = new DataTransfer();
            files.forEach(file => transfer.items.add(file));
            elements.files.files = transfer.files;
            updateFileLabel();
        }
    }));

    window.initializeTransactionImporter = async function (client, availablePortfolios) {
        supabaseClient = client;
        portfolios = availablePortfolios;
        const portfolioOptions = portfolios.map(portfolio => {
            const option = document.createElement('option');
            option.value = String(portfolio.id);
            option.textContent = portfolio.name;
            return option;
        });
        elements.portfolio.replaceChildren(...portfolioOptions);
        elements.portfolio.disabled = portfolios.length === 0;
        if (portfolios.length) elements.portfolio.value = String(portfolios[0].id);
        const [brokerResult, instrumentRows] = await Promise.all([
            supabaseClient.from('brokers').select('id, name').order('name', { ascending: true }),
            (async () => {
                const rows = [];
                const pageSize = 1000;
                for (let offset = 0; ; offset += pageSize) {
                    const { data, error } = await supabaseClient
                        .from('instruments')
                        .select('ticker, isin, tipo')
                        .range(offset, offset + pageSize - 1);
                    if (error) throw new Error(`Impossibile caricare l’anagrafica strumenti: ${error.message}`);
                    rows.push(...data);
                    if (data.length < pageSize) return rows;
                }
            })()
        ]);
        if (brokerResult.error) throw new Error(`Impossibile caricare gli intermediari: ${brokerResult.error.message}`);
        brokers = brokerResult.data;
        instruments = new Map();
        instrumentTickers = new Set();
        instrumentRows.forEach(row => {
            instrumentTickers.add(row.ticker);
            if (!row.isin) return;
            const isin = row.isin.trim().toUpperCase();
            const instrument = { ticker: row.ticker, kind: row.tipo || '' };
            const previous = instruments.get(isin);
            if (previous && (previous.ticker !== instrument.ticker || previous.kind !== instrument.kind)) {
                throw new Error(`ISIN "${isin}" associato a strumenti diversi in public.instruments.`);
            }
            instruments.set(isin, instrument);
        });
        if (instrumentRows.length === 0) throw new Error('La tabella public.instruments non contiene strumenti.');
        elements.broker.replaceChildren(...brokers.map(broker => {
            const option = document.createElement('option');
            option.value = String(broker.id);
            option.textContent = broker.name;
            return option;
        }));
        elements.manualTemplate.hidden = elements.format.value !== 'manual';
        elements.analyze.disabled = true;
        updateFileLabel();
    };
}());
