'use strict';

/**
 * The Technitium API client.
 *
 * Everything that talks to a Technitium server goes through here: the
 * dashboard and session reads, the query log and cache reads, the cluster
 * calls and the TLS handling.
 */

const nodeFetch = require('node-fetch');
const http = require('http');
const https = require('https');

// ---- HTTP transport --------------------------------------------------------------
const AGENT_OPTS = { keepAlive: true, maxSockets: 10, maxFreeSockets: 5 };
const _agentHttp = new http.Agent(AGENT_OPTS);
const _agentHttps = new https.Agent(AGENT_OPTS);
const _agentInsecure = new https.Agent({ ...AGENT_OPTS, rejectUnauthorized: false });

/**
 * The fetch implementation is swappable so tests can drive the transport without a
 * network. Production always uses node-fetch; `__setFetch` is the only way to change it.
 */
let fetchImpl = nodeFetch;
function __setFetch(fn) {
    fetchImpl = fn || nodeFetch;
}

/**
 * Module-level mutable state, grouped so a test can reset it in one call instead of
 * reaching into individual variables. `__resetState` clears everything the module caches
 * between requests (the TLS fallback set).
 */
const state = {
    insecureRequiredHosts: new Set(),
};
function __resetState() {
    state.insecureRequiredHosts.clear();
}

function makeAgent(server, opts) {
    if (!server.url.startsWith('https')) return _agentHttp;
    // The forceInsecure flag is used by getClusterNodeState's verify-then-fallback below.
    if (opts?.forceInsecure) return _agentInsecure;
    return server.ignoreSsl ? _agentInsecure : _agentHttps;
}

function authHeaders(server) {
    return { Authorization: `Bearer ${server.token}` };
}

function makeNoKeepAliveAgent(server, opts) {
    if (!server.url.startsWith('https')) return new http.Agent({ keepAlive: false });
    return new https.Agent({ keepAlive: false, rejectUnauthorized: !(opts?.forceInsecure || server.ignoreSsl) });
}

/**
 * Defensive retry for a body that fails to read after the response headers
 * already came back ok (e.g. a genuine transient connection drop on a pooled
 * socket). Retries once on a fresh, non-pooled connection rather than failing
 * the whole call on what's usually a one-off network hiccup.
 */
async function readJsonBody(server, url, res, opts) {
    try {
        return await res.json();
    } catch (err) {
        if (err.type !== 'system') throw err;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
            const retryRes = await fetchImpl(url, {
                agent: makeNoKeepAliveAgent(server, opts),
                headers: authHeaders(server),
                compress: false,
                signal: controller.signal,
            });
            if (!retryRes.ok) throw new Error(`HTTP ${retryRes.status}`);
            return await retryRes.json();
        } finally {
            clearTimeout(timer);
        }
    }
}

const TIMEOUT_MS = 8000;
// For the totals of a cluster, Technitium itself waits ten seconds for a node that is down.
const CLUSTER_TIMEOUT_MS = 13000;

function timeoutFor(node) {
    return { timeout: node === 'cluster' ? CLUSTER_TIMEOUT_MS : TIMEOUT_MS };
}

