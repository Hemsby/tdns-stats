// Tests for frontend/js/flowmap.js
import test from 'node:test';
import assert from 'node:assert/strict';

import { FlowMap } from '../js/flowmap.js';

test.describe('frontend/js/flowmap.js', () => {
    test.it('does not count a query twice when the server sends it again after a reconnect', () => {
        const row = (rowNumber, secondsAgo) => ({
            rowNumber,
            timestamp: new Date(Date.now() - secondsAgo * 1000).toISOString(),
            clientIpAddress: '10.0.0.1',
            responseType: 'Cached',
            qname: 'www.google.com',
        });
        const [older, newer, newest] = [row(1, 30), row(2, 20), row(3, 10)];

        FlowMap.add('ns1', [newer, older], false);
        assert.equal(FlowMap.queries().length, 2);

        FlowMap.setConnected(false);
        FlowMap.setConnected(true);
        FlowMap.add('ns1', [newest, newer, older], false);
        assert.equal(FlowMap.queries().length, 3);
    });
});
