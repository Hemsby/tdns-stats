// Tests for frontend/js/palette.js
import test from 'node:test';
import assert from 'node:assert/strict';

import { rankItems, looksLikeDomain } from '../js/palette.js';

const items = [
    { label: 'Dashboard', always: true },
    { label: 'mydash.example.com' },
    { label: 'www.dash.example.com' },
    { label: 'laptop.lan', sub: '192.0.2.10' },
];
const found = query => rankItems(items, query).map(i => i.label);

test.describe('frontend/js/palette.js', () => {
    test.it('offers the pages and servers before anything is typed', () => {
        assert.deepEqual(found(' '), ['Dashboard']);
    });

    test.it('puts the start of a name first, then the start of a word', () => {
        assert.deepEqual(found('DASH'), ['Dashboard', 'www.dash.example.com', 'mydash.example.com']);
    });

    test.it('finds a client by its address and keeps to the limit', () => {
        assert.deepEqual(found('192.0'), ['laptop.lan']);
        assert.deepEqual(found('nothing'), []);
        assert.equal(rankItems(items, 'a', 2).length, 2);
    });

    test.it('tells a domain name from an address or a word', () => {
        assert.ok(looksLikeDomain(' www.example.com '));
        assert.ok(looksLikeDomain('_dmarc.example.com'));
        for (const text of ['example', '192.0.2.10', 'a b.com', 'example.', '']) assert.ok(!looksLikeDomain(text), text);
    });
});
