// Tests for frontend/js/helpers.js
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    escapeHtml,
    normalizeClient,
    normalizeDomain,
    formatNumber,
    formatPercent,
    relativeTime,
    offlineReason,
    formatMs,
    formatMsBare,
    safeUrl,
    sparkPath,
} from '../js/helpers.js';

test.describe('frontend/js/helpers.js', () => {
    test.describe('markup', () => {
        test.it('escapes the characters that would make markup', () => {
            assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
            // An ampersand is escaped before anything else.
            assert.equal(escapeHtml('a & b'), 'a &amp; b');
            assert.equal(escapeHtml('&lt;'), '&amp;lt;');
        });

        test.it('gives an empty string for nothing', () => {
            assert.equal(escapeHtml(''), '');
            assert.equal(escapeHtml(null), '');
            assert.equal(escapeHtml(undefined), '');
        });
    });

    test.describe('names', () => {
        test.it('puts a name in the form the filters compare', () => {
            assert.equal(normalizeDomain('  WWW.Wikipedia.ORG.  '), 'www.wikipedia.org');
            assert.equal(normalizeClient(' 192.168.1.10 '), '192.168.1.10');
        });

        test.it('gives an empty string for nothing', () => {
            assert.equal(normalizeDomain(null), '');
            assert.equal(normalizeClient(undefined), '');
        });
    });

    test.describe('numbers', () => {
        test.it('shows a count, a share and a duration', () => {
            assert.equal(formatNumber(999), '999');
            assert.equal(formatNumber(1000), '1K');
            assert.equal(formatNumber(17569), '17.6K');
            assert.equal(formatNumber(1500000), '1.5M');
            assert.equal(formatPercent(45), '45%');
            assert.equal(formatPercent(45.56), '45.6%');
            assert.equal(formatMs(12.34), '12.3ms');
            assert.equal(formatMs(1500), '1.5s');
            assert.equal(formatMsBare(12.34), '12.3');
            assert.equal(formatMsBare(1234), '1234');
        });

        test.it('moves on to the next unit when the number rounds up to it', () => {
            assert.equal(formatNumber(999_949), '999.9K');
            assert.equal(formatNumber(999_950), '1M');
            assert.equal(formatMs(999.94), '999.9ms');
            assert.equal(formatMs(999.96), '1s');
        });

        test.it('says how long ago something was, unless it never was', () => {
            const ago = seconds => relativeTime(new Date(Date.now() - seconds * 1000).toISOString());
            assert.equal(ago(90), '1m');
            assert.equal(ago(3 * 3600), '3h 0m');
            // The clock of the server runs ahead.
            assert.equal(ago(-30), '0s');

            // What Technitium sends for a time that was never set.
            assert.equal(relativeTime('0001-01-01T00:00:00'), '');
            assert.equal(relativeTime('1970-01-01T00:00:00Z'), '');
            assert.equal(relativeTime('no date'), '');
        });

        test.it('says in plain words why a server is offline', () => {
            const request = 'request to https://ns1.home.arpa:53443/api failed, reason: ';
            assert.equal(offlineReason(request + 'connect ECONNREFUSED 10.0.0.2:53443'), 'The connection was refused');
            assert.equal(offlineReason(request + 'getaddrinfo ENOTFOUND ns1.home.arpa'), 'The host name was not found');
            assert.equal(offlineReason(request + 'unable to verify the first certificate'), 'The certificate is not trusted');
            assert.equal(offlineReason('The user aborted a request.'), 'No answer in time');
            assert.equal(offlineReason('HTTP 500'), 'It answered with error 500');
            assert.equal(offlineReason('something else'), 'It is not answering');
            assert.equal(offlineReason(undefined), 'It is not answering');
        });

        test.it('shows a dash when there is nothing to show', () => {
            assert.equal(formatPercent(null), '--');
            assert.equal(formatPercent(0), '--');
            assert.equal(formatMs(null), '--');
            assert.equal(formatMsBare(null), '--');
        });
    });

    test.describe('links', () => {
        test.it('keeps an http link', () => {
            assert.equal(
                safeUrl('https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts'),
                'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts',
            );
        });

        test.it('drops anything that is not a link', () => {
            assert.equal(safeUrl('javascript:alert(1)'), '#');
            assert.equal(safeUrl('not a url'), '#');
        });
    });

    test.describe('trend line', () => {
        test.it('fills the box from left to right, with the highest value at the top', () => {
            assert.equal(sparkPath([0, 5, 10], 10, 100, 20), 'M0 20L50 10L100 0');
            // A flat stretch has only its two ends.
            assert.equal(sparkPath([0, 0, 0, 10, 0, 0], 10, 100, 20), 'M0 20L40 20L60 0L80 20L100 20');
        });

        test.it('draws nothing when there is nothing to draw', () => {
            assert.equal(sparkPath([], 10, 100, 20), '');
            assert.equal(sparkPath([0, 0], 0, 100, 20), '');
        });
    });
});
