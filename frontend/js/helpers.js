'use strict';

/**
 * The helpers the dashboard shares.
 *
 * Every module that puts a name into the page, or a number on the screen,
 * needs the same few helpers, so they live here instead of being copied into
 * each one.
 */

/** The key the cluster is filed under. */
export const CLUSTER_KEY = '__cluster';

/** The key that means "the server the chart is showing". */
export const FOLLOW_CHART_KEY = '__follow_chart';

/** The icon on the buttons that open the activity of a client. */
export const CLIENT_ICON =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8.5h3l2-5.5 3 10 2-4.5h3"/></svg>';

/** A string that is safe to put into the page as markup. */
export function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A domain name, the way the filters compare them. */
export function normalizeDomain(value) {
    return String(value == null ? '' : value)
        .trim()
        .toLowerCase()
        .replace(/\.$/, '');
}

/** A client address, the way the filters compare them. */
export function normalizeClient(value) {
    return String(value == null ? '' : value)
        .trim()
        .toLowerCase();
}

/** Whether a query was blocked, by the DNS server itself or by the one it forwards to. */
export function isBlocked(entry) {
    return (entry.responseType || '').includes('Blocked');
}

/** A count, shortened the way the cards show it. */
export function formatNumber(n) {
    // From where it would round up to 1000K.
    if (n >= 999950) return parseFloat((n / 1000000).toFixed(1)) + 'M';
    if (n >= 1000) return parseFloat((n / 1000).toFixed(1)) + 'K';
    return String(n);
}

/** The path of a small line chart that fills a box of the given size. */
export function sparkPath(values, max, width, height) {
    if (values.length < 2 || !(max > 0)) return '';
    const step = width / (values.length - 1);
    const ys = values.map(v => +(height - (Math.min(v || 0, max) / max) * height).toFixed(1));
    // A flat stretch is one line: browsers draw a row of short pieces unevenly.
    return ys.map((y, i) => (y === ys[i - 1] && y === ys[i + 1] ? '' : `${i ? 'L' : 'M'}${+(i * step).toFixed(1)} ${y}`)).join('');
}

/** A share, the way the cards show it. */
export function formatPercent(n) {
    if (n == null || n <= 0) return '--';
    return Number.isInteger(n) ? n + '%' : n.toFixed(1) + '%';
}

/** A duration, the way the cards show it. */
export function formatMs(n) {
    if (n == null) return '--';
    if (n >= 999.95) return parseFloat((n / 1000).toFixed(2)) + 's';
    return parseFloat(n.toFixed(1)) + 'ms';
}

/** Bare millisecond value (no unit) for grids that carry the unit in their header. */
export function formatMsBare(n) {
    if (n == null) return '--';
    return String(parseFloat(n.toFixed(n < 100 ? 1 : 0)));
}

/** Why a server is offline, in plain words. The error is the one the last poll of it ended with. */
export function offlineReason(error) {
    const text = String(error || '');
    if (/ECONNREFUSED/.test(text)) return 'The connection was refused';
    if (/abort|timed? ?out/i.test(text)) return 'No answer in time';
    if (/ENOTFOUND|EAI_AGAIN/.test(text)) return 'The host name was not found';
    if (/EHOSTUNREACH|ENETUNREACH/.test(text)) return 'The network cannot reach it';
    if (/certificate/i.test(text)) return 'The certificate is not trusted';
    if (/invalid token/i.test(text)) return 'The API token was not accepted';
    const status = /^HTTP (\d+)$/.exec(text);
    if (status) return `It answered with error ${status[1]}`;
    return 'It is not answering';
}

/** How long ago a timestamp was, the short way, or an empty string for a time that was never set. */
export function relativeTime(isoStr) {
    const at = new Date(isoStr).getTime();
    if (!(at > 0)) return '';
    const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ' + (m % 60) + 'm';
    return Math.floor(h / 24) + 'd';
}

/** A link target that is safe to put in an href. */
export function safeUrl(url) {
    try {
        const p = new URL(url);
        return p.protocol === 'http:' || p.protocol === 'https:' ? url : '#';
    } catch (_) {
        return '#';
    }
}
