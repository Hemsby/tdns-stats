'use strict';

/**
 * The dashboard.
 *
 * Opens the event stream, keeps the state the messages bring in, and draws
 * the cards, the tabs, the top lists and the theme switcher from it.
 */

import { Log } from './log.js';
import { Feed } from './feed.js';
import { Selection } from './selection.js';
import { Charts } from './charts.js';
import { Blocklists } from './blocklists.js';
import { FlowMap } from './flowmap.js';
import { Spotlight } from './spotlight.js';
import { Palette } from './palette.js';
import { Counters } from './counters.js';
import { highlights, seriesOf } from './highlights.js';
import {
    escapeHtml,
    formatNumber,
    formatPercent,
    formatMs,
    formatMsBare,
    relativeTime,
    offlineReason,
    safeUrl,
    normalizeClient,
    normalizeDomain,
    sparkPath,
    CLIENT_ICON,
    CLUSTER_KEY,
    FOLLOW_CHART_KEY,
} from './helpers.js';

const TOP_BLOCKLIST_ICON =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M8 1.5 2.5 3.4v4.2c0 3.1 2.2 5.8 5.5 7 3.3-1.2 5.5-3.9 5.5-7V3.4L8 1.5z"/></svg>';

// A server with a cross on it.
const OFFLINE_ICON =
    '<svg class="offline-icon" viewBox="0 0 72 60" aria-hidden="true"><g class="offline-icon-server"><rect x="6" y="6" width="54" height="19" rx="4"/><rect x="6" y="31" width="54" height="19" rx="4"/><path d="M15 15.5h.01M23 15.5h.01M15 40.5h.01M23 40.5h.01"/><path d="M38 15.5h13M38 40.5h6"/></g><circle class="offline-icon-badge" cx="57" cy="45" r="12"/><path class="offline-icon-cross" d="m52.5 40.5 9 9m0-9-9 9"/></svg>';

// ---- Message state ---------------------------------------------------------------
// The decisions the messages from the server make, kept apart from the drawing
// so they can be read (and checked) on their own.

/**
 * The servers a stats message names, without the cluster.
 *
 * The cluster is not a server of its own: it is the aggregate of the servers
 * that run one, so it is left out of the list of servers.
 */
function serverNamesOf(nodes) {
    return Object.keys(nodes || {}).filter(name => name !== CLUSTER_KEY);
}

function isClusterState(nodes) {
    return !!(nodes && nodes[CLUSTER_KEY]);
}

function defaultTabFor(names, isCluster) {
    return isCluster ? CLUSTER_KEY : names[0] || null;
}

function isAggregateTab(tab) {
    return tab === CLUSTER_KEY || tab === 'all';
}

/**
 * The server the top lists show: the one they were told to follow, or the
 * server the chart is showing.
 */
function effectiveTopServer(topServer, chartServer) {
    return topServer === FOLLOW_CHART_KEY ? chartServer : topServer;
}

/**
 * What each server says about the query log app it logs with.
 *
 * The feed shows this: a server that was reached but whose query log app was
 * never found is not the same as a server that is quiet.
 */
function queryLogStatusOf(nodes) {
    const status = {};
    for (const name of serverNamesOf(nodes)) {
        const node = nodes[name] || {};
        status[name] = {
            queryLogsApp: node.queryLogsApp || null,
            queryLogsAppName: node.queryLogsAppName || null,
            queryLogsLookupFailed: !!node.queryLogsLookupFailed,
        };
    }
    return status;
}

function rangeCacheKey(server, range) {
    return server + ':' + range;
}

function viewerCount(data) {
    return Math.max(0, Number(data?.count) || 0);
}

function isUpdating(status) {
    return status === 'updating' || status === 'reconnecting';
}

/**
 * The update status after a message from the server.
 *
 * Every open page gets these messages, so they must not disturb a page that is
 * already following a running update.
 */
function nextUpdateStatus(current, data) {
    if (data.error) return 'failed';
    if (isUpdating(current)) return current;
    return data.status || null;
}

