'use strict';

/**
 * The poller.
 *
 * Reads the statistics, the feed, the top lists and the performance numbers
 * from the Technitium servers on a timer and pushes what it finds to the
 * dashboard over the event stream.
 */

const technitium = require('./technitium');
const log = require('./log');

const CLUSTER_KEY = '__cluster';

const RTT_HISTORY_MINUTES = 60;

// ---- RTT history -----------------------------------------------------------------
/**
 * Floors an ISO timestamp to its UTC minute.
 *
 * The floor matches the label format that normalizeLabels() produces for the
 * LastHour chart, so the frontend can align the RTT series directly against
 * the chart's x-axis labels.
 */
function minuteKey(ts) {
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return null;
    d.setUTCSeconds(0, 0);
    return d.toISOString();
}

function pruneRttHistory(map) {
    const cutoff = Date.now() - (RTT_HISTORY_MINUTES + 5) * 60000;
    for (const key of map.keys()) {
        if (new Date(key).getTime() < cutoff) map.delete(key);
    }
}

function rttHistoryToSeries(map) {
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, v]) => ({ t, mean: +v.mean.toFixed(2) }));
}

class Poller {
    constructor(servers, broadcast, cfg, deps) {
        this.servers = servers;
        this.broadcast = broadcast;
        this.technitium = deps || technitium;
        this.cfg = {
            statsInterval: (cfg?.poll?.statsInterval || 10) * 1000,
            feedInterval: (cfg?.poll?.feedInterval || 3) * 1000,
            topInterval: (cfg?.poll?.topInterval || 30) * 1000,
            perfInterval: (cfg?.poll?.perfInterval || 30) * 1000,
            rangeInterval: 60000,
            longRangeInterval: 900000,
            topLimit: cfg?.top?.limit || 20,
            feedPageSize: cfg?.feed?.pageSize || 20,
        };
        this.state = {};
        this.state.perf = {};
        this.state.top = {};
        this.state.rttSeries = {}; // serialized mean-recursive-RTT history per server + __cluster
        this.rttHistory = {}; // source of truth: key -> Map(minuteISO -> { mean, n })
        this.feedCursors = {};
        this.recentFeed = {}; // the newest rows of each server, for a page that opens later
        this._feedPollBusy = new Set();
        this.clusterServer = null;
        this._watched = new Map(); // the server whose top lists each open page shows
        this._healthTimer = null;
        this._healthReady = null;
        this._feedTimer = null;
        this._topTimer = null;
        this._perfTimer = null;
        this._rangeTimer = null;
        this._longRangeTimer = null;
        this._dashboardRunning = false;
        this._resumeGeneration = 0;
        this._rangeRefreshPending = false;
        this._rangeRunning = new Map(); // the range reads that have not answered yet
        this._rangeLast = new Map(); // the last answer of each range read, and when it came
    }

    // ---- Polling timers --------------------------------------------------------------
    _clearDashboardTimers() {
        clearInterval(this._feedTimer);
        clearInterval(this._topTimer);
        clearInterval(this._perfTimer);
        clearInterval(this._rangeTimer);
        clearInterval(this._longRangeTimer);
        this._feedTimer = null;
        this._topTimer = null;
        this._perfTimer = null;
        this._rangeTimer = null;
        this._longRangeTimer = null;
        this._dashboardRunning = false;
    }

    _startDashboardTimers() {
        if (this._dashboardRunning) return;
        this._feedTimer = setInterval(() => this._pollFeed(), this.cfg.feedInterval);
        this._topTimer = setInterval(() => this._pollTop(), this.cfg.topInterval);
        this._perfTimer = setInterval(() => this._pollPerformance(), this.cfg.perfInterval);
        this._rangeTimer = setInterval(() => this._pollRangeData(this.cfg.rangeInterval / 2), this.cfg.rangeInterval);
        this._longRangeTimer = setInterval(() => this._pollLongRangeData(this.cfg.longRangeInterval / 2), this.cfg.longRangeInterval);
        this._dashboardRunning = true;
    }

    _startHealthTimer() {
        if (this._healthTimer) return;
        this._healthTimer = setInterval(() => this._pollStats(), this.cfg.statsInterval);
    }

    async _pollDashboard() {
        await Promise.allSettled([this._healthReady || Promise.resolve()]);
        await Promise.allSettled([this._pollFeed(true), this._pollTop(true), this._pollPerformance()]);
        // Range data is fetched on-demand via refreshRangeData() when an SSE
        // client connects, which avoids double-fetching on the first client after idle.
    }

