'use strict';

/**
 * The numbers behind the live flow map.
 *
 * Turns query log entries into the clients, servers and results the map shows.
 * Nothing in here touches the page, so it can be checked on its own.
 */

import { isBlocked, normalizeClient } from './helpers.js';

/** How far back the counts on the map go. */
export const FLOW_WINDOW_MS = 10 * 60 * 1000;

/** The row that stands for every client without a row of its own. */
export const OTHER_CLIENTS = '__others';

/**
 * Where a query ends up on the map. The colours match the feed badges and the chart.
 * `far` is how far to the right the result sits, from 0 to 1.
 */
export const OUTCOMES = [
    { id: 'Blocked', color: 'red', far: 0.4 },
    { id: 'Cached', color: 'teal', far: 0 },
    { id: 'Authoritative', color: 'yel', far: 0.15 },
    { id: 'NX Domain', color: 'ora', far: 0.4 },
    { id: 'Failed', color: 'slate', far: 0.15 },
    { id: 'Recursive', color: 'pur', far: 1 },
];

/**
 * The result an entry counts as, or null for one the map has no place for.
 *
 * The order is the same as in the feed: blocked first, then the error codes,
 * then where the answer came from.
 */
export function outcomeOf(entry) {
    if (isBlocked(entry)) return 'Blocked';
    const type = entry.responseType || '';
    const rcode = (entry.rcode || '').toLowerCase().replace(/\s+/g, '');
    if (rcode === 'nxdomain') return 'NX Domain';
    if (rcode === 'serverfailure' || rcode === 'refused' || type === 'Dropped') return 'Failed';
    return OUTCOMES.some(o => o.id === type) ? type : null;
}

/** The entries of one feed message, the way the map keeps them, oldest first. */
export function toFlow(server, entries) {
    const flow = [];
    for (const e of entries) {
        const outcome = outcomeOf(e);
        const t = new Date(e.timestamp).getTime();
        if (!outcome || !Number.isFinite(t)) continue;
        flow.push({ t, server, client: normalizeClient(e.clientIpAddress), qname: e.qname || '.', outcome, rtt: e.responseRtt ?? null });
    }
    return flow.sort((a, b) => a.t - b.t);
}

/**
 * Splits a batch into the queries of the last poll, which are played, and the
 * older ones, which are only counted. Measured from the newest entry, so it
 * does not matter if the clock of the DNS server is off.
 */
export function splitBatch(flow, intervalMs) {
    const newest = flow.length ? flow[flow.length - 1].t : 0;
    return {
        past: flow.filter(e => e.t <= newest - intervalMs),
        live: flow.filter(e => e.t > newest - intervalMs),
    };
}

/** Counts per client, server and result. A server scope leaves the server counts alone. */
export function summarize(history, scope) {
    const sum = { clients: new Map(), servers: new Map(), outcomes: new Map(), total: 0 };
    const add = (map, id, blocked) => {
        const n = map.get(id) || { total: 0, blocked: 0 };
        n.total++;
        if (blocked) n.blocked++;
        map.set(id, n);
    };
    for (const e of history) {
        const blocked = e.outcome === 'Blocked';
        add(sum.servers, e.server, blocked);
        if (scope && e.server !== scope) continue;
        add(sum.clients, e.client, blocked);
        add(sum.outcomes, e.outcome, blocked);
        sum.total++;
    }
    return sum;
}

/**
 * The clients that get a row, the busiest ones first come first served.
 *
 * A client that stays keeps its place, and a newcomer takes the place of one
 * that left, so the rows do not jump around.
 */
export function pickClients(current, counts, max) {
    const busiest = [...counts]
        .sort((a, b) => b[1].total - a[1].total)
        .slice(0, max)
        .map(([id]) => id);
    const newcomers = busiest.filter(id => !current.includes(id));
    const rows = [];
    for (const id of current) {
        if (busiest.includes(id)) rows.push(id);
        else if (newcomers.length) rows.push(newcomers.shift());
    }
    return rows.concat(newcomers);
}

/** What the strip below the map says about a set of queries. */
export function describe(flow, limit = 3) {
    const names = new Map();
    let blocked = 0;
    let cached = 0;
    let rttSum = 0;
    let rttCount = 0;
    for (const e of flow) {
        names.set(e.qname, (names.get(e.qname) || 0) + 1);
        if (e.outcome === 'Blocked') blocked++;
        if (e.outcome === 'Cached') cached++;
        if (e.outcome === 'Recursive' && e.rtt > 0) {
            rttSum += e.rtt;
            rttCount++;
        }
    }
    return {
        total: flow.length,
        blocked,
        cached,
        meanRtt: rttCount ? rttSum / rttCount : null,
        busiest: [...names].sort((a, b) => b[1] - a[1]).slice(0, limit),
    };
}

/**
 * Why nothing is moving, or an empty string while queries can come in.
 *
 * One server that is down shows on its own circle. This is for when there is
 * nobody left to send anything.
 */
export function stoppedNote(servers, scope, connected) {
    if (!connected) return 'The connection to the dashboard was lost. Reconnecting...';
    const inView = scope ? servers.filter(s => s.id === scope) : servers;
    if (!inView.length || inView.some(s => !s.offline)) return '';
    return inView.length === 1 ? `${inView[0].label} is not answering.` : 'None of the DNS servers are answering.';
}

const FIELDS = ['t', 'server', 'client', 'qname', 'outcome', 'rtt'];

/** The queries as text, without the field names: a busy network has thousands of them. */
export function packFlow(flow) {
    return JSON.stringify(flow.map(e => FIELDS.map(field => e[field])));
}

export function unpackFlow(text) {
    const rows = JSON.parse(text) || [];
    return rows.map(row => Object.fromEntries(FIELDS.map((field, i) => [field, row[i]])));
}

/** The queries per slot of time, oldest first, ending now. */
export function timeline(flow, now, slotMs, count) {
    const slots = Array.from({ length: count }, () => ({ total: 0, blocked: 0 }));
    for (const e of flow) {
        // A server clock that runs ahead must not lose its newest queries.
        const back = Math.max(0, Math.floor((now - e.t) / slotMs));
        if (back >= count) continue;
        const slot = slots[count - 1 - back];
        slot.total++;
        if (e.outcome === 'Blocked') slot.blocked++;
    }
    return slots;
}