async function fetchJson(server, url, opts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts?.timeout || TIMEOUT_MS);
    try {
        const res = await fetchImpl(url, {
            agent: makeAgent(server, opts),
            headers: authHeaders(server),
            // Technitium negotiates response compression (switching to chunked
            // transfer encoding) whenever Accept-Encoding is present, for both
            // success and error responses. node-fetch sends "gzip,deflate" by
            // default, and reading the body of a resulting chunked response
            // from Technitium has been observed to fail here with a generic
            // "Premature close" instead of the JSON Technitium actually sent.
            // Not requesting compression at all avoids that path entirely.
            compress: false,
            signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await readJsonBody(server, url, res, opts);
    } finally {
        clearTimeout(timer);
    }
}

// ---- API calls -------------------------------------------------------------------
function apiUrl(server, path) {
    return `${server.url.replace(/\/$/, '')}/${path}`;
}

async function apiGet(server, path, opts) {
    const data = await fetchJson(server, apiUrl(server, path), opts);
    if (data.status !== 'ok') throw new Error(data.errorMessage || `API status: ${data.status}`);
    return data.response;
}

// ---- Dashboard and session reads -------------------------------------------------
async function getSessionInfo(server) {
    const data = await fetchJson(server, apiUrl(server, 'api/user/session/get'));
    if (data.status !== 'ok') throw new Error(data.errorMessage || 'API error');
    return {
        version: data.info?.version,
        dnsServerDomain: data.info?.dnsServerDomain,
        clusterInitialized: data.info?.clusterInitialized || false,
        clusterDomain: data.info?.clusterDomain || null,
        clusterNodes: data.info?.clusterNodes || null,
    };
}

function normalizeLabels(mainChartData, type) {
    if (!mainChartData?.labels?.length) return;
    const count = mainChartData.labels.length;
    const CFG = {
        LastHour: { start: 1, init: d => d.setUTCSeconds(0, 0), sub: (d, i) => d.setUTCMinutes(d.getUTCMinutes() - i), fmt: 'HH:mm' },
        LastDay: { start: 1, init: d => d.setUTCMinutes(0, 0, 0), sub: (d, i) => d.setUTCHours(d.getUTCHours() - i), fmt: 'HH:mm' },
        LastWeek: { start: 1, init: d => d.setUTCHours(0, 0, 0, 0), sub: (d, i) => d.setUTCDate(d.getUTCDate() - i), fmt: 'dd/MM' },
        LastMonth: { start: 1, init: d => d.setUTCHours(0, 0, 0, 0), sub: (d, i) => d.setUTCDate(d.getUTCDate() - i), fmt: 'dd/MM' },
        LastYear: {
            start: 1,
            init: d => {
                d.setUTCHours(12, 0, 0, 0);
                d.setUTCDate(1);
            },
            sub: (d, i) => d.setUTCMonth(d.getUTCMonth() - i),
            fmt: 'MM/yyyy',
        },
    };
    const cfg = CFG[type];
    if (!cfg) return;
    const now = new Date();
    cfg.init(now);
    const labels = [];
    for (let i = count - 1 + cfg.start; i >= cfg.start; i--) {
        const d = new Date(now);
        cfg.sub(d, i);
        labels.push(d.toISOString());
    }
    mainChartData.labels = labels;
    mainChartData.labelFormat = cfg.fmt;
}

async function getDashboard(server, type, node) {
    const resolvedType = type || 'LastHour';
    let path = 'api/dashboard/stats/get?type=' + resolvedType + '&utc=true';
    if (node) path += '&node=' + encodeURIComponent(node);
    const data = await apiGet(server, path, timeoutFor(node));
    normalizeLabels(data.mainChartData, resolvedType);
    return data;
}

async function getSettings(server) {
    return apiGet(server, 'api/settings/get');
}

async function getClusterState(server, opts) {
    return apiGet(server, 'api/admin/cluster/state', opts);
}

// ---- TLS certificates ------------------------------------------------------------
/**
 * The certificate errors that mean the certificate itself is the problem.
 *
 * Node/OpenSSL's TLS verification failures surface as one of these specific error codes on
 * the thrown error (verified empirically against node-fetch: a self-signed cert throws
 * FetchError with err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'). Distinct from other failure
 * codes like ECONNREFUSED/ETIMEDOUT/ENOTFOUND, which should NOT trigger a fallback. Those
 * mean the node is actually unreachable, and retrying without verification would not help.
 */
const CERT_VERIFICATION_ERROR_CODES = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'CERT_UNTRUSTED',
    'CERT_REJECTED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function isCertVerificationError(err) {
    return CERT_VERIFICATION_ERROR_CODES.has(err?.code);
}

/**
 * The hint to add to a TLS error.
 *
 * Exposed so callers (e.g. the poller) can turn a bare TLS error code into an
 * actionable log line instead of the raw OpenSSL message, which does not
 * mention that trusting the CA (e.g. via NODE_EXTRA_CA_CERTS) or setting
 * "ignoreSsl: true" are the two ways out of it.
 */
function certVerificationHint(err) {
    if (!isCertVerificationError(err)) return '';
    return ` - TLS certificate verification failed (${err.code}). Trust its CA (e.g. via NODE_EXTRA_CA_CERTS) or set "ignoreSsl: true" for this server in config.yml if skipping verification is acceptable.`;
}

// Hosts confirmed (this process's lifetime) to fail certificate verification, so repeat
// calls skip straight to the insecure agent instead of re-attempting a doomed verified
// connection every poll cycle. Without this, a permanently-untrusted cert still causes a
// fresh connection (and fresh DNS lookup) every cycle even though getClusterNodeState as a
// whole "succeeds" via fallback. The verified attempt alone never gets to reuse a pooled
// connection, since a TLS-rejected socket is discarded rather than kept alive for reuse.

/**
 * Reads the state of a cluster peer.
 *
 * For a cluster peer's own reported URL: Technitium requires that to be HTTPS unconditionally,
 * regardless of how the admin API itself is configured, and its cert may or may not be one the
 * user has arranged for Node to trust (e.g. via NODE_EXTRA_CA_CERTS covering their whole PKI).
 * Try with full verification first, so a properly-trusted setup stays verified end to end;
 * only fall back to skipping verification if that specifically fails on a certificate error
 * (not any other kind of failure, which a fallback would not fix anyway). Remember that
 * outcome per host so it does not repeat the failing attempt on every subsequent poll.
 */
