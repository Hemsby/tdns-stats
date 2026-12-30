// Tests for frontend/js/counters.js
import test from 'node:test';
import assert from 'node:assert/strict';

import { countAt } from '../js/counters.js';

test.describe('frontend/js/counters.js', () => {
    test.it('starts at the old number and ends at the new one, up or down', () => {
        assert.equal(countAt(100, 200, 0), 100);
        assert.equal(countAt(100, 200, 1), 200);
        assert.equal(countAt(100, 200, 7), 200);
        assert.equal(countAt(200, 100, 1), 100);
        const half = countAt(100, 200, 0.5);
        assert.ok(half > 100 && half < 200);
    });
});
