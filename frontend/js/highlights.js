'use strict';

/**
 * The highlights at the top of the dashboard.
 *
 * Turns the counters the page already has into a few plain sentences: what is
 * unusual right now, or that nothing is. Nothing in here touches the page, so
 * the rules can be checked on their own.
 */

import { formatNumber, formatMs } from './helpers.js';

/** How many minutes count as "now". */
const RECENT = 5;

// A rule needs a clear jump and enough queries, so a quiet network at night
// does not raise an alarm over a handful of lookups.
const JUMP = 3;
const MIN_RECENT_PER_MINUTE = 20;
const MIN_BLOCKED_PER_HOUR = 100;
const MIN_FAILURES = 20;
const FAILURE_SHARE = 0.05;
const SLOW_MS = 100;
const RTT_MAX_AGE = 10 * 60000;
const MIN_DAY_BUCKETS = 6;
const MAX_LINES = 3;

const sum = list => list.reduce((total, n) => total + n, 0);

export function median(list) {
    if (!list.length) return 0;
    const sorted = [...list].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The values of one line of a chart, or an empty list when it is not there. */
export function seriesOf(chart, label) {
    return chart?.datasets?.find(ds => ds.label === label)?.data || [];
}

/** "3x", or "3.5x" while the half still says something. */
function times(factor) {
    return (factor < 10 ? Math.round(factor * 2) / 2 : Math.round(factor)) + 'x';
}

function percent(part, total) {
    return total ? Math.round((part / total) * 100) : 0;
}

function trafficLine({ label, hour }) {
    const perMinute = seriesOf(hour, 'Total');
    if (perMinute.length < RECENT * 4) return null;
    const recent = sum(perMinute.slice(-RECENT)) / RECENT;
    const usual = median(perMinute.slice(0, -RECENT));
    if (usual >= 5 && recent === 0) {
        return { level: 'warn', text: `${label} has received no queries for the last ${RECENT} minutes` };
    }
    if (recent < MIN_RECENT_PER_MINUTE || usual <= 0 || recent < usual * JUMP) return null;
    return { level: 'notice', text: `${label} is getting ${times(recent / usual)} as many queries as earlier this hour`, cause: 'all' };
}

function blockedLine({ label, stats, day }) {
    const blocked = stats?.totalBlocked || 0;
    const hours = seriesOf(day, 'Blocked').filter(n => n > 0);
    if (blocked < MIN_BLOCKED_PER_HOUR || hours.length < MIN_DAY_BUCKETS) return null;
    const usual = median(hours);
    if (blocked < usual * JUMP) return null;
    return {
        level: 'notice',
        text: `${label} blocked ${times(blocked / usual)} as many queries as usual in the last hour`,
        cause: 'blocked',
    };
}

function failureLine({ label, stats }) {
    const failed = stats?.totalServerFailure || 0;
    const total = stats?.totalQueries || 0;
    if (failed < MIN_FAILURES || failed < total * FAILURE_SHARE) return null;
    return { level: 'warn', text: `${percent(failed, total)}% of the queries to ${label} failed in the last hour` };
}

function slowLine({ label, rtt }, now) {
    const means = (rtt || []).map(p => p.mean);
    if (means.length < RECENT * 3) return null;
    // Only minutes with a recursive lookup have a point, so the last ones can be old.
    if (now - Date.parse(rtt[rtt.length - RECENT].t) > RTT_MAX_AGE) return null;
    const recent = median(means.slice(-RECENT));
    const usual = median(means.slice(0, -RECENT));
    if (recent < SLOW_MS || usual <= 0 || recent < usual * JUMP) return null;
    return { level: 'notice', text: `Recursive lookups on ${label} are slow: ${formatMs(recent)}, usually ${formatMs(usual)}` };
}

/** The client behind most of the queries, if there is one that stands out. */
export function mainCause(queries, kind) {
    const counts = new Map();
    let total = 0;
    for (const q of queries) {
        if (kind === 'blocked' && q.outcome !== 'Blocked') continue;
        counts.set(q.client, (counts.get(q.client) || 0) + 1);
        total++;
    }
    const [client, count] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
    return total >= 20 && counts.size > 1 && count >= total / 2 ? client : null;
}

/** The servers that do not answer, in one sentence. */
function offlineLine(servers) {
    const labels = servers.filter(s => s.offline).map(s => s.label);
    if (!labels.length) return null;
    const last = labels.pop();
    const text = labels.length ? `${labels.join(', ')} and ${last} are not answering` : `${last} is not answering`;
    return { level: 'warn', text };
}

/**
 * The lines to show.
 *
 * servers  - every server in view: { label, offline, stats, hour, day, rtt }
 * overall  - the same for all of them together, or null when there is no total
 * queries  - the queries the page has seen in the last ten minutes
 * nameOf   - the name to show for a client address
 * now      - the current time
 */
export function highlights({ servers, overall, queries = [], nameOf = id => id, now = Date.now() }) {
    const lines = [offlineLine(servers)];
    const online = servers.filter(s => !s.offline);

    // The volume is judged for the whole when there is one, so one event does
    // not show up once per server.
    const volume = overall ? [overall] : online;
    for (const s of online) lines.push(failureLine(s), slowLine(s, now));
    for (const s of volume) lines.push(trafficLine(s), blockedLine(s));
    if (overall) {
        // A server that has gone silent is hidden in the total.
        for (const s of online) {
            const line = trafficLine(s);
            if (line?.level === 'warn') lines.push(line);
        }
    }

    const found = lines
        .filter(Boolean)
        .sort((a, b) => (a.level === 'warn' ? 0 : 1) - (b.level === 'warn' ? 0 : 1))
        .slice(0, MAX_LINES)
        .map(({ level, text, cause }) => {
            const client = cause ? mainCause(queries, cause) : null;
            return { level, text: client ? `${text}, mostly from ${nameOf(client)}` : text, client };
        });
    if (found.length) return found;

    const stats = volume.map(s => s.stats || {});
    const total = sum(stats.map(st => st.totalQueries || 0));
    if (!total) return [];
    const blocked = percent(sum(stats.map(st => st.totalBlocked || 0)), total);
    return [{ level: 'ok', text: `Nothing unusual: ${formatNumber(total)} queries in the last hour, ${blocked}% blocked`, client: null }];
}