async function getClusterNodeState(server) {
    const host = new URL(server.url).host;

    if (state.insecureRequiredHosts.has(host)) return getClusterState(server, { forceInsecure: true });

    try {
        return await getClusterState(server);
    } catch (err) {
        if (!isCertVerificationError(err)) throw err;
        // This is the only place this fallback is decided, and it is remembered
        // per host from here on, so log it once now or it never surfaces at all.
        console.warn(
            `[tls] ${host}: TLS certificate verification failed (${err.code}), falling back to insecure for this cluster peer from now on. Trust its CA (e.g. via NODE_EXTRA_CA_CERTS) to verify it properly instead.`,
        );
        state.insecureRequiredHosts.add(host);
        return await getClusterState(server, { forceInsecure: true });
    }
}

// ---- Query log and cache reads ---------------------------------------------------
function queryLogApps(apps) {
    const found = [];
    for (const app of apps || []) {
        for (const da of app.dnsApps || []) {
            if (da.isQueryLogger || da.isQueryLogs) found.push({ name: app.name, classPath: da.classPath });
        }
    }
    return found;
}

async function listQueryLogApps(server) {
    try {
        const res = await apiGet(server, 'api/apps/list');
        return queryLogApps(res.apps).map(app => app.name);
    } catch (_) {
        return [];
    }
}

/**
 * Finds the query log app of a server.
 *
 * Throws on failure (network/auth/etc) instead of swallowing it, so the caller
 * can distinguish "server unreachable" from "no matching app installed" rather
 * than reporting both as a generic "not found".
 */
async function discoverQueryLogsApp(server, preferredName) {
    const res = await apiGet(server, 'api/apps/list');
    const preferred = normalizeName(preferredName);
    let fallback = null;
    for (const app of res.apps || []) {
        for (const da of app.dnsApps || []) {
            if (!da.isQueryLogger && !da.isQueryLogs) continue;
            const found = { name: app.name, classPath: da.classPath };
            if (!fallback) fallback = found;
            if (!preferred || normalizeName(app.name) === preferred || queryLogAppTypeMatches(app.name, preferred)) return found;
        }
    }
    return preferred ? null : fallback;
}

/**
 * A name as a key, so two names that differ only in case or spacing are one
 * name.
 */
function normalizeName(name) {
    return String(name || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

function queryLogAppTypeMatches(appName, preferred) {
    const actual = normalizeName(appName);
    for (const type of ['mysql', 'mariadb', 'postgresql', 'postgres', 'sqlite', 'sql server']) {
        if (preferred.includes(type) && actual.includes(type)) return true;
    }
    return false;
}

async function getQueryLogs(server, limit) {
    if (!server.queryLogsApp) return null;
    const name = encodeURIComponent(server.queryLogsApp.name);
    const classPath = encodeURIComponent(server.queryLogsApp.classPath);
    return apiGet(server, 'api/logs/query?name=' + name + '&classPath=' + classPath + '&entriesPerPage=' + limit + '&descendingOrder=true');
}

async function getRttSample(server, limit) {
    if (!server.queryLogsApp) return [];
    const name = encodeURIComponent(server.queryLogsApp.name);
    const classPath = encodeURIComponent(server.queryLogsApp.classPath);
    const res = await apiGet(
        server,
        'api/logs/query?name=' +
            name +
            '&classPath=' +
            classPath +
            '&responseType=Recursive&entriesPerPage=' +
            limit +
            '&descendingOrder=true',
    );
    return (res?.entries || []).filter(e => typeof e.responseRtt === 'number').map(e => ({ t: e.timestamp, rtt: e.responseRtt }));
}

async function getCacheMaxEntries(server) {
    try {
        const res = await getSettings(server);
        return res?.cacheMaximumEntries ?? 0;
    } catch (_) {
        return 0;
    }
}

async function getTopStats(server, statsType, limit, type, node) {
    let path = 'api/dashboard/stats/getTop?type=' + (type || 'LastHour') + '&utc=true&statsType=' + statsType + '&limit=' + limit;
    if (node) path += '&node=' + encodeURIComponent(node);
    return apiGet(server, path, timeoutFor(node));
}

async function listCache(server, domain) {
    return apiGet(server, 'api/cache/list?domain=' + encodeURIComponent(domain) + '&direction=down');
}

async function dnsClientResolve(server, domain, type, protocol = 'UDP') {
    const path =
        'api/dnsClient/resolve?server=this-server&domain=' +
        encodeURIComponent(domain) +
        '&type=' +
        encodeURIComponent(type) +
        '&protocol=' +
        encodeURIComponent(protocol);
    return apiGet(server, path);
}

module.exports = {
    getSessionInfo,
    getDashboard,
    getSettings,
    getClusterState,
    getClusterNodeState,
    listQueryLogApps,
    discoverQueryLogsApp,
    getQueryLogs,
    getRttSample,
    getCacheMaxEntries,
    getTopStats,
    listCache,
    certVerificationHint,
    // The pieces the block list module builds on.
    apiGet,
    dnsClientResolve,
    normalizeName,
    // Test seams. Not used by production code.
    __setFetch,
    __resetState,
};
