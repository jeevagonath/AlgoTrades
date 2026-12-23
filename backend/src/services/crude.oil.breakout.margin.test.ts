import test from 'node:test';
import assert from 'node:assert/strict';
import { getCrudeMarginValues } from './crude.oil.breakout.margin';

const order = {
    exch: 'MCX',
    tsym: 'CRUDEOIL 19DEC2026 FUT',
    qty: '100',
    prc: '7200.00',
    prd: 'I',
    trantype: 'B',
    prctyp: 'LMT'
};

test('reads the standard Shoonya margin fields and account limits', () => {
    assert.deepEqual(getCrudeMarginValues(order, { basket_margin: '42000' }, {
        cash: '50000',
        payin: '1000',
        collat: '5000'
    }), { required: 42000, available: 56000 });
});

test('falls back to the required-margin field used by the legacy strategy', () => {
    assert.deepEqual(getCrudeMarginValues(order, { marginusedtrade: '42000' }, {
        cash: '50000',
        payin: '0',
        collateral: '0'
    }), { required: 42000, available: 50000 });
});

test('skips invalid primary margin fields when a valid fallback is present', () => {
    assert.deepEqual(getCrudeMarginValues(order, {
        basket_margin: 'not available',
        margin_used: '0',
        marginusedtrade: '42000'
    }, { cash: '50000' }), { required: 42000, available: 50000 });
});

test('includes the MCX request and relevant response fields on invalid margin data', () => {
    assert.throws(
        () => getCrudeMarginValues(order, { stat: 'Ok' }, { cash: 'unknown' }),
        /exch=MCX.*marginusedtrade=missing.*cash=unknown/
    );
});
