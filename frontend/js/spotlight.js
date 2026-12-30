'use strict';

/**
 * The client spotlight.
 *
 * A panel that shows what one client is asking for: how much, how much of it
 * is blocked, when, and which names. It reads the queries the page has already
 * received, so opening it sends nothing to the DNS servers.
 */

import { escapeHtml, formatNumber, formatMs } from './helpers.js';
import { describe, timeline, FLOW_WINDOW_MS } from './flow-data.js';

const Spotlight = (() => {
    const BARS = 20;
    const REFRESH_MS = 1000;

    let context = null;
    let panel = null;
    let client = null;
    let timer = null;
    let returnFocus = null;

    function stat(label, value, color) {
        return `<div class="stat-mini"><span class="stat-mini-label">${label}</span><span class="stat-mini-value ${color}">${value}</span></div>`;
    }

    function share(part, total) {
        return total ? Math.round((part / total) * 100) + '%' : '--';
    }

    function bars(flow) {
        const slots = timeline(flow, Date.now(), FLOW_WINDOW_MS / BARS, BARS);
        const max = Math.max(1, ...slots.map(s => s.total));
        return slots
            .map(s => {
                const title = `${s.total} queries, ${s.blocked} blocked`;
                const height = s.total ? Math.max(4, (s.total / max) * 100) : 0;
                const blocked = s.total ? (s.blocked / s.total) * 100 : 0;
                return `<span class="spotlight-slot" title="${title}"><span class="spotlight-bar" style="height:${height}%"><span style="height:${blocked}%"></span></span></span>`;
            })
            .join('');
    }

    function names(list, color, empty) {
        if (!list.length) return `<div class="spotlight-empty">${empty}</div>`;
        const max = list[0][1];
        return list
            .map(
                ([name, n]) =>
                    `<div class="spotlight-name"><span title="${escapeHtml(name)}">${escapeHtml(name)}</span><div class="top-bar"><div class="top-bar-fill ${color}" style="width:${(n / max) * 100}%"></div></div><span class="top-hits">${n}</span></div>`,
            )
            .join('');
    }

    function render() {
        const flow = context.queries().filter(q => q.client === client);
        const all = describe(flow, 5);
        const blocked = describe(
            flow.filter(q => q.outcome === 'Blocked'),
            5,
        );
        const hour = context.lastHour(client);
        const name = context.nameOf(client);

        panel.querySelector('.server-card-name').textContent = name;
        panel.querySelector('.spotlight-address').textContent = name === client ? '' : client;
        panel.querySelector('.spotlight-body').innerHTML =
            '<div class="spotlight-stats">' +
            stat('Last hour', hour == null ? '--' : formatNumber(hour), 'blue') +
            stat('Last 10 min', formatNumber(all.total), 'blue') +
            stat('Blocked', share(all.blocked, all.total), 'red') +
            stat('Cached', share(all.cached, all.total), 'teal') +
            stat('Mean RTT', formatMs(all.meanRtt), 'pur') +
            `</div><h3 class="card-title">Last 10 minutes</h3><div class="spotlight-timeline">${bars(flow)}</div>` +
            `<h3 class="card-title">Busiest domains</h3>${names(all.busiest, 'blue', 'No queries seen yet')}` +
            `<h3 class="card-title">Blocked domains</h3>${names(blocked.busiest, 'red', 'Nothing blocked')}` +
            '<p class="block-list-count-note">The last hour comes from Top Stats. The rest covers what this page has received since it was opened, up to 10 minutes back.</p>';
    }

    function onKey(e) {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        close();
    }

    function onPointer(e) {
        if (panel && !panel.contains(e.target)) close();
    }

    function open(address) {
        close();
        client = address;
        returnFocus = document.activeElement;
        panel = document.createElement('aside');
        panel.className = 'spotlight';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'Client activity');
        panel.innerHTML =
            '<div class="spotlight-header"><div><div class="server-card-name"></div><div class="spotlight-address"></div></div>' +
            '<button class="changelog-close" type="button" title="Close">&Cross;</button></div>' +
            '<div class="spotlight-body"></div><div class="spotlight-actions">' +
            '<button class="search-btn" type="button" data-action="feed">Filter live feed</button>' +
            '<button class="search-btn" type="button" data-action="flow">Follow on live flow</button></div>';
        panel.querySelector('.changelog-close').addEventListener('click', close);
        panel.querySelector('.spotlight-actions').addEventListener('click', e => {
            const action = e.target.closest('[data-action]')?.dataset.action;
            if (!action) return;
            const target = client;
            close();
            if (action === 'feed') context.filterFeed(target);
            else context.follow(target);
        });
        render();
        // Only the full screen element is visible while there is one.
        (document.fullscreenElement || document.body).appendChild(panel);
        panel.querySelector('.changelog-close').focus();
        timer = setInterval(render, REFRESH_MS);
        // On the window, so it is heard before the filters on the page clear themselves.
        window.addEventListener('keydown', onKey, true);
        document.addEventListener('pointerdown', onPointer, true);
    }

    function close() {
        if (!panel) return;
        clearInterval(timer);
        window.removeEventListener('keydown', onKey, true);
        document.removeEventListener('pointerdown', onPointer, true);
        panel.remove();
        panel = null;
        if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
        returnFocus = null;
    }

    function init(opts) {
        context = opts;
    }

    return { init, open, close };
})();

export { Spotlight };