    _isServerDown(server) {
        return !!this.state.nodes?.[server.name]?.error;
    }

    start() {
        this._healthReady = this._pollStats();
        this._startHealthTimer();
    }

    pause() {
        this._resumeGeneration++;
        this._clearDashboardTimers();
    }

    async resume() {
        if (this._dashboardRunning) return;
        const generation = ++this._resumeGeneration;
        // Nobody saw the rows before this, so the first poll sends the newest ones again.
        this.feedCursors = {};
        this.recentFeed = {};
        await this._pollDashboard();
        if (generation !== this._resumeGeneration) return;
        this._startDashboardTimers();
    }

    refreshRangeData() {
        if (this._rangeRefreshPending) return;
        this._rangeRefreshPending = true;
        Promise.allSettled([this._pollRangeData(), new Promise(r => setTimeout(r, 2500)).then(() => this._pollLongRangeData())]).finally(
            () => {
                this._rangeRefreshPending = false;
            },
        );
    }

    /** Every page watches its own server, so two people do not take the top lists from each other. */
    setWatchedServer(name, viewer) {
        this._watched.set(viewer, name);
        if (!this._dashboardRunning) return;
        // What is still fresh is not read again.
        this._pollRangeData();
        this._pollLongRangeData();
    }

    removeViewer(viewer) {
        this._watched.delete(viewer);
    }

    /** The servers whose top lists are read for the longer ranges. The cluster is always read. */
    _watchedServers() {
        const names = new Set(this._watched.values());
        const watched = this.servers.filter(s => names.has(s.name));
        return watched.length ? watched : this.servers.slice(0, 1);
    }

    getState() {
        return this.state;
    }

    // ---- Data polls ------------------------------------------------------------------
    async _fetchTopLists(server, rangeType, node, previous) {
        const [domains, blocked, clients] = await Promise.allSettled([
            this.technitium.getTopStats(server, 'TopDomains', this.cfg.topLimit, rangeType, node),
            this.technitium.getTopStats(server, 'TopBlockedDomains', this.cfg.topLimit, rangeType, node),
            this.technitium.getTopStats(server, 'TopClients', this.cfg.topLimit, rangeType, node),
        ]);
        // A list that could not be read stays as it was, so a failed read does not empty it.
        const list = (result, key, name) => (result.status === 'fulfilled' ? result.value?.[key] : previous?.[name]) || [];
        return {
            data: {
                domains: list(domains, 'topDomains', 'domains'),
                blocked: list(blocked, 'topBlockedDomains', 'blocked'),
                clients: list(clients, 'topClients', 'clients'),
            },
            complete: [domains, blocked, clients].every(result => result.status === 'fulfilled'),
        };
    }

    /**
     * Reads one piece of range data, unless the last answer is recent enough.
     *
     * Switching tabs and loading the page both ask for the ranges. A read that is
     * still running is shared, so asking twice does not cost the servers twice.
     */
    _readRange(type, range, serverKey, maxAge, read) {
        const key = [type, range, serverKey].join('|');
        const running = this._rangeRunning.get(key);
        if (running) return running;

        const last = this._rangeLast.get(key);
        if (last && Date.now() - last.at < maxAge) return Promise.resolve();

        const run = read(last?.message.data)
            .then(({ data, complete }) => {
                const message = { type, range, server: serverKey, data };
                // An answer with a part missing never counts as fresh, so it is read again.
                this._rangeLast.set(key, { at: complete ? Date.now() : 0, message });
                this.broadcast(message);
            })
            .catch(() => {
                // Ignore the failure. The next request reads it again.
            })
            .finally(() => this._rangeRunning.delete(key));
        this._rangeRunning.set(key, run);
        return run;
    }

    async _fetchRangeData(rangeType, server, isCluster, skipTop = false, maxAge = 0) {
        const node = isCluster ? 'cluster' : null;
        const serverKey = isCluster ? CLUSTER_KEY : server.name;

        await this._readRange('range-dashboard', rangeType, serverKey, maxAge, async () => ({
            data: await this.technitium.getDashboard(server, rangeType, node),
            complete: true,
        }));

        if (skipTop) return;

        await this._readRange('range-top', rangeType, serverKey, maxAge, previous =>
            this._fetchTopLists(server, rangeType, node, previous),
        );
    }

    _rangeMaxAge(range) {
        return range === 'LastDay' ? this.cfg.rangeInterval : this.cfg.longRangeInterval;
    }

