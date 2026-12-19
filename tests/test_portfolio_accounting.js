const assert = require('node:assert/strict');
const test = require('node:test');

const {
    aggregateStates,
    buildDailyPortfolioSeries,
    buildLedger,
    calculateXirr
} = require('../portfolio-accounting.js');

function transaction(id, brokerId, transactionType, transactionDate, values = {}) {
    return {
        id,
        broker_id: brokerId,
        ticker: 'TEST',
        transaction_type: transactionType,
        transaction_date: transactionDate,
        ...values
    };
}

test('transfers move weighted acquisition cost and attributable cash flows', () => {
    const transactions = [
        transaction(1, 10, 'BUY', '2024-01-01', {
            quantity: 10,
            net_cash_amount: -105
        }),
        transaction(2, 10, 'DIVIDEND', '2024-02-01', {
            net_cash_amount: 10
        }),
        transaction(3, 10, 'TRANSFER_OUT', '2024-03-01', {
            quantity: 4,
            net_cash_amount: null
        }),
        transaction(4, 20, 'TRANSFER_IN', '2024-03-02', {
            quantity: 4,
            net_cash_amount: null
        }),
        transaction(5, 20, 'SELL', '2024-04-01', {
            quantity: 1,
            net_cash_amount: 15
        })
    ];

    const { states, warnings } = buildLedger(transactions);
    const source = states.find(state => state.brokerId === '10');
    const destination = states.find(state => state.brokerId === '20');
    const portfolio = aggregateStates(states);

    assert.deepEqual(warnings, []);
    assert.equal(source.quantity, 6);
    assert.equal(source.acquisitionCost, 63);
    assert.equal(source.chartCost, 63);
    assert.equal(source.dividends, 6);
    assert.equal(destination.quantity, 3);
    assert.equal(destination.acquisitionCost, 42);
    assert.equal(destination.chartCost, 27);
    assert.equal(destination.dividends, 4);
    assert.equal(destination.saleProceeds, 15);
    assert.equal(portfolio.quantity, 9);
    assert.equal(portfolio.acquisitionCost, 105);
    assert.equal(source.chartCost + destination.chartCost, 90);
    assert.equal(portfolio.dividends, 10);
    assert.equal(portfolio.saleProceeds, 15);
});

test('unmatched incoming transfers retain quantity but mark cost and performance unknown', () => {
    const { states, warnings } = buildLedger([
        transaction(1, 20, 'TRANSFER_IN', '2024-03-02', {
            quantity: 4,
            net_cash_amount: null
        })
    ]);

    assert.equal(states[0].quantity, 4);
    assert.equal(states[0].unknownBasis, true);
    assert.equal(warnings.length, 1);
});

test('partial transfer uses weighted acquisition cost across purchases', () => {
    const { states } = buildLedger([
        transaction(1, 10, 'BUY', '2024-01-01', {
            quantity: 2,
            net_cash_amount: -20
        }),
        transaction(2, 10, 'BUY', '2024-02-01', {
            quantity: 2,
            net_cash_amount: -60
        }),
        transaction(3, 10, 'TRANSFER_OUT', '2024-03-01', {
            quantity: 2,
            net_cash_amount: null
        }),
        transaction(4, 20, 'TRANSFER_IN', '2024-03-02', {
            quantity: 2,
            net_cash_amount: null
        })
    ]);

    const source = states.find(state => state.brokerId === '10');
    const destination = states.find(state => state.brokerId === '20');
    assert.equal(source.acquisitionCost, 40);
    assert.equal(destination.acquisitionCost, 40);
    assert.equal(source.quantity, 2);
    assert.equal(destination.quantity, 2);
});

