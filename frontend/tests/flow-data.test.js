// Tests for frontend/js/flow-data.js
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    outcomeOf,
    toFlow,
    splitBatch,
    summarize,
    pickClients,
    describe,
    timeline,
    stoppedNote,
    packFlow,
    unpackFlow,
} from '../js/flow-data.js';

/** A row in the query log, the way the backend sends it on. */
function row(overrides = {}) {
    return {
        rowNumber: 1,
        timestamp: '2026-01-01T00:00:00Z',
        clientIpAddress: '192.0.2.10',
        responseType: 'Cached',
        rcode: 'NoError',
        qname: 'www.example.com',
        ...overrides,
    };
}

function query(overrides = {}) {
    return { t: 0, server: 'ns1', client: 'a', qname: 'www.example.com', outcome: 'Cached', rtt: null, ...overrides };
}

const counts = totals => new Map(Object.entries(totals).map(([id, total]) => [id, { total, blocked: 0 }]));

test.describe('frontend/js/flow-data.js', () => {
    test.describe('results', () => {
        test.it('puts every kind of answer where the feed badge says it belongs', () => {
            assert.equal(outcomeOf(row()), 'Cached');
            assert.equal(outcomeOf(row({ responseType: 'Recursive' })), 'Recursive');
            assert.equal(outcomeOf(row({ responseType: 'Authoritative' })), 'Authoritative');
            assert.equal(outcomeOf(row({ responseType: 'Cached', rcode: 'NxDomain' })), 'NX Domain');
            assert.equal(outcomeOf(row({ responseType: 'Recursive', rcode: 'ServerFailure' })), 'Failed');
            assert.equal(outcomeOf(row({ responseType: 'Authoritative', rcode: 'Refused' })), 'Failed');
            assert.equal(outcomeOf(row({ responseType: 'Dropped' })), 'Failed');
        });

        test.it('counts a blocked query as blocked whatever its error code', () => {
            assert.equal(outcomeOf(row({ responseType: 'Blocked', rcode: 'NxDomain' })), 'Blocked');
            assert.equal(outcomeOf(row({ responseType: 'UpstreamBlocked' })), 'Blocked');
        });

        test.it('has no place for an answer it does not know', () => {
            assert.equal(outcomeOf({}), null);
        });
    });

    test.describe('batches', () => {
        test.it('reads a feed message oldest first and drops rows without a usable time', () => {
            const flow = toFlow('ns1', [
                row({ timestamp: '2026-01-01T00:00:02Z', qname: 'late.example' }),
                row({ timestamp: '2026-01-01T00:00:01Z', qname: 'early.example' }),
                row({ timestamp: 'never' }),
            ]);

            assert.deepEqual(
                flow.map(e => e.qname),
                ['early.example', 'late.example'],
            );
        });

        test.it('plays the last interval and only counts what is older', () => {
            const { past, live } = splitBatch([query({ t: 1000 }), query({ t: 7000 }), query({ t: 7001 }), query({ t: 10000 })], 3000);

            assert.deepEqual(
                past.map(e => e.t),
                [1000, 7000],
            );
            assert.deepEqual(
                live.map(e => e.t),
                [7001, 10000],
            );
            assert.deepEqual(splitBatch([], 3000), { past: [], live: [] });
        });
    });

    test.describe('counts', () => {
        const history = [
            query({ outcome: 'Blocked' }),
            query({ client: 'b' }),
            query({ client: 'b', server: 'ns2', outcome: 'Recursive', rtt: 40 }),
        ];

        test.it('counts per client, server and result', () => {
            const sum = summarize(history, null);

            assert.equal(sum.total, 3);
            assert.deepEqual(sum.clients.get('a'), { total: 1, blocked: 1 });
            assert.deepEqual(sum.clients.get('b'), { total: 2, blocked: 0 });
            assert.equal(sum.servers.get('ns1').total, 2);
            assert.equal(sum.outcomes.get('Recursive').total, 1);
        });

        test.it('counts one server when its tab is open, but keeps the totals of the others', () => {
            const sum = summarize(history, 'ns2');

            assert.equal(sum.total, 1);
            assert.equal(sum.clients.has('a'), false);
            assert.equal(sum.servers.get('ns1').total, 2);
        });

        test.it('describes a set of queries', () => {
            const d = describe([...history, query({ outcome: 'Recursive', rtt: 60, qname: 'other.example' })]);

            assert.equal(d.total, 4);
            assert.equal(d.blocked, 1);
            assert.equal(d.cached, 1);
            assert.equal(d.meanRtt, 50);
            assert.deepEqual(d.busiest, [
                ['www.example.com', 3],
                ['other.example', 1],
            ]);
            assert.equal(describe([]).meanRtt, null);
        });
    });

    test.describe('client rows', () => {
        test.it('gives the rows to the busiest clients', () => {
            assert.deepEqual(pickClients([], counts({ a: 1, b: 3, c: 2 }), 2), ['b', 'c']);
        });

        test.it('moves a client up when it passes the others', () => {
            assert.deepEqual(pickClients(['a', 'b', 'c'], counts({ a: 1, b: 9, c: 5, d: 7 }), 3), ['b', 'd', 'c']);
        });

        test.it('keeps clients with the same count in the order they are in', () => {
            assert.deepEqual(pickClients(['b', 'a'], counts({ a: 2, b: 2, c: 2 }), 3), ['b', 'a', 'c']);
        });

        test.it('moves nobody on hold, and only fills the rows that are free', () => {
            assert.deepEqual(pickClients(['a', 'b'], counts({ a: 1, b: 9, c: 5, d: 7 }), 3, true), ['a', 'b', 'd']);
            assert.deepEqual(pickClients(['x'], counts({ a: 1 }), 1, true), ['x']);
        });

        test.it('drops a client that has gone quiet', () => {
            assert.deepEqual(pickClients(['a', 'b'], counts({ b: 2 }), 3), ['b']);
        });
    });

    test.it('spreads the queries over the slots of time', () => {
        const flow = [query({ t: 1000 }), query({ t: 950, outcome: 'Blocked' }), query({ t: 1100 }), query({ t: 750 }), query({ t: 100 })];
        assert.deepEqual(timeline(flow, 1000, 100, 3), [
            { total: 1, blocked: 0 },
            { total: 0, blocked: 0 },
            { total: 3, blocked: 1 },
        ]);
    });

    test.it('says why nothing is moving only when nothing can', () => {
        const up = { id: 'ns1', label: 'ns1', offline: false };
        const down = { id: 'ns2', label: 'ns2', offline: true };
        assert.equal(stoppedNote([up, down], null, true), '');
        assert.equal(stoppedNote([], null, true), '');
        assert.equal(stoppedNote([up, down], 'ns1', true), '');
        assert.equal(stoppedNote([up, down], 'ns2', true), 'ns2 is not answering.');
        assert.equal(stoppedNote([down, { ...up, offline: true }], null, true), 'None of the DNS servers are answering.');
        assert.match(stoppedNote([up], null, false), /connection to the dashboard was lost/);
    });

    test.it('brings the queries back the way they were stored, or none', () => {
        const flow = [query({ t: 5, rtt: 12.5 }), query({ outcome: 'Blocked' })];
        assert.deepEqual(unpackFlow(packFlow(flow)), flow);
        assert.deepEqual(unpackFlow(null), []);
    });
});
