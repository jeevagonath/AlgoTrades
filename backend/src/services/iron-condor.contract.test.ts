import assert from 'node:assert/strict';
import {
    contractMatchesExpiry,
    getContractExpiry,
    getContractOptionType,
    getContractStrike,
    parseNiftyOptionSymbol
} from './iron-condor.contract';

assert.deepEqual(parseNiftyOptionSymbol('NIFTY05JAN27P25100'), {
    expiry: '2027-01-05',
    type: 'PE',
    strike: 25_100
});
assert.deepEqual(parseNiftyOptionSymbol('NIFTY05JAN2725100CE'), {
    expiry: '2027-01-05',
    type: 'CE',
    strike: 25_100
});
assert.equal(parseNiftyOptionSymbol('NIFTY05XYZ27P25100'), null);

const masterRow = { tsym: 'NIFTY05JAN27P25100', token: '123' };
assert.equal(getContractExpiry(masterRow), '2027-01-05');
assert.equal(getContractOptionType(masterRow), 'PE');
assert.equal(getContractOptionType({ ...masterRow, optt: 'CE' }), null);
assert.equal(getContractStrike(masterRow), 25_100);
assert.equal(getContractStrike({ ...masterRow, strprc: '24500' }), 0);
assert.equal(contractMatchesExpiry(masterRow, '2027-01-05'), true);
assert.equal(getContractExpiry({ ...masterRow, exd: '05-JAN-2027' }), '2027-01-05');

console.log('Iron Condor contract-master tests passed');