test('daily history snapshots reflect purchases, sales, and matched transfers', () => {
    const { history } = buildLedger([
        transaction(1, 10, 'BUY', '2024-01-01', {
            quantity: 10,
            net_cash_amount: -100
        }),
        transaction(2, 10, 'BUY', '2024-01-03', {
            quantity: 5,
            net_cash_amount: -75
        }),
        transaction(3, 10, 'SELL', '2024-01-05', {
            quantity: 5,
            net_cash_amount: 80
        }),
        transaction(4, 10, 'TRANSFER_OUT', '2024-01-06', {
            quantity: 5,
            net_cash_amount: null
        }),
        transaction(5, 20, 'TRANSFER_IN', '2024-01-07', {
            quantity: 5,
            net_cash_amount: null
        })
    ]);

    const stateAt = (date, brokerId) =>
        history.find(snapshot => snapshot.date === date).states.find(state =>
            state.brokerId === String(brokerId) && state.ticker === 'TEST'
        );
    assert.equal(stateAt('2024-01-01', 10).quantity, 10);
    assert.equal(stateAt('2024-01-01', 10).acquisitionCost, 100);
    assert.equal(stateAt('2024-01-03', 10).quantity, 15);
    assert.equal(stateAt('2024-01-03', 10).acquisitionCost, 175);
    assert.equal(stateAt('2024-01-05', 10).quantity, 10);
    assert.equal(stateAt('2024-01-05', 10).acquisitionCost, 175);
    assert.equal(stateAt('2024-01-05', 10).chartCost, 95);
    assert.ok(Math.abs(stateAt('2024-01-06', 10).acquisitionCost - 116.6666666667) < 1e-8);
    assert.ok(Math.abs(stateAt('2024-01-07', 20).acquisitionCost - 58.3333333333) < 1e-8);
    assert.ok(Math.abs(stateAt('2024-01-06', 10).chartCost - 47.5) < 1e-8);
    assert.ok(Math.abs(stateAt('2024-01-07', 20).chartCost - 47.5) < 1e-8);
    assert.ok(Math.abs(
        stateAt('2024-01-07', 10).chartCost
        + stateAt('2024-01-07', 20).chartCost
        - 95
    ) < 1e-8);
});

test('daily series uses holdings and acquisition cost for each date', () => {
    const { history } = buildLedger([
        transaction(1, 10, 'BUY', '2024-01-01', {
            quantity: 10,
            net_cash_amount: -100
        }),
        transaction(2, 10, 'BUY', '2024-01-03', {
            quantity: 5,
            net_cash_amount: -75
        }),
        transaction(3, 10, 'SELL', '2024-01-05', {
            quantity: 5,
            net_cash_amount: 80
        })
    ]);
    const series = buildDailyPortfolioSeries({
        history,
        dates: [
            '2024-01-01',
            '2024-01-02',
            '2024-01-03',
            '2024-01-04',
            '2024-01-05'
        ],
        priceMaps: new Map([['TEST', new Map([
            ['2024-01-01', 10],
            ['2024-01-02', 11],
            ['2024-01-03', 12],
            ['2024-01-04', 13],
            ['2024-01-05', 14]
        ])]]),
        instrumentTypes: new Map([['TEST', 'ETF']]),
        tickers: ['TEST'],
        brokerId: ''
    });

    assert.deepEqual(series.marketValues, [100, 110, 180, 195, 140]);
    assert.deepEqual(series.acquisitionCosts, [100, 100, 175, 175, 95]);
});

test('daily series moves holdings and acquisition cost across filtered brokers', () => {
    const { history } = buildLedger([
        transaction(1, 10, 'BUY', '2024-01-01', {
            quantity: 10,
            net_cash_amount: -100
        }),
        transaction(2, 10, 'TRANSFER_OUT', '2024-01-02', {
            quantity: 4,
            net_cash_amount: null
        }),
        transaction(3, 20, 'TRANSFER_IN', '2024-01-03', {
            quantity: 4,
            net_cash_amount: null
        })
    ]);
    const options = {
        history,
        dates: ['2024-01-01', '2024-01-02', '2024-01-03'],
        priceMaps: new Map([['TEST', new Map([
            ['2024-01-01', 10],
            ['2024-01-02', 10],
            ['2024-01-03', 10]
        ])]]),
        instrumentTypes: new Map([['TEST', 'ETF']]),
        tickers: ['TEST']
    };

    const allBrokers = buildDailyPortfolioSeries({ ...options, brokerId: '' });
    const sourceBroker = buildDailyPortfolioSeries({ ...options, brokerId: '10' });
    const destinationBroker = buildDailyPortfolioSeries({ ...options, brokerId: '20' });
    assert.deepEqual(allBrokers.marketValues, [100, 100, 100]);
    assert.deepEqual(allBrokers.acquisitionCosts, [100, 100, 100]);
    assert.deepEqual(sourceBroker.marketValues, [100, 60, 60]);
    assert.deepEqual(sourceBroker.acquisitionCosts, [100, 60, 60]);
    assert.deepEqual(destinationBroker.marketValues, [0, 0, 40]);
    assert.deepEqual(destinationBroker.acquisitionCosts, [0, 0, 40]);
});

test('XIRR resolves dated cash flows and declines incomplete flows', () => {
    const rate = calculateXirr([
        { date: '2021-01-01', amount: -100 }
    ], 200, '2022-01-01');

    assert.ok(Math.abs(rate - 1) < 1e-6);
    assert.equal(calculateXirr([{ date: '2021-01-01', amount: -100 }], 0, '2022-01-01'), null);
});
