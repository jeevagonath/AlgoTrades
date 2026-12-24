import assert from 'node:assert/strict';
import test from 'node:test';
import {
    getCrudeOptionExitReason,
    selectCrudeOptionContract,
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
        'CRUDEOIL19JAN27'
    );
    assert.equal(selected.token, 'jan-pe');
});

test('detects stop and target using the underlying future direction', () => {
    assert.equal(getCrudeOptionExitReason('BUY', 99, 100, 120), 'STOP_LOSS');
    assert.equal(getCrudeOptionExitReason('BUY', 120, 100, 120), 'TARGET');
    assert.equal(getCrudeOptionExitReason('SELL', 121, 120, 100), 'STOP_LOSS');
    assert.equal(getCrudeOptionExitReason('SELL', 100, 120, 100), 'TARGET');
});