    /** The range data that is still fresh, for a page that has just connected. */
    getRangeMessages() {
        const now = Date.now();
        return [...this._rangeLast.values()]
            .filter(({ at, message }) => now - at < this._rangeMaxAge(message.range))
            .map(({ message }) => message);
    }

    async _pollRanges(types, maxAge) {
        for (const type of types) {
            for (const server of this.servers) {
                await this._fetchRangeData(type, server, false, !this._watchedServers().includes(server), maxAge);
            }
            if (this.clusterServer) await this._fetchRangeData(type, this.clusterServer, true, false, maxAge);
        }
    }

    async _pollRangeData(maxAge = this.cfg.rangeInterval) {
        await this._pollRanges(['LastDay'], maxAge);
    }

    async _pollLongRangeData(maxAge = this.cfg.longRangeInterval) {
        await this._pollRanges(['LastWeek', 'LastMonth', 'LastYear'], maxAge);
    }

    async _pollStats() {
        const results = await Promise.allSettled(this.servers.map(s => this._fetchStats(s)));

        const nodes = {};
        results.forEach((r, i) => {
            const key = this.servers[i].name;
            if (r.status === 'fulfilled') {
                nodes[key] = r.value;
                return;
            }
            console.warn(`[stats] ${key}: ${r.reason?.message}${this.technitium.certVerificationHint(r.reason)}`);
            nodes[key] = { error: r.reason?.message };
            delete this.state.top[key];
        });

        // The elected server first. When it is down, another one that runs the cluster answers.
        const up = this.servers.filter((s, i) => results[i].status === 'fulfilled');
        const candidates = up.filter(s => s === this.clusterServer || nodes[s.name].clusterInitialized);
        candidates.sort((x, y) => (y === this.clusterServer) - (x === this.clusterServer));
        this.clusterServer = null;
        for (const server of candidates) {
            try {
                nodes[CLUSTER_KEY] = await this._fetchCluster(server);
                this.clusterServer = server;
                break;
            } catch (err) {
                log.debug(`[cluster] ${server.name}: ${err.message}`);
            }
        }
        if (!this.clusterServer) delete this.state.top[CLUSTER_KEY];

        this.state.nodes = nodes;
        this.broadcast({ type: 'stats', data: nodes });
    }

    async _fetchCluster(server) {
        const [clusterDash, clusterState] = await Promise.all([
            this.technitium.getDashboard(server, 'LastHour', 'cluster'),
            this.technitium.getClusterState(server),
        ]);

        // Query each node individually to get its configLastSynced. node.url is the
        // node's own cluster-sync URL, which Technitium requires to be HTTPS regardless
        // of how the admin API itself is configured. See getClusterNodeState for why
        // this needs its own verify-then-fallback handling instead of plain getClusterState.
        const enrichedNodes = await Promise.all(
            (clusterState?.clusterNodes || []).map(async node => {
                try {
                    const nodeState = await this.technitium.getClusterNodeState({ ...server, url: node.url });
                    const selfNode = (nodeState?.clusterNodes || []).find(n => n.id === node.id || n.name === node.name);
                    return {
                        ...node,
                        configLastSynced: selfNode?.configLastSynced || null,
                    };
                } catch (err) {
                    console.warn(`[cluster] ${node.name || node.url}: ${err.message}`);
                    return { ...node, configLastSynced: null };
                }
            }),
        );

        return {
            clusterDomain: clusterState?.clusterDomain || null,
            clusterNodes: enrichedNodes,
            stats: clusterDash,
        };
    }

    async _fetchStats(server) {
        const [dash, info] = await Promise.all([this.technitium.getDashboard(server), this.technitium.getSessionInfo(server)]);
        return {
            name: server.name,
            url: server.url,
            version: info?.version || 'unknown',
            dnsServerDomain: info?.dnsServerDomain || server.name,
            clusterInitialized: info?.clusterInitialized || false,
            clusterDomain: info?.clusterDomain || null,
            clusterNodes: info?.clusterNodes || null,
            stats: dash,
            queryLogsApp: server.queryLogsApp?.name || null,
            queryLogsAppName: server.queryLogsAppName || null,
            queryLogsLookupFailed: !!server.queryLogsLookupFailed,
        };
    }

