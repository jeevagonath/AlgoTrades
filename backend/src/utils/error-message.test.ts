import assert from 'node:assert/strict';
import test from 'node:test';
import { getErrorMessage } from './error-message';

test('reads Shoonya emsg values from rejected response objects', () => {
    assert.equal(getErrorMessage({ stat: 'Not_Ok', emsg: 'Session Expired' }), 'Session Expired');
});

test('prefers a readable API response message over a generic transport message', () => {
    assert.equal(getErrorMessage({
        message: 'Request failed',
        response: { status: 400, data: { message: 'Invalid token' } }
    }), 'Invalid token');
});

test('formats message-less API error objects without returning object coercion text', () => {
    assert.equal(getErrorMessage({ stat: 'Not_Ok', code: 'TOKEN' }), 'API error (stat=Not_Ok, code=TOKEN)');
    assert.equal(getErrorMessage({ unexpected: true }), 'An error object was returned without a readable message');
});

test('preserves ordinary Error and string messages', () => {
    assert.equal(getErrorMessage(new Error('quote failed')), 'quote failed');
    assert.equal(getErrorMessage('network unavailable'), 'network unavailable');
});
