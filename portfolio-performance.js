(function (root) {
    'use strict';

    const EMPTY_FILTER = '__empty__';

    function createPortfolioPerformanceController(config) {
        const supabaseClient = config.supabaseClient;
        const numberFormat = config.numberFormat;
        const quantityFormat = config.quantityFormat;
        const accounting = root.PortfolioAccounting;
        const cache = new Map();
        const selectionByPortfolio = new Map();
        const selectedTickers = new Set();
        const sortState = { key: 'ticker', direction: 'asc' };
        let activePortfolioId = '';
        let active = false;
        let requestId = 0;
        let data = null;
        let chart = null;
        let selectedRange = 'all';
        let pnlMode = false;
        let priceMode = null;
        let totalReturnMode = false;
        let purchasesVisible = true;
        let visibleRows = [];
        let markerLayout = [];
        let tickerSelectionDateRange = null;

        const byId = id => document.getElementById(id);
        const today = () => new Date().toISOString().slice(0, 10);
        const typeFilter = byId('performance-type-filter');
        const compartmentFilter = byId('performance-compartment-filter');
        const typeHeaderFilter = byId('performance-type-header-filter');
        const compartmentHeaderFilter = byId('performance-compartment-header-filter');
        const loadingStatus = byId('performance-loading');
        const tableRows = byId('performance-table-rows');
        const chartStatus = byId('performance-chart-status');
        const tableStatus = byId('performance-status');
        const rangeButtons = [...document.querySelectorAll('[data-performance-range]')];
        const yearRangeContainer = byId('performance-year-ranges');
        const chartModeButtons = [
            byId('performance-mode-absolute'),
            byId('performance-mode-pnl'),
            byId('performance-mode-price'),
            byId('performance-mode-price-percent'),
            byId('performance-mode-total-return'),
            byId('performance-toggle-purchases')
        ];

        function setStatus(element, message, isError = false) {
            element.textContent = message;
            element.hidden = !message;
            element.classList.toggle('is-error', isError);
        }

        function setHeaderMetric(id, value, percent = null) {
            const amount = byId(id);
            amount.textContent = Number.isFinite(value)
                ? `${value > 0 ? '+' : value < 0 ? '−' : ''}${numberFormat.format(Math.abs(value))} €`
                : '—';
            const holder = amount.parentElement;
            holder.classList.remove('variation-positive', 'variation-negative');
            if (Number.isFinite(value) && value > 0) holder.classList.add('variation-positive');
            if (Number.isFinite(value) && value < 0) holder.classList.add('variation-negative');
            const percentElement = byId(`${id}-percent`);
            if (percentElement) {
                percentElement.textContent = Number.isFinite(percent)
                    ? `${percent > 0 ? '+' : ''}${numberFormat.format(percent)}%`
                    : '—';
            }
        }

        function summarizeHeader() {
            if (!data) return;
            const summaries = buildSummaries();
            const marketPositions = summaries.filter(summary => Number.isFinite(summary.marketValue));
            const marketValue = marketPositions.reduce((sum, summary) => sum + summary.marketValue, 0);
            byId('portfolio-market-value').textContent = marketPositions.length
                ? `${numberFormat.format(marketValue)} €`
                : '—';

            const knownPositions = summaries.filter(summary =>
                Number.isFinite(summary.totalPL) && Number.isFinite(summary.acquisitionCost)
            );
            const totalPL = knownPositions.reduce((sum, summary) => sum + summary.totalPL, 0);
            const totalCost = knownPositions.reduce((sum, summary) => sum + summary.acquisitionCost, 0);
            setHeaderMetric('portfolio-total-change', totalPL,
                totalCost > 0 ? totalPL / totalCost * 100 : null);

            const dailyPositions = summaries.filter(summary =>
                Number.isFinite(summary.dailyChange) && Number.isFinite(summary.previousMarketValue)
            );
            const dailyChange = dailyPositions.reduce((sum, summary) => sum + summary.dailyChange, 0);
            const previousValue = dailyPositions.reduce((sum, summary) => sum + summary.previousMarketValue, 0);
            setHeaderMetric('portfolio-daily-change', dailyChange,
                previousValue > 0 ? dailyChange / previousValue * 100 : null);
        }

        function compareValues(left, right) {
            const leftMissing = left === null || left === undefined
                || (typeof left === 'number' && !Number.isFinite(left));
            const rightMissing = right === null || right === undefined
                || (typeof right === 'number' && !Number.isFinite(right));
            if (leftMissing) {
                return rightMissing ? 0 : 1;
            }
            if (rightMissing) return -1;
            if (typeof left === 'number' && typeof right === 'number') return left - right;
            return String(left).localeCompare(String(right), 'it', { numeric: true, sensitivity: 'base' });
        }

        function getPriceHistory(ticker) {
            return data.pricesByTicker.get(ticker) || [];
        }

        function getLatestPrices(ticker) {
            const records = getPriceHistory(ticker).filter(record => record.date <= today());
            if (!records.length) return { latest: null, previous: null };
            const ordered = [...records].sort((left, right) => right.date.localeCompare(left.date));
            return {
                latest: ordered[0],
                previous: ordered[1] || null
            };
        }

        function buildSummaries(includeTir = false) {
            if (!data) return [];
            const tickerSet = new Set(data.ledger.states.map(state => state.ticker));
            const instruments = new Map(data.instruments.map(instrument => [instrument.ticker, instrument]));
            return [...tickerSet].map(ticker => {
                const states = data.ledger.states.filter(state => state.ticker === ticker);
                const totals = accounting.aggregateStates(states);
                const { latest, previous } = getLatestPrices(ticker);
                const price = latest ? Number(latest.price) : null;
                const previousPrice = previous ? Number(previous.price) : null;
                const instrument = instruments.get(ticker) || {};
                const valueScale = String(instrument.tipo || '').trim().toLowerCase() === 'bond' ? 0.01 : 1;
                const marketValue = Number.isFinite(price)
                    ? totals.quantity * price * valueScale
                    : null;
                const previousMarketValue = Number.isFinite(previousPrice)
                    ? totals.quantity * previousPrice * valueScale
                    : null;
                const acquisitionCost = totals.unknownBasis ? null : totals.acquisitionCost;
                const totalPL = Number.isFinite(marketValue) && Number.isFinite(acquisitionCost)
                    ? marketValue - acquisitionCost + totals.saleProceeds + totals.dividends
                    : null;
                return {
                    ticker,
                    description: instrument.description || '',
                    tipo: instrument.tipo || '',
                    comparto: instrument.comparto || '',
                    quantity: totals.quantity,
                    price: Number.isFinite(price) ? price : null,
                    latestDate: latest?.date || null,
                    marketValue,
                    acquisitionCost,
                    dividends: totals.dividends,
                    saleProceeds: totals.saleProceeds,
                    totalPL,
                    totalPLPercent: Number.isFinite(totalPL) && acquisitionCost > 0
                        ? totalPL / acquisitionCost * 100
                        : null,
                    tir: includeTir && Number.isFinite(marketValue) && !totals.unknownBasis
                        ? (() => {
                            const value = accounting.calculateXirr(totals.cashFlows, marketValue, today());
                            return Number.isFinite(value) ? value * 100 : null;
                        })()
                        : null,
                    dailyChange: Number.isFinite(price) && Number.isFinite(previousPrice)
                        ? (price - previousPrice) * totals.quantity * valueScale
                        : null,
                    previousMarketValue,
                    totals,
                    states
                };
            }).filter(summary => summary.quantity > 1e-8)
                .sort((left, right) => left.ticker.localeCompare(right.ticker, 'it'));
        }

        function getTickerColors() {
            const tickers = [...new Set(data.ledger.states.map(state => state.ticker))]
                .sort((left, right) => left.localeCompare(right, 'it'));
            return new Map(tickers.map((ticker, index) => [
                ticker,
                config.seriesColors[index % config.seriesColors.length]
            ]));
        }

        function fillSelect(select, values, allLabel, selectedValue = '') {
            const options = [['', allLabel], ...values];
            const hadSelection = options.some(([value]) => value === selectedValue);
            select.replaceChildren(...options.map(([value, label]) => {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = label;
                return option;
            }));
            select.value = hadSelection ? selectedValue : '';
        }

        function fillInstrumentFilters() {
            const selectedType = typeFilter.value;
            const selectedCompartment = compartmentFilter.value;
            const currentSummaries = buildSummaries();
            const types = currentSummaries.map(summary => summary.tipo);
            const compartments = currentSummaries.map(summary => summary.comparto);
            const optionsFor = values => {
                const uniqueValues = [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))]
                    .sort((left, right) => left.localeCompare(right, 'it'));
                const options = uniqueValues.map(value => [value, value]);
                if (values.some(value => !String(value || '').trim())) {
                    options.push([EMPTY_FILTER, 'Non specificato']);
                }
                return options;
            };
            [typeFilter, typeHeaderFilter].forEach(select =>
                fillSelect(select, optionsFor(types), 'Tutti i tipi', selectedType)
            );
            [compartmentFilter, compartmentHeaderFilter].forEach(select =>
                fillSelect(select, optionsFor(compartments), 'Tutti i comparti', selectedCompartment)
            );
        }

        function matchesFilter(value, selectedValue) {
            const normalized = String(value || '').trim();
            if (selectedValue === EMPTY_FILTER) return !normalized;
            return !selectedValue || normalized === selectedValue;
        }

        function createCell(text, className = '') {
            const cell = document.createElement('td');
            cell.textContent = text;
            if (className) cell.className = className;
            return cell;
        }

        function formatCurrency(value, signed = false) {
            if (!Number.isFinite(value)) return '—';
            const sign = value > 0 ? '+' : value < 0 ? '−' : '';
            return `${signed ? sign : ''}${numberFormat.format(Math.abs(value))} €`;
        }

        function formatPercent(value) {
            if (!Number.isFinite(value)) return '—';
            return `${value > 0 ? '+' : ''}${numberFormat.format(value)}%`;
        }

        function sumVisibleValues(summaries, key) {
            if (summaries.some(summary => !Number.isFinite(summary[key]))) return null;
            return summaries.reduce((total, summary) => total + summary[key], 0);
        }

        function appendTickerCell(summary, color) {
            const cell = document.createElement('td');
            const wrapper = document.createElement('div');
            wrapper.className = 'performance-ticker-cell';
            const selected = selectedTickers.has(summary.ticker);
            const dot = document.createElement('span');
            dot.className = 'performance-ticker-dot';
            dot.style.backgroundColor = color;
            const ticker = document.createElement('button');
            ticker.type = 'button';
            ticker.className = 'asset-ticker asset-ticker-select performance-ticker-button';
            ticker.disabled = !Number.isFinite(summary.price);
            ticker.textContent = summary.ticker;
            ticker.dataset.ticker = summary.ticker;
            ticker.setAttribute('aria-label', `${selected ? 'Nascondi' : 'Mostra'} ${summary.ticker} nel grafico`);
            ticker.setAttribute('aria-pressed', String(selected));
            ticker.addEventListener('click', () => toggleTicker(summary.ticker));
            wrapper.append(dot, ticker);
            if (summary.description) ticker.title = summary.description;
            const description = document.createElement('span');
            description.className = 'asset-description performance-expanded-description';
            description.textContent = summary.description || 'Descrizione non disponibile';
            if (summary.description) description.title = summary.description;
            wrapper.appendChild(description);
            const quantity = document.createElement('span');
            quantity.className = 'performance-quantity';
            quantity.textContent = `Quantità ${quantityFormat.format(summary.quantity)}`;
            cell.append(wrapper, quantity);
            return cell;
        }

        function renderTable() {
            tableRows.replaceChildren();
            fillInstrumentFilters();
            const expanded = byId('performance-grid').classList.contains('is-expanded');
            const summaries = buildSummaries(expanded);
            const filtered = summaries.filter(summary =>
                matchesFilter(summary.tipo, typeFilter.value)
                && matchesFilter(summary.comparto, compartmentFilter.value)
            );
            visibleRows = filtered;
            const sorted = [...filtered].sort((left, right) => {
                const comparison = compareValues(left[sortState.key], right[sortState.key]);
                if (comparison) return comparison * (sortState.direction === 'asc' ? 1 : -1);
                return left.ticker.localeCompare(right.ticker, 'it');
            });
            document.querySelectorAll('[data-performance-sort]').forEach(button => {
                const activeSort = button.dataset.performanceSort === sortState.key;
                button.setAttribute('aria-sort', activeSort
                    ? sortState.direction === 'asc' ? 'ascending' : 'descending'
                    : 'none');
                let indicator = button.querySelector('.performance-sort-indicator');
                if (!indicator) {
                    indicator = document.createElement('span');
                    indicator.className = 'performance-sort-indicator';
                    indicator.setAttribute('aria-hidden', 'true');
                    button.appendChild(indicator);
                }
                indicator.textContent = activeSort ? sortState.direction === 'asc' ? '↑' : '↓' : '';
            });
            const tickerColors = getTickerColors();

            if (!sorted.length) {
                const row = document.createElement('tr');
                const cell = createCell(
                    summaries.length
                        ? 'Nessuna posizione corrisponde ai filtri selezionati.'
                        : 'Nessuna posizione attuale ricostruita dalle transazioni.',
                    'table-empty'
                );
                cell.colSpan = 11;
                row.appendChild(cell);
                tableRows.appendChild(row);
            } else {
                sorted.forEach(summary => {
                    const row = document.createElement('tr');
                    row.classList.add('performance-selectable-row');
                    const color = tickerColors.get(summary.ticker);
                    row.classList.toggle('is-selected', selectedTickers.has(summary.ticker));
                    row.style.setProperty('--asset-color', color);
                    row.addEventListener('click', event => {
                        if (event.target.closest('button') || !Number.isFinite(summary.price)) return;
                        toggleTicker(summary.ticker);
                    });
                    const totalPL = createCell(formatCurrency(summary.totalPL, true), 'numeric-cell');
                    if (Number.isFinite(summary.totalPL) && summary.totalPL > 0) totalPL.classList.add('variation-positive');
                    if (Number.isFinite(summary.totalPL) && summary.totalPL < 0) totalPL.classList.add('variation-negative');
                    const totalPLPercent = createCell(formatPercent(summary.totalPLPercent), 'numeric-cell');
                    if (Number.isFinite(summary.totalPLPercent) && summary.totalPLPercent > 0) totalPLPercent.classList.add('variation-positive');
                    if (Number.isFinite(summary.totalPLPercent) && summary.totalPLPercent < 0) totalPLPercent.classList.add('variation-negative');
                    const tir = createCell(formatPercent(summary.tir), 'numeric-cell performance-expanded-only');
                    if (Number.isFinite(summary.tir) && summary.tir > 0) tir.classList.add('variation-positive');
                    if (Number.isFinite(summary.tir) && summary.tir < 0) tir.classList.add('variation-negative');
                    const price = document.createElement('td');
                    price.className = 'performance-expanded-only performance-compartment-cell';
                    const priceValue = document.createElement('span');
                    priceValue.textContent = formatCurrency(summary.price);
                    const priceDate = document.createElement('span');
                    priceDate.className = 'performance-price-date';
                    priceDate.textContent = summary.latestDate
                        ? new Date(`${summary.latestDate}T00:00:00Z`).toLocaleDateString('it-IT', { timeZone: 'UTC' })
                        : '—';
                    price.append(priceValue, priceDate);
                    row.append(
                        appendTickerCell(summary, color),
                        createCell(summary.tipo || '—', 'performance-expanded-only performance-type-cell'),
                        createCell(summary.comparto || '—', 'performance-expanded-only performance-compartment-cell'),
                        price,
                        createCell(formatCurrency(summary.acquisitionCost), 'numeric-cell performance-expanded-only'),
                        createCell(formatCurrency(summary.marketValue), 'numeric-cell'),
                        createCell(formatCurrency(summary.dividends, true), 'numeric-cell performance-expanded-only'),
                        createCell(formatCurrency(summary.saleProceeds, true), 'numeric-cell performance-expanded-only'),
                        totalPL,
                        totalPLPercent,
                        tir
                    );
                    tableRows.appendChild(row);
                });
            }
            renderTotals(filtered, expanded);
            updateSelectAllButton(sorted);
        }

        function renderTotals(summaries, expanded) {
            const footer = byId('performance-table-totals');
            footer.replaceChildren();

            const acquisitionCost = sumVisibleValues(summaries, 'acquisitionCost');
            const marketValue = sumVisibleValues(summaries, 'marketValue');
            const dividends = sumVisibleValues(summaries, 'dividends');
            const saleProceeds = sumVisibleValues(summaries, 'saleProceeds');
            const totalPL = sumVisibleValues(summaries, 'totalPL');
            const totalPLPercent = Number.isFinite(totalPL)
                && Number.isFinite(acquisitionCost)
                && acquisitionCost > 0
                ? totalPL / acquisitionCost * 100
                : null;
            const totalTir = expanded && summaries.length
                && summaries.every(summary =>
                    !summary.totals.unknownBasis && Number.isFinite(summary.marketValue)
                )
                ? accounting.calculateXirr(
                    summaries.flatMap(summary => summary.totals.cashFlows),
                    marketValue,
                    today()
                )
                : null;

            const row = document.createElement('tr');
            row.className = 'performance-totals-row';
            const label = document.createElement('th');
            label.scope = 'row';
            label.textContent = 'Totale';
            label.colSpan = expanded ? 4 : 1;
            row.appendChild(label);

            if (!expanded) {
                for (let index = 0; index < 4; index += 1) {
                    row.appendChild(createCell('', 'performance-expanded-only'));
                }
                row.append(
                    createCell(formatCurrency(marketValue), 'numeric-cell'),
                    createCell(formatCurrency(dividends, true), 'numeric-cell performance-expanded-only'),
                    createCell(formatCurrency(saleProceeds, true), 'numeric-cell performance-expanded-only')
                );
            } else {
                row.append(
                    createCell(formatCurrency(acquisitionCost), 'numeric-cell'),
                    createCell(formatCurrency(marketValue), 'numeric-cell'),
                    createCell(formatCurrency(dividends, true), 'numeric-cell'),
                    createCell(formatCurrency(saleProceeds, true), 'numeric-cell')
                );
            }

            const totalPLCell = createCell(formatCurrency(totalPL, true), 'numeric-cell');
            if (Number.isFinite(totalPL) && totalPL > 0) totalPLCell.classList.add('variation-positive');
            if (Number.isFinite(totalPL) && totalPL < 0) totalPLCell.classList.add('variation-negative');
            const totalPLPercentCell = createCell(formatPercent(totalPLPercent), 'numeric-cell');
            if (Number.isFinite(totalPLPercent) && totalPLPercent > 0) totalPLPercentCell.classList.add('variation-positive');
            if (Number.isFinite(totalPLPercent) && totalPLPercent < 0) totalPLPercentCell.classList.add('variation-negative');
            row.append(totalPLCell, totalPLPercentCell);

            if (expanded) {
                const totalTirPercent = Number.isFinite(totalTir) ? totalTir * 100 : null;
                const totalTirCell = createCell(
                    formatPercent(totalTirPercent),
                    'numeric-cell performance-expanded-only'
                );
                if (Number.isFinite(totalTirPercent) && totalTirPercent > 0) totalTirCell.classList.add('variation-positive');
                if (Number.isFinite(totalTirPercent) && totalTirPercent < 0) totalTirCell.classList.add('variation-negative');
                row.appendChild(totalTirCell);
            } else {
                row.appendChild(createCell('', 'numeric-cell performance-expanded-only'));
            }

            footer.appendChild(row);
        }

        function updateSelectAllButton(rows) {
            const button = byId('performance-select-visible');
            const available = rows.filter(summary => Number.isFinite(summary.price));
            const allSelected = available.length > 0
                && available.every(summary => selectedTickers.has(summary.ticker));
            button.disabled = available.length === 0;
            button.textContent = allSelected ? 'Deseleziona tutti' : 'Seleziona tutti';
            button.setAttribute('aria-pressed', String(allSelected));
        }

        function updateTickerSelection() {
            tableRows.querySelectorAll('.performance-ticker-button').forEach(button => {
                const selected = selectedTickers.has(button.dataset.ticker);
                button.setAttribute('aria-label',
                    `${selected ? 'Nascondi' : 'Mostra'} ${button.dataset.ticker} nel grafico`);
                button.setAttribute('aria-pressed', String(selected));
                button.closest('tr').classList.toggle('is-selected', selected);
            });
            updateSelectAllButton(visibleRows);
            if (activePortfolioId) {
                selectionByPortfolio.set(activePortfolioId, new Set(selectedTickers));
            }
        }

        function toggleTicker(ticker) {
            if (selectedTickers.has(ticker)) selectedTickers.delete(ticker);
            else selectedTickers.add(ticker);
            renderTickerSelection();
        }

        function renderTickerSelection() {
            const preserveRange = selectedRange !== 'all';
            if (preserveRange && chart) tickerSelectionDateRange = getVisibleDateRange();
            else if (!preserveRange) tickerSelectionDateRange = null;
            updateTickerSelection();
            renderChart(preserveRange);
        }

        function updateChartControls(enabled) {
            [...rangeButtons, ...yearRangeContainer.querySelectorAll('button'), ...chartModeButtons]
                .forEach(button => { button.disabled = !enabled; });
        }

        function chartSummaries() {
            return buildSummaries().filter(summary =>
                selectedTickers.has(summary.ticker) && Number.isFinite(summary.price)
            );
        }

        function buildChartData(summaries, earliestDate = null) {
            const todayDate = today();
            const priceMaps = new Map();
            const availableYears = new Set();
            let firstDate = null;
            summaries.forEach(summary => {
                const records = getPriceHistory(summary.ticker).filter(record => record.date <= todayDate);
                const prices = new Map(records.map(record => [record.date, Number(record.price)]));
                priceMaps.set(summary.ticker, prices);
                records.forEach(record => availableYears.add(record.date.slice(0, 4)));
                const tickerFirstDate = records.length
                    ? [...prices.keys()].sort()[0]
                    : null;
                if (tickerFirstDate && (!firstDate || tickerFirstDate < firstDate)) firstDate = tickerFirstDate;
            });
            if (!firstDate) return null;

            const dates = [];
            const firstChartYear = earliestDate && earliestDate < firstDate
                ? Number(earliestDate.slice(0, 4))
                : Number(firstDate.slice(0, 4));
            const cursor = new Date(Date.UTC(firstChartYear, 0, 1));
            const end = new Date(`${todayDate}T00:00:00Z`);
            while (cursor <= end) {
                dates.push(cursor.toISOString().slice(0, 10));
                cursor.setUTCDate(cursor.getUTCDate() + 1);
            }

            const instrumentTypes = new Map(data.instruments.map(instrument => [instrument.ticker, instrument.tipo || '']));
            const { marketValues, acquisitionCosts } = accounting.buildDailyPortfolioSeries({
                history: data.ledger.history,
                dates,
                priceMaps,
                instrumentTypes,
                tickers: summaries.map(summary => summary.ticker)
            });
            const yearEnd = new Date(Date.UTC(Number(todayDate.slice(0, 4)), 11, 31));
            const paddingDate = new Date(`${dates[dates.length - 1]}T00:00:00Z`);
            paddingDate.setUTCDate(paddingDate.getUTCDate() + 1);
            while (paddingDate <= yearEnd) {
                dates.push(paddingDate.toISOString().slice(0, 10));
                marketValues.push(null);
                acquisitionCosts.push(null);
                paddingDate.setUTCDate(paddingDate.getUTCDate() + 1);
            }
            const cashFlows = summaries.flatMap(summary => summary.totals.cashFlows
                .map(flow => ({ ...flow, ticker: summary.ticker })));
            return {
                dates,
                marketValues,
                acquisitionCosts,
                cashFlows,
                summaries,
                years: [...availableYears].sort()
            };
        }

        function totalReturnValues(rawValues, dates, dividendEvents) {
            const dividendsByDate = new Map();
            dividendEvents.forEach(event => {
                if (event.date > today()) return;
                dividendsByDate.set(event.date, (dividendsByDate.get(event.date) || 0) + event.amount);
            });
            let cumulativeDividends = [...dividendsByDate]
                .filter(([date]) => date < dates[0])
                .reduce((total, [, amount]) => total + amount, 0);
            return rawValues.map((value, index) => {
                cumulativeDividends += dividendsByDate.get(dates[index]) || 0;
                return Number.isFinite(value) ? value + cumulativeDividends : null;
            });
        }

        function getTickerTotalReturnData(rawData, tickerDividends, dates) {
            const dividendsByIndex = new Map();
            tickerDividends.forEach(dividend => {
                const index = dates.indexOf(dividend.date);
                if (index >= 0) {
                    dividendsByIndex.set(index, (dividendsByIndex.get(index) || 0) + dividend.amount);
                }
            });
            const previousPrices = [];
            let previousPrice = null;
            rawData.forEach((price, index) => {
                previousPrices[index] = previousPrice;
                if (price !== null) previousPrice = price;
            });
            const totalReturnData = Array(rawData.length).fill(null);
            let adjustmentFactor = 1;
            for (let index = rawData.length - 1; index >= 0; index--) {
                const price = rawData[index];
                if (price !== null) totalReturnData[index] = price * adjustmentFactor;
                const dividendAmount = dividendsByIndex.get(index);
                if (dividendAmount === undefined) continue;
                const priceBeforeDividend = previousPrices[index];
                if (!Number.isFinite(priceBeforeDividend) || priceBeforeDividend <= 0) continue;
                const factor = (priceBeforeDividend - dividendAmount) / priceBeforeDividend;
                if (Number.isFinite(factor) && factor > 0 && factor <= 1) {
                    adjustmentFactor *= factor;
                }
            }
            return totalReturnData;
        }

        function updateChartDatasets(range = null) {
            if (!chart) return;
            const min = Math.max(0, Math.ceil(range?.min ?? chart.scales.x.min ?? 0));
            const max = Math.min(
                chart.data.labels.length - 1,
                Math.floor(range?.max ?? chart.scales.x.max ?? chart.data.labels.length - 1)
            );
            if (priceMode) {
                chart.data.datasets.forEach(dataset => {
                    const source = totalReturnMode ? dataset.totalReturnData : dataset.rawData;
                    if (priceMode === 'price') {
                        dataset.data = source;
                        return;
                    }
                    let basePrice = null;
                    for (let index = min; index >= 0; index--) {
                        if (Number.isFinite(source[index])) {
                            basePrice = source[index];
                            break;
                        }
                    }
                    if (!Number.isFinite(basePrice)) {
                        for (let index = min + 1; index <= max; index++) {
                            if (Number.isFinite(source[index])) {
                                basePrice = source[index];
                                break;
                            }
                        }
                    }
                    dataset.data = source.map(value =>
                        Number.isFinite(value) && Number.isFinite(basePrice) && basePrice !== 0
                            ? ((value - basePrice) / basePrice) * 100
                            : null
                    );
                });
                return;
            }
            const market = chart.data.datasets[0];
            const cost = chart.data.datasets[1];
            const source = totalReturnMode ? market.totalReturnData : market.rawData;
            if (!pnlMode) {
                market.label = 'Valore di mercato';
                market.data = source;
                cost.data = cost.rawData;
                return;
            }

            let baseIndex = -1;
            for (let index = min; index <= max; index++) {
                if (Number.isFinite(source[index]) && Number.isFinite(cost.rawData[index])) {
                    baseIndex = index;
                    break;
                }
            }
            market.label = 'P/L (€)';
            if (baseIndex < 0) {
                market.data = source.map(() => null);
                cost.data = cost.rawData.map(() => null);
                return;
            }
            const basePL = source[baseIndex] - cost.rawData[baseIndex];
            const rangeOffset = selectedRange === 'all' ? 0 : basePL;
            market.data = source.map((value, index) =>
                Number.isFinite(value) && Number.isFinite(cost.rawData[index])
                    ? value - cost.rawData[index] - rangeOffset
                    : null
            );
            cost.data = cost.rawData.map(() => null);
        }

        function updateChartCaption() {
            const caption = byId('performance-chart-caption');
            caption.replaceChildren();
            if (!chart) return;
            if (priceMode) {
                const first = Math.max(0, Math.ceil(chart.scales.x.min));
                const last = Math.min(chart.data.labels.length - 1, Math.floor(chart.scales.x.max));
                chart.data.datasets.forEach(dataset => {
                    let firstValue = null;
                    let lastValue = null;
                    let visibleCount = 0;
                    for (let index = first; index <= last; index++) {
                        const value = dataset.data[index];
                        if (Number.isFinite(value)) {
                            visibleCount += 1;
                            if (firstValue === null) firstValue = value;
                            lastValue = value;
                        }
                    }
                    const chip = document.createElement('span');
                    chip.className = 'series-chip';
                    const dot = document.createElement('span');
                    dot.className = 'series-dot';
                    dot.style.backgroundColor = dataset.borderColor;
                    const label = document.createElement('span');
                    label.textContent = dataset.label;
                    const variation = document.createElement('span');
                    variation.className = 'series-variation';
                    let change = null;
                    if (visibleCount >= 2 && firstValue !== null && lastValue !== null) {
                        change = priceMode === 'price-percent'
                            ? lastValue
                            : ((lastValue - firstValue) / firstValue) * 100;
                    }
                    if (!Number.isFinite(change) || (priceMode === 'price' && firstValue === 0)) {
                        variation.textContent = '—';
                        variation.style.color = 'var(--muted)';
                    } else {
                        const sign = change >= 0 ? '+' : '';
                        variation.textContent = `${sign}${numberFormat.format(change)}%`;
                        variation.style.color = change > 0
                            ? 'var(--positive)'
                            : change < 0 ? 'var(--negative)' : 'var(--muted)';
                    }
                    chip.append(dot, label, variation);
                    caption.appendChild(chip);
                });
                return;
            }
            const marketDataset = chart.data.datasets[0];
            const marketLegend = document.createElement('span');
            marketLegend.className = 'series-chip';
            const marketDot = document.createElement('span');
            marketDot.className = 'series-dot';
            marketDot.style.backgroundColor = marketDataset.borderColor;
            const marketLabel = document.createElement('span');
            marketLabel.textContent = marketDataset.label;
            const first = Math.max(0, Math.ceil(chart.scales.x.min));
            const last = Math.min(chart.data.labels.length - 1, Math.floor(chart.scales.x.max));
            let lastMarketValue = null;
            for (let index = first; index <= last; index++) {
                if (Number.isFinite(marketDataset.data[index])) lastMarketValue = marketDataset.data[index];
            }
            const marketValue = document.createElement('span');
            marketValue.className = 'performance-caption-value';
            marketValue.textContent = Number.isFinite(lastMarketValue)
                ? `${numberFormat.format(lastMarketValue)} €`
                : '—';
            marketLegend.append(marketDot, marketLabel, marketValue);

            if (!pnlMode) {
                const costDataset = chart.data.datasets[1];
                let lastCostValue = null;
                for (let index = first; index <= last; index++) {
                    if (Number.isFinite(costDataset.data[index])) lastCostValue = costDataset.data[index];
                }
                const costLegend = document.createElement('span');
                costLegend.className = 'series-chip performance-cost-legend';
                const costLabel = document.createElement('span');
                costLabel.textContent = 'Costo d’acquisto';
                const costValue = document.createElement('span');
                costValue.className = 'performance-caption-value';
                costValue.textContent = Number.isFinite(lastCostValue)
                    ? `${numberFormat.format(lastCostValue)} €`
                    : '—';
                costLegend.append(costLabel, costValue);
                caption.appendChild(costLegend);
            }
            caption.appendChild(marketLegend);
            if (!totalReturnMode) {
                const dividendTotal = (chart.performanceDividendEvents || [])
                    .filter(event => Number.isFinite(event.dateIndex)
                        && event.dateIndex >= first
                        && event.dateIndex <= last)
                    .reduce((total, event) => total + event.amount, 0);
                const dividendLegend = document.createElement('span');
                dividendLegend.className = 'series-chip';
                const dividendDot = document.createElement('span');
                dividendDot.className = 'series-dot';
                dividendDot.style.backgroundColor = 'var(--accent)';
                const dividendLabel = document.createElement('span');
                dividendLabel.textContent = 'Cedole';
                const dividendValue = document.createElement('span');
                dividendValue.className = 'performance-caption-value';
                dividendValue.textContent = `${numberFormat.format(dividendTotal)} €`;
                dividendLegend.append(dividendDot, dividendLabel, dividendValue);
                caption.appendChild(dividendLegend);
            }
        }

        function updateRangeButtons() {
            document.querySelectorAll('[data-performance-range], [data-performance-year]').forEach(button => {
                const range = button.dataset.performanceRange || `year:${button.dataset.performanceYear}`;
                button.setAttribute('aria-pressed', String(range === selectedRange));
                button.disabled = !chart;
            });
        }

        function updateYearRangeButtons(years) {
            yearRangeContainer.replaceChildren();
            [...new Set(years)].sort().forEach(year => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'range-button';
                button.dataset.performanceYear = year;
                button.textContent = year.slice(-2);
                button.setAttribute('aria-label', `Visualizza l'anno ${year}`);
                button.addEventListener('click', () => setRange(`year:${year}`));
                yearRangeContainer.appendChild(button);
            });
        }

        function setRange(range, resetZoom = true) {
            if (!chart) return;
            const available = chart.data.labels
                .map((_, index) => chart.data.datasets.some(dataset =>
                    Number.isFinite(dataset.rawData[index])
                ) ? index : -1)
                .filter(index => index >= 0);
            if (!available.length) return;
            let max = Math.max(...available);
            let min = Math.min(...available);
            if (range.startsWith('year:')) {
                const year = range.slice(5);
                const startIndex = chart.data.labels.indexOf(`${year}-01-01`);
                const endIndex = chart.data.labels.indexOf(`${year}-12-31`);
                if (startIndex < 0 || endIndex < 0) return;
                min = startIndex;
                max = endIndex;
            } else if (range === 'all' && !priceMode && chart.performanceFirstPurchaseDate) {
                const startDate = new Date(`${chart.performanceFirstPurchaseDate}T00:00:00Z`);
                startDate.setUTCDate(startDate.getUTCDate() - 10);
                const startLabel = startDate.toISOString().slice(0, 10);
                const selectedIndex = chart.data.labels.findIndex((date, index) =>
                    index <= max && date >= startLabel
                );
                if (selectedIndex >= 0) min = selectedIndex;
            } else if (range !== 'all') {
                const endDate = new Date(`${chart.data.labels[max]}T00:00:00Z`);
                let startDate = new Date(endDate);
                if (range === '1m') startDate.setUTCDate(startDate.getUTCDate() - 29);
                else if (range === '1y') startDate.setUTCDate(startDate.getUTCDate() - 364);
                else startDate = new Date(Date.UTC(endDate.getUTCFullYear(), 0, 1));
                const startLabel = startDate.toISOString().slice(0, 10);
                const selectedIndex = chart.data.labels.findIndex((date, index) =>
                    index >= min && index <= max && date >= startLabel
                );
                if (selectedIndex >= 0) min = selectedIndex;
            }
            selectedRange = range;
            if (resetZoom) chart.resetZoom('none');
            chart.options.scales.x.min = min;
            chart.options.scales.x.max = max;
            updateChartDatasets({ min, max });
            chart.update('none');
            updateRangeButtons();
            updateChartCaption();
        }

        function getVisibleDateRange() {
            if (!chart || !chart.data.labels.length) return null;
            const lastIndex = chart.data.labels.length - 1;
            const minIndex = Math.max(0, Math.min(lastIndex, Math.floor(chart.scales.x.min)));
            const maxIndex = Math.max(0, Math.min(lastIndex, Math.ceil(chart.scales.x.max)));
            return {
                startDate: chart.data.labels[minIndex],
                endDate: chart.data.labels[maxIndex]
            };
        }

        function setChartDateRange(dateRange) {
            if (!chart || !dateRange) return false;
            const min = chart.data.labels.indexOf(dateRange.startDate);
            const max = chart.data.labels.indexOf(dateRange.endDate);
            if (min < 0 || max < min) return false;
            chart.resetZoom('none');
            chart.options.scales.x.min = min;
            chart.options.scales.x.max = max;
            updateChartDatasets({ min, max });
            chart.update('none');
            updateRangeButtons();
            updateChartCaption();
            return true;
        }

        function hideMarkerTooltip() {
            const tooltip = byId('performance-tooltip');
            tooltip.hidden = true;
        }

        function showMarkerTooltip(chartObject, marker, x, y) {
            const tooltip = byId('performance-tooltip');
            const date = document.createElement('span');
            date.className = 'dividend-tooltip-date';
            date.textContent = new Date(`${marker.date}T00:00:00Z`).toLocaleDateString('it-IT', { timeZone: 'UTC' });
            const line = document.createElement('div');
            line.className = 'dividend-tooltip-value';
            const dot = document.createElement('span');
            dot.className = 'dividend-tooltip-dot';
            dot.style.backgroundColor = marker.color;
            const text = document.createElement('span');
            text.textContent = marker.type === 'DIVIDEND'
                ? `${marker.ticker}: ${formatCurrency(marker.amount, true)}`
                : `${marker.ticker}: acquisto ${numberFormat.format(Math.abs(marker.amount))} €`;
            line.append(dot, text);
            tooltip.replaceChildren(date, line);
            tooltip.hidden = false;
            const container = chartObject.canvas.parentElement;
            const canvasRect = chartObject.canvas.getBoundingClientRect();
            const containerRect = container.getBoundingClientRect();
            const scaleX = canvasRect.width / chartObject.width;
            const scaleY = canvasRect.height / chartObject.height;
            const pointerX = canvasRect.left - containerRect.left - container.clientLeft + x * scaleX;
            const pointerY = canvasRect.top - containerRect.top - container.clientTop + y * scaleY;
            tooltip.style.left = `${Math.max(8, Math.min(pointerX + 10, container.clientWidth - tooltip.offsetWidth - 8))}px`;
            tooltip.style.top = `${Math.max(0, pointerY - tooltip.offsetHeight - 8)}px`;
        }

        function makeMarkerPlugin(markers, maxPurchaseAmount) {
            let currentMarkers = markers;
            let currentMaxPurchaseAmount = maxPurchaseAmount;
            return {
                id: 'performanceTransactionMarkers',
                updateData(nextMarkers, nextMaxPurchaseAmount) {
                    currentMarkers = nextMarkers;
                    currentMaxPurchaseAmount = nextMaxPurchaseAmount;
                },
                afterDatasetsDraw(chartObject) {
                    markerLayout = [];
                    const { ctx, chartArea, scales } = chartObject;
                    const marketValues = chartObject.data.datasets[0].data;
                    currentMarkers.forEach((marker, index) => {
                        if (marker.type === 'BUY' && !purchasesVisible) return;
                        if (marker.dateIndex < scales.x.min || marker.dateIndex > scales.x.max) return;
                        const x = scales.x.getPixelForValue(marker.dateIndex) + ((index % 5) - 2) * 2;
                        if (x < chartArea.left || x > chartArea.right) return;
                        let y;
                        let radius;
                        if (marker.type === 'DIVIDEND') {
                            radius = 7;
                            y = chartArea.bottom - radius - 2;
                            ctx.beginPath();
                            ctx.arc(x, y, radius, 0, Math.PI * 2);
                            ctx.fillStyle = marker.color;
                            ctx.fill();
                            ctx.fillStyle = '#ffffff';
                            ctx.font = 'bold 9px sans-serif';
                            ctx.textAlign = 'center';
                            ctx.textBaseline = 'middle';
                            ctx.fillText('D', x, y);
                        } else {
                            let value = marketValues[marker.dateIndex];
                            if (priceMode) {
                                const tickerDataset = chartObject.data.datasets.find(dataset =>
                                    dataset.label === marker.ticker
                                );
                                value = tickerDataset?.data[marker.dateIndex];
                            }
                            if (!Number.isFinite(value)) return;
                            radius = Math.max(
                                3,
                                Math.sqrt(Math.abs(marker.amount) / (currentMaxPurchaseAmount || 1)) * 11
                            );
                            y = Math.max(
                                chartArea.top + radius,
                                Math.min(chartArea.bottom - radius, scales.y.getPixelForValue(value))
                            );
                            ctx.beginPath();
                            ctx.arc(x, y, radius, 0, Math.PI * 2);
                            ctx.globalAlpha = .68;
                            ctx.fillStyle = marker.color;
                            ctx.fill();
                            ctx.globalAlpha = 1;
                            ctx.lineWidth = 1.4;
                            ctx.strokeStyle = config.isDarkTheme() ? '#f8fafc' : '#0f172a';
                            ctx.stroke();
                        }
                        markerLayout.push({ marker, x, y, radius });
                    });
                },
                afterEvent(chartObject, args) {
                    if (args.event.type === 'mouseout') {
                        hideMarkerTooltip();
                        return;
                    }
                    const hit = markerLayout.find(item =>
                        Math.hypot(args.event.x - item.x, args.event.y - item.y) <= item.radius + 5
                    );
                    if (!hit) {
                        hideMarkerTooltip();
                        return;
                    }
                    showMarkerTooltip(chartObject, hit.marker, hit.x, hit.y);
                    args.changed = true;
                }
            };
        }

        function renderChart(preserveSelectionRange = false) {
            hideMarkerTooltip();
            const selectionDateRange = preserveSelectionRange
                ? (chart ? getVisibleDateRange() : tickerSelectionDateRange)
                : null;
            if (!preserveSelectionRange) tickerSelectionDateRange = null;
            const selected = chartSummaries();
            const empty = byId('performance-chart-empty');
            empty.hidden = selected.length > 0;
            if (!selected.length) {
                chart?.destroy();
                chart = null;
                updateYearRangeButtons([]);
                byId('performance-chart-caption').replaceChildren();
                updateChartControls(false);
                updateRangeButtons();
                tickerSelectionDateRange = selectionDateRange;
                return;
            }

            const firstPurchaseDate = selected
                .flatMap(summary => summary.totals.cashFlows)
                .filter(flow => flow.type === 'BUY' && flow.date <= today())
                .reduce((firstDate, flow) =>
                    !firstDate || flow.date < firstDate ? flow.date : firstDate,
                null);
            let firstPurchaseStartDate = null;
            if (firstPurchaseDate) {
                const startDate = new Date(`${firstPurchaseDate}T00:00:00Z`);
                startDate.setUTCDate(startDate.getUTCDate() - 10);
                firstPurchaseStartDate = startDate.toISOString().slice(0, 10);
            }
            const chartData = buildChartData(
                selected,
                selectionDateRange?.startDate
                    || (selectedRange === 'all' && !priceMode ? firstPurchaseStartDate : null)
            );
            if (!chartData) {
                chart?.destroy();
                chart = null;
                updateYearRangeButtons([]);
                empty.hidden = false;
                updateChartControls(false);
                updateRangeButtons();
                tickerSelectionDateRange = selectionDateRange;
                return;
            }
            updateYearRangeButtons(chartData.years);

            const latestByTicker = new Map(selected.map(summary => [summary.ticker, summary]));
            const tickerColors = getTickerColors();
            const dateIndexes = new Map(chartData.dates.map((date, index) => [date, index]));
            let dividendEvents = chartData.cashFlows
                .filter(flow => flow.type === 'DIVIDEND' && flow.date <= today())
                .map(flow => ({
                    ...flow,
                    dateIndex: dateIndexes.get(flow.date),
                    amount: Number(flow.amount)
                }));
            if (priceMode) {
                dividendEvents = [];
                selected.forEach(summary => {
                    (data.dividendsByTicker.get(summary.ticker) || []).forEach(dividend => {
                        if (dividend.date <= today() && dateIndexes.has(dividend.date)) {
                            dividendEvents.push({
                                type: 'DIVIDEND',
                                ticker: summary.ticker,
                                date: dividend.date,
                                dateIndex: dateIndexes.get(dividend.date),
                                amount: dividend.amount
                            });
                        }
                    });
                });
            }
            const markerEvents = [
                ...dividendEvents,
                ...chartData.cashFlows
                    .filter(flow => flow.type === 'BUY' && dateIndexes.has(flow.date))
                    .map(flow => ({
                        ...flow,
                        dateIndex: dateIndexes.get(flow.date),
                        amount: Number(flow.amount)
                    }))
            ]
                .map(flow => ({
                    ...flow,
                    ticker: flow.ticker,
                    color: tickerColors.get(flow.ticker),
                    amount: Number(flow.amount)
                }));
            const returnValues = totalReturnValues(chartData.marketValues, chartData.dates, dividendEvents);
            const maxPurchaseAmount = markerEvents
                .filter(event => event.type === 'BUY')
                .reduce((maximum, event) => Math.max(maximum, Math.abs(event.amount)), 0);
            const markerPlugin = chart?.performanceMarkerPlugin || makeMarkerPlugin(
                markerEvents,
                maxPurchaseAmount
            );
            markerPlugin.updateData(
                markerEvents,
                maxPurchaseAmount
            );
            const textColor = config.isDarkTheme() ? '#cbd5e1' : '#475569';
            const costValues = chartData.acquisitionCosts;
            let datasets;
            if (priceMode) {
                const tickerColors = getTickerColors();
                datasets = selected.map(summary => {
                    const pricesByDate = new Map(
                        getPriceHistory(summary.ticker)
                            .filter(record => record.date <= today())
                            .map(record => [record.date, Number(record.price)])
                    );
                    const rawData = chartData.dates.map(date =>
                        pricesByDate.has(date) ? pricesByDate.get(date) : null
                    );
                    const totalReturnData = getTickerTotalReturnData(
                        rawData,
                        (data.dividendsByTicker.get(summary.ticker) || []),
                        chartData.dates
                    );
                    return {
                        label: summary.ticker,
                        data: rawData,
                        rawData,
                        totalReturnData,
                        borderColor: tickerColors.get(summary.ticker),
                        backgroundColor: tickerColors.get(summary.ticker),
                        borderWidth: 1.25,
                        pointRadius: 0,
                        pointHitRadius: 10,
                        pointHoverRadius: 4,
                        spanGaps: true,
                        tension: .18
                    };
                });
            } else {
                datasets = [
                    {
                        label: 'Valore di mercato',
                        data: chartData.marketValues,
                        rawData: chartData.marketValues,
                        totalReturnData: returnValues,
                        borderColor: '#38bdf8',
                        backgroundColor: '#38bdf8',
                        borderWidth: 1.7,
                        pointRadius: 0,
                        pointHitRadius: 9,
                        pointHoverRadius: 3,
                        spanGaps: false,
                        tension: .18
                    },
                    {
                        label: 'Costo di acquisto',
                        data: costValues,
                        rawData: costValues,
                        totalReturnData: costValues,
                        borderColor: config.isDarkTheme() ? '#94a3b8' : '#64748b',
                        backgroundColor: 'transparent',
                        borderWidth: 1.3,
                        borderDash: [6, 4],
                        pointRadius: 0,
                        pointHitRadius: 0,
                        spanGaps: false,
                        tension: 0,
                        stepped: 'after'
                    }
                ];
            }
            if (chart) {
                if (priceMode || chart.performancePriceMode) {
                    chart.destroy();
                    chart = null;
                } else {
                chart.data.labels = chartData.dates;
                const [marketDataset, costDataset] = chart.data.datasets;
                marketDataset.rawData = chartData.marketValues;
                marketDataset.totalReturnData = returnValues;
                costDataset.rawData = costValues;
                costDataset.totalReturnData = costValues;
                chart.performanceFirstPurchaseDate = firstPurchaseDate;
                chart.performanceDividendEvents = dividendEvents;
                updateChartControls(true);
                if (selectionDateRange && setChartDateRange(selectionDateRange)) {
                    tickerSelectionDateRange = selectionDateRange;
                } else {
                    const resetZoom = selectedRange !== 'all';
                    selectedRange = 'all';
                    setRange('all', resetZoom);
                    tickerSelectionDateRange = null;
                }
                setStatus(chartStatus, '');
                return;
                }
            }
            chart = new Chart(byId('performance-chart'), {
                type: 'line',
                data: { labels: chartData.dates, datasets },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    interaction: { mode: 'nearest', intersect: false, axis: 'x' },
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            backgroundColor: config.isDarkTheme() ? '#0b1220' : '#fff',
                            titleColor: textColor,
                            bodyColor: textColor,
                            itemSort: priceMode
                                ? (left, right) => Number(right.parsed.y) - Number(left.parsed.y)
                                : undefined,
                            titleFont: { family: '"SFMono-Regular", Consolas, monospace', size: 9 },
                            bodyFont: { family: '"SFMono-Regular", Consolas, monospace', size: 9 },
                            usePointStyle: true,
                            pointStyle: 'circle',
                            boxWidth: 6,
                            boxHeight: 7,
                            boxPadding: 8,
                            borderColor: config.isDarkTheme() ? '#334155' : '#e2e8f0',
                            borderWidth: 1,
                            callbacks: {
                                label: context => {
                                    const dataPoints = context.chart.tooltip?.dataPoints;
                                    const tooltipItems = dataPoints?.length ? dataPoints : [context];
                                    const labels = tooltipItems.map(item => String(item.dataset.label));
                                    const values = tooltipItems.map(item =>
                                        `${numberFormat.format(item.parsed.y)}${priceMode === 'price-percent' ? '%' : priceMode ? ' €' : ' €'}`);
                                    const labelWidth = Math.max(...labels.map(label => label.length));
                                    const valueWidth = Math.max(...values.map(value => value.length));
                                    const itemIndex = tooltipItems.findIndex(item =>
                                        item.datasetIndex === context.datasetIndex);
                                    const label = labels[itemIndex < 0 ? 0 : itemIndex];
                                    const value = values[itemIndex < 0 ? 0 : itemIndex];
                                    return `${label.padEnd(labelWidth)}: ${value.padStart(valueWidth)}`;
                                }
                            }
                        },
                        zoom: {
                            pan: {
                                enabled: true,
                                mode: 'x',
                                onPan: ({ chart: changedChart }) => {
                                    selectedRange = null;
                                    updateChartDatasets();
                                    changedChart.update('none');
                                    updateRangeButtons();
                                    updateChartCaption();
                                }
                            },
                            zoom: {
                                wheel: { enabled: true },
                                pinch: { enabled: true },
                                mode: 'x',
                                onZoom: ({ chart: changedChart }) => {
                                    selectedRange = null;
                                    updateChartDatasets();
                                    changedChart.update('none');
                                    updateRangeButtons();
                                    updateChartCaption();
                                }
                            }
                        }
                    },
                    scales: {
                        x: {
                            type: 'category',
                            grid: { display: false },
                            ticks: {
                                color: textColor,
                                font: { family: '"SFMono-Regular", Consolas, monospace', size: 9 },
                                maxTicksLimit: 8,
                                maxRotation: 0,
                                callback(value) {
                                    const label = this.getLabelForValue(value);
                                    return label ? new Intl.DateTimeFormat('it-IT', {
                                        month: 'short',
                                        year: '2-digit',
                                        timeZone: 'UTC'
                                    }).format(new Date(`${label}T00:00:00Z`)) : '';
                                }
                            }
                        },
                        y: {
                            grid: { color: config.isDarkTheme() ? 'rgba(100, 116, 139, .2)' : 'rgba(148, 163, 184, .25)' },
                            ticks: {
                                color: textColor,
                                font: { family: '"SFMono-Regular", Consolas, monospace', size: 9 },
                                callback: value => priceMode === 'price-percent'
                                    ? `${Number(value).toLocaleString('it-IT', { maximumFractionDigits: 1 })}%`
                                    : `${Number(value).toLocaleString('it-IT', { maximumFractionDigits: 2 })} €`
                            }
                        }
                    }
                },
                plugins: [markerPlugin]
            });
            chart.performanceMarkerPlugin = markerPlugin;
            chart.performanceFirstPurchaseDate = firstPurchaseDate;
            chart.performanceDividendEvents = dividendEvents;
            chart.performancePriceMode = Boolean(priceMode);
            updateChartControls(true);
            if (selectionDateRange && setChartDateRange(selectionDateRange)) {
                tickerSelectionDateRange = selectionDateRange;
            } else {
                const resetZoom = selectedRange !== 'all';
                selectedRange = 'all';
                setRange('all', resetZoom);
                tickerSelectionDateRange = null;
            }
            setStatus(chartStatus, '');
            updateChartCaption();
        }

        function renderAll() {
            renderTable();
            summarizeHeader();
            renderChart();
            if (activePortfolioId) {
                selectionByPortfolio.set(activePortfolioId, new Set(selectedTickers));
            }
        }

        async function fetchTransactions(portfolioId) {
            const transactions = [];
            const pageSize = 1000;
            for (let page = 0; ; page += 1) {
                const from = page * pageSize;
                const { data: rows, error } = await supabaseClient
                    .from('portfolio_transactions')
                    .select('id, transaction_date, transaction_type, ticker, quantity, net_cash_amount, broker_id')
                    .eq('portfolio_id', portfolioId)
                    .order('transaction_date', { ascending: true })
                    .order('id', { ascending: true })
                    .range(from, from + pageSize - 1);
                if (error) throw new Error('Impossibile caricare le transazioni del portafoglio. Verifica i permessi SELECT e la policy RLS per portfolio_transactions.');
                transactions.push(...rows);
                if (rows.length < pageSize) return transactions;
            }
        }

        async function fetchInstruments(tickers) {
            if (!tickers.length) return [];
            const { data: instruments, error } = await supabaseClient
                .from('instruments')
                .select('ticker, description, tipo, comparto')
                .in('ticker', tickers);
            if (error) throw new Error('Impossibile caricare tipo, comparto e descrizioni degli strumenti.');
            return instruments;
        }

        async function fetchDividends(tickers) {
            if (!tickers.length) return [];
            const dividends = [];
            const pageSize = 1000;
            for (let page = 0; ; page += 1) {
                const from = page * pageSize;
                const { data: rows, error } = await supabaseClient
                    .from('dividends')
                    .select('date, ticker, amount')
                    .in('ticker', tickers)
                    .order('date', { ascending: false })
                    .order('ticker', { ascending: true })
                    .range(from, from + pageSize - 1);
                if (error) throw new Error('Impossibile caricare i dividendi dal registro storico.');
                dividends.push(...rows);
                if (rows.length < pageSize) return dividends;
            }
        }

        async function load(portfolioId, forceRefresh = false) {
            if (!portfolioId) return;
            const nextPortfolioId = String(portfolioId);
            if (activePortfolioId && activePortfolioId !== nextPortfolioId) {
                selectionByPortfolio.set(activePortfolioId, new Set(selectedTickers));
            }
            activePortfolioId = nextPortfolioId;
            const currentRequestId = ++requestId;
            const cachedData = forceRefresh ? null : cache.get(activePortfolioId);
            if (cachedData) {
                loadingStatus.hidden = true;
                data = cachedData;
                setStatus(tableStatus, '');
                setStatus(chartStatus, '');
                selectedTickers.clear();
                const storedSelection = selectionByPortfolio.get(activePortfolioId);
                if (storedSelection) storedSelection.forEach(ticker => selectedTickers.add(ticker));
                const initial = buildSummaries();
                if (!selectedTickers.size && initial.length && Number.isFinite(initial[0].price)) {
                    selectedTickers.add(initial[0].ticker);
                }
                renderAll();
                return;
            }

            data = null;
            byId('portfolio-market-value').textContent = '—';
            setHeaderMetric('portfolio-total-change', null);
            setHeaderMetric('portfolio-daily-change', null);
            setStatus(tableStatus, '');
            loadingStatus.hidden = false;
            setStatus(chartStatus, '');
            tableRows.replaceChildren();
            byId('performance-table-totals').replaceChildren();
            const cachedTransactions = config.transactionCache.get(activePortfolioId) || null;
            try {
                const transactions = cachedTransactions
                    ? cachedTransactions.transactions
                    : await fetchTransactions(portfolioId);
                if (currentRequestId !== requestId) return;
                const tickers = [...new Set(transactions.map(transaction => transaction.ticker).filter(Boolean))];
                const [instruments, prices, dividends] = await Promise.all([
                    fetchInstruments(tickers),
                    tickers.length ? config.fetchPrices(tickers) : Promise.resolve([]),
                    fetchDividends(tickers)
                ]);
                if (currentRequestId !== requestId) return;
                if (prices === null) throw new Error('Impossibile caricare lo storico dei prezzi per l’andamento del portafoglio.');
                const ledger = accounting.buildLedger(transactions);
                const pricesByTicker = new Map();
                prices.forEach(record => {
                    if (!pricesByTicker.has(record.ticker)) pricesByTicker.set(record.ticker, []);
                    pricesByTicker.get(record.ticker).push({
                        date: record.date,
                        price: Number(record.price)
                    });
                });
                pricesByTicker.forEach(records =>
                    records.sort((left, right) => left.date.localeCompare(right.date))
                );
                const dividendsByTicker = new Map();
                dividends.forEach(dividend => {
                    if (!dividendsByTicker.has(dividend.ticker)) dividendsByTicker.set(dividend.ticker, []);
                    dividendsByTicker.get(dividend.ticker).push({
                        date: dividend.date,
                        amount: Number(dividend.amount)
                    });
                });
                data = {
                    portfolioId: activePortfolioId,
                    instruments,
                    ledger,
                    pricesByTicker,
                    dividendsByTicker
                };
                cache.set(activePortfolioId, data);
                selectedTickers.clear();
                const storedSelection = selectionByPortfolio.get(activePortfolioId);
                if (storedSelection) storedSelection.forEach(ticker => selectedTickers.add(ticker));
                const initial = buildSummaries();
                if (!selectedTickers.size) {
                    const firstPriced = initial.find(summary => Number.isFinite(summary.price));
                    if (firstPriced) selectedTickers.add(firstPriced.ticker);
                }
                loadingStatus.hidden = true;
                setStatus(tableStatus, '');
                renderAll();
                const warnings = [...new Set(ledger.warnings)];
                if (warnings.length) setStatus(tableStatus, warnings.join(' '));
            } catch (error) {
                if (currentRequestId !== requestId) return;
                loadingStatus.hidden = true;
                console.error('Errore durante il caricamento dell’andamento del portafoglio:', error);
                setStatus(tableStatus, error.message || 'Impossibile caricare i dati del portafoglio.', true);
                setStatus(chartStatus, '');
                tableRows.replaceChildren();
                const row = document.createElement('tr');
                const cell = document.createElement('td');
                cell.className = 'table-empty';
                cell.colSpan = 11;
                cell.textContent = 'Dati non disponibili.';
                row.appendChild(cell);
                tableRows.appendChild(row);
                chart?.destroy();
                chart = null;
                updateChartControls(false);
                byId('portfolio-market-value').textContent = '—';
                setHeaderMetric('portfolio-total-change', null);
                setHeaderMetric('portfolio-daily-change', null);
            }
        }

        function setPLMode(enabled) {
            pnlMode = enabled;
            priceMode = null;
            byId('performance-mode-absolute').setAttribute('aria-pressed', String(!enabled));
            byId('performance-mode-pnl').setAttribute('aria-pressed', String(enabled));
            byId('performance-mode-price').setAttribute('aria-pressed', 'false');
            byId('performance-mode-price-percent').setAttribute('aria-pressed', 'false');
            if (chart && chart.performancePriceMode) {
                tickerSelectionDateRange = selectedRange === 'all'
                    ? null
                    : getVisibleDateRange();
                chart.destroy();
                chart = null;
                renderChart(true);
                return;
            }
            if (!chart) return;
            updateChartDatasets();
            chart.update('none');
            updateChartCaption();
        }

        function setPriceMode(mode) {
            pnlMode = false;
            priceMode = mode;
            byId('performance-mode-absolute').setAttribute('aria-pressed', 'false');
            byId('performance-mode-pnl').setAttribute('aria-pressed', 'false');
            byId('performance-mode-price').setAttribute('aria-pressed', String(mode === 'price'));
            byId('performance-mode-price-percent').setAttribute('aria-pressed', String(mode === 'price-percent'));
            tickerSelectionDateRange = selectedRange === 'all'
                ? null
                : getVisibleDateRange();
            chart?.destroy();
            chart = null;
            renderChart(true);
        }

        function toggleTotalReturn() {
            totalReturnMode = !totalReturnMode;
            byId('performance-mode-total-return').setAttribute('aria-pressed', String(totalReturnMode));
            if (!chart) return;
            updateChartDatasets();
            chart.update('none');
            updateChartCaption();
        }

        function updateTheme() {
            if (!chart) return;
            const dark = config.isDarkTheme();
            const textColor = dark ? '#cbd5e1' : '#475569';
            if (!priceMode && chart.data.datasets[1]) {
                chart.data.datasets[1].borderColor = dark ? '#94a3b8' : '#64748b';
            }
            chart.options.plugins.tooltip.backgroundColor = dark ? '#0b1220' : '#fff';
            chart.options.plugins.tooltip.titleColor = textColor;
            chart.options.plugins.tooltip.bodyColor = textColor;
            chart.options.plugins.tooltip.borderColor = dark ? '#334155' : '#e2e8f0';
            chart.options.scales.x.ticks.color = textColor;
            chart.options.scales.y.ticks.color = textColor;
            chart.options.scales.y.grid.color = dark
                ? 'rgba(100, 116, 139, .2)'
                : 'rgba(148, 163, 184, .25)';
            chart.update('none');
        }

        function activate(portfolioId) {
            active = true;
            if (portfolioId) load(portfolioId);
        }

        function deactivate() {
            active = false;
            requestId += 1;
            loadingStatus.hidden = true;
        }

        function portfolioChanged(portfolioId) {
            activePortfolioId = String(portfolioId || '');
            if (active) load(activePortfolioId);
        }

        function invalidate(portfolioId) {
            cache.delete(String(portfolioId));
            if (active && String(portfolioId) === activePortfolioId) {
                load(portfolioId, true);
            }
        }

        function resize() {
            chart?.resize();
        }

        rangeButtons.forEach(button => {
            button.addEventListener('click', () => setRange(button.dataset.performanceRange));
        });
        byId('performance-mode-absolute').addEventListener('click', () => setPLMode(false));
        byId('performance-mode-pnl').addEventListener('click', () => setPLMode(true));
        byId('performance-mode-price').addEventListener('click', () => setPriceMode('price'));
        byId('performance-mode-price-percent').addEventListener('click', () => setPriceMode('price-percent'));
        byId('performance-mode-total-return').addEventListener('click', toggleTotalReturn);
        byId('performance-toggle-purchases').addEventListener('click', event => {
            purchasesVisible = !purchasesVisible;
            event.currentTarget.setAttribute('aria-pressed', String(purchasesVisible));
            event.currentTarget.title = purchasesVisible
                ? 'Nascondi gli acquisti sul grafico'
                : 'Mostra gli acquisti sul grafico';
            hideMarkerTooltip();
            chart?.draw();
        });
        byId('performance-select-visible').addEventListener('click', () => {
            const available = visibleRows.filter(summary => Number.isFinite(summary.price));
            const select = !available.every(summary => selectedTickers.has(summary.ticker));
            available.forEach(summary => {
                if (select) selectedTickers.add(summary.ticker);
                else selectedTickers.delete(summary.ticker);
            });
            renderTickerSelection();
        });
        byId('performance-toggle-expanded').addEventListener('click', event => {
            const expanded = event.currentTarget.getAttribute('aria-pressed') !== 'true';
            event.currentTarget.setAttribute('aria-pressed', String(expanded));
            event.currentTarget.textContent = expanded ? 'Mostra grafico' : 'Espandi tabella';
            byId('performance-grid').classList.toggle('is-expanded', expanded);
            const selectVisibleButton = byId('performance-select-visible');
            const buttonContainer = expanded
                ? byId('performance-ticker-header-actions')
                : byId('performance-toolbar-buttons');
            if (expanded) buttonContainer.appendChild(selectVisibleButton);
            else buttonContainer.prepend(selectVisibleButton);
            renderTable();
            if (!expanded) requestAnimationFrame(() => chart?.resize());
        });
        [[typeFilter, typeHeaderFilter], [compartmentFilter, compartmentHeaderFilter]].forEach(filters => {
            filters.forEach(select => {
                select.addEventListener('change', () => {
                    filters.forEach(filter => {
                        filter.value = select.value;
                    });
                    renderAll();
                });
            });
        });
        document.querySelectorAll('[data-performance-sort]').forEach(button => {
            button.addEventListener('click', () => {
                const key = button.dataset.performanceSort;
                sortState.direction = sortState.key === key && sortState.direction === 'asc' ? 'desc' : 'asc';
                sortState.key = key;
                renderTable();
            });
        });

        const fullscreenButton = byId('performance-fullscreen');
        const fullscreenPanel = byId('performance-chart-panel');
        fullscreenButton.addEventListener('click', async () => {
            try {
                if (document.fullscreenElement === fullscreenPanel) await document.exitFullscreen();
                else await fullscreenPanel.requestFullscreen();
            } catch (error) {
                console.error('Impossibile modificare la modalità a schermo intero del grafico di portafoglio:', error);
                setStatus(chartStatus, 'Non è stato possibile modificare la modalità a schermo intero.', true);
            }
        });
        document.addEventListener('fullscreenchange', () => {
            const isFullscreen = document.fullscreenElement === fullscreenPanel;
            fullscreenButton.setAttribute('aria-pressed', String(isFullscreen));
            fullscreenButton.setAttribute(
                'aria-label',
                isFullscreen ? 'Esci da schermo intero' : 'Visualizza il grafico di portafoglio a schermo intero'
            );
            fullscreenButton.title = isFullscreen ? 'Esci da schermo intero' : 'Schermo intero';
            chart?.resize();
        });

        return { activate, deactivate, invalidate, portfolioChanged, resize, updateTheme };
    }

    root.createPortfolioPerformanceController = createPortfolioPerformanceController;
})(window);