    async _pollFeed(skipDown = false) {
        const tasks = [];
        for (const server of this.servers) {
            if (skipDown && this._isServerDown(server)) continue;
            if (this._feedPollBusy.has(server.name)) continue;
            this._feedPollBusy.add(server.name);
            tasks.push(
                this._pollOneFeed(server)
                    .catch(err => console.warn(`[feed] ${server.name}: ${err.message}`))
                    .finally(() => this._feedPollBusy.delete(server.name)),
            );
        }
        if (tasks.length === 0) return;
        await Promise.allSettled(tasks);
    }

    /** The newest rows of each server, for a page that opens while another one is already open. */
    getFeedMessages() {
        return Object.entries(this.recentFeed).map(([server, data]) => ({ type: 'feed', server, data, cursorReset: false }));
    }

    async _pollOneFeed(server) {
        const logs = await this.technitium.getQueryLogs(server, this.cfg.feedPageSize);
        if (!logs) return;
        const toMs = e => new Date(e.timestamp).getTime();
        const validMs = e => {
            const t = toMs(e);
            if (!Number.isFinite(t)) {
                log.debug(`[feed] ${server.name}: row ${e.rowNumber} has invalid timestamp: ${e.timestamp}`);
                return false;
            }
            return true;
        };

        const entries = (logs.entries || []).filter(validMs);
        if (entries.length === 0) return;

        entries.sort((a, b) => {
            const dt = toMs(b) - toMs(a);
            return dt !== 0 ? dt : (b.rowNumber ?? 0) - (a.rowNumber ?? 0);
        });

        this.recentFeed[server.name] = entries;

        const cursor = this.feedCursors[server.name];
        let cursorReset = false;

        const newestTs = toMs(entries[0]);
        const newestRowNumber = entries[0].rowNumber;

        if (!cursor) {
            this.feedCursors[server.name] = { ts: newestTs, rowNumber: newestRowNumber };
            this.broadcast({ type: 'feed', server: server.name, data: entries, cursorReset });
            return;
        }

        const isReset = newestTs < cursor.ts;
        let fresh;
        if (isReset) {
            log.debug(
                `[feed] ${server.name}: feed cursor reset ` +
                    `(before: ts=${new Date(cursor.ts).toISOString()} row=${cursor.rowNumber} ` +
                    `→ after: ts=${entries[0].timestamp} row=${newestRowNumber})`,
            );
            fresh = entries;
            cursorReset = true;
        } else {
            fresh = entries.filter(e => {
                if (e.rowNumber == null) return true;
                const t = toMs(e);
                if (!Number.isFinite(t)) return false;
                return t > cursor.ts || (t === cursor.ts && e.rowNumber > cursor.rowNumber);
            });
        }

        if (fresh.length === 0) return;

        this.feedCursors[server.name] = { ts: newestTs, rowNumber: newestRowNumber };
        this.broadcast({ type: 'feed', server: server.name, data: fresh, cursorReset });
    }

    async _pollTop(skipDown = false) {
        const tasks = [];
        for (const server of this.servers) {
            if (skipDown && this._isServerDown(server)) continue;
            tasks.push(this._pollOneTop(server));
        }

        if (this.clusterServer && !(skipDown && this._isServerDown(this.clusterServer))) {
            tasks.push(this._pollOneTop(this.clusterServer, true));
        }

        if (tasks.length === 0) return;
        await Promise.allSettled(tasks);
    }

    async _pollOneTop(server, isCluster = false) {
        try {
            const key = isCluster ? CLUSTER_KEY : server.name;
            const { data } = await this._fetchTopLists(
                server,
                isCluster ? 'LastHour' : undefined,
                isCluster ? 'cluster' : undefined,
                this.state.top[key],
            );
            this.state.top[key] = data;
            this.broadcast({ type: 'top', server: key, data });
        } catch (_) {
            // Ignore the failure.
        }
    }

    async _pollPerformance() {
        const results = await Promise.allSettled(this.servers.map(server => this._pollOnePerf(server)));
        this._updateClusterRtt(results);
    }

