(function (root) {
    'use strict';

    const QUANTITY_SCALE = 1e8;
    const DAY_MS = 24 * 60 * 60 * 1000;

    function quantityKey(quantity) {
        return Math.round(Number(quantity) * QUANTITY_SCALE);
    }

    function stateKey(brokerId, ticker) {
        return `${brokerId}:${ticker}`;
    }

    function compareTransactions(left, right) {
        const dateComparison = String(left.transaction_date).localeCompare(String(right.transaction_date));
        if (dateComparison) return dateComparison;
        const leftId = Number(left.id) || 0;
        const rightId = Number(right.id) || 0;
        if (leftId !== rightId) return leftId - rightId;
        return String(left.transaction_type).localeCompare(String(right.transaction_type));
    }

    function createState(brokerId, ticker) {
        return {
            brokerId: String(brokerId),
            ticker,
            quantity: 0,
            basis: 0,
            acquisitionCost: 0,
            chartCost: 0,
            saleProceeds: 0,
            dividends: 0,
            cashFlows: [],
            activeAcquisitions: [],
            activeDividends: [],
            unknownBasis: false,
            warnings: []
        };
    }

    function snapshotStates(states) {
        return [...states.values()].map(state => ({
            brokerId: state.brokerId,
            ticker: state.ticker,
            quantity: state.quantity,
            acquisitionCost: state.acquisitionCost,
            chartCost: state.chartCost,
            unknownBasis: state.unknownBasis
        }));
    }

    function pairTransfers(transactions) {
        const outgoing = transactions.filter(transaction =>
            transaction.transaction_type === 'TRANSFER_OUT'
        );
        const incoming = transactions
            .filter(transaction => transaction.transaction_type === 'TRANSFER_IN')
            .sort(compareTransactions);
        const usedOutgoingIds = new Set();
        const incomingToOutgoing = new Map();
        const outgoingToIncoming = new Map();

        incoming.forEach(transferIn => {
            const candidates = outgoing
                .filter(transferOut =>
                    !usedOutgoingIds.has(String(transferOut.id))
                    && transferOut.ticker === transferIn.ticker
                    && String(transferOut.broker_id) !== String(transferIn.broker_id)
                    && quantityKey(transferOut.quantity) === quantityKey(transferIn.quantity)
                    && String(transferOut.transaction_date) <= String(transferIn.transaction_date)
                )
                .sort((left, right) => {
                    const leftDistance = Math.abs(
                        new Date(`${transferIn.transaction_date}T00:00:00Z`)
                        - new Date(`${left.transaction_date}T00:00:00Z`)
                    );
                    const rightDistance = Math.abs(
                        new Date(`${transferIn.transaction_date}T00:00:00Z`)
                        - new Date(`${right.transaction_date}T00:00:00Z`)
                    );
                    return leftDistance - rightDistance || Number(right.id) - Number(left.id);
                });
            if (!candidates.length) return;
            const transferOut = candidates[0];
            usedOutgoingIds.add(String(transferOut.id));
            incomingToOutgoing.set(String(transferIn.id), transferOut);
            outgoingToIncoming.set(String(transferOut.id), transferIn);
        });

        return { incomingToOutgoing, outgoingToIncoming, usedOutgoingIds };
    }

    function appendCashFlow(state, type, date, amount) {
        const entry = { id: `${state.brokerId}:${state.ticker}:${state.cashFlows.length}`, type, date, amount };
        state.cashFlows.push(entry);
        return entry;
    }

    function scaleActiveFlows(state, activeFlows, remainingFactor) {
        activeFlows.forEach(activeFlow => {
            activeFlow.amount *= remainingFactor;
            if (Math.abs(activeFlow.amount) < 1e-10) activeFlow.amount = 0;
        });
    }

    function transferActiveFlows(source, destination, activeFlows, fraction, type) {
        const movedFlows = [];
        activeFlows.forEach(activeFlow => {
            const movedAmount = activeFlow.amount * fraction;
            if (Math.abs(movedAmount) < 1e-10) return;
            activeFlow.amount -= movedAmount;
            const sourceEntry = source.cashFlows.find(flow => flow.id === activeFlow.flowId);
            if (sourceEntry) {
                sourceEntry.amount -= movedAmount;
            } else {
                source.unknownBasis = true;
                source.warnings.push(`Flusso storico mancante per ${source.ticker}.`);
            }
            const destinationEntry = appendCashFlow(
                destination,
                type,
                activeFlow.date,
                movedAmount
            );
            movedFlows.push({
                flowId: destinationEntry.id,
                date: activeFlow.date,
                amount: movedAmount
            });
        });
        return movedFlows;
    }

    function moveHolding(source, destination, quantity) {
        const sourceQuantity = source.quantity;
        if (sourceQuantity <= 0 || quantity <= 0 || quantity > sourceQuantity + 1e-8) {
            source.unknownBasis = true;
            source.warnings.push(`Trasferimento superiore alla quantità ricostruita per ${source.ticker}.`);
            destination.unknownBasis = true;
            destination.quantity += quantity;
            source.quantity -= quantity;
            return null;
        }

        const fraction = Math.min(1, quantity / sourceQuantity);
        const basisMoved = source.basis * fraction;
        const acquisitionCostMoved = basisMoved;
        const chartCostMoved = source.chartCost * fraction;
        const dividendFlowsMoved = transferActiveFlows(
            source,
            destination,
            source.activeDividends,
            fraction,
            'DIVIDEND'
        );
        const acquisitionFlowsMoved = transferActiveFlows(
            source,
            destination,
            source.activeAcquisitions,
            fraction,
            'BUY'
        );

        source.quantity -= quantity;
        source.basis -= basisMoved;
        source.acquisitionCost -= acquisitionCostMoved;
        source.chartCost -= chartCostMoved;
        source.dividends -= dividendFlowsMoved.reduce((total, flow) => total + flow.amount, 0);

        destination.quantity += quantity;
        destination.basis += basisMoved;
        destination.acquisitionCost += acquisitionCostMoved;
        destination.chartCost += chartCostMoved;
        destination.dividends += dividendFlowsMoved.reduce((total, flow) => total + flow.amount, 0);
        destination.activeAcquisitions.push(...acquisitionFlowsMoved);
        destination.activeDividends.push(...dividendFlowsMoved);
        destination.unknownBasis ||= source.unknownBasis;

        return {
            quantity,
            basis: basisMoved,
            chartCost: chartCostMoved,
            acquisitionFlows: acquisitionFlowsMoved,
            dividendFlows: dividendFlowsMoved,
            unknownBasis: source.unknownBasis
        };
    }

    function buildLedger(transactions) {
        let nextFlowId = 0;
        const states = new Map();
        const warnings = [];
        const history = [];
        const orderedTransactions = [...transactions].sort(compareTransactions);
        const { incomingToOutgoing, outgoingToIncoming } = pairTransfers(orderedTransactions);
        orderedTransactions.sort((left, right) => {
            const dateComparison = String(left.transaction_date).localeCompare(String(right.transaction_date));
            if (dateComparison) return dateComparison;
            if (left.transaction_type === 'TRANSFER_OUT'
                && String(outgoingToIncoming.get(String(left.id))?.id) === String(right.id)) return -1;
            if (right.transaction_type === 'TRANSFER_OUT'
                && String(outgoingToIncoming.get(String(right.id))?.id) === String(left.id)) return 1;
            return compareTransactions(left, right);
        });
        const transferPayloads = new Map();

        const getState = transaction => {
            const ticker = transaction.ticker;
            const brokerId = String(transaction.broker_id);
            const key = stateKey(brokerId, ticker);
            if (!states.has(key)) states.set(key, createState(brokerId, ticker));
            return states.get(key);
        };

        for (let transactionIndex = 0; transactionIndex < orderedTransactions.length;) {
            const date = String(orderedTransactions[transactionIndex].transaction_date);
            let dateEnd = transactionIndex + 1;
            while (
                dateEnd < orderedTransactions.length
                && String(orderedTransactions[dateEnd].transaction_date) === date
            ) {
                dateEnd += 1;
            }

            orderedTransactions.slice(transactionIndex, dateEnd).forEach(transaction => {
                if (!transaction.ticker) return;
                const type = transaction.transaction_type;
                if (!['BUY', 'SELL', 'DIVIDEND', 'TRANSFER_OUT', 'TRANSFER_IN'].includes(type)) return;
                const state = getState(transaction);
                const quantity = Number(transaction.quantity);
                const date = String(transaction.transaction_date);

                if (type === 'BUY') {
                    const netCash = Number(transaction.net_cash_amount);
                    if (!Number.isFinite(netCash) || !Number.isFinite(quantity) || quantity <= 0) {
                        warnings.push(`Acquisto non valido per ${transaction.ticker} il ${date}.`);
                        state.unknownBasis = true;
                        return;
                    }
                    const cost = Math.abs(netCash);
                    const flow = appendCashFlow(state, 'BUY', date, -cost);
                    flow.id = `flow-${nextFlowId++}`;
                    state.quantity += quantity;
                    state.basis += cost;
                    state.acquisitionCost += cost;
                    state.chartCost += cost;
                    state.activeAcquisitions.push({
                        flowId: flow.id,
                        date,
                        amount: -cost
                    });
                    return;
                }

                if (type === 'SELL') {
                    const netCash = Number(transaction.net_cash_amount);
                    if (!Number.isFinite(netCash) || !Number.isFinite(quantity) || quantity <= 0) {
                        warnings.push(`Vendita non valida per ${transaction.ticker} il ${date}.`);
                        state.unknownBasis = true;
                        return;
                    }
                    appendCashFlow(state, 'SELL', date, netCash).id = `flow-${nextFlowId++}`;
                    state.saleProceeds += netCash;
                    state.chartCost -= netCash;
                    if (state.quantity + 1e-8 < quantity) {
                        state.unknownBasis = true;
                        state.warnings.push(`Vendita superiore alla quantità ricostruita per ${state.ticker}.`);
                        warnings.push(`Vendita superiore alla quantità ricostruita per ${state.ticker} il ${date}.`);
                        state.basis = 0;
                        state.quantity -= quantity;
                        state.activeAcquisitions = [];
                        state.activeDividends = [];
                        return;
                    }
                    const fractionRemaining = Math.max(0, (state.quantity - quantity) / state.quantity);
                    scaleActiveFlows(state, state.activeAcquisitions, fractionRemaining);
                    scaleActiveFlows(state, state.activeDividends, fractionRemaining);
                    const basisRemoved = state.basis * (1 - fractionRemaining);
                    state.basis -= basisRemoved;
                    state.quantity -= quantity;
                    return;
                }

                if (type === 'DIVIDEND') {
                    const netCash = Number(transaction.net_cash_amount);
                    if (!Number.isFinite(netCash)) {
                        warnings.push(`Cedola/dividendo non valido per ${transaction.ticker} il ${date}.`);
                        return;
                    }
                    const flow = appendCashFlow(state, 'DIVIDEND', date, netCash);
                    flow.id = `flow-${nextFlowId++}`;
                    state.dividends += netCash;
                    if (state.quantity > 0) {
                        state.activeDividends.push({
                            flowId: flow.id,
                            date,
                            amount: netCash
                        });
                    }
                    return;
                }

                if (!Number.isFinite(quantity) || quantity <= 0) {
                    warnings.push(`Trasferimento non valido per ${transaction.ticker} il ${date}.`);
                    state.unknownBasis = true;
                    return;
                }

                if (type === 'TRANSFER_OUT') {
                    const incoming = outgoingToIncoming.get(String(transaction.id));
                    const payload = {
                        quantity,
                        matched: Boolean(incoming),
                        ticker: transaction.ticker,
                        state: null
                    };
                    const placeholder = createState(String(incoming?.broker_id || transaction.broker_id), transaction.ticker);
                    const moved = moveHolding(state, placeholder, quantity);
                    payload.state = moved ? {
                        quantity: moved.quantity,
                        basis: moved.basis,
                        acquisitionCost: moved.basis,
                        chartCost: moved.chartCost,
                        dividends: moved.dividendFlows.reduce((total, flow) => total + flow.amount, 0),
                        acquisitionFlows: moved.acquisitionFlows,
                        dividendFlows: moved.dividendFlows,
                        unknownBasis: moved.unknownBasis
                    } : null;
                    if (!incoming) {
                        warnings.push(`Trasferimento in uscita senza entrata abbinata per ${transaction.ticker} il ${date}.`);
                        state.unknownBasis = true;
                    }
                    transferPayloads.set(String(transaction.id), payload);
                    return;
                }

                const transferOut = incomingToOutgoing.get(String(transaction.id));
                const payload = transferOut
                    ? transferPayloads.get(String(transferOut.id))
                    : null;
                if (!payload || !payload.state) {
                    state.quantity += quantity;
                    state.unknownBasis = true;
                    state.warnings.push(`Costo del trasferimento in entrata non ricostruibile il ${date}.`);
                    warnings.push(`Costo del trasferimento in entrata non ricostruibile per ${transaction.ticker} il ${date}.`);
                    return;
                }
                if (payload.state.unknownBasis) {
                    state.unknownBasis = true;
                    state.warnings.push(`Costo del trasferimento in entrata non ricostruibile il ${date}.`);
                }
                state.quantity += quantity;
                state.basis += payload.state.basis;
                state.acquisitionCost += payload.state.acquisitionCost;
                state.chartCost += payload.state.chartCost;
                state.dividends += payload.state.dividends;
                payload.state.acquisitionFlows.forEach(activeFlow => {
                    const flow = appendCashFlow(state, 'BUY', activeFlow.date, activeFlow.amount);
                    flow.id = `flow-${nextFlowId++}`;
                    state.activeAcquisitions.push({
                        flowId: flow.id,
                        date: activeFlow.date,
                        amount: activeFlow.amount
                    });
                });
                payload.state.dividendFlows.forEach(activeFlow => {
                    const flow = appendCashFlow(state, 'DIVIDEND', activeFlow.date, activeFlow.amount);
                    flow.id = `flow-${nextFlowId++}`;
                    state.activeDividends.push({
                        flowId: flow.id,
                        date: activeFlow.date,
                        amount: activeFlow.amount
                    });
                });
                payload.completed = true;
            });
                const pendingTransfers = [...transferPayloads.values()]
                    .filter(payload => payload.matched && !payload.completed && payload.state)
                    .map(payload => ({
                        ticker: payload.ticker,
                        quantity: payload.state.quantity,
                        acquisitionCost: payload.state.acquisitionCost,
                        chartCost: payload.state.chartCost,
                        unknownBasis: payload.state.unknownBasis
                    }));
                history.push({
                    date,
                    states: snapshotStates(states),
                    pendingTransfers
                });
            transactionIndex = dateEnd;
        }

        return { states: [...states.values()], warnings, history };
    }

    function buildDailyPortfolioSeries({
        history,
        dates,
        priceMaps,
        instrumentTypes,
        tickers,
        brokerId
    }) {
        const latestPrices = new Map();
        const selectedTickers = new Set(tickers);
        const marketValues = [];
        const acquisitionCosts = [];
        let historyIndex = 0;
        let currentStates = [];
        let currentPendingTransfers = [];
        const firstDate = dates[0];
        while (historyIndex < history.length && history[historyIndex].date < firstDate) {
            currentStates = history[historyIndex].states;
            currentPendingTransfers = history[historyIndex].pendingTransfers || [];
            historyIndex += 1;
        }

        dates.forEach(date => {
            while (historyIndex < history.length && history[historyIndex].date <= date) {
                currentStates = history[historyIndex].states;
                currentPendingTransfers = history[historyIndex].pendingTransfers || [];
                historyIndex += 1;
            }
            const holdingsByTicker = new Map();
            const statesToAggregate = brokerId
                ? currentStates
                : [
                    ...currentStates,
                    ...currentPendingTransfers.map(transfer => ({
                        ...transfer,
                        brokerId: ''
                    }))
                ];
            statesToAggregate.forEach(state => {
                if (
                    (brokerId && state.brokerId !== String(brokerId))
                    || !selectedTickers.has(state.ticker)
                ) return;
                const holding = holdingsByTicker.get(state.ticker) || {
                    quantity: 0,
                    chartCost: 0,
                    unknownBasis: false
                };
                holding.quantity += state.quantity;
                holding.chartCost += state.chartCost;
                holding.unknownBasis ||= state.unknownBasis;
                holdingsByTicker.set(state.ticker, holding);
            });

            let marketValue = 0;
            let completeMarketValue = true;
            tickers.forEach(ticker => {
                const price = priceMaps.get(ticker)?.get(date);
                if (Number.isFinite(price)) latestPrices.set(ticker, price);
                const quantity = holdingsByTicker.get(ticker)?.quantity || 0;
                if (quantity <= 0) return;
                const latestPrice = latestPrices.get(ticker);
                if (!Number.isFinite(latestPrice)) {
                    completeMarketValue = false;
                    return;
                }
                const multiplier = String(instrumentTypes.get(ticker)).trim().toLowerCase() === 'bond'
                    ? 0.01
                    : 1;
                marketValue += quantity * latestPrice * multiplier;
            });
            marketValues.push(completeMarketValue ? marketValue : null);

            let chartCost = 0;
            let knownBasis = true;
            tickers.forEach(ticker => {
                const holding = holdingsByTicker.get(ticker);
                if (!holding) return;
                if (holding.unknownBasis) knownBasis = false;
                chartCost += holding.chartCost;
            });
            acquisitionCosts.push(knownBasis ? chartCost : null);
        });

        return { marketValues, acquisitionCosts };
    }

    function aggregateStates(states) {
        const result = {
            quantity: 0,
            basis: 0,
            acquisitionCost: 0,
            saleProceeds: 0,
            dividends: 0,
            cashFlows: [],
            dividendEvents: [],
            purchaseEvents: [],
            unknownBasis: false,
            warnings: []
        };
        states.forEach(state => {
            result.quantity += state.quantity;
            result.basis += state.basis;
            result.acquisitionCost += state.acquisitionCost;
            result.saleProceeds += state.saleProceeds;
            result.dividends += state.dividends;
            result.cashFlows.push(...state.cashFlows);
            result.dividendEvents.push(...state.cashFlows
                .filter(flow => flow.type === 'DIVIDEND')
                .map(flow => ({ ...flow, ticker: state.ticker })));
            result.purchaseEvents.push(...state.cashFlows
                .filter(flow => flow.type === 'BUY')
                .map(flow => ({ ...flow, ticker: state.ticker })));
            result.unknownBasis ||= state.unknownBasis;
            result.warnings.push(...state.warnings);
        });
        return result;
    }

    function calculateXirr(cashFlows, terminalValue, terminalDate) {
        const flows = cashFlows
            .filter(flow => Number.isFinite(Number(flow.amount)))
            .map(flow => ({
                amount: Number(flow.amount),
                date: new Date(`${flow.date}T00:00:00Z`).getTime()
            }));
        const terminal = Number(terminalValue);
        const terminalTimestamp = new Date(`${terminalDate}T00:00:00Z`).getTime();
        if (Number.isFinite(terminal) && terminal > 0 && Number.isFinite(terminalTimestamp)) {
            flows.push({ amount: terminal, date: terminalTimestamp });
        }
        if (flows.length < 2 || !flows.some(flow => flow.amount < 0)
            || !flows.some(flow => flow.amount > 0)
            || flows.some(flow => !Number.isFinite(flow.date))) {
            return null;
        }

        flows.sort((left, right) => left.date - right.date);
        const baseDate = flows[0].date;
        const valueAt = logOnePlusRate => {
            const onePlusRate = Math.exp(logOnePlusRate);
            return flows.reduce((total, flow) => {
                const years = (flow.date - baseDate) / DAY_MS / 365;
                return total + flow.amount / Math.pow(onePlusRate, years);
            }, 0);
        };
        const lowerBound = Math.log(1e-8);
        const upperBound = Math.log(1e6);
        const steps = 256;
        const roots = [];
        let previousX = lowerBound;
        let previousValue = valueAt(previousX);
        for (let index = 1; index <= steps; index++) {
            const currentX = lowerBound + (upperBound - lowerBound) * index / steps;
            const currentValue = valueAt(currentX);
            if (Number.isFinite(previousValue) && Number.isFinite(currentValue)
                && (previousValue === 0 || currentValue === 0 || previousValue * currentValue < 0)) {
                let low = previousX;
                let high = currentX;
                let lowValue = previousValue;
                for (let iteration = 0; iteration < 80; iteration++) {
                    const middle = (low + high) / 2;
                    const middleValue = valueAt(middle);
                    if (!Number.isFinite(middleValue)) break;
                    if (Math.abs(middleValue) < 1e-8) {
                        low = middle;
                        high = middle;
                        break;
                    }
                    if (lowValue * middleValue <= 0) {
                        high = middle;
                    } else {
                        low = middle;
                        lowValue = middleValue;
                    }
                }
                const root = Math.exp((low + high) / 2) - 1;
                if (Number.isFinite(root) && !roots.some(value => Math.abs(value - root) < 1e-7)) {
                    roots.push(root);
                }
            }
            previousX = currentX;
            previousValue = currentValue;
        }
        return roots.length === 1 ? roots[0] : null;
    }

    const api = {
        aggregateStates,
        buildDailyPortfolioSeries,
        buildLedger,
        calculateXirr,
        pairTransfers
    };
    root.PortfolioAccounting = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis === 'undefined' ? this : globalThis);