const App = (() => {
    const state = {
        nodes: {},
        top: {},
        perf: {},
        rttSeries: {}, // mean recursive RTT history per server + __cluster, for the chart overlay
        rttOverlay: false,
        rangeCache: {}, // keyed by "server:type" for non-LiveHour fetches
        serverNames: [],
        serverColorMap: {},
        colorMap: {},
        activeTab: null,
        chartServer: null,
        topServer: null,
        topTab: 'domains',
        feedServer: 'all',
        feedFilters: new Set(),
        feedPaused: false,
        lastFeedEvent: null,
        timeRange: 'LastHour',
        connected: false,
        dashboardViewers: 0,
        lastUpdated: null,
        isCluster: false,
        updateStatus: null,
        updateError: null,
        updaterEnabled: false,
        domainSearchServer: 'all',
        blockedLookup: false,
        changelogHtml: null,
    };

    let es = null;
    let streamId = ''; // tells the server which page a watch request comes from

    // ---- Event stream ----------------------------------------------------------------
    let reconnectTimer = null;
    let connectTimeout = null;
    let stalenessTimer = null;
    let currentReconnectDelay = 3000;
    let lastConnectAttempt = 0;
    let lastMessageAt = 0;

    function updateInProgress() {
        return isUpdating(state.updateStatus);
    }

    function clearReconnectTimer() {
        if (!reconnectTimer) return;
        clearInterval(reconnectTimer);
        reconnectTimer = null;
    }

    function clearConnectionTimers() {
        if (connectTimeout) {
            clearTimeout(connectTimeout);
            connectTimeout = null;
        }
        if (stalenessTimer) {
            clearInterval(stalenessTimer);
            stalenessTimer = null;
        }
    }

    function closeEventSource() {
        if (!es) return;
        es.close();
        es = null;
    }

    function reconnectWithCountdown(delayMs) {
        clearReconnectTimer();

        currentReconnectDelay = delayMs;
        let secondsLeft = Math.ceil(delayMs / 1000);

        function updateCountdown() {
            const statusEl = document.getElementById('lastUpdated');
            if (statusEl) statusEl.textContent = `Reconnecting in ${secondsLeft}s...`;
            secondsLeft--;

            if (secondsLeft < 0) {
                clearInterval(reconnectTimer);
                reconnectTimer = null;
                connect();
            }
        }

        updateCountdown();
        reconnectTimer = setInterval(updateCountdown, 1000);
    }

    async function connect() {
        // Cooldown: prevent rapid cycling (at most once every 2 seconds).
        const now = Date.now();
        if (now - lastConnectAttempt < 2000) {
            Log.debug('[stream] connect attempt blocked by cooldown');
            return;
        }
        lastConnectAttempt = now;

        closeEventSource();
        clearConnectionTimers();
        clearReconnectTimer();

        state.connected = false;
        lastMessageAt = Date.now();

        try {
            await fetch('/api/session');
        } catch (e) {
            Log.debug('[stream] session handshake failed:', e);
            reconnectWithCountdown(3000);
            return;
        }

        streamId = Math.random().toString(36).slice(2);
        es = new EventSource('/api/stream?id=' + streamId);

        // Timeout: if we do not get connected within 5 seconds, retry.
        connectTimeout = setTimeout(() => {
            if (!state.connected && es) {
                Log.debug('[stream] connection timeout, retrying...');
                closeEventSource();
                clearConnectionTimers();
                reconnectWithCountdown(currentReconnectDelay);
            }
        }, 5000);

        stalenessTimer = setInterval(() => {
            if (updateInProgress()) return;

            if (Date.now() - lastMessageAt > 60000) {
                Log.debug('[stream] connection stale (60s), restarting...');
                setConnDot('error');
                state.connected = false;
                closeEventSource();
                clearConnectionTimers();
                reconnectWithCountdown(3000);
            }
        }, 20000);

        es.onopen = () => {
            if (connectTimeout) {
                clearTimeout(connectTimeout);
                connectTimeout = null;
            }
            state.connected = true;
            setConnDot('connected');
            document.getElementById('lastUpdated').textContent = 'Connected';
            watchTopServer();
        };

        es.onerror = err => {
            console.error('[stream] stream error:', err);
            clearConnectionTimers();
            state.connected = false;
            setConnDot('error');
            closeEventSource();

            // If an update is in progress, pollHealth handles the reconnection via reload.
            if (updateInProgress()) {
                showRestarting();
                return;
            }

            reconnectWithCountdown(3000);
        };

        es.onmessage = evt => {
            lastMessageAt = Date.now();
            let msg;
            try {
                msg = JSON.parse(evt.data);
            } catch (_) {
                return;
            }
            handleMessage(msg);
        };
    }

    function handleMessage(msg) {
        if (msg.type === 'stats') {
            state.nodes = msg.data;
            state.lastUpdated = new Date();

            const names = serverNamesOf(state.nodes);
            Feed.setServerStatus(queryLogStatusOf(state.nodes));
            const wasCluster = state.isCluster;
            state.isCluster = isClusterState(state.nodes);

            if (names.length > 0 && (state.serverNames.join(',') !== names.join(',') || wasCluster !== state.isCluster)) {
                state.serverNames = names;
                updateServerDisplay();
                const defaultTab = defaultTabFor(names, state.isCluster);
                if (!state.activeTab) state.activeTab = defaultTab;
                const chartFallback = defaultTabFor(names, state.isCluster);
                if (!state.chartServer) state.chartServer = chartFallback;
                const isAggregate = isAggregateTab(state.activeTab);
                if (!state.topServer) {
                    state.topServer = isAggregate ? FOLLOW_CHART_KEY : state.activeTab;
                }
                // A server chosen for the feed stays chosen while it is still there.
                if (!isAggregate) state.feedServer = state.activeTab;
                else if (!names.includes(state.feedServer)) state.feedServer = 'all';
                // Initialize the feed panel data-tab-type based on the feed's own dropdown.
                const fp = document.getElementById('feedPanel');
                if (fp) fp.dataset.tabType = state.feedServer === 'all' ? 'aggregate' : 'single';
                buildServerUI();
                FlowMap.setScope(isAggregateTab(state.activeTab) ? null : state.activeTab);
                renderPerfCards(); // Show the placeholders immediately on the first server discovery.

                // Populate the chart and top list data immediately, without waiting for the first poll.
                watchTopServer();
                refreshChart();
                refreshTopLists();
            }

            updateFlowServers();
            renderHighlights();
            renderClusterCards();
            renderServerIndicators();
            updateLastUpdated();
            // Only push live chart updates when on LastHour (SSE data is always LastHour)
            if (state.timeRange === 'LastHour') {
                Charts.update(state.nodes, state.chartServer, getDatasetMode(), buildChartOpts());
            }
        } else if (msg.type === 'feed') {
            state.lastFeedEvent = Date.now();
            setFeedStall(false);
            FlowMap.add(msg.server, Feed.add(msg.server, msg.data, !!msg.cursorReset), !!msg.cursorReset);
            Feed.scheduleRender(state.feedServer, state.feedFilters);
        } else if (msg.type === 'top') {
            state.top[msg.server] = msg.data;
            FlowMap.addClientNames(msg.data.clients);
            const effectiveTop = effectiveTopServer(state.topServer, state.chartServer);
            if (msg.server === effectiveTop && state.timeRange === 'LastHour') renderTopLists();
        } else if (msg.type === 'perf') {
            state.perf[msg.server] = msg.data;
            if (state.activeTab === msg.server) {
                renderClusterCards();
            } else {
                renderPerfCards();
            }
        } else if (msg.type === 'perf-series') {
            state.rttSeries[msg.server] = Array.isArray(msg.data) ? msg.data : [];
            if (state.rttOverlay && state.timeRange === 'LastHour' && msg.server === state.chartServer) {
                Charts.update(state.nodes, state.chartServer, getDatasetMode(), buildChartOpts());
            }
        } else if (msg.type === 'update-status') {
            handleUpdateStatus(msg.data);
        } else if (msg.type === 'viewer-count') {
            state.dashboardViewers = viewerCount(msg.data);
            renderDashboardViewers();
        } else if (msg.type === 'range-dashboard') {
            const key = rangeCacheKey(msg.server, msg.range);
            state.rangeCache[key] = msg.data;
            if (msg.range === 'LastDay') renderHighlights();
            if (state.timeRange === msg.range && state.chartServer === msg.server) {
                hideRangeLoading();
                Charts.updateFromData(msg.data, getDatasetMode());
            }
            if (msg.range === state.timeRange && isCardServerVisible(msg.server)) {
                renderClusterCards();
            }
        } else if (msg.type === 'range-top') {
            FlowMap.addClientNames(msg.data.clients);
            const prefix = rangeCacheKey(msg.server, msg.range) + ':';
            state.rangeCache[prefix + 'TopDomains'] = { topDomains: msg.data.domains || [] };
            state.rangeCache[prefix + 'TopBlockedDomains'] = { topBlockedDomains: msg.data.blocked || [] };
            state.rangeCache[prefix + 'TopClients'] = { topClients: msg.data.clients || [] };
            const effectiveTop = effectiveTopServer(state.topServer, state.chartServer);
            if (state.timeRange === msg.range && msg.server === effectiveTop) {
                refreshTopLists();
            }
        }
    }

    // ---- Server UI (tabs + selects) --------------------------------------------------
    function buildServerUI() {
        state.colorMap = buildColorMap();
        Feed.setColors(state.colorMap);
        buildTabs();
        buildSelects();
    }

    function getElement(id) {
        return document.getElementById(id);
    }

    function populateSelect(id, options, selectedValue) {
        const sel = getElement(id);
        if (!sel) return;
        sel.innerHTML = '';
        for (const option of options) {
            const opt = document.createElement('option');
            opt.value = option.value;
            opt.textContent = option.label;
            sel.appendChild(opt);
        }
        if (selectedValue != null) sel.value = selectedValue;
        syncCustomSelect(id);
    }

    // ---- Custom dropdown for <select> elements ---------------------------------------
    function initCustomSelect(id) {
        const sel = getElement(id);
        if (!sel || sel.dataset._cs) return;
        sel.dataset._cs = '1';

        const wrapper = document.createElement('div');
        wrapper.className = 'custom-select';
        wrapper.dataset.cs = id;

        const trigger = document.createElement('button');
        trigger.className = 'custom-select-trigger';
        trigger.type = 'button';

        const valueSpan = document.createElement('span');
        valueSpan.className = 'custom-select-value';

        const arrow = document.createElement('span');
        arrow.className = 'custom-select-arrow';
        arrow.innerHTML =
            '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M3.5 5 L8 10 L12.5 5 L13.9 6.4 L8 11.7 L2.1 6.4 Z"/></svg>';

        trigger.appendChild(valueSpan);
        trigger.appendChild(arrow);

        const dropdown = document.createElement('div');
        dropdown.className = 'custom-select-dropdown';
        dropdown.hidden = true;

        const sizing = document.createElement('div');
        sizing.className = 'custom-select-sizing';
        const sizingInner = document.createElement('div');
        sizingInner.className = 'custom-select-sizing-inner';
        const sizingArrow = arrow.cloneNode(true);
        sizingArrow.className = 'custom-select-sizing-arrow';
        sizing.appendChild(sizingInner);
        sizing.appendChild(sizingArrow);

        wrapper.appendChild(trigger);
        wrapper.appendChild(dropdown);
        wrapper.appendChild(sizing);
        sel.parentNode.insertBefore(wrapper, sel.nextSibling);

        if (sel.hidden) wrapper.hidden = true;
        sel.style.display = 'none';

        syncCustomSelect(id);

        trigger.addEventListener('click', e => {
            e.stopPropagation();
            const opening = dropdown.hidden;
            if (opening) closeAllCustomSelects();
            dropdown.hidden = !opening;
            wrapper.classList.toggle('open', opening);
        });

        dropdown.addEventListener('click', e => {
            e.stopPropagation();
            const opt = e.target.closest('.custom-select-opt');
            if (!opt) return;
            const val = opt.dataset.value;
            if (sel.value !== val) {
                sel.value = val;
                sel.dispatchEvent(new Event('change', { bubbles: true }));
            }
            dropdown.hidden = true;
            wrapper.classList.remove('open');
            syncCustomSelect(id);
        });

        if (!document._csInitialized) {
            document._csInitialized = true;
            document.addEventListener('click', closeAllCustomSelects);
        }
    }

    function syncCustomSelect(id) {
        const sel = getElement(id);
        if (!sel || !sel.dataset._cs) return;
        const wrapper = document.querySelector(`.custom-select[data-cs="${id}"]`);
        if (!wrapper) return;

        const menu = wrapper.querySelector('.custom-select-dropdown');
        menu.innerHTML = '';
        const sizingInner = wrapper.querySelector('.custom-select-sizing-inner');
        sizingInner.innerHTML = '';
        for (const opt of sel.options) {
            const btn = document.createElement('button');
            btn.className = 'custom-select-opt' + (opt.selected ? ' selected' : '');
            btn.type = 'button';
            btn.textContent = opt.textContent;
            btn.dataset.value = opt.value;
            menu.appendChild(btn);

            const span = document.createElement('span');
            span.textContent = opt.textContent;
            sizingInner.appendChild(span);
        }

        wrapper.querySelector('.custom-select-value').textContent = sel.options[sel.selectedIndex]?.textContent || '';
    }

    function closeAllCustomSelects() {
        document.querySelectorAll('.custom-select-dropdown').forEach(d => {
            d.hidden = true;
            d.closest('.custom-select').classList.remove('open');
        });
    }

    function serverColor(key) {
        if (!key) return '';
        if (key === 'all' || key === CLUSTER_KEY) return 'blue';
        return state.colorMap[key] || '';
    }

    function buildTabs() {
        const nav = document.getElementById('serverTabs');
        nav.innerHTML = '';

        if (state.isCluster) {
            nav.appendChild(makeTab('Cluster', CLUSTER_KEY));
        } else {
            nav.appendChild(makeTab('All Servers', 'all'));
        }

        for (const name of state.serverNames) {
            nav.appendChild(makeTab(name, name));
        }

        const validKeys = [state.isCluster ? CLUSTER_KEY : 'all', ...state.serverNames];
        if (!validKeys.includes(state.activeTab)) {
            state.activeTab = validKeys[0];
        }

        nav.querySelectorAll('.server-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.key === state.activeTab));
    }

    function makeTab(label, key) {
        const btn = document.createElement('button');
        btn.className = 'server-tab-btn' + (state.activeTab === key ? ' active' : '');
        btn.dataset.key = key;

        const color = serverColor(key);
        if (color) {
            const dot = document.createElement('span');
            dot.className = 'server-tab-dot ' + color;
            btn.appendChild(dot);
        }
        btn.appendChild(document.createTextNode(label));
        btn.addEventListener('click', () => setActiveTab(key));
        return btn;
    }

    function setActiveTab(key) {
        state.activeTab = key;

        if (key === CLUSTER_KEY) {
            state.chartServer = CLUSTER_KEY;
            state.topServer = FOLLOW_CHART_KEY;
            state.feedServer = 'all';
        } else if (key === 'all') {
            state.chartServer = state.serverNames[0] || null;
            state.topServer = FOLLOW_CHART_KEY;
            state.feedServer = 'all';
        } else {
            state.chartServer = key;
            state.topServer = key;
            state.feedServer = key;
        }

        document.querySelectorAll('.server-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.key === key));
        // Set the data-tab-type on the feed panel for responsive feed column visibility.
        const feedPanel = document.getElementById('feedPanel');
        if (feedPanel) {
            feedPanel.dataset.tabType = state.feedServer === 'all' ? 'aggregate' : 'single';
        }
        FlowMap.setScope(isAggregateTab(key) ? null : key);
        updateServerDisplay();
        toggleServerSelects();
        syncSelects();
        loadAndApplyFeedFilters();
        renderHighlights();
        renderClusterCards();
        watchTopServer();
        refreshChart();
        refreshTopLists();
        renderPerfCards();
        Feed.render(state.feedServer, state.feedFilters);
    }

    function buildColorMap() {
        const fallback = ['blue', 'green', 'ora', 'pur', 'teal', 'yel'];
        const map = {};
        state.serverNames.forEach((name, i) => {
            map[name] = state.serverColorMap[name] || fallback[i % fallback.length];
        });
        return map;
    }

    function buildSelects() {
        const clusterOption = state.isCluster ? [{ value: CLUSTER_KEY, label: 'Cluster (aggregate)' }] : [];
        const serverOptions = state.serverNames.map(n => ({ value: n, label: n }));

        populateSelect('chartServerSelect', [...clusterOption, ...serverOptions], state.chartServer);
        injectSelDot('chartServerSelect');

        const followOption = [{ value: FOLLOW_CHART_KEY, label: 'Follow chart' }];
        const topSelected = state.topServer === FOLLOW_CHART_KEY ? FOLLOW_CHART_KEY : state.topServer;
        populateSelect('topServerSelect', [...followOption, ...clusterOption, ...serverOptions], topSelected);
        injectSelDot('topServerSelect');

        populateSelect('feedServerSelect', [{ value: 'all', label: 'All servers' }, ...serverOptions], state.feedServer);
        injectSelDot('feedServerSelect');

        buildDomainSearchSelect();

        toggleServerSelects();
        syncSelects();
        addSelectListeners();

        initCustomSelect('timeRangeSelect');
        // The browser form-restore may update the select after App.init() reads it.
        const trSel = document.getElementById('timeRangeSelect');
        if (trSel && state.timeRange !== trSel.value) {
            state.timeRange = trSel.value;
            updateChartHeading();
        }
        initCustomSelect('chartServerSelect');
        initCustomSelect('chartDatasetSelect');
        initCustomSelect('topServerSelect');
        initCustomSelect('feedServerSelect');
        initCustomSelect('domainSearchServerSelect');
    }

    function buildDomainSearchSelect() {
        const preferred = state.domainSearchServer || 'all';
        const options = state.isCluster ? [{ value: CLUSTER_KEY, label: 'Cluster (all nodes)' }] : [{ value: 'all', label: 'All servers' }];

        for (const n of state.serverNames) options.push({ value: n, label: n });

        const selected = options.some(o => o.value === preferred) ? preferred : options[0]?.value || 'all';

        populateSelect('domainSearchServerSelect', options, selected);
        state.domainSearchServer = selected;
        Blocklists.updateScope();

        const sel = document.getElementById('domainSearchServerSelect');
        if (sel) sel.hidden = state.serverNames.length <= 1;
    }

    function injectSelDot(selectId) {
        const sel = document.getElementById(selectId);
        if (!sel) return;
        const dotId = selectId + 'Dot';
        if (!document.getElementById(dotId)) {
            const dot = document.createElement('span');
            dot.id = dotId;
            dot.className = 'selected-dot';
            sel.parentNode.insertBefore(dot, sel);
        }
    }

    function updateSelDot(selectId, key) {
        const dot = document.getElementById(selectId + 'Dot');
        if (!dot) return;
        const effectiveKey = selectId === 'topServerSelect' && key === FOLLOW_CHART_KEY ? state.chartServer : key;
        const color = serverColor(effectiveKey);
        dot.className = 'selected-dot' + (color ? ' ' + color : '');
    }

    function syncSelects() {
        const cs = document.getElementById('chartServerSelect');
        if (cs) {
            cs.value = state.chartServer || '';
            updateSelDot('chartServerSelect', state.chartServer);
            syncCustomSelect('chartServerSelect');
        }
        const ts = document.getElementById('topServerSelect');
        if (ts) {
            ts.value = state.topServer || '';
            updateSelDot('topServerSelect', state.topServer);
            syncCustomSelect('topServerSelect');
        }
        const fs = document.getElementById('feedServerSelect');
        if (fs) {
            fs.value = state.feedServer;
            updateSelDot('feedServerSelect', state.feedServer);
            syncCustomSelect('feedServerSelect');
        }
    }

    function toggleServerSelects() {
        const isSingle = state.activeTab !== CLUSTER_KEY && state.activeTab !== 'all';
        ['chartServerSelect', 'topServerSelect', 'feedServerSelect'].forEach(id => {
            const sel = document.getElementById(id);
            if (sel) sel.hidden = isSingle;
            const dot = document.getElementById(id + 'Dot');
            if (dot) dot.hidden = isSingle;
            const custom = document.querySelector(`.custom-select[data-cs="${id}"]`);
            if (custom) custom.hidden = isSingle;
        });
    }

    /** Tells the server whose top lists this page shows, so it keeps the longer ranges of them fresh. */
    function watchTopServer() {
        const name = effectiveTopServer(state.topServer, state.chartServer);
        if (!name) return;
        fetch(`/api/watch-server?server=${encodeURIComponent(name)}&id=${streamId}`).catch(() => {});
    }

    function loadAndApplyFeedFilters() {
        state.feedFilters = loadFeedFilters(state.feedServer);
        document.querySelectorAll('.feed-filter-check').forEach(cb => {
            cb.checked = state.feedFilters.has(cb.value);
        });
    }

    let listenersAdded = false;
    function addSelectListeners() {
        if (listenersAdded) return;
        listenersAdded = true;

        const el = id => document.getElementById(id);

        el('timeRangeSelect') &&
            (el('timeRangeSelect').onchange = e => {
                state.timeRange = e.target.value;
                updateChartHeading();
                refreshChart();
                refreshTopLists();
                renderClusterCards();
            });
        el('chartServerSelect') &&
            (el('chartServerSelect').onchange = e => {
                state.chartServer = e.target.value;
                updateSelDot('chartServerSelect', state.chartServer);
                watchTopServer();
                refreshChart();
                if (state.topServer === FOLLOW_CHART_KEY) {
                    updateSelDot('topServerSelect', state.topServer);
                    refreshTopLists();
                }
            });
        el('chartDatasetSelect') &&
            (el('chartDatasetSelect').onchange = () => {
                refreshChart();
            });
        const rttToggle = el('chartRttToggle');
        if (rttToggle) {
            state.rttOverlay = localStorage.getItem('tdns-chart-rtt') === '1';
            rttToggle.checked = state.rttOverlay;
            rttToggle.onchange = () => {
                state.rttOverlay = rttToggle.checked;
                localStorage.setItem('tdns-chart-rtt', state.rttOverlay ? '1' : '0');
                refreshChart();
            };
        }

        el('topServerSelect') &&
            (el('topServerSelect').onchange = e => {
                state.topServer = e.target.value;
                updateSelDot('topServerSelect', state.topServer);
                watchTopServer();
                refreshTopLists();
            });
        el('feedServerSelect') &&
            (el('feedServerSelect').onchange = e => {
                state.feedServer = e.target.value;
                updateSelDot('feedServerSelect', state.feedServer);
                const fp = el('feedPanel');
                if (fp) fp.dataset.tabType = state.feedServer === 'all' ? 'aggregate' : 'single';
                loadAndApplyFeedFilters();
                Feed.render(state.feedServer, state.feedFilters);
            });
        el('domainSearchServerSelect') &&
            (el('domainSearchServerSelect').onchange = e => {
                state.domainSearchServer = e.target.value;
                Blocklists.updateScope();
            });
        loadAndApplyFeedFilters();

        const feedFilterBtn = el('feedFilterBtn');
        const feedFilterMenu = el('feedFilterMenu');
        if (feedFilterBtn) {
            feedFilterBtn.addEventListener('click', () => {
                feedFilterMenu.hidden = !feedFilterMenu.hidden;
            });
        }
        document.addEventListener('click', e => {
            if (feedFilterMenu && !feedFilterMenu.contains(e.target) && feedFilterBtn && !feedFilterBtn.contains(e.target)) {
                feedFilterMenu.hidden = true;
            }
        });
        document.querySelectorAll('.feed-filter-check').forEach(cb => {
            cb.addEventListener('change', e => {
                if (e.target.checked) {
                    state.feedFilters.add(e.target.value);
                } else {
                    state.feedFilters.delete(e.target.value);
                }
                saveFeedFilters(state.feedServer, state.feedFilters);
                Feed.render(state.feedServer, state.feedFilters);
            });
        });
        el('feedFilterAll') &&
            el('feedFilterAll').addEventListener('click', () => {
                document.querySelectorAll('.feed-filter-check').forEach(cb => {
                    cb.checked = true;
                    state.feedFilters.add(cb.value);
                });
                saveFeedFilters(state.feedServer, state.feedFilters);
                Feed.render(state.feedServer, state.feedFilters);
            });
        el('feedFilterNone') &&
            el('feedFilterNone').addEventListener('click', () => {
                state.feedFilters.clear();
                document.querySelectorAll('.feed-filter-check').forEach(cb => {
                    cb.checked = false;
                });
                saveFeedFilters(state.feedServer, state.feedFilters);
                Feed.render(state.feedServer, state.feedFilters);
            });

        const ICON_PAUSE =
            '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M5.5 3.5A1.5 1.5 0 017 5v6a1.5 1.5 0 01-3 0V5a1.5 1.5 0 011.5-1.5zm5 0A1.5 1.5 0 0112 5v6a1.5 1.5 0 01-3 0V5a1.5 1.5 0 011.5-1.5z"/></svg>';
        const ICON_PLAY =
            '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M10.804 8L5 4.633v6.734L10.804 8zm.792-.696a.802.802 0 010 1.392l-6.363 3.692C4.713 12.69 4 12.345 4 11.692V4.308c0-.653.713-.998 1.233-.696l6.363 3.692z"/></svg>';

        el('feedPauseBtn') &&
            el('feedPauseBtn').addEventListener('click', () => {
                state.feedPaused = !state.feedPaused;
                Feed.setPaused(state.feedPaused);
                const btn = el('feedPauseBtn');
                btn.classList.toggle('paused', state.feedPaused);
                btn.innerHTML = state.feedPaused ? ICON_PLAY : ICON_PAUSE;
                btn.title = state.feedPaused ? 'Resume live feed' : 'Pause live feed';
            });
        document.querySelectorAll('.tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                state.topTab = btn.dataset.tab;
                Selection.setTab(state.topTab);
                document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
                refreshTopLists();
            });
        });

        initDomainSearch();
    }

    function initDomainSearch() {
        const form = document.getElementById('domainSearchForm');
        if (!form || form.dataset.ready === 'true') return;
        form.dataset.ready = 'true';
        form.addEventListener('submit', e => {
            e.preventDefault();
            searchDomainCache();
        });
        const clearBtn = document.getElementById('clearResultsBtn');
        if (clearBtn && !clearBtn.dataset.ready) {
            clearBtn.dataset.ready = 'true';
            clearBtn.addEventListener('click', e => {
                e.preventDefault();
                clearDomainSearchResults();
            });
        }
    }

    // The number of the newest cache search. The answer of an older one is ignored.
    let cacheSearchRun = 0;

    function clearDomainSearchResults() {
        cacheSearchRun++;
        const btn = document.querySelector('#domainSearchForm .search-btn');
        if (btn) btn.disabled = false;
        const input = document.getElementById('domainSearchInput');
        const serverSel = document.getElementById('domainSearchServerSelect');
        const summary = document.getElementById('domainSearchSummary');
        const results = document.getElementById('domainSearchResults');
        const blockedSection = document.getElementById('blockedLookupResults');
        const checkbox = document.getElementById('blockedResultCheckbox');

        if (input) input.value = '';
        if (checkbox) {
            checkbox.checked = false;
            state.blockedLookup = false;
        }
        if (summary) {
            summary.className = 'domain-search-summary no-data';
            summary.textContent = 'Enter a domain to inspect DNS cache.';
        }
        if (results) results.innerHTML = '';
        if (blockedSection) blockedSection.innerHTML = '';
        if (serverSel) {
            serverSel.value = state.domainSearchServer || 'all';
            syncCustomSelect('domainSearchServerSelect');
        }
    }

    async function searchDomainCache() {
        const input = document.getElementById('domainSearchInput');
        const serverSel = document.getElementById('domainSearchServerSelect');
        const blockedSection = document.getElementById('blockedLookupResults');
        const summary = document.getElementById('domainSearchSummary');
        const results = document.getElementById('domainSearchResults');
        const btn = document.querySelector('#domainSearchForm .search-btn');
        if (!input || !summary || !results) return;

        const rawDomain = input.value.trim();
        if (!rawDomain) return;
        if (rawDomain.startsWith('.') || rawDomain.endsWith('.')) {
            summary.className = 'domain-search-summary domain-search-error';
            summary.textContent = 'Domain cannot start or end with a dot';
            return;
        }
        if (rawDomain.includes('..')) {
            summary.className = 'domain-search-summary domain-search-error';
            summary.textContent = 'Domain cannot contain consecutive dots';
            return;
        }

        const domain = rawDomain.toLowerCase();
        const run = ++cacheSearchRun;

        state.domainSearchServer = serverSel?.value || state.domainSearchServer || 'all';
        state.blockedLookup = document.getElementById('blockedResultCheckbox')?.checked || false;
        summary.className = 'domain-search-summary no-data';
        summary.textContent = 'Searching cache...';
        results.innerHTML = '';
        if (blockedSection) blockedSection.innerHTML = '';
        if (btn) btn.disabled = true;

        try {
            const url = `/api/cache/search?domain=${encodeURIComponent(domain)}&server=${encodeURIComponent(state.domainSearchServer)}&blocked=${state.blockedLookup ? '1' : '0'}`;
            const res = await fetch(url, { cache: 'no-store' });
            const data = await res.json();
            if (run !== cacheSearchRun) return;
            if (!res.ok) throw new Error(data.error || 'Cache search failed');
            renderDomainCacheResults(data);
        } catch (e) {
            if (run !== cacheSearchRun) return;
            summary.className = 'domain-search-summary domain-search-error';
            summary.textContent = e.message || 'Cache search failed';
        } finally {
            if (btn && run === cacheSearchRun) btn.disabled = false;
        }
    }

    function renderDomainCacheResults(data) {
        const summary = document.getElementById('domainSearchSummary');
        const results = document.getElementById('domainSearchResults');
        const blockedSection = document.getElementById('blockedLookupResults');
        if (!summary || !results) return;

        const selectedServers = data.results || [];
        const cachedServers = selectedServers.filter(r => r.cached).map(r => r.server);
        const serverCountText = data.searchedAllNodes
            ? cachedServers.length + ' of ' + selectedServers.length + ' servers'
            : cachedServers.length
              ? '1 server'
              : '0 servers';

        const summaryClass = cachedServers.length ? 'domain-search-hit' : 'domain-search-miss';
        summary.className = 'domain-search-summary ' + summaryClass;
        summary.textContent = data.domain + ' is cached on ' + serverCountText + '.';

        if (blockedSection) {
            blockedSection.innerHTML =
                data.blockedLookup && data.blockedSummary ? Blocklists.blockedSummary(data.blockedSummary, data.domain) : '';
        }

        results.innerHTML = `<div class="domain-search-result-details"><div class="domain-search-target"><div><div class="domain-search-title">${escapeHtml(data.domain)}</div><div class="domain-search-meta">${serverCountText}</div></div><div class="domain-server-list">${cachedServers.map(server => `<span class="domain-server-pill">${escapeHtml(server)}</span>`).join('')}</div></div><div class="domain-search-node-list">${selectedServers.map(renderDomainCacheNode).join('')}</div></div>`;
    }

    function renderDomainCacheNode(node) {
        const statusClass = !node.ok ? 'domain-cache-node-error' : node.cached ? 'domain-cache-node-hit' : 'domain-cache-node-miss';
        const statusBadgeClass = !node.ok ? 'neutral' : node.cached ? 'success' : 'danger';
        const statusText = !node.ok ? 'Error' : node.cached ? 'Cached' : 'Not cached';
        const allRecords = collectCacheRecords(node);
        const records = allRecords.filter(r => !isDnssecRecordType(r.record));

        let body;
        if (!node.ok) {
            body = `<div class="domain-cache-empty">${escapeHtml(node.error || 'Unable to search this node')}</div>`;
        } else if (records.length > 0) {
            body = `<div class="domain-cache-table-wrap"><table class="domain-cache-table"><thead><tr><th>Type</th><th>Answer</th><th>TTL</th><th>Status</th></tr></thead><tbody>${records.map(renderDomainCacheRecord).join('')}</tbody></table></div>`;
        } else if (allRecords.length > 0) {
            body = '<div class="domain-cache-empty">Only DNSSEC records cached for this domain on this node.</div>';
        } else {
            body = '<div class="domain-cache-empty">Domain not cached on this node.</div>';
        }

        return `<article class="domain-cache-node ${statusClass}"><div class="domain-cache-node-head"><div class="domain-search-node-title"><span class="server-card-name">${escapeHtml(node.server)}</span>${node.domain && node.domain !== node.server ? `<span class="node-domain">${escapeHtml(node.domain)}</span>` : ''}</div><span class="status-badge ${statusBadgeClass}">${statusText}</span></div>${body}</article>`;
    }

    function collectCacheRecords(node) {
        const out = [];
        for (const z of node.zones || []) {
            const zoneName = z.name || z.zone || z.domain || '';
            for (const r of z.records || []) out.push({ zoneName, record: r });
        }
        for (const r of node.records || []) out.push({ zoneName: '', record: r });
        return out;
    }

    function renderDomainCacheRecord(item) {
        const r = item.record || {};
        const type = r.type || r.recordType || r.dnsResourceRecordType || '';
        const answer = recordValue(r);
        const ttl = getRecordTTL(r);
        const status = getSecurityStatus(r);
        const lastUsed = getRecordLastUsed(r);

        return `<tr><td>${escapeHtml(type)}</td><td>${escapeHtml(answer)}${lastUsed ? `<div class="record-meta">${escapeHtml(lastUsed)}</div>` : ''}</td><td>${escapeHtml(ttl)}</td><td>${escapeHtml(status)}</td></tr>`;
    }

    function recordValue(record) {
        const rData = record.rData;
        if (rData && typeof rData === 'object') {
            if (rData.value != null) return rData.value;
            const values = Object.values(rData).filter(v => v != null && typeof v !== 'object');
            if (values.length) return values.join(' ');
        }
        return record.value || record.data || record.text || record.address || record.exchange || JSON.stringify(record);
    }

    const DNSSEC_TYPES = new Set(['RRSIG', 'DNSKEY', 'DS', 'NSEC', 'NSEC3', 'NSEC3PARAM', 'CDNSKEY', 'CDS', 'DLV']);

    function isDnssecRecordType(record) {
        const type = String(record?.type || record?.recordType || record?.dnsResourceRecordType || '').toUpperCase();
        return DNSSEC_TYPES.has(type);
    }

    function getRecordTTL(record) {
        return record.ttl ?? record.originalTtl ?? record.expiryTtl ?? record.expiresIn ?? '';
    }

    function getSecurityStatus(record) {
        const raw = String(
            record.dnsSecStatus ||
                record.dnssecStatus ||
                record.validationStatus ||
                record.securityStatus ||
                record.security ||
                record.secure ||
                record.status ||
                '',
        )
            .trim()
            .toLowerCase();
        if (!raw) return 'Unknown';
        if (raw.includes('insecure') || raw.includes('bogus') || raw.includes('failed')) return 'Insecure';
        if (raw.includes('disabled') || raw.includes('not supported')) return 'Disabled';
        if (raw.includes('secure') || raw.includes('validated') || raw === 'ok') return 'Secure';
        return raw.charAt(0).toUpperCase() + raw.slice(1);
    }

    function getRecordLastUsed(record) {
        const last =
            record.lastUsedOn ||
            record.lastUsedValue ||
            record.lastUsed ||
            record.lastAccessed ||
            record.lastSeen ||
            record.lastUsedAt ||
            record.lastSeenAt ||
            record.lastQuery;
        if (!last) return '';
        if (typeof last === 'number') return 'Last used: ' + last;
        if (isNaN(new Date(last))) return 'Last used: ' + last;
        const ago = relativeTime(last);
        return ago ? 'Last used: ' + ago : '';
    }

    function getDatasetMode() {
        const sel = document.getElementById('chartDatasetSelect');
        return sel ? sel.value : 'overview';
    }

    // ---- Render cards / cluster view -------------------------------------------------
    function isCardServerVisible(serverKey) {
        if (state.activeTab === CLUSTER_KEY || state.activeTab === 'all') {
            return serverKey === CLUSTER_KEY || state.serverNames.includes(serverKey);
        }
        return serverKey === state.activeTab;
    }

    function renderClusterCards() {
        const container = document.getElementById('clusterCards');
        if (!container) return;

        container.innerHTML = '';

        if (state.activeTab === CLUSTER_KEY) {
            renderClusterView(container);
        } else if (state.activeTab === 'all') {
            for (const name of state.serverNames) {
                container.appendChild(buildServerCard(name, state.nodes[name]));
            }
        } else {
            container.appendChild(buildServerCard(state.activeTab, state.nodes[state.activeTab]));
            container.appendChild(buildPerfCard(state.activeTab, state.perf[state.activeTab] || null));
        }
        Counters.update();
    }

    function renderClusterView(container) {
        const cluster = state.nodes[CLUSTER_KEY];
        if (!cluster) return;

        container.appendChild(buildAggregateCard(cluster));

        const nodeRoles = {};
        for (const cn of cluster.clusterNodes || []) {
            nodeRoles[cn.name] = cn.type; // "Primary" or "Secondary"
        }
        for (const name of state.serverNames) {
            const node = state.nodes[name];
            const domain = node?.dnsServerDomain || name;
            const role = nodeRoles[domain] || null;
            container.appendChild(buildServerCard(name, node, role));
        }

        if (cluster.clusterNodes?.length) {
            container.appendChild(buildNodeTable(cluster.clusterNodes, cluster.clusterDomain));
        }
    }

    function buildAggregateCard(cluster) {
        const card = document.createElement('div');
        card.className = 'server-card';

        const header = cardHeader('Cluster', escapeHtml(cluster.clusterDomain || ''));
        const role = '<div class="server-card-role"><span class="node-badge primary">Cluster</span></div>';

        let st;
        if (state.timeRange === 'LastHour') {
            st = cluster.stats?.stats || {};
        } else {
            const cached = state.rangeCache[CLUSTER_KEY + ':' + state.timeRange];
            if (!cached) {
                card.innerHTML = `${header}${role}<div class="server-card-loading">Loading…</div>`;
                return card;
            }
            st = cached.stats || {};
        }

        const stats = cardStats(st, CLUSTER_KEY);
        card.innerHTML = `${header}${role}<div class="server-stats-grid">${stats.grid}</div>${cardTrend(CLUSTER_KEY)}${cardFooter(stats.pct)}`;
        return card;
    }

    function buildNodeTable(nodes, clusterDomain) {
        const wrap = document.createElement('div');
        wrap.className = 'node-table-wrap card';

        let rows = nodes
            .map(n => {
                const stateClass = n.state === 'Self' || n.state === 'Connected' ? 'node-online' : 'node-offline';
                const typeBadge =
                    n.type === 'Primary'
                        ? '<span class="node-badge primary">Primary</span>'
                        : '<span class="node-badge secondary">Secondary</span>';
                const ip = (n.ipAddresses || []).join(', ');
                const url = n.url || 'http://' + (n.name || n.ipAddresses?.[0] || '') + ':5380';
                const upSince = relativeTime(n.upSince);
                const lastSeen = relativeTime(n.lastSeen) || (n.state === 'Self' ? 'self' : '');
                const lastSynced = relativeTime(n.configLastSynced);

                return `<tr class="node-row"><td><span class="node-dot ${stateClass}"></span> <span class="node-name" title="${escapeHtml(n.name)}">${escapeHtml(n.name)}</span></td><td class="node-role">${typeBadge}</td><td class="node-url"><a href="${escapeHtml(safeUrl(url))}" target="_blank">${escapeHtml(url)}</a></td><td class="node-ip"><span class="node-ip-text" title="${escapeHtml(ip)}">${escapeHtml(ip)}</span></td><td class="node-time node-uptime">${upSince ? `up ${escapeHtml(upSince)}` : ''}</td><td class="node-time node-lastseen">${escapeHtml(lastSeen)}</td><td class="node-time node-lastsynced">${lastSynced ? `synced ${escapeHtml(lastSynced)}` : ''}</td><td class="node-state-cell"><span class="node-state ${stateClass}">${escapeHtml(n.state)}</span></td></tr>`;
            })
            .join('');

        wrap.innerHTML = `<div class="card-header"><h2 class="card-title">Cluster Nodes${clusterDomain ? ` <span class="node-domain">${escapeHtml(clusterDomain)}</span>` : ''}</h2></div><div class="node-table-scroll"><table class="node-table"><thead><tr><th>Node</th><th class="node-role">Role</th><th class="node-url">URL</th><th class="node-ip">IP</th><th class="node-uptime">Uptime</th><th class="node-lastseen">Last Seen</th><th class="node-lastsynced">Last Synced</th><th class="node-state-cell">State</th></tr></thead><tbody>${rows}</tbody></table></div>`;
        return wrap;
    }

    function buildServerCard(name, node, role) {
        const card = document.createElement('div');
        card.className = 'server-card' + (node?.error ? ' offline' : '');

        if (!node || node.error) {
            card.innerHTML = `${cardHeader(name, 'Offline')}<div class="offline-body">${OFFLINE_ICON}<div class="offline-title">Server offline</div><div class="offline-reason">${escapeHtml(offlineReason(node?.error))}</div></div>`;
            return card;
        }

        let st;
        if (state.timeRange === 'LastHour') {
            st = node.stats?.stats || {};
        } else {
            const rangeEntry = state.rangeCache[name + ':' + state.timeRange];
            if (!rangeEntry) {
                card.innerHTML = cardHeader(node.dnsServerDomain || name, 'Loading…');
                return card;
            }
            st = rangeEntry.stats || {};
        }

        if (!role && node.clusterInitialized === false) role = 'Standalone';
        const badgeClass = role === 'Primary' ? 'primary' : role === 'Secondary' ? 'secondary' : 'standalone';
        const roleBadge = role ? `<span class="node-badge ${badgeClass}">${escapeHtml(role)}</span>` : '';

        const stats = cardStats(st, name);
        card.innerHTML = `${cardHeader(node.dnsServerDomain || name, 'v' + escapeHtml(node.version))}${roleBadge ? `<div class="server-card-role">${roleBadge}</div>` : ''}<div class="server-stats-grid">${stats.grid}</div>${cardTrend(name)}${cardFooter(stats.pct)}`;
        return card;
    }

    // ---- Card parts ------------------------------------------------------------------
    /**
     * The cluster card, the server cards and the performance card all start with
     * the same header, so it is built once.
     */
    function cardHeader(name, badge) {
        return `<div class="server-card-header"><span class="server-card-name">${escapeHtml(name)}</span><span class="card-badge">${badge}</span></div>`;
    }

    function cardStats(st, server) {
        // The range is part of the key, so choosing another range does not count from the old one.
        const count = (label, value, color) => {
            const key = escapeHtml([server, state.timeRange, label].join('|'));
            return `<div class="stat-mini"><span class="stat-mini-label">${label}</span><span class="stat-mini-value ${color}" data-count-key="${key}" data-count="${Number(value) || 0}">${escapeHtml(formatNumber(value || 0))}</span></div>`;
        };
        const total = st.totalQueries || 0;
        const blocked = st.totalBlocked || 0;
        return {
            pct: total > 0 ? Math.round((blocked / total) * 100) : 0,
            grid: [
                count('Total', total, 'blue'),
                count('No Error', st.totalNoError, 'green'),
                count('Failures', st.totalServerFailure, 'red'),
                count('NXDOMAIN', st.totalNxDomain, 'ora'),
                count('Refused', st.totalRefused, 'slate'),
                count('Authoritative', st.totalAuthoritative, 'yel'),
                count('Recursive', st.totalRecursive, 'pur'),
                count('Cached', st.totalCached, 'teal'),
                count('Blocked', blocked, 'red'),
                count('Dropped', st.totalDropped, 'slate'),
                count('Clients', st.totalClients, 'pur'),
            ].join(''),
        };
    }

    /** A small line of the total and the blocked queries over the chosen range. */
    function cardTrend(server) {
        const source =
            state.timeRange === 'LastHour' ? state.nodes[server]?.stats : state.rangeCache[rangeCacheKey(server, state.timeRange)];
        const total = seriesOf(source?.mainChartData, 'Total');
        const max = Math.max(0, ...total);
        const line = sparkPath(total, max, 300, 26);
        if (!line) return '';
        const blocked = sparkPath(seriesOf(source.mainChartData, 'Blocked'), max, 300, 26);
        return `<svg class="card-trend" viewBox="0 -1 300 28" preserveAspectRatio="none" role="img" aria-label="Total and blocked queries over time"><path class="card-trend-area" d="${line}L300 26L0 26Z"/><path class="card-trend-total" d="${line}"/><path class="card-trend-blocked" d="${blocked}"/></svg>`;
    }

    function cardFooter(pct) {
        return `<div class="server-card-footer"><span class="blocked-pct">${pct}% blocked</span><div class="blocked-bar"><div class="blocked-bar-fill" style="width:${Math.min(pct, 100)}%"></div></div></div>`;
    }

    function statMini(label, value, colorClass) {
        return `<div class="stat-mini"><span class="stat-mini-label">${escapeHtml(label)}</span><span class="stat-mini-value ${colorClass}">${escapeHtml(value)}</span></div>`;
    }

    // ---- Highlights ------------------------------------------------------------------
    function renderHighlights() {
        const el = document.getElementById('highlights');
        if (!el) return;
        const short = getServerDisplayMap();
        const view = (key, label) => ({
            label,
            offline: !!state.nodes[key]?.error,
            stats: state.nodes[key]?.stats?.stats,
            hour: state.nodes[key]?.stats?.mainChartData,
            day: state.rangeCache[rangeCacheKey(key, 'LastDay')]?.mainChartData,
            rtt: state.rttSeries[key],
        });
        const single = !isAggregateTab(state.activeTab);
        const names = single ? [state.activeTab] : state.serverNames;
        const lines = highlights({
            servers: names.filter(name => state.nodes[name]).map(name => view(name, short[name] || name)),
            overall: state.activeTab === CLUSTER_KEY && state.nodes[CLUSTER_KEY]?.stats ? view(CLUSTER_KEY, 'The cluster') : null,
            queries: FlowMap.queries().filter(q => !single || q.server === state.activeTab),
            nameOf: FlowMap.nameOf,
        });
        el.hidden = lines.length === 0;
        const html = lines
            .map(
                l =>
                    `<div class="highlight ${l.level}"><span class="highlight-dot"></span><span>${escapeHtml(l.text)}</span>${l.client ? `<button class="feed-selection-clear" type="button" data-client="${escapeHtml(l.client)}">Show client</button>` : ''}</div>`,
            )
            .join('');
        // Left alone while nothing changed, so a button keeps the focus.
        if (el.dataset.html !== html) {
            el.dataset.html = html;
            el.innerHTML = html;
        }
    }

    // ---- Clients and the jump box ----------------------------------------------------
    /** The queries of a client in the last hour, when it is in the Top Clients list. */
    function lastHourOf(client) {
        const keys = isAggregateTab(state.activeTab) ? (state.isCluster ? [CLUSTER_KEY] : state.serverNames) : [state.activeTab];
        const rows = keys.map(key => state.top[key]?.clients?.find(c => normalizeClient(c.name) === client)).filter(Boolean);
        return rows.length ? rows.reduce((total, row) => total + row.hits, 0) : null;
    }

    function filterFeed(tab, value) {
        setMainTab('dashboard');
        if (!Selection.getFilters()[tab].has(value)) Selection.applyValue(tab, value, { toggle: false });
        document.getElementById('feedPanel').scrollIntoView({ block: 'center' });
    }

    function lookUpDomain(domain) {
        setMainTab('other-stats');
        document.getElementById('domainSearchInput').value = domain;
        searchDomainCache();
    }

    function initClientTools() {
        Spotlight.init({
            queries: FlowMap.queries,
            nameOf: FlowMap.nameOf,
            lastHour: lastHourOf,
            filterFeed: client => filterFeed('clients', client),
            follow: client => {
                setMainTab('flow');
                FlowMap.follow(client);
            },
        });
        Feed.onOpenClient(Spotlight.open);
        document.getElementById('highlights').addEventListener('click', e => {
            const btn = e.target.closest('[data-client]');
            if (btn) Spotlight.open(btn.dataset.client);
        });
        document.getElementById('topContent').addEventListener('click', e => {
            const btn = e.target.closest('.top-row-action');
            if (btn?.dataset.kind === 'client') Spotlight.open(normalizeClient(btn.dataset.name));
        });
        Palette.init({ items: paletteItems, lookUp: lookUpDomain });
    }

    function paletteItems() {
        const page = (label, tab) => ({ kind: 'Page', label, always: true, run: () => setMainTab(tab) });
        const items = [page('Dashboard', 'dashboard'), page('Live Flow', 'flow'), page('Cache & Blocked', 'other-stats')];

        const views = [{ key: state.isCluster ? CLUSTER_KEY : 'all', label: state.isCluster ? 'Cluster' : 'All Servers' }];
        for (const name of state.serverNames) views.push({ key: name, label: name });
        for (const { key, label } of views) {
            items.push({
                kind: 'Server',
                label,
                always: true,
                run: () => {
                    // The server tabs work on the dashboard and on the map.
                    if (!document.getElementById('cacheBlockedView').hidden) setMainTab('dashboard');
                    setActiveTab(key);
                },
            });
        }

        const clients = new Set();
        const domains = new Set();
        for (const top of Object.values(state.top)) {
            for (const c of top.clients || []) clients.add(normalizeClient(c.name));
            for (const d of [...(top.domains || []), ...(top.blocked || [])]) domains.add(normalizeDomain(d.name));
        }
        for (const q of FlowMap.queries()) {
            clients.add(q.client);
            domains.add(normalizeDomain(q.qname));
        }
        for (const client of clients) {
            const name = FlowMap.nameOf(client);
            items.push({ kind: 'Client', label: name, sub: name === client ? '' : client, run: () => Spotlight.open(client) });
        }
        for (const domain of domains) {
            if (domain) items.push({ kind: 'Domain', label: domain, run: () => filterFeed('domains', domain) });
        }
        for (const theme of ['dark', 'light', 'system']) {
            items.push({
                kind: 'Theme',
                label: `Use the ${theme} theme`,
                run: () => {
                    TdnsTheme.save(theme);
                    applyTheme(theme);
                },
            });
        }
        return items;
    }

    // ---- Server display name map -----------------------------------------------------
    function getServerDisplayMap() {
        const names = state.serverNames;
        if (names.length < 2) return {};
        const parts = names.map(n => n.split('.').reverse());
        const suffix = [];
        for (let i = 0; i < parts[0].length; i++) {
            const part = parts[0][i];
            if (parts.every(p => p[i] === part)) {
                suffix.push(part);
            } else {
                break;
            }
        }
        if (suffix.length < 2) return {};
        const common = suffix.reverse().join('.');
        const map = {};
        for (const n of names) {
            map[n] = n.endsWith('.' + common) ? n.slice(0, -common.length - 1) : n;
        }
        return map;
    }

    function updateServerDisplay() {
        const map = getServerDisplayMap();
        Feed.setServerDisplayMap(map);
    }

    function updateFlowServers() {
        const names = getServerDisplayMap();
        FlowMap.setServers(
            state.serverNames.map(name => ({
                id: name,
                label: names[name] || name,
                color: serverColor(name) || 'blue',
                offline: !!state.nodes[name]?.error,
            })),
        );
    }

    // ---- Server indicators -----------------------------------------------------------
    function shortName(fqdn) {
        if (!fqdn) return '';
        const dot = fqdn.indexOf('.');
        return dot > 0 ? fqdn.substring(0, dot) : fqdn;
    }

    let indicatorObs = null;
    let lastIndicatorFingerprint = null;
    let indicatorFullWidth = 0;
    let indicatorMode = 'full';

    function measureNaturalWidth(names, isShort) {
        try {
            const temp = document.createElement('div');
            temp.className = 'topbar-status';
            temp.style.position = 'absolute';
            temp.style.visibility = 'hidden';
            temp.style.left = '-9999px';
            temp.style.top = '-9999px';
            temp.style.width = 'auto';
            temp.style.height = 'auto';
            temp.style.whiteSpace = 'nowrap';
            temp.style.display = 'inline-flex';
            temp.style.flexShrink = '0';

            temp.innerHTML = names
                .map(name => {
                    const node = state.nodes[name];
                    const ok = node && !node.error;
                    const displayName = isShort ? shortName(name) : name;
                    return `<span class="server-pill ${ok ? 'online' : 'offline'}"><span class="server-pill-dot"></span>${escapeHtml(displayName)}</span>`;
                })
                .join('');

            document.body.appendChild(temp);
            const width = temp.getBoundingClientRect().width;
            document.body.removeChild(temp);
            return width;
        } catch (e) {
            return 0;
        }
    }

    function renderServerIndicators() {
        const el = document.getElementById('serverIndicators');
        if (!el) return;

        // Only re-render when the server list or the online/offline states change.
        const fingerprint = state.serverNames
            .map(name => {
                const node = state.nodes[name];
                return name + ':' + (node && !node.error ? '1' : '0');
            })
            .join(',');
        if (fingerprint === lastIndicatorFingerprint) return;
        lastIndicatorFingerprint = fingerprint;

        if (indicatorObs) indicatorObs.disconnect();

        // Render both the full and the short format inside the DOM once.
        el.innerHTML = state.serverNames
            .map(name => {
                const node = state.nodes[name];
                const ok = node && !node.error;
                return `<span class="server-pill ${ok ? 'online' : 'offline'}" title="${escapeHtml(name)}"><span class="server-pill-dot"></span><span class="server-pill-name-full">${escapeHtml(name)}</span><span class="server-pill-name-short">${escapeHtml(shortName(name))}</span></span>`;
            })
            .join('');

        // Measure the natural full width using an offscreen clone.
        indicatorFullWidth = measureNaturalWidth(state.serverNames, false) || el.scrollWidth;

        // Initial check: if it overflows, toggle to short mode.
        const clientWidth = el.clientWidth;
        const shouldBeShort = clientWidth > 0 && indicatorFullWidth > clientWidth;
        indicatorMode = shouldBeShort ? 'short' : 'full';
        el.classList.toggle('short-mode', shouldBeShort);

        if (document.fonts && !window._fontListenerAdded) {
            window._fontListenerAdded = true;
            document.fonts.ready.then(() => {
                lastIndicatorFingerprint = null;
                renderServerIndicators();
            });
        }

        // Smoothly toggle the class on the resize threshold, to avoid layout thrashing and DOM writes.
        indicatorObs = new ResizeObserver(entries => {
            for (const entry of entries) {
                const width = entry.contentRect.width;
                if (width <= 0) continue;

                if (indicatorMode === 'full' && width < indicatorFullWidth) {
                    indicatorMode = 'short';
                    el.classList.add('short-mode');
                } else if (indicatorMode === 'short' && width >= indicatorFullWidth + 6) {
                    indicatorMode = 'full';
                    el.classList.remove('short-mode');
                }
            }
        });
        indicatorObs.observe(el);
    }

    function renderDashboardViewers() {
        const el = document.getElementById('dashboardViewers');
        if (!el) return;
        const viewerLabel = state.dashboardViewers === 1 ? 'viewer' : 'viewers';
        el.innerHTML = `<span class="server-pill-dot"></span>${formatNumber(state.dashboardViewers)} ${viewerLabel}`;
    }

    // ---- Performance cards -----------------------------------------------------------
    function renderPerfCards() {
        const container = document.getElementById('perfCards');
        if (!container) return;

        // Single server: the perf card is rendered inline next to the stats card.
        if (state.activeTab !== CLUSTER_KEY && state.activeTab !== 'all') {
            container.innerHTML = '';
            return;
        }

        const names = state.serverNames;
        if (names.length === 0) return;

        container.innerHTML = '';
        for (const name of names) {
            container.appendChild(buildPerfCard(name, state.perf[name] || null));
        }
    }

    function buildPerfCard(name, perf) {
        const card = document.createElement('div');
        card.className = 'server-card perf-card';

        const node = state.nodes[name];
        const st = node?.stats?.stats || {};
        const cachedEntries = st.cachedEntries || 0;
        const totalCached = st.totalCached || 0;
        const totalRecursive = st.totalRecursive || 0;
        const denominator = totalRecursive + totalCached;
        const statsHitRate = denominator > 0 ? Math.round((totalCached / denominator) * 100) : null;

        const cacheMax = state.cacheMaxEntries?.[name] || 0;
        const cachePopHtml = !node?.stats
            ? '--'
            : cacheMax > 0
              ? Math.round((cachedEntries / cacheMax) * 100) + '%'
              : formatNumber(cachedEntries);
        const cachePopLabel = cacheMax > 0 ? 'Cache Pop.' : 'Entries';

        // Without a sample the card shows dashes, and the hit rate comes from the counters.
        const rtt = perf?.rtt || {};
        const hitRate = perf ? perf.cache?.hitRate || 0 : statsHitRate;
        const missRate = hitRate === null ? null : 100 - hitRate;

        const rttStats = [
            statMini('Median', formatMsBare(rtt.median), 'teal'),
            statMini('Mean', formatMsBare(rtt.mean), 'blue'),
            statMini('P95', formatMsBare(rtt.p95), 'yel'),
            statMini('P99', formatMsBare(rtt.p99), 'yel'),
            statMini('Jitter', formatMsBare(rtt.jitter), 'ora'),
        ].join('');
        const cacheStats = [
            statMini('Hit Rate', formatPercent(hitRate), 'green'),
            statMini('Miss Rate', formatPercent(missRate), 'red'),
            statMini(cachePopLabel, cachePopHtml, 'teal'),
            statMini('Impact', formatMs(perf?.impact), 'pur'),
        ].join('');

        card.innerHTML = `<div class="server-card-header"><span class="server-card-name">${escapeHtml(node?.dnsServerDomain || name)}</span></div><div class="server-card-role"><span class="perf-section-label" title="Upstream recursive resolution times only. Cache hits, blocked, and authoritative responses are excluded.">Recursive RTT <span class="perf-section-unit">(ms)</span></span></div><div class="server-stats-grid server-stats-grid--rtt">${rttStats}</div><div class="server-card-role" style="margin-top:6px"><span class="perf-section-label">Cache</span></div><div class="server-stats-grid">${cacheStats}</div>`;
        return card;
    }

    // ---- Top lists -------------------------------------------------------------------
    function topPresence() {
        const effective = effectiveTopServer(state.topServer, state.chartServer);
        const names = items => (items || []).map(item => item && item.name).filter(name => name != null);

        if (state.timeRange === 'LastHour') {
            const top = state.top[effective];
            if (!top) return null;
            return {
                domains: names(top.domains),
                blocked: names(top.blocked),
                clients: names(top.clients),
            };
        }

        const prefix = effective + ':' + state.timeRange + ':';
        const domains = state.rangeCache[prefix + 'TopDomains'];
        const blocked = state.rangeCache[prefix + 'TopBlockedDomains'];
        const clients = state.rangeCache[prefix + 'TopClients'];
        if (!domains || !blocked || !clients) return null;

        return {
            domains: names(domains.topDomains),
            blocked: names(blocked.topBlockedDomains),
            clients: names(clients.topClients),
        };
    }

    function renderTopLists() {
        Selection.setTopPresence(topPresence());
        const effectiveServer = effectiveTopServer(state.topServer, state.chartServer);
        const top = state.top[effectiveServer];
        let items = [],
            colorClass = 'blue';
        if (top) {
            if (state.topTab === 'domains') {
                items = top.domains || [];
                colorClass = 'blue';
            } else if (state.topTab === 'blocked') {
                items = top.blocked || [];
                colorClass = 'red';
            } else if (state.topTab === 'clients') {
                items = top.clients || [];
                colorClass = 'pur';
            }
        }
        renderTopListItems(items, colorClass);
    }

    function createTopRow() {
        const row = document.createElement('div');
        row.className = 'top-row';
        row.setAttribute('role', 'option');
        row.tabIndex = 0;
        row.innerHTML = `<span class="top-rank"></span><span class="top-name"></span><div class="top-bar-wrap"><div class="top-bar"><div class="top-bar-fill"></div></div></div><span class="top-hits"></span>`;
        return row;
    }

    function updateTopRow(row, item, index, colorClass, max) {
        if (row.dataset.name !== item.name) row.dataset.name = item.name;
        row.querySelector('.top-rank').textContent = index + 1;
        row.querySelector('.top-name').textContent = item.name;

        let sub = row.querySelector('.top-sub');
        if (item.domain) {
            if (!sub) {
                sub = document.createElement('span');
                sub.className = 'top-sub';
                row.querySelector('.top-name').after(sub);
            }
            if (sub.textContent !== item.domain) sub.textContent = item.domain;
        } else if (sub) {
            sub.remove();
        }

        const pct = Math.round((item.hits / max) * 100);
        const fill = row.querySelector('.top-bar-fill');
        const fillClass = 'top-bar-fill ' + colorClass;
        if (fill.className !== fillClass) fill.className = fillClass;
        if (fill.style.width !== pct + '%') fill.style.width = pct + '%';

        const hits = row.querySelector('.top-hits');
        const hitsText = formatNumber(item.hits);
        if (hits.textContent !== hitsText) hits.textContent = hitsText;

        const action = state.topTab === 'blocked' ? 'blocklist' : state.topTab === 'clients' ? 'client' : null;
        let btn = row.querySelector('.top-row-action');
        if (action) {
            if (!btn) {
                btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'top-row-action';
                row.insertBefore(btn, hits);
            }
            if (btn.dataset.kind !== action) {
                btn.dataset.kind = action;
                btn.innerHTML = action === 'client' ? CLIENT_ICON : TOP_BLOCKLIST_ICON;
            }
            row.classList.add('top-row-actionable');
            if (btn.dataset.name !== item.name) btn.dataset.name = item.name;
            const label = (action === 'client' ? 'Show the activity of ' : 'Show blocklist(s) for ') + item.name;
            if (btn.title !== label) btn.title = label;
            if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
        } else {
            if (btn) btn.remove();
            row.classList.remove('top-row-actionable');
        }
    }

    // The top rows belong to this module, so it marks the selected ones.
    function applySelectionToRows() {
        const content = document.getElementById('topContent');
        if (!content) return;

        const tab = state.topTab;
        const selected = Selection.getFilters()[tab];
        if (!selected) return;
        const rows = Array.from(content.querySelectorAll('.top-row'));
        const flags = rows.map(row =>
            selected.has(tab === 'clients' ? normalizeClient(row.dataset.name) : normalizeDomain(row.dataset.name)),
        );

        rows.forEach((row, i) => {
            const isSelected = flags[i];
            row.classList.toggle('selected', isSelected);
            row.classList.toggle('selected-first', isSelected && !flags[i - 1]);
            row.classList.toggle('selected-last', isSelected && !flags[i + 1]);
            row.setAttribute('aria-selected', isSelected ? 'true' : 'false');
            const sub = row.querySelector('.top-sub');
            const value = sub ? row.dataset.name + ' (' + sub.textContent.trim() + ')' : row.dataset.name;
            row.title = value + ' - ' + (isSelected ? 'Click to remove filter' : 'Click to filter');
        });
    }

    function renderTopListItems(items, colorClass) {
        const container = document.getElementById('topContent');
        if (!container) return;

        const rowsBefore = Array.from(container.querySelectorAll('.top-row'));
        const activeEl = container.contains(document.activeElement) ? document.activeElement : null;
        const activeRow = activeEl ? activeEl.closest('.top-row') : null;
        const activeWasAction = Boolean(activeEl && activeEl.closest('.top-row-action'));
        const activeIndex = activeRow ? rowsBefore.indexOf(activeRow) : -1;
        const activeName = activeRow ? activeRow.dataset.name : null;
        const scrollTop = container.scrollTop;

        if (!items.length) {
            if (!container.querySelector('.no-data')) container.innerHTML = '<div class="no-data">No data yet</div>';
            container.scrollTop = scrollTop;
            return;
        }

        container.querySelector('.no-data')?.remove();

        const max = items[0]?.hits || 1;
        const byName = new Map(rowsBefore.map(row => [row.dataset.name, row]));
        const desired = items.map((item, i) => {
            const row = byName.get(item.name) || createTopRow();
            updateTopRow(row, item, i, colorClass, max);
            return row;
        });

        rowsBefore.forEach(row => {
            if (!desired.includes(row)) row.remove();
        });
        desired.forEach((row, i) => {
            const current = container.children[i];
            if (current !== row) container.insertBefore(row, current || null);
        });

        applySelectionToRows();
        container.scrollTop = scrollTop;

        if (activeRow && !container.contains(document.activeElement)) {
            const rowsAfter = Array.from(container.querySelectorAll('.top-row'));
            const next = rowsAfter.find(row => row.dataset.name === activeName) || rowsAfter[activeIndex];
            if (next) {
                const focusTarget = activeWasAction ? next.querySelector('.top-row-action') : next;
                if (focusTarget) focusTarget.focus({ preventScroll: true });
            }
        }
    }

    function renderTopListsFromData(data, statsType) {
        const keyMap = { TopDomains: 'topDomains', TopBlockedDomains: 'topBlockedDomains', TopClients: 'topClients' };
        const colorMap = { TopDomains: 'blue', TopBlockedDomains: 'red', TopClients: 'pur' };
        const items = data[keyMap[statsType]] || [];
        const colorClass = colorMap[statsType] || 'blue';
        renderTopListItems(items, colorClass);
    }

    // ---- Range-aware chart / top refresh ---------------------------------------------
    function updateChartHeading() {
        const headingMap = {
            LastHour: 'Queries per minute',
            LastDay: 'Queries per hour',
            LastWeek: 'Queries per day',
            LastMonth: 'Queries per day',
            LastYear: 'Queries per month',
        };
        const heading = document.querySelector('.chart-section .card-title');
        if (heading) {
            heading.textContent = headingMap[state.timeRange] || 'Queries per minute';
        }
    }

    function showRangeLoading() {
        const el = document.getElementById('chartLoading');
        if (el) el.hidden = false;
    }
    function hideRangeLoading() {
        const el = document.getElementById('chartLoading');
        if (el) el.hidden = true;
    }

    function buildChartOpts() {
        if (state.rttOverlay && state.timeRange === 'LastHour') {
            return { rttSeries: state.rttSeries[state.chartServer] || [] };
        }
        return null;
    }

    /**
     * The RTT overlay only exists for the live LastHour chart; disable the toggle
     * (rather than silently doing nothing) for the historical ranges.
     */
    function syncRttToggle() {
        const wrap = document.getElementById('chartRttToggleWrap');
        const cb = document.getElementById('chartRttToggle');
        if (!wrap || !cb) return;
        const enabled = state.timeRange === 'LastHour';
        cb.disabled = !enabled;
        wrap.style.opacity = enabled ? '' : '0.4';
        wrap.title = enabled ? 'Overlay mean recursive RTT' : 'Recursive RTT overlay is available on the Last Hour range only';
    }

    function refreshChart() {
        syncRttToggle();
        if (state.timeRange === 'LastHour') {
            hideRangeLoading();
            Charts.update(state.nodes, state.chartServer, getDatasetMode(), buildChartOpts());
            return;
        }
        const cacheKey = state.chartServer + ':' + state.timeRange;
        if (state.rangeCache[cacheKey]) {
            hideRangeLoading();
            Charts.updateFromData(state.rangeCache[cacheKey], getDatasetMode());
            return;
        }
        showRangeLoading();
    }

    function refreshTopLists() {
        Selection.setTopPresence(topPresence());
        const effectiveServer = effectiveTopServer(state.topServer, state.chartServer);
        if (state.timeRange === 'LastHour') {
            renderTopLists();
            return;
        }
        const statsTypeMap = { domains: 'TopDomains', blocked: 'TopBlockedDomains', clients: 'TopClients' };
        const statsType = statsTypeMap[state.topTab] || 'TopDomains';
        const cacheKey = rangeCacheKey(effectiveServer, state.timeRange) + ':' + statsType;
        if (state.rangeCache[cacheKey]) {
            renderTopListsFromData(state.rangeCache[cacheKey], statsType);
            return;
        }
        document.getElementById('topContent').innerHTML = '<div class="no-data">Waiting for data…</div>';
    }

    // ---- Helpers ---------------------------------------------------------------------
    function setFeedStall(stalled) {
        const el = document.getElementById('feedStallBanner');
        if (!el) return;
        el.hidden = !stalled;
        if (stalled && state.lastFeedEvent) {
            const secs = Math.round((Date.now() - state.lastFeedEvent) / 1000);
            const age = secs >= 60 ? Math.floor(secs / 60) + 'm' : secs + 's';
            console.warn('[feed] feed stall: last event ' + age + ' ago');
            el.textContent = 'Feed paused: no data received for ' + age + '. Check tdns-stats console for errors.';
        }
    }

    function setConnDot(cls) {
        FlowMap.setConnected(cls !== 'error');
        const dot = document.getElementById('connIndicator')?.querySelector('.conn-dot');
        if (dot) dot.className = 'conn-dot ' + cls;
    }

    function updateLastUpdated() {
        const el = document.getElementById('lastUpdated');
        if (el && state.lastUpdated) {
            el.textContent = 'Updated ' + state.lastUpdated.toLocaleTimeString('en-GB', { hour12: false });
        }
    }

    const THEME_ICONS = {
        system: '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M0 4s0-2 2-2h12s2 0 2 2v6s0 2-2 2h-4l1 2h1a.5.5 0 010 1H4a.5.5 0 010-1h1l1-2H2s-2 0-2-2zm1.398 0A1 1 0 001 4.5v5.086l.002.051c.014.24.117.48.307.67.19.189.43.293.691.293H14c.261 0 .501-.104.691-.293.19-.19.293-.43.307-.67L15 9.586V4.5a1 1 0 00-1-1H2a1 1 0 00-.602.5z"/></svg>',
        light: '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M8 11a3 3 0 100-6 3 3 0 000 6zm0 1a4 4 0 100-8 4 4 0 000 8zm.5-9.5v-1a.5.5 0 00-1 0v1a.5.5 0 001 0zm0 9v1a.5.5 0 01-1 0v-1a.5.5 0 011 0zm-7.5-4.5h-1a.5.5 0 000 1h1a.5.5 0 000-1zm9 0h1a.5.5 0 010 1h-1a.5.5 0 010-1zM3.05 3.757a.5.5 0 00-.707.707l.707.707a.5.5 0 00.707-.707l-.707-.707zm9.193 9.193a.5.5 0 00-.707.707l.707.707a.5.5 0 00.707-.707l-.707-.707zm-9.9 0l-.707.707a.5.5 0 00.707.707l.707-.707a.5.5 0 00-.707-.707zm9.193-9.193l.707-.707a.5.5 0 10-.707-.707l-.707.707a.5.5 0 10.707.707z"/></svg>',
        dark: '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M6 .278a.768.768 0 01.08.858 7.208 7.208 0 00-.878 3.46c0 4.021 3.278 7.277 7.318 7.277.527 0 1.04-.055 1.533-.16a.787.787 0 01.81.316.733.733 0 01-.031.893A8.349 8.349 0 018.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.752.752 0 016 .278z"/></svg>',
    };

    function applyTheme(theme) {
        TdnsTheme.apply(theme);
        document.querySelectorAll('.theme-btn').forEach(b => b.classList.toggle('active', b.dataset.theme === theme));
        const trigger = document.getElementById('themeTrigger');
        if (trigger) trigger.innerHTML = THEME_ICONS[theme] || THEME_ICONS.system;
        // The chart colours come from the stylesheet, so they follow the theme
        // only when they are resolved again.
        Charts.applyThemeColors();
        FlowMap.applyThemeColors();
    }

    function initTheme() {
        applyTheme(TdnsTheme.saved());

        // Follow the system preference for as long as 'system' is the chosen theme.
        TdnsTheme.onSystemChange(() => {
            if (TdnsTheme.saved() === 'system') applyTheme('system');
        });

        const switcher = document.getElementById('themeSwitcher');
        const trigger = document.getElementById('themeTrigger');
        const dropdown = document.getElementById('themeDropdown');

        if (!switcher || !trigger || !dropdown) return;

        trigger.addEventListener('click', e => {
            e.stopPropagation();
            switcher.classList.toggle('open');
        });

        document.querySelectorAll('.theme-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const t = btn.dataset.theme;
                TdnsTheme.save(t);
                applyTheme(t);
                switcher.classList.remove('open');
            });
        });

        document.addEventListener('click', e => {
            if (!switcher.contains(e.target)) {
                switcher.classList.remove('open');
            }
        });

        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') switcher.classList.remove('open');
        });
    }

    // ---- Main page tabs (Dashboard / Live Flow / Cache & Blocked) --------------------
    function setMainTab(tab) {
        const views = {
            dashboard: document.getElementById('dashboardView'),
            flow: document.getElementById('flowView'),
            'other-stats': document.getElementById('cacheBlockedView'),
        };
        if (!views[tab]) tab = 'dashboard';
        for (const [name, view] of Object.entries(views)) view.hidden = name !== tab;
        FlowMap.setActive(tab === 'flow');
        document.querySelectorAll('.main-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
        localStorage.setItem('tdns-main-tab', tab);
    }

    function initMainTabs() {
        document.querySelectorAll('.main-tab-btn').forEach(btn => {
            btn.addEventListener('click', () => setMainTab(btn.dataset.tab));
        });
        setMainTab(localStorage.getItem('tdns-main-tab') || 'dashboard');
    }

    // ---- Chart persistence -----------------------------------------------------------
    function getChartStorageKey(viewMode) {
        return 'tdns-chart-hidden-' + viewMode;
    }

    function loadHiddenChartState(viewMode) {
        const stored = localStorage.getItem(getChartStorageKey(viewMode));
        return stored ? new Set(JSON.parse(stored)) : new Set();
    }

    function saveHiddenChartState(viewMode, hiddenSet) {
        localStorage.setItem(getChartStorageKey(viewMode), JSON.stringify(Array.from(hiddenSet)));
    }

    function getFeedFilterStorageKey(server) {
        return 'tdns-feed-filters-' + (server || 'all');
    }

    function loadFeedFilters(server) {
        const stored = localStorage.getItem(getFeedFilterStorageKey(server));
        return stored ? new Set(JSON.parse(stored)) : new Set();
    }

    function saveFeedFilters(server, filterSet) {
        localStorage.setItem(getFeedFilterStorageKey(server), JSON.stringify(Array.from(filterSet)));
    }

    // ---- Update button ---------------------------------------------------------------
    function handleUpdateStatus(data) {
        state.updateStatus = nextUpdateStatus(state.updateStatus, data);
        state.updateError = data.error || null;
        updateStatusDisplay();

        // The update may have been started from another page. This one has to come back as well.
        if (data.status === 'updating') pollHealth(data.startedAt);
    }

    function updateStatusDisplay() {
        const statusEl = document.getElementById('updateStatus');
        const checkBtn = document.getElementById('checkUpdatesBtn');
        const updateBtn = document.getElementById('updateBtn');
        const overlay = document.getElementById('updateOverlay');
        const overlayText = document.getElementById('updateOverlayText');

        if (!state.updateStatus) {
            statusEl.hidden = true;
            updateBtn.hidden = true;
            overlay.hidden = true;
            checkBtn.classList.remove('checking', 'updating');
            updateBtn.classList.remove('updating', 'update-ready');
            return;
        }

        statusEl.hidden = false;
        const messages = {
            checking: 'Checking...',
            checked: 'Up to date',
            'update-available': 'Update available',
            updating: 'Updating...',
            reconnecting: 'Reconnecting...',
            done: 'Update complete!',
            failed: 'Update failed, see the server log',
        };
        statusEl.textContent = messages[state.updateStatus] || state.updateStatus;
        statusEl.className = 'update-status';
        statusEl.title = state.updateStatus === 'failed' ? state.updateError || '' : '';

        if (state.updateStatus === 'checking') {
            checkBtn.classList.add('checking');
            statusEl.classList.remove('success', 'error');
            overlay.hidden = true;
        } else if (state.updateStatus === 'checked') {
            checkBtn.classList.remove('checking');
            statusEl.classList.add('success');
            overlay.hidden = true;
        } else if (state.updateStatus === 'update-available') {
            checkBtn.classList.remove('checking');
            statusEl.classList.remove('success', 'error');
            updateBtn.classList.add('update-ready');
            updateBtn.hidden = false;
            overlay.hidden = true;
        } else if (updateInProgress()) {
            updateBtn.classList.add('updating');
            checkBtn.classList.add('checking');
            overlay.hidden = false;
            overlayText.textContent = messages[state.updateStatus];
        } else if (state.updateStatus === 'failed') {
            // The update button stays, so the update can be tried again.
            checkBtn.classList.remove('checking');
            updateBtn.classList.remove('updating');
            statusEl.classList.add('error');
            overlay.hidden = true;
        } else if (state.updateStatus === 'done') {
            statusEl.classList.add('success');
            checkBtn.classList.remove('checking');
            updateBtn.classList.remove('updating', 'update-ready');
            overlayText.textContent = messages[state.updateStatus];
            setTimeout(() => {
                overlay.hidden = true;
                state.updateStatus = null;
            }, 1500);
        }
    }

    function showNodeNotice(data) {
        const el = document.getElementById('nodeNotice');
        if (!el) return;
        el.hidden = !data.nodeTooOld;
        if (data.nodeTooOld) {
            el.textContent =
                'Node.js ' +
                data.nodeVersion +
                ' is too old. tdns-stats itself still updates, but the ' +
                'libraries it runs on cannot, so they stay on old versions with known security vulnerabilities. ' +
                'Upgrade Node.js to ' +
                data.nodeRequired +
                ' or later (26 recommended), then restart tdns-stats.';
            // The navbar is fixed, so push the page down by the notice height (margins included).
            const setOffset = () => document.documentElement.style.setProperty('--notice-h', el.offsetHeight + 16 + 'px');
            setOffset();
            window.addEventListener('resize', setOffset);
        }
    }

    async function fetchVersion() {
        try {
            const res = await fetch('/api/version');
            const data = await res.json();
            if (data.version) {
                window.TdnsSplash?.version(data.version);
                state.updaterEnabled = data.updaterEnabled;
                document.getElementById('versionPill').textContent = 'v' + data.version;
                showNodeNotice(data);
                setupUpdaterUI();
                setupChangelog();
            }
        } catch (e) {
            console.error('[update] failed to fetch version:', e);
        }
    }

    async function checkUpdates() {
        if (state.updateStatus === 'checking') return;

        state.updateStatus = 'checking';
        updateStatusDisplay();

        try {
            const res = await fetch('/api/updates/check');
            const data = await res.json();

            if (data.error) {
                state.updateStatus = null;
                updateStatusDisplay();
                return;
            }

            if (data.updateAvailable) {
                state.updateStatus = 'update-available';
            } else {
                state.updateStatus = 'checked';
                setTimeout(() => {
                    state.updateStatus = null;
                    updateStatusDisplay();
                }, 2000);
            }
            updateStatusDisplay();
        } catch (e) {
            console.error('[update] failed to check updates:', e);
            state.updateStatus = null;
            updateStatusDisplay();
        }
    }

    async function triggerUpdate() {
        if (state.updateStatus === 'updating') return;

        state.updateStatus = 'updating';
        updateStatusDisplay();

        try {
            const res = await fetch('/api/updates/trigger', { method: 'POST' });
            if (!res.ok) {
                handleUpdateStatus({ error: `The server answered ${res.status}` });
                return;
            }

            const { startedAt } = await res.json();
            pollHealth(startedAt);
        } catch (e) {
            console.error('[update] failed to trigger update:', e);
            handleUpdateStatus({ error: e.message });
        }
    }

    /** The old server keeps running while it fetches the update. Only when it is gone is the page reconnecting. */
    function showRestarting() {
        if (state.updateStatus !== 'updating') return;
        state.updateStatus = 'reconnecting';
        updateStatusDisplay();
    }

    let pollingHealth = false;

    /**
     * Waits for the updated server and reloads the page.
     *
     * startedAt is when the server that is being updated started. Once the
     * health check gives another time, the new one has taken over.
     */
    function pollHealth(startedAt) {
        if (pollingHealth) return;
        pollingHealth = true;

        const maxAttempts = 90; // 90 * 2 seconds = 3 minutes max
        let attempts = 0;

        const poll = async () => {
            // The server reported that the update failed.
            if (!updateInProgress()) {
                pollingHealth = false;
                return;
            }

            attempts++;
            try {
                const res = await fetch('/api/health', { cache: 'no-store' });
                if (!res.ok) showRestarting();
                if (res.ok) {
                    const data = await res.json();
                    if (data.started_at !== startedAt) {
                        state.updateStatus = 'done';
                        updateStatusDisplay();
                        try {
                            if ('caches' in window) {
                                const keys = await caches.keys();
                                await Promise.all(keys.map(k => caches.delete(k)));
                            }
                        } catch (e) {}

                        // Clear any pending reconnection timer before the reload.
                        if (reconnectTimer) {
                            clearInterval(reconnectTimer);
                            reconnectTimer = null;
                        }

                        setTimeout(() => location.reload(), 1500);
                        return;
                    }
                }
            } catch (e) {
                // The service is not ready yet.
                showRestarting();
            }

            if (attempts < maxAttempts) {
                setTimeout(poll, 2000);
            } else {
                pollingHealth = false;
                state.updateStatus = null;
                updateStatusDisplay();
                // The stream was left closed while waiting.
                if (!state.connected) connect();
            }
        };

        poll();
    }

    async function showChangelog() {
        if (!state.changelogHtml) {
            try {
                const res = await fetch('/api/changelog');
                const data = await res.json();
                if (data.changelog) {
                    const cleaned = data.changelog.replace(/^[\s\S]*?(?=^## \[?\d)/m, '');
                    state.changelogHtml = marked.parse(cleaned);
                }
            } catch (e) {
                console.error('[changelog] failed to fetch changelog:', e);
                return;
            }
        }
        document.getElementById('changelogBody').innerHTML = state.changelogHtml;
        document.getElementById('changelogOverlay').hidden = false;
    }

    function hideChangelog() {
        document.getElementById('changelogOverlay').hidden = true;
    }

    function setupChangelog() {
        const pill = document.getElementById('versionPill');
        const overlay = document.getElementById('changelogOverlay');
        const closeBtn = document.getElementById('changelogCloseBtn');

        pill.addEventListener('click', showChangelog);
        closeBtn.addEventListener('click', hideChangelog);
        overlay.addEventListener('click', e => {
            if (e.target === overlay) hideChangelog();
        });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && !overlay.hidden) hideChangelog();
        });
    }

    function setupUpdaterUI() {
        const checkBtn = document.getElementById('checkUpdatesBtn');
        const updateBtn = document.getElementById('updateBtn');
        if (state.updaterEnabled) {
            checkBtn.hidden = false;
            checkBtn.addEventListener('click', checkUpdates);
            updateBtn.addEventListener('click', triggerUpdate);
        }
    }

    function init() {
        const tr = document.getElementById('timeRangeSelect');
        if (tr) state.timeRange = tr.value;
        initTheme();
        FlowMap.init({ emptyMessage: Feed.emptyMessage, openClient: Spotlight.open });
        initClientTools();
        initMainTabs();
        fetchVersion();
        updateChartHeading();
        Charts.init();
        Charts.setPersistCallback(saveHiddenChartState);
        Charts.setLoadCallback(loadHiddenChartState);
        Selection.init({
            onChange: () => {
                applySelectionToRows();
                Feed.render(state.feedServer, state.feedFilters);
            },
        });
        Selection.setTab(state.topTab);
        Blocklists.init({
            searchServer: () => state.domainSearchServer,
            isCluster: () => state.isCluster,
            topServer: () => (state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer),
        });
        fetch('/api/config')
            .then(r => r.json())
            .then(cfg => {
                if (cfg.serverColors && typeof cfg.serverColors === 'object') state.serverColorMap = cfg.serverColors;
                if (cfg.cacheMaxEntries && typeof cfg.cacheMaxEntries === 'object') state.cacheMaxEntries = cfg.cacheMaxEntries;
                Feed.init(cfg.maxEntries);
                FlowMap.configure(cfg);
            })
            .catch(() => {})
            .finally(() => connect());

        setInterval(() => {
            if (!state.connected || state.lastFeedEvent === null) return;
            setFeedStall(Date.now() - state.lastFeedEvent > 120000);
        }, 15000);

        // Trigger a render refresh after extended idle (DPMS sleep, tab backgrounded, etc).
        // The browser can stall compositing until a user interaction event, leaving stale DOM
        // visible. Any pointermove or tab-return resets the 15-min cooldown.
        let lastInteraction = Date.now();
        function refreshAfterIdle() {
            const idle = Date.now() - lastInteraction > 900000;
            lastInteraction = Date.now();
            if (!idle) return;

            refreshChart();
            refreshTopLists();
            renderPerfCards();
            renderClusterCards();
            // A paused feed keeps the rows it was paused on.
            if (!state.feedPaused) Feed.render(state.feedServer, state.feedFilters);
        }
        document.addEventListener('pointermove', refreshAfterIdle);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') refreshAfterIdle();
        });
    }

    return { init };
})();

// Guarded so this module can be imported outside a browser (from a test).
if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => App.init());
}

export {
    App,
    // The decisions the messages make, so they can be checked on their own.
    serverNamesOf,
    isClusterState,
    defaultTabFor,
    isAggregateTab,
    effectiveTopServer,
    queryLogStatusOf,
    rangeCacheKey,
    viewerCount,
    nextUpdateStatus,
};