    async _pollOnePerf(server) {
        try {
            const st = this.state.nodes?.[server.name]?.stats?.stats || {};
            const totalRecursive = st.totalRecursive || 0;

            // No stats yet or zero recursive in the last hour, so there is nothing to compute.
            if (!totalRecursive) {
                delete this.state.perf[server.name];
                this.broadcast({ type: 'perf', server: server.name, data: null });
                return null;
            }

            const sampleSize = Math.min(totalRecursive, 500);
            const sample = await this.technitium.getRttSample(server, sampleSize);
            if (sample.length === 0) {
                delete this.state.perf[server.name];
                this.broadcast({ type: 'perf', server: server.name, data: null });
                return null;
            }

            // RTT values in the query log's own order (newest to oldest). Keep this
            // array untouched for the jitter calc; sort a copy for the percentiles.
            const vals = sample.map(s => s.rtt);

            // Calculate the jitter: an EWMA of how much the response times vary
            // between consecutive queries.
            let jitter = null;
            if (vals.length >= 2) {
                let j = 0;
                for (let i = 1; i < vals.length; i++) {
                    j += (Math.abs(vals[i] - vals[i - 1]) - j) / 16;
                }
                jitter = j;
            }

            // Per-minute mean RTT buckets for the real-time chart overlay, keyed by
            // each entry's own timestamp rather than poll wall-clock. On a busy server
            // the whole sample lands in one minute; on a quiet one the first poll
            // backfills up to an hour of real history.
            const buckets = new Map();
            for (const { t, rtt } of sample) {
                const key = minuteKey(t);
                if (!key) continue;
                const b = buckets.get(key) || { sum: 0, n: 0 };
                b.sum += rtt;
                b.n += 1;
                buckets.set(key, b);
            }
            const history = this.rttHistory[server.name] || (this.rttHistory[server.name] = new Map());
            for (const [key, b] of buckets) history.set(key, { mean: b.sum / b.n, n: b.n });
            pruneRttHistory(history);
            this.state.rttSeries[server.name] = rttHistoryToSeries(history);
            this.broadcast({ type: 'perf-series', server: server.name, data: this.state.rttSeries[server.name] });

            // Statistical metrics, from a sorted copy. Never sort `sample`/`vals`.
            const sorted = [...vals].sort((a, b) => a - b);
            const n = sorted.length;
            const mean = sorted.reduce((s, v) => s + v, 0) / n;
            const mid = Math.floor(n / 2);
            const median = n >= 3 ? (n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]) : null;
            const pctl = p => (n >= 3 ? sorted[Math.min(Math.floor(n * p), n - 1)] : null);
            const p95 = pctl(0.95);
            const p99 = pctl(0.99);

            const totalCached = st.totalCached || 0;
            const cachedEntries = st.cachedEntries || 0;
            const cacheMax = server.cacheMaxEntries || 0;

            const denominator = totalRecursive + totalCached;
            const hitRate = denominator > 0 ? (totalCached / denominator) * 100 : 0;
            const impact = denominator > 0 ? mean * (n / denominator) : 0;

            const perfData = {
                rtt: {
                    median: median != null ? +median.toFixed(2) : null,
                    mean: +mean.toFixed(2),
                    p95: p95 != null ? +p95.toFixed(2) : null,
                    p99: p99 != null ? +p99.toFixed(2) : null,
                    jitter: jitter != null ? +jitter.toFixed(2) : null,
                },
                cache: {
                    hitRate: +hitRate.toFixed(1),
                    entries: cachedEntries,
                    maxEntries: cacheMax,
                },
                impact: +impact.toFixed(2),
            };

            this.state.perf[server.name] = perfData;

            this.broadcast({
                type: 'perf',
                server: server.name,
                data: perfData,
            });

            return { name: server.name, buckets };
        } catch (err) {
            console.warn(`[perf] ${server.name}: ${err.message}`);
            delete this.state.perf[server.name];
            this.broadcast({ type: 'perf', server: server.name, data: null });
            return null;
        }
    }

    // ---- Cluster RTT -----------------------------------------------------------------
    // Cluster mean recursive RTT: pool every node's per-minute sample sums so the
    // combined mean is entry-count weighted, then merge into the __cluster history.
    _updateClusterRtt(results) {
        if (!this.clusterServer) return;

        const pooled = new Map();
        for (const r of results) {
            if (r.status !== 'fulfilled' || !r.value?.buckets) continue;
            for (const [key, b] of r.value.buckets) {
                const c = pooled.get(key) || { sum: 0, n: 0 };
                c.sum += b.sum;
                c.n += b.n;
                pooled.set(key, c);
            }
        }
        if (pooled.size === 0) return;

        const history = this.rttHistory[CLUSTER_KEY] || (this.rttHistory[CLUSTER_KEY] = new Map());
        for (const [key, c] of pooled) history.set(key, { mean: c.sum / c.n, n: c.n });
        pruneRttHistory(history);
        this.state.rttSeries[CLUSTER_KEY] = rttHistoryToSeries(history);
        this.broadcast({ type: 'perf-series', server: CLUSTER_KEY, data: this.state.rttSeries[CLUSTER_KEY] });
    }
}

module.exports = Poller;
