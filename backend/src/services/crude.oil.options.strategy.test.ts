import assert from 'node:assert/strict';
import test from 'node:test';
import {
    getCrudeOptionExitReason,
    selectCrudeOptionContract,
    selectCrudeOptionSeedContract,
    type CrudeOptionContract
} from './crude.oil.options.strategy';

const contracts: CrudeOptionContract[] = [
    { exch: 'MCX', token: 'ce-1', tsym: 'CRUDEOIL26DEC6000CE', exd: '28-DEC-2026', optt: 'CE', strprc: '6000' },
    { exch: 'MCX', token: 'ce-2', tsym: 'CRUDEOIL26DEC6100CE', exd: '28-DEC-2026', optt: 'CE', strprc: '6100' },
    { exch: 'MCX', token: 'pe-1', tsym: 'CRUDEOIL26DEC6000PE', exd: '28-DEC-2026', optt: 'PE', strprc: '6000' },
    { exch: 'MCX', token: 'wrong-month', tsym: 'CRUDEOIL27JAN6100CE', exd: '15-JAN-2027', optt: 'CE', strprc: '6100' },
    { exch: 'MCX', token: 'mini', tsym: 'CRUDEOILM26DEC6100CE', exd: '28-DEC-2026', optt: 'CE', strprc: '6100' }
];

test('selects the nearest ATM option in the active futures month and excludes the mini root', () => {
    const selected = selectCrudeOptionContract(contracts, 'CRUDEOIL', '2026-12-29', '2026-12-24', 'CE', 6090);
    assert.equal(selected.token, 'ce-2');
});

test('selects the requested option type', () => {
    const selected = selectCrudeOptionContract(contracts, 'CRUDEOIL', '2026-12-29', '2026-12-24', 'PE', 6090);
    assert.equal(selected.token, 'pe-1');
});

test('supports CRUDEOILM independently from the CRUDEOIL root', () => {
    const selected = selectCrudeOptionContract(contracts, 'CRUDEOILM', '2026-12-29', '2026-12-24', 'CE', 6090);
    assert.equal(selected.token, 'mini');
});

test('selects the first seed option matching the future month, root and option type', () => {
    const searchResults: CrudeOptionContract[] = [
        { exch: 'MCX', token: 'future', tsym: 'CRUDEOIL19JAN27', optt: 'XX' },
        { exch: 'MCX', token: 'mini-pe', tsym: 'CRUDEOILM15JAN27P3250', optt: 'PE', exd: '15-JAN-2027' },
        { exch: 'MCX', token: 'jan-ce', tsym: 'CRUDEOIL15JAN27C3250', optt: 'CE', exd: '15-JAN-2027' },
        { exch: 'MCX', token: 'jan-pe', tsym: 'CRUDEOIL15JAN27P3250', optt: 'PE', exd: '15-JAN-2027' },
        { exch: 'MCX', token: 'feb-pe', tsym: 'CRUDEOIL19FEB27P3250', optt: 'PE', exd: '19-FEB-2027' }
    ];

    const selected = selectCrudeOptionSeedContract(
        searchResults,
        'CRUDEOIL',
        '2027-01-19',
        '2026-12-24',
        'PE'
    );
    assert.equal(selected.token, 'jan-pe');
});

test('uses the requested futures symbol to identify chain contracts without expiry metadata', () => {
    const chain = [{
        exch: 'MCX',
        token: 'jan-pe',
        tsym: 'CRUDEOIL19JAN27P7500',
        optt: 'PE',
        strprc: '7500'
    }];
    const selected = selectCrudeOptionContract(
        chain,
        'CRUDEOIL',
        '2027-01-19',
        '2026-12-24',
        'PE',
        7511,
        'CRUDEOIL 19JAN2027 FUT'
    );
    assert.equal(selected.token, 'jan-pe');
});

test('derives active-month expiry from MCX option symbols when the chain omits expiry metadata', () => {
    const chain: CrudeOptionContract[] = [
        { exch: 'MCX', token: 'jan-pe', tsym: 'CRUDEOIL19JAN27P7500', optt: 'P', strprc: '7500' },
        { exch: 'MCX', token: 'feb-pe', tsym: 'CRUDEOIL19FEB27P7500', optt: 'P', strprc: '7500' }
    ];
    const selected = selectCrudeOptionContract(
        chain,
        'CRUDEOIL',
        '2027-01-19',
        '2026-12-28',
        'PE',
        7500,
        'CRUDEOIL 19JAN2027 FUT'
    );
    assert.equal(selected.token, 'jan-pe');
});

test('accepts Shoonya MCX option-chain PE fields with an option expiry before the futures expiry', () => {
    const chain: CrudeOptionContract[] = [{
        exch: 'MCX',
        token: '588841',
        tsym: 'CRUDEOIL15JAN27P7450',
        optt: 'PE',
        strprc: '7450.00',
        instname: 'OPTFUT'
    }];
    const selected = selectCrudeOptionContract(
        chain,
        'CRUDEOIL',
        '2027-01-19',
        '2026-12-28',
        'PE',
        7450,
        'CRUDEOIL19JAN2027FUT'
    );
    assert.equal(selected.token, '588841');
});

test('detects stop and target using the underlying future direction', () => {
    assert.equal(getCrudeOptionExitReason('BUY', 99, 100, 120), 'STOP_LOSS');
    assert.equal(getCrudeOptionExitReason('BUY', 120, 100, 120), 'TARGET');
    assert.equal(getCrudeOptionExitReason('SELL', 121, 120, 100), 'STOP_LOSS');
    assert.equal(getCrudeOptionExitReason('SELL', 100, 120, 100), 'TARGET');
});
