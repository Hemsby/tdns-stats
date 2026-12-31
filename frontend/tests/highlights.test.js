// Tests for frontend/js/highlights.js
import test from 'node:test';
import assert from 'node:assert/strict';

import { highlights, mainCause, median } from '../js/highlights.js';

const chart = series => ({ datasets: Object.entries(series).map(([label, data]) => ({ label, data })) });
const fill = (n, value) => Array(n).fill(value);

/** Lookup times, one a minute, the last of them `age` minutes ago. */
const lookups = (means, age = 0) =>
    means.map((mean, i) => ({ t: new Date(Date.now() - (means.length - 1 - i + age) * 60000).toISOString(), mean }));

/** A server on an ordinary hour. */
function server(overrides = {}) {
    return {
        label: 'ns1',
        offline: false,
        stats: { totalQueries: 6000, totalBlocked: 600, totalServerFailure: 5 },
        hour: chart({ Total: fill(60, 100) }),
        day: chart({ Blocked: fill(24, 600) }),
        rtt: lookups(fill(30, 20)),
        ...overrides,
    };
}

const show = (servers, more = {}) => highlights({ servers, overall: null, ...more });
const texts = (...args) => show(...args).map(l => l.text);

test.describe('frontend/js/highlights.js', () => {
    test.it('says nothing is unusual on an ordinary hour', () => {
        const [line, ...rest] = show([server()]);
        assert.equal(line.level, 'ok');
        assert.match(line.text, /^Nothing unusual: .+ in the last hour, 10% blocked$/);
        assert.equal(rest.length, 0);
    });

    test.it('says nothing at all before there are numbers', () => {
        assert.deepEqual(show([]), []);
        assert.deepEqual(show([server({ stats: undefined, hour: undefined, day: undefined, rtt: undefined })]), []);
    });

    test.it('reports a server that does not answer, before anything else', () => {
        const lines = show([server({ hour: chart({ Total: [...fill(55, 20), ...fill(5, 100)] }) }), { label: 'ns2', offline: true }]);
        assert.equal(lines[0].text, 'ns2 is not answering');
        assert.equal(lines[1].text, 'ns1 is getting 5x as many queries as earlier this hour');
    });

    test.it('names every server that does not answer in one line', () => {
        const down = label => ({ label, offline: true });
        assert.deepEqual(texts(['ns1', 'ns2', 'ns3', 'ns4', 'ns5'].map(down)), ['ns1, ns2, ns3, ns4 and ns5 are not answering']);
        assert.deepEqual(texts([down('ns1'), down('ns2')]), ['ns1 and ns2 are not answering']);
    });

    test.it('reports a server that has gone silent, also behind a healthy total', () => {
        const silent = server({ label: 'ns2', hour: chart({ Total: [...fill(55, 20), ...fill(5, 0)] }) });
        assert.deepEqual(texts([server(), silent], { overall: server({ label: 'The cluster' }) }), [
            'ns2 has received no queries for the last 5 minutes',
        ]);
    });

    test.it('does not raise an alarm over a handful of queries', () => {
        assert.equal(show([server({ hour: chart({ Total: [...fill(55, 1), ...fill(5, 10)] }) })])[0].level, 'ok');
        const few = { totalQueries: 200, totalBlocked: 40, totalServerFailure: 15 };
        assert.equal(show([server({ stats: few, day: chart({ Blocked: fill(24, 2) }) })])[0].level, 'ok');
    });

    test.it('compares the blocked queries with the hours that had any', () => {
        const stats = { totalQueries: 6000, totalBlocked: 1800 };
        assert.deepEqual(texts([server({ stats })]), ['ns1 blocked 3x as many queries as usual in the last hour']);
        // A server installed an hour ago has no usual yet.
        assert.equal(show([server({ stats, day: chart({ Blocked: [...fill(23, 0), 100] }) })])[0].level, 'ok');
        assert.equal(show([server({ stats, day: undefined })])[0].level, 'ok');
    });

    test.it('reports failures and slow lookups', () => {
        assert.deepEqual(texts([server({ stats: { totalQueries: 1000, totalServerFailure: 120 } })]), [
            '12% of the queries to ns1 failed in the last hour',
        ]);
        const means = [...fill(25, 20), ...fill(5, 200)];
        assert.match(texts([server({ rtt: lookups(means) })])[0], /^Recursive lookups on ns1 are slow: 200.*usually 20/);
        assert.match(texts([server({ rtt: lookups(means, 30) })])[0], /^Nothing unusual/, 'slow lookups that are over');
    });

    test.it('names the client behind it only when one stands out', () => {
        const from = (client, n, outcome = 'Blocked') => fill(n, 0).map(() => ({ client, outcome }));
        assert.equal(mainCause([...from('a', 30), ...from('b', 5)], 'blocked'), 'a');
        assert.equal(mainCause([...from('a', 30), ...from('b', 5)].reverse(), 'blocked'), 'a');
        assert.equal(mainCause([...from('a', 10), ...from('b', 10), ...from('c', 10)], 'blocked'), null);
        assert.equal(mainCause(from('a', 30), 'blocked'), null, 'the only client there is says nothing');
        assert.equal(mainCause([...from('a', 30, 'Cached'), ...from('b', 5)], 'blocked'), null);

        const [line] = show([server({ stats: { totalQueries: 6000, totalBlocked: 1800 } })], {
            queries: [...from('a', 30), ...from('b', 5)],
            nameOf: () => 'tv.lan',
        });
        assert.equal(line.text, 'ns1 blocked 3x as many queries as usual in the last hour, mostly from tv.lan');
        assert.equal(line.client, 'a');
    });

    test.it('takes the middle of a list', () => {
        assert.equal(median([]), 0);
        assert.equal(median([9, 1, 2]), 2);
        assert.equal(median([4, 1, 2, 9]), 3);
    });
});
