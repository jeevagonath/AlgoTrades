import test from 'node:test';
import assert from 'node:assert/strict';
import { getCurrentWeekExpiry, getNextWeeklyExpiry } from './strategy.expiry';

test('uses the next weekly expiry by default', () => {
    assert.equal(getNextWeeklyExpiry(['01-JAN-2026', '08-JAN-2026']), '08-JAN-2026');
    assert.equal(getNextWeeklyExpiry(['01-JAN-2026']), '01-JAN-2026');
});

test('sorts expiries before selecting current and next weekly', () => {
    assert.equal(getCurrentWeekExpiry(['08-JAN-2026', '01-JAN-2026']), '01-JAN-2026');
    assert.equal(getNextWeeklyExpiry(['08-JAN-2026', '01-JAN-2026']), '08-JAN-2026');
});

test('keeps the current-week expiry for current-week decisions', () => {
    assert.equal(getCurrentWeekExpiry(['01-JAN-2026', '08-JAN-2026']), '01-JAN-2026');
    assert.equal(getCurrentWeekExpiry(['01-JAN-2026']), '01-JAN-2026');
});
