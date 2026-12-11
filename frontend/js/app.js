'use strict';

const CLUSTER_KEY = '__cluster';
const FOLLOW_CHART_KEY = '__follow_chart';
const TOP_BLOCKLIST_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M8 1.5 2.5 3.4v4.2c0 3.1 2.2 5.8 5.5 7 3.3-1.2 5.5-3.9 5.5-7V3.4L8 1.5z"/></svg>';

const App = (() => {
    const state = {
        nodes:         {},
        top:           {},
        perf:          {},
        rttSeries:     {}, // mean recursive RTT history per server + __cluster, for the chart overlay
        rttOverlay:    false,
        rangeCache:    {}, // keyed by "server:type" for non-LiveHour fetches
        serverNames:   [],
        serverColorMap: {},
        colorMap:      {},
        activeTab:     null,
        chartServer:   null,
        topServer:     null,
        topTab:        'domains',
        feedServer:    'all',
        feedFilters:   new Set(),
        feedPaused:    false,
        lastFeedEvent: null,
        timeRange:     'LastHour',
        connected:     false,
        dashboardViewers: 0,
        lastUpdated:   null,
        isCluster:     false,
        updateStatus:   null,
        updaterEnabled: false,
        domainSearchServer: 'all',
        blockedLookup: false,
        changelogHtml: null,
    };

    let es = null;

    // ---- SSE ----------------------------------------------------------------
    let reconnectTimer = null;
    let connectTimeout = null;
    let stalenessTimer = null;
    let currentReconnectDelay = 3000;
    let lastConnectAttempt = 0;
    let lastMessageAt = 0;

    function updateInProgress() {
        return state.updateStatus === 'updating' ||
            state.updateStatus === 'restarting' ||
            state.updateStatus === 'reconnecting';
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
        // Cooldown: prevent rapid cycling (at most once every 2 seconds)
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

        es = new EventSource('/api/stream');

        // Timeout: if we don't get connected within 5 seconds, retry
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
            watchServer(state.chartServer);
        };

        es.onerror = (err) => {
            console.error('[stream] stream error:', err);
            clearConnectionTimers();
            state.connected = false;
            setConnDot('error');
            closeEventSource();

            // If an update is in progress, pollHealth handles the reconnection via reload.
            if (updateInProgress()) return;

            reconnectWithCountdown(3000);
        };

        es.onmessage = evt => {
            lastMessageAt = Date.now();
            let msg;
            try { msg = JSON.parse(evt.data); } catch (_) { return; }
            handleMessage(msg);
        };
    }

    function handleMessage(msg) {
        if (msg.type === 'stats') {
            state.nodes = msg.data;
            state.lastUpdated = new Date();

            const names = Object.keys(state.nodes).filter(k => k !== CLUSTER_KEY);
            const queryLogStatus = {};
            names.forEach(name => {
                queryLogStatus[name] = {
                    queryLogsApp:     state.nodes[name].queryLogsApp     || null,
                    queryLogsAppName: state.nodes[name].queryLogsAppName || null,
                    queryLogsLookupFailed: !!state.nodes[name].queryLogsLookupFailed,
                };
            });
            Feed.setServerStatus(queryLogStatus);
            const wasCluster = state.isCluster;
            state.isCluster = !!state.nodes[CLUSTER_KEY];

            if (names.length > 0 && (state.serverNames.join(',') !== names.join(',') || wasCluster !== state.isCluster)) {
                state.serverNames = names;
                updateServerDisplay();
                const defaultTab = state.isCluster ? CLUSTER_KEY : names[0];
                if (!state.activeTab) state.activeTab = defaultTab;
                const chartFallback = state.isCluster ? CLUSTER_KEY : names[0];
                if (!state.chartServer) state.chartServer = chartFallback;
                const isAggregate = state.activeTab === CLUSTER_KEY || state.activeTab === 'all';
                if (!state.topServer) {
                    state.topServer = isAggregate ? FOLLOW_CHART_KEY : state.activeTab;
                }
                state.feedServer = isAggregate ? 'all' : state.activeTab;
                // Initialize feed panel data-tab-type based on feed's own dropdown
                const fp = document.getElementById('feedPanel');
                if (fp) fp.dataset.tabType = state.feedServer === 'all' ? 'aggregate' : 'single';
                buildServerUI();
                renderPerfCards(); // show placeholders immediately on first server discovery

                // Populate chart and top list data immediately, without waiting for first poll
                watchServer(state.chartServer);
                refreshChart();
                refreshTopLists();
            }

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
            Feed.add(msg.server, msg.data, !!msg.cursorReset);
            Feed.scheduleRender(state.feedServer, state.feedFilters);

        } else if (msg.type === 'top') {
            state.top[msg.server] = msg.data;
            const effectiveTop = state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer;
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
            state.dashboardViewers = Math.max(0, Number(msg.data?.count) || 0);
            renderDashboardViewers();
        } else if (msg.type === 'range-dashboard') {
            const key = msg.server + ':' + msg.range;
            state.rangeCache[key] = msg.data;
            if (state.timeRange === msg.range && state.chartServer === msg.server) {
                hideRangeLoading();
                const data = msg.data;
                if (data.mainChartData) data.mainChartData.tzOffset = new Date().getTimezoneOffset();
                Charts.updateFromData(data, getDatasetMode());
            }
            if (msg.range === state.timeRange && isCardServerVisible(msg.server)) {
                renderClusterCards();
            }
        } else if (msg.type === 'range-top') {
            state.rangeCache[msg.server + ':' + msg.range + ':TopDomains']        = { topDomains:        msg.data.domains || [] };
            state.rangeCache[msg.server + ':' + msg.range + ':TopBlockedDomains'] = { topBlockedDomains: msg.data.blocked || [] };
            state.rangeCache[msg.server + ':' + msg.range + ':TopClients']        = { topClients:        msg.data.clients || [] };
            const effectiveTop = state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer;
            if (state.timeRange === msg.range && msg.server === effectiveTop) {
                refreshTopLists();
            }
        }
    }

    // ---- Server UI (tabs + selects) -----------------------------------------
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

    // ---- Custom dropdown for <select> elements ----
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
        arrow.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M3.5 5 L8 10 L12.5 5 L13.9 6.4 L8 11.7 L2.1 6.4 Z"/></svg>';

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

        // Ensure activeTab is still valid
        const validKeys = [state.isCluster ? CLUSTER_KEY : 'all', ...state.serverNames];
        if (!validKeys.includes(state.activeTab)) {
            state.activeTab = validKeys[0];
        }

        nav.querySelectorAll('.stab').forEach(b => b.classList.toggle('active', b.dataset.key === state.activeTab));
    }

    function makeTab(label, key) {
        const btn = document.createElement('button');
        btn.className = 'stab' + (state.activeTab === key ? ' active' : '');
        btn.dataset.key = key;

        const color = serverColor(key);
        if (color) {
            const dot = document.createElement('span');
            dot.className = 'tab-dot ' + color;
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
            state.topServer   = FOLLOW_CHART_KEY;
            state.feedServer  = 'all';
        } else if (key === 'all') {
            state.chartServer = state.serverNames[0] || null;
            state.topServer   = FOLLOW_CHART_KEY;
            state.feedServer  = 'all';
        } else {
            state.chartServer = key;
            state.topServer   = key;
            state.feedServer  = key;
        }

        document.querySelectorAll('.stab').forEach(b => b.classList.toggle('active', b.dataset.key === key));
        // Set data-tab-type on feed panel for responsive feed column visibility
        const feedPanel = document.getElementById('feedPanel');
        if (feedPanel) {
            feedPanel.dataset.tabType = state.feedServer === 'all' ? 'aggregate' : 'single';
        }
        updateServerDisplay();
        toggleServerSelects();
        syncSelects();
        loadAndApplyFeedFilters();
        renderClusterCards();
        watchServer(state.chartServer);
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
        // Browser form-restore may update the select after App.init() reads it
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
        const options = state.isCluster
            ? [{ value: CLUSTER_KEY, label: 'Cluster (all nodes)' }]
            : [{ value: 'all', label: 'All servers' }];

        for (const n of state.serverNames) options.push({ value: n, label: n });

        const selected = options.some(o => o.value === preferred)
            ? preferred
            : options[0]?.value || 'all';

        populateSelect('domainSearchServerSelect', options, selected);
        state.domainSearchServer = selected;
        updateBlockListScope();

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
            dot.className = 'sel-dot';
            sel.parentNode.insertBefore(dot, sel);
        }
    }

    function updateSelDot(selectId, key) {
        const dot = document.getElementById(selectId + 'Dot');
        if (!dot) return;
        const effectiveKey = (selectId === 'topServerSelect' && key === FOLLOW_CHART_KEY) ? state.chartServer : key;
        const color = serverColor(effectiveKey);
        dot.className = 'sel-dot' + (color ? ' ' + color : '');
    }

    function syncSelects() {
        const cs = document.getElementById('chartServerSelect');
        if (cs) { cs.value = state.chartServer || ''; updateSelDot('chartServerSelect', state.chartServer); syncCustomSelect('chartServerSelect'); }
        const ts = document.getElementById('topServerSelect');
        if (ts) { ts.value = state.topServer || ''; updateSelDot('topServerSelect', state.topServer); syncCustomSelect('topServerSelect'); }
        const fs = document.getElementById('feedServerSelect');
        if (fs) { fs.value = state.feedServer; updateSelDot('feedServerSelect', state.feedServer); syncCustomSelect('feedServerSelect'); }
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

    function watchServer(name) {
        if (!name) return;
        fetch('/api/watch-server?server=' + encodeURIComponent(name)).catch(() => {});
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

        el('timeRangeSelect') && (el('timeRangeSelect').onchange = e => {
            state.timeRange = e.target.value;
            updateChartHeading();
            refreshChart();
            refreshTopLists();
            renderClusterCards();
        });
        el('chartServerSelect') && (el('chartServerSelect').onchange = e => {
            state.chartServer = e.target.value;
            updateSelDot('chartServerSelect', state.chartServer);
            watchServer(state.chartServer);
            refreshChart();
            if (state.topServer === FOLLOW_CHART_KEY) {
                updateSelDot('topServerSelect', state.topServer);
                refreshTopLists();
            }
        });
        el('chartDatasetSelect') && (el('chartDatasetSelect').onchange = () => {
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

        el('topServerSelect') && (el('topServerSelect').onchange = e => {
            state.topServer = e.target.value;
            updateSelDot('topServerSelect', state.topServer);
            refreshTopLists();
        });
        el('feedServerSelect') && (el('feedServerSelect').onchange = e => {
            state.feedServer = e.target.value;
            updateSelDot('feedServerSelect', state.feedServer);
            const fp = el('feedPanel');
            if (fp) fp.dataset.tabType = state.feedServer === 'all' ? 'aggregate' : 'single';
            loadAndApplyFeedFilters();
            Feed.render(state.feedServer, state.feedFilters);
        });
        el('domainSearchServerSelect') && (el('domainSearchServerSelect').onchange = e => {
            state.domainSearchServer = e.target.value;
            updateBlockListScope();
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
        el('feedFilterAll') && el('feedFilterAll').addEventListener('click', () => {
            document.querySelectorAll('.feed-filter-check').forEach(cb => { cb.checked = true; state.feedFilters.add(cb.value); });
            saveFeedFilters(state.feedServer, state.feedFilters);
            Feed.render(state.feedServer, state.feedFilters);
        });
        el('feedFilterNone') && el('feedFilterNone').addEventListener('click', () => {
            state.feedFilters.clear();
            document.querySelectorAll('.feed-filter-check').forEach(cb => { cb.checked = false; });
            saveFeedFilters(state.feedServer, state.feedFilters);
            Feed.render(state.feedServer, state.feedFilters);
        });

        const ICON_PAUSE = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M5.5 3.5A1.5 1.5 0 017 5v6a1.5 1.5 0 01-3 0V5a1.5 1.5 0 011.5-1.5zm5 0A1.5 1.5 0 0112 5v6a1.5 1.5 0 01-3 0V5a1.5 1.5 0 011.5-1.5z"/></svg>';
        const ICON_PLAY  = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M10.804 8L5 4.633v6.734L10.804 8zm.792-.696a.802.802 0 010 1.392l-6.363 3.692C4.713 12.69 4 12.345 4 11.692V4.308c0-.653.713-.998 1.233-.696l6.363 3.692z"/></svg>';

        el('feedPauseBtn') && el('feedPauseBtn').addEventListener('click', () => {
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

    function clearDomainSearchResults() {
        const input = document.getElementById('domainSearchInput');
        const serverSel = document.getElementById('domainSearchServerSelect');
        const summary = document.getElementById('domainSearchSummary');
        const results = document.getElementById('domainSearchResults');
        const blockedSection = document.getElementById('blockedLookupResults');
        const checkbox = document.getElementById('blockedResultCheckbox');

        if (input) input.value = '';
        if (checkbox) { checkbox.checked = false; state.blockedLookup = false; }
        if (summary) { summary.className = 'domain-search-summary no-data'; summary.textContent = 'Enter a domain to inspect DNS cache.'; }
        if (results) results.innerHTML = '';
        if (blockedSection) blockedSection.innerHTML = '';
        // optionally reset server select to 'all'
        if (serverSel) { serverSel.value = state.domainSearchServer || 'all'; syncCustomSelect('domainSearchServerSelect'); }
    }

    let topBlockListPopover = null;
    let topBlockListPopoverButton = null;
    let topBlockListPopoverTimer = null;

    function clearTopPopoverTimer() {
        if (topBlockListPopoverTimer) clearTimeout(topBlockListPopoverTimer);
        topBlockListPopoverTimer = null;
    }

    function closeTopBlockListPopover() {
        clearTopPopoverTimer();
        if (topBlockListPopoverButton) {
            topBlockListPopoverButton.removeEventListener('mouseleave', scheduleCloseTopBlockListPopover);
            topBlockListPopoverButton.classList.remove('top-row-action-open');
            topBlockListPopoverButton = null;
        }
        if (!topBlockListPopover) return;
        topBlockListPopover.remove();
        topBlockListPopover = null;
        document.removeEventListener('pointerdown', handleTopPopoverDismiss, true);
        document.removeEventListener('keydown', handleTopPopoverDismiss, true);
        window.removeEventListener('resize', closeTopBlockListPopover);
        window.removeEventListener('scroll', handleTopPopoverScroll, true);
    }

    function scheduleCloseTopBlockListPopover() {
        clearTopPopoverTimer();
        topBlockListPopoverTimer = setTimeout(closeTopBlockListPopover, 220);
    }

    function handleTopPopoverScroll(e) {
        if (topBlockListPopover?.contains(e.target)) return;
        closeTopBlockListPopover();
    }

    function handleTopPopoverDismiss(e) {
        if (e.type === 'keydown') {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
        } else if (topBlockListPopover?.contains(e.target) || e.target.closest?.('.top-row-action')) {
            return;
        }
        closeTopBlockListPopover();
    }

    function positionTopBlockListPopover(button, el) {
        const rect = button.getBoundingClientRect();
        const pad = 8;
        const width = el.offsetWidth;
        const height = el.offsetHeight;
        const left = Math.max(pad, Math.min(rect.right - width, window.innerWidth - width - pad));
        let top = rect.bottom + 6;
        if (top + height > window.innerHeight - pad) top = Math.max(pad, rect.top - height - 6);
        el.style.left = Math.round(left) + 'px';
        el.style.top = Math.round(top) + 'px';
    }

    async function showBlockListsFromTop(button, domain) {
        const name = String(domain || '').trim();
        if (!name) return;

        if (topBlockListPopover) {
            const same = topBlockListPopover.dataset.domain === name;
            closeTopBlockListPopover();
            if (same) return;
        }

        const effectiveServer = state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer;
        const sel = document.getElementById('domainSearchServerSelect');
        const allowed = sel ? Array.from(sel.options).map(option => option.value) : [];
        let target = effectiveServer || 'all';
        if (allowed.length && !allowed.includes(target)) target = state.isCluster ? CLUSTER_KEY : 'all';

        const el = document.createElement('div');
        el.className = 'block-list-popover';
        el.dataset.domain = name;
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-label', 'Blocklists for ' + name);
        el.style.visibility = 'hidden';
        document.body.appendChild(el);
        topBlockListPopover = el;
        topBlockListPopoverButton = button;
        button.classList.add('top-row-action-open');
        const setContent = html => {
            el.style.visibility = 'hidden';
            el.innerHTML = html;
            const title = el.querySelector('.block-list-popover-title');
            if (title) {
                const needed = title.scrollWidth + 26;
                el.style.width = Math.min(needed, window.innerWidth - 16) + 'px';
            } else {
                el.style.width = '';
            }
            positionTopBlockListPopover(button, el);
            el.style.visibility = '';
        };
        document.addEventListener('pointerdown', handleTopPopoverDismiss, true);
        document.addEventListener('keydown', handleTopPopoverDismiss, true);
        window.addEventListener('resize', closeTopBlockListPopover);
        window.addEventListener('scroll', handleTopPopoverScroll, true);
        if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
            button.addEventListener('mouseleave', scheduleCloseTopBlockListPopover);
            el.addEventListener('mouseenter', clearTopPopoverTimer);
            el.addEventListener('mouseleave', scheduleCloseTopBlockListPopover);
        }

        try {
            const url = '/api/cache/search?domain=' + encodeURIComponent(name) + '&server=' + encodeURIComponent(target) + '&blocked=1&cache=0';
            const res = await fetch(url, { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok) throw new Error('Lookup failed.');
            if (topBlockListPopover !== el) return;

            const summary = data.blockedSummary;
            const lists = Array.isArray(summary?.lists) ? summary.lists : [];
            const names = [...new Set(lists.map(list => String(list.name || '').trim()).filter(Boolean))];
            if (!summary || !summary.ok) {
                setContent('<div class="block-list-popover-title">Lookup failed.</div>');
            } else if (!names.length) {
                setContent('<div class="block-list-popover-title">No block list reported.</div>');
            } else {
                setContent('<div class="block-list-popover-title">Appears on the following blocklist(s):</div>' +
                    '<div class="block-list-popover-names">' + names.map(listName => '<div class="block-list-popover-name">- ' + esc(listName) + '</div>').join('') + '</div>');
            }
        } catch {
            if (topBlockListPopover !== el) return;
            setContent('<div class="block-list-popover-title">Lookup failed.</div>');
        }
    }

    function initTopBlockListActions() {
        const content = document.getElementById('topContent');
        if (!content || content.dataset.ready === 'true') return;
        content.dataset.ready = 'true';
        content.addEventListener('click', e => {
            const btn = e.target.closest('.top-row-action');
            if (!btn) return;
            e.preventDefault();
            e.stopPropagation();
            const row = btn.closest('.top-row');
            showBlockListsFromTop(btn, btn.dataset.name || row?.dataset.name || '');
        });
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

        state.domainSearchServer = serverSel?.value || state.domainSearchServer || 'all';
        state.blockedLookup = document.getElementById('blockedResultCheckbox')?.checked || false;
        summary.className = 'domain-search-summary no-data';
        summary.textContent = 'Searching cache...';
        results.innerHTML = '';
        if (blockedSection) blockedSection.innerHTML = '';
        if (btn) btn.disabled = true;

        try {
            const url = '/api/cache/search?domain=' + encodeURIComponent(domain) + '&server=' + encodeURIComponent(state.domainSearchServer) + '&blocked=' + (state.blockedLookup ? '1' : '0');
            const res = await fetch(url, { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Cache search failed');
            renderDomainCacheResults(data);
        } catch (e) {
            summary.className = 'domain-search-summary domain-search-error';
            summary.textContent = e.message || 'Cache search failed';
        } finally {
            if (btn) btn.disabled = false;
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
            : (cachedServers.length ? '1 server' : '0 servers');

        const summaryClass = cachedServers.length ? 'domain-search-hit' : 'domain-search-miss';
        summary.className = 'domain-search-summary ' + summaryClass;
        summary.textContent = data.domain + ' is cached on ' + serverCountText + '.';

        if (blockedSection) {
            blockedSection.innerHTML = data.blockedLookup && data.blockedSummary
                ? renderBlockedLookupSummary(data.blockedSummary, data.domain)
                : '';
        }

        results.innerHTML =
            '<div class="domain-search-result-details">' +
                '<div class="domain-search-target">' +
                    '<div>' +
                        '<div class="domain-search-title">' + esc(data.domain) + '</div>' +
                        '<div class="domain-search-meta">' + serverCountText + '</div>' +
                    '</div>' +
                    '<div class="domain-server-list">' +
                        cachedServers.map(server => '<span class="domain-server-pill">' + esc(server) + '</span>').join('') +
                    '</div>' +
                '</div>' +
                '<div class="domain-search-node-list">' +
                    selectedServers.map(renderDomainCacheNode).join('') +
                '</div>' +
            '</div>';
    }

    function renderDomainCacheNode(node) {
        const statusClass = !node.ok ? 'domain-node-error' : node.cached ? 'domain-node-hit' : 'domain-node-miss';
        const statusBadgeClass = !node.ok
            ? 'neutral'
            : node.blockedLookup
                ? node.cached ? 'danger' : 'success'
                : node.cached ? 'success' : 'danger';
        const statusText = !node.ok
            ? 'Error'
            : node.blockedLookup
                ? node.cached ? 'Blocked' : 'Not blocked'
                : node.cached ? 'Cached' : 'Not cached';
        const allRecords = collectCacheRecords(node);
        const records = allRecords.filter(r => !isDnssecRecordType(r.record));
        
        let body;
        if (!node.ok) {
            body = '<div class="domain-cache-empty">' + esc(node.error || 'Unable to search this node') + '</div>';
        } else if (records.length > 0) {
            body = '<div class="domain-cache-table-wrap"><table class="domain-cache-table"><thead><tr><th>Type</th><th>Answer</th><th>TTL</th><th>Status</th></tr></thead><tbody>' +
                    records.map(renderDomainCacheRecord).join('') +
                    '</tbody></table></div>';
        } else if (allRecords.length > 0) {
            body = '<div class="domain-cache-empty">Only DNSSEC records cached for this domain on this node.</div>';
        } else {
            body = '<div class="domain-cache-empty">Domain not cached on this node.</div>';
        }

        return '<article class="domain-cache-node ' + statusClass + '">' +
            '<div class="domain-cache-node-head">' +
            '<div class="domain-search-node-title"><span class="srv-card-name">' + esc(node.server) + '</span>' +
            (node.domain && node.domain !== node.server ? '<span class="node-domain">' + esc(node.domain) + '</span>' : '') +
            '</div>' +
            '<span class="status-badge ' + statusBadgeClass + '">' + statusText + '</span>' +
            '</div>' +
            body +
            '</article>';
    }

    function formatBlockedSource(value) {
        const normalized = String(value || '').trim().toLowerCase();
        if (!normalized) return value;
        return normalized === 'block-list-zone' ? 'URL Blocklist'
            : normalized === 'blocked-zone' ? 'Local Blocked Zone'
            : normalized === 'advanced-blocking-app' ? 'Advanced Blocking App'
            : value;
    }

    function renderBlockedLookupSummary(node, queryDomain) {
        const parsedEntries = Array.isArray(node.blockedMeta?.entries) && node.blockedMeta.entries.length
            ? node.blockedMeta.entries
            : node.blockedMeta?.parsed ? [node.blockedMeta.parsed] : [];
        const labelMap = {
            source: 'Source',
            group: 'Group',
            blockreason: 'Reason',
            reason: 'Reason',
        };
        const skipKeys = new Set(['domain', 'raw', 'blocklisturl', 'blocklist', 'block list']);

        const splitValues = value => {
            if (typeof value !== 'string') return [String(value)];
            const parts = value.split(/[,;]\s*/).map(v => v.trim()).filter(Boolean);
            return parts.length ? parts : [value];
        };

        const detailMap = new Map();
        parsedEntries.forEach(entry => {
            for (const [key, value] of Object.entries(entry || {})) {
                if (!value) continue;
                const normalized = key.toLowerCase();
                if (skipKeys.has(normalized) || !labelMap[normalized]) continue;

                const label = labelMap[normalized];
                const displayValue = normalized === 'source' ? formatBlockedSource(value) : value;
                const values = splitValues(displayValue).map(v => esc(v));

                const group = detailMap.get(label) || { label, values: [] };
                values.forEach(v => {
                    if (!group.values.includes(v)) group.values.push(v);
                });
                detailMap.set(label, group);
            }
        });

        const details = [];
        detailMap.forEach(({ label, values }) => {
            if (!values.length) return;
            details.push({ label, value: values[0] });
            values.slice(1).forEach(value => details.push({ label: '', value }));
        });

        const fromAdvancedBlocking = parsedEntries.some(entry => String(entry?.source || '').trim().toLowerCase() === 'advanced-blocking-app');
        if (fromAdvancedBlocking) {
            details.push({ label: 'Note', value: 'The Advanced Blocking App reports only the first matching list, so this name may be on more lists.' });
        }

        const lists = Array.isArray(node.lists) ? node.lists : [];
        const asked = String(queryDomain || '').replace(/\.+$/, '').toLowerCase();
        const listHtml = lists.map(list => {
            const url = list.url ? '<div class="blocked-list-url">' + esc(list.url) + '</div>' : '';
            const matched = String(list.matchedDomain || '').replace(/\.+$/, '').toLowerCase();
            const match = list.matchedDomain && matched !== asked
                ? '<div class="blocked-list-match">Matched ' + esc(list.matchedDomain) + '</div>'
                : '';
            return '<div class="blocked-list-item"><div class="blocked-list-name">' + esc(list.name || 'Block list') + '</div>' + url + match + '</div>';
        }).join('');

        const hasBlockedMeta = node.blocked || lists.length || (node.blockedMeta && (
            (Array.isArray(node.blockedMeta.entries) && node.blockedMeta.entries.length > 0) ||
            (node.blockedMeta.parsed && Object.keys(node.blockedMeta.parsed).length > 0) ||
            node.blockedMeta.source || node.blockedMeta.group
        ));
        const statusBadge = node.ok
            ? hasBlockedMeta
                ? '<span class="status-badge danger">Blocked</span>'
                : '<span class="status-badge success">Not blocked</span>'
            : '<span class="status-badge neutral">Lookup failed</span>';

        let note = '';
        if (!node.ok) {
            note = '<div class="blocked-list-note">' + esc(node.error || 'Lookup failed') + '</div>';
        } else if (node.reportError) {
            note = '<div class="blocked-list-note">' + esc(node.reportError) + '</div>';
        } else if (lists.length) {
            // The Note row above already covers Advanced Blocking results, and manual
            // entries have no overlap to explain. Only built-in URL lists get this line.
            const hasUrlList = lists.some(list => String(list.source || '').trim().toLowerCase() === 'block-list-zone');
            if (hasUrlList && !fromAdvancedBlocking) {
                note = '<div class="blocked-list-note">Every built-in block list that matched is shown.</div>';
            }
        } else if (hasBlockedMeta) {
            note = '<div class="blocked-list-note">' + (node.txtBlockingReport === false
                ? 'Allow TXT Blocking Report is off, so built-in block lists cannot be reported.'
                : 'No block list was reported. The Advanced Blocking app only names the first matching list, and a manual block may have no list URL.') + '</div>';
        } else {
            note = '<div class="blocked-list-note">' + (node.txtBlockingReport === true
                ? 'No block list reported. The name is not blocked.'
                : node.txtBlockingReport === false
                    ? 'Allow TXT Blocking Report is off, so built-in block lists cannot be reported. This name may still be blocked.'
                    : 'No block list reported. The name is not blocked, or Allow TXT Blocking Report is off.') + '</div>';
        }

        const detailHtml = details.length
            ? details.map(item => '<div class="blocked-lookup-meta-row"><span class="blocked-lookup-meta-label">' + (item.label ? esc(item.label + ':') : '&nbsp;') + '</span><span class="blocked-lookup-meta-value">' + item.value + '</span></div>').join('')
            : '';

        return '<article class="blocked-lookup-card">' +
            '<div class="blocked-lookup-card-header">' +
                '<div class="blocked-lookup-card-title">' + esc(node.server) + '</div>' +
                '<div>' + statusBadge + '</div>' +
            '</div>' +
            (listHtml ? '<div class="blocked-list">' + listHtml + '</div>' : '') +
            (detailHtml ? '<div class="blocked-lookup-card-meta">' + detailHtml + '</div>' : '') +
            note +
        '</article>';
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

        return '<tr>' +
            '<td>' + esc(type) + '</td>' +
            '<td>' + esc(answer) + (lastUsed ? '<div class="record-meta">' + esc(lastUsed) + '</div>' : '') + '</td>' +
            '<td>' + esc(ttl) + '</td>' +
            '<td>' + esc(status) + '</td>' +
            '</tr>';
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
        const raw = String(record.dnsSecStatus || record.dnssecStatus || record.validationStatus || record.securityStatus || record.security || record.secure || record.status || '').trim().toLowerCase();
        if (!raw) return 'Unknown';
        if (raw.includes('insecure') || raw.includes('bogus') || raw.includes('failed')) return 'Insecure';
        if (raw.includes('disabled') || raw.includes('not supported')) return 'Disabled';
        if (raw.includes('secure') || raw.includes('validated') || raw === 'ok') return 'Secure';
        return raw.charAt(0).toUpperCase() + raw.slice(1);
    }

    function getRecordLastUsed(record) {
        const last = record.lastUsedOn || record.lastUsedValue || record.lastUsed || record.lastAccessed || record.lastSeen || record.lastUsedAt || record.lastSeenAt || record.lastQuery;
        if (!last) return '';
        if (typeof last === 'number') return 'Last used: ' + last;
        const date = new Date(last);
        if (!isNaN(date)) return 'Last used: ' + relativeTime(date.toISOString());
        return 'Last used: ' + last;
    }

    function getDatasetMode() {
        const sel = document.getElementById('chartDatasetSelect');
        return sel ? sel.value : 'overview';
    }

    // ---- Render cards / cluster view ----------------------------------------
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
    }

    function renderClusterView(container) {
        const cluster = state.nodes[CLUSTER_KEY];
        if (!cluster) return;

        // Aggregate stat card
        container.appendChild(buildAggregateCard(cluster));

        // Per-node stat cards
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

        // Cluster node table (full width)
        if (cluster.clusterNodes?.length) {
            container.appendChild(buildNodeTable(cluster.clusterNodes, cluster.clusterDomain));
        }
    }

    function buildAggregateCard(cluster) {
        let st;
        if (state.timeRange === 'LastHour') {
            st = cluster.stats?.stats || {};
        } else {
            const cached = state.rangeCache[CLUSTER_KEY + ':' + state.timeRange];
            if (!cached) {
                const card = document.createElement('div');
                card.className = 'srv-card';
                card.innerHTML =
                    '<div class="srv-card-header">' +
                    '<span class="srv-card-name">Cluster</span>' +
                    '<span class="card-badge">' + esc(cluster.clusterDomain || '') + '</span>' +
                    '</div>' +
                    '<div class="srv-card-role"><span class="node-badge primary">Cluster</span></div>' +
                    '<div class="srv-card-loading">Loading…</div>';
                return card;
            }
            st = cached.stats || {};
        }
        const total   = st.totalQueries      || 0;
        const blocked = st.totalBlocked      || 0;
        const cached  = st.totalCached       || 0;
        const noerr   = st.totalNoError      || 0;
        const nx      = st.totalNxDomain     || 0;
        const fail    = st.totalServerFailure|| 0;
        const clients = st.totalClients      || 0;
        const recursive = st.totalRecursive  || 0;
        const auth    = st.totalAuthoritative|| 0;
        const refused = st.totalRefused      || 0;
        const dropped = st.totalDropped      || 0;
        const pct     = total > 0 ? Math.round(blocked / total * 100) : 0;

        const card = document.createElement('div');
        card.className = 'srv-card';
        card.innerHTML =
            '<div class="srv-card-header">' +
            '<span class="srv-card-name">Cluster</span>' +
            '<span class="card-badge">' + esc(cluster.clusterDomain || '') + '</span>' +
            '</div>' +
            '<div class="srv-card-role"><span class="node-badge primary">Cluster</span></div>' +
            '<div class="srv-stats-grid">' +
            statMini('Total',   fmtNum(total),   'blue') +
            statMini('No Error', fmtNum(noerr),   'green') +
            statMini('Failures', fmtNum(fail),    'red') +
            statMini('NXDOMAIN', fmtNum(nx),     'ora') +
            statMini('Refused',  fmtNum(refused), 'slate') +
            statMini('Authoritative', fmtNum(auth), 'yel') +
            statMini('Recursive', fmtNum(recursive), 'pur') +
            statMini('Cached',   fmtNum(cached),  'teal') +
            statMini('Blocked',  fmtNum(blocked), 'red') +
            statMini('Dropped',  fmtNum(dropped), 'slate') +
            statMini('Clients',  fmtNum(clients), 'pur') +
            '</div>' +
            '<div class="srv-card-footer">' +
            '<span class="blocked-pct">' + pct + '% blocked</span>' +
            '<div class="blocked-bar"><div class="blocked-bar-fill" style="width:' + Math.min(pct, 100) + '%"></div></div>' +
            '</div>';
        return card;
    }

    function buildNodeTable(nodes, clusterDomain) {
        const wrap = document.createElement('div');
        wrap.className = 'node-table-wrap card';

        let rows = nodes.map(n => {
            const stateClass = n.state === 'Self' || n.state === 'Connected' ? 'node-online' : 'node-offline';
            const typeBadge  = n.type === 'Primary' ? '<span class="node-badge primary">Primary</span>' : '<span class="node-badge secondary">Secondary</span>';
            const ip         = (n.ipAddresses || []).join(', ');
            const url        = n.url || 'http://' + (n.name || n.ipAddresses?.[0] || '') + ':5380';
            const upSince    = n.upSince    ? relativeTime(n.upSince)    : '';
            const lastSeen   = n.lastSeen   ? relativeTime(n.lastSeen)   : (n.state === 'Self' ? 'self' : '');
            const lastSynced = n.configLastSynced && !n.configLastSynced.startsWith('0001-') ? relativeTime(n.configLastSynced) : '';

            return '<tr class="node-row">' +
                '<td><span class="node-dot ' + stateClass + '"></span> <span class="node-name" title="' + esc(n.name) + '">' + esc(n.name) + '</span></td>' +
                '<td class="node-role">' + typeBadge + '</td>' +
                '<td class="node-url"><a href="' + esc(safeUrl(url)) + '" target="_blank">' + esc(url) + '</a></td>' +
                '<td class="node-ip"><span class="node-ip-text" title="' + esc(ip) + '">' + esc(ip) + '</span></td>' +
                '<td class="node-time node-uptime">up ' + esc(upSince) + '</td>' +
                '<td class="node-time node-lastseen">' + esc(lastSeen) + '</td>' +
                '<td class="node-time node-lastsynced">' + (lastSynced ? 'synced ' + esc(lastSynced) : '') + '</td>' +
                '<td class="node-state-cell"><span class="node-state ' + stateClass + '">' + esc(n.state) + '</span></td>' +
                '</tr>';
        }).join('');

        wrap.innerHTML =
            '<div class="card-header"><h2 class="card-title">Cluster Nodes' +
            (clusterDomain ? ' <span class="node-domain">' + esc(clusterDomain) + '</span>' : '') + '</h2></div>' +
            '<div class="node-table-scroll"><table class="node-table">' +
            '<thead><tr><th>Node</th><th class="node-role">Role</th><th class="node-url">URL</th><th class="node-ip">IP</th>' +
            '<th class="node-uptime">Uptime</th><th class="node-lastseen">Last Seen</th><th class="node-lastsynced">Last Synced</th><th class="node-state-cell">State</th></tr></thead>' +
            '<tbody>' + rows + '</tbody>' +
            '</table></div>';
        return wrap;
    }

    function buildServerCard(name, node, role) {
        const card = document.createElement('div');
        card.className = 'srv-card' + (node?.error ? ' offline' : '');

        if (!node || node.error) {
            card.innerHTML =
                '<div class="srv-card-header">' +
                '<span class="srv-card-name">' + esc(name) + '</span>' +
                '<span class="card-badge" style="color:var(--accent-red)">offline</span>' +
                '</div>';
            return card;
        }

        let st;
        if (state.timeRange === 'LastHour') {
            st = node.stats?.stats || {};
        } else {
            const rangeEntry = state.rangeCache[name + ':' + state.timeRange];
            if (!rangeEntry) {
                card.innerHTML =
                    '<div class="srv-card-header">' +
                    '<span class="srv-card-name">' + esc(node.dnsServerDomain || name) + '</span>' +
                    '<span class="card-badge">Loading…</span>' +
                    '</div>';
                return card;
            }
            st = rangeEntry.stats || {};
        }
        const total   = st.totalQueries      || 0;
        const blocked = st.totalBlocked      || 0;
        const cached  = st.totalCached       || 0;
        const noerr   = st.totalNoError      || 0;
        const nx      = st.totalNxDomain     || 0;
        const fail    = st.totalServerFailure|| 0;
        const clients = st.totalClients      || 0;
        const recursive = st.totalRecursive  || 0;
        const auth    = st.totalAuthoritative|| 0;
        const refused = st.totalRefused      || 0;
        const dropped = st.totalDropped      || 0;
        const pct     = total > 0 ? Math.round(blocked / total * 100) : 0;

        if (!role && node.clusterInitialized === false) role = 'Standalone';
        const badgeClass = role === 'Primary' ? 'primary' : role === 'Secondary' ? 'secondary' : 'standalone';
        const roleBadge = role
            ? '<span class="node-badge ' + badgeClass + '">' + esc(role) + '</span>'
            : '';

        card.innerHTML =
            '<div class="srv-card-header">' +
            '<span class="srv-card-name">' + esc(node.dnsServerDomain || name) + '</span>' +
            '<span class="card-badge">v' + esc(node.version) + '</span>' +
            '</div>' +
            (roleBadge ? '<div class="srv-card-role">' + roleBadge + '</div>' : '') +
            '<div class="srv-stats-grid">' +
            statMini('Total',   fmtNum(total), 'blue') +
            statMini('No Error', fmtNum(noerr), 'green') +
            statMini('Failures', fmtNum(fail), 'red') +
            statMini('NXDOMAIN', fmtNum(nx), 'ora') +
            statMini('Refused',  fmtNum(refused), 'slate') +
            statMini('Authoritative', fmtNum(auth), 'yel') +
            statMini('Recursive', fmtNum(recursive), 'pur') +
            statMini('Cached',   fmtNum(cached),  'teal') +
            statMini('Blocked',  fmtNum(blocked), 'red') +
            statMini('Dropped',  fmtNum(dropped), 'slate') +
            statMini('Clients',  fmtNum(clients), 'pur') +
            '</div>' +
            '<div class="srv-card-footer">' +
            '<span class="blocked-pct">' + pct + '% blocked</span>' +
            '<div class="blocked-bar"><div class="blocked-bar-fill" style="width:' + Math.min(pct, 100) + '%"></div></div>' +
            '</div>';
        return card;
    }

    function statMini(label, value, colorClass) {
        return '<div class="stat-mini"><span class="stat-mini-label">' + esc(label) +
               '</span><span class="stat-mini-value ' + colorClass + '">' + esc(value) + '</span></div>';
    }

    // ---- Server display name map -------------------------------------------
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

    // ---- Server indicators --------------------------------------------------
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

            temp.innerHTML = names.map(name => {
                const node = state.nodes[name];
                const ok = node && !node.error;
                const displayName = isShort ? shortName(name) : name;
                return '<span class="server-pill ' + (ok ? 'online' : 'offline') + '">' +
                       '<span class="pill-dot"></span>' + esc(displayName) + '</span>';
            }).join('');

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

        // Only re-render when server list or online/offline states change
        const fingerprint = state.serverNames.map(name => {
            const node = state.nodes[name];
            return name + ':' + (node && !node.error ? '1' : '0');
        }).join(',');
        if (fingerprint === lastIndicatorFingerprint) return;
        lastIndicatorFingerprint = fingerprint;

        if (indicatorObs) indicatorObs.disconnect();

        // Render both full and short formats inside the DOM once
        el.innerHTML = state.serverNames.map(name => {
            const node = state.nodes[name];
            const ok = node && !node.error;
            return '<span class="server-pill ' + (ok ? 'online' : 'offline') + '" title="' + esc(name) + '">' +
                   '<span class="pill-dot"></span>' +
                   '<span class="pill-name-full">' + esc(name) + '</span>' +
                   '<span class="pill-name-short">' + esc(shortName(name)) + '</span>' +
                   '</span>';
        }).join('');

        // Measure natural full width using offscreen clone
        indicatorFullWidth = measureNaturalWidth(state.serverNames, false) || el.scrollWidth;

        // Initial check: if it overflows, toggle to short mode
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

        // Smoothly toggle class on resize threshold to avoid layout thrashing and DOM writes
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
        el.innerHTML = '<span class="pill-dot"></span>' + fmtNum(state.dashboardViewers) + ' ' + viewerLabel;
    }

    // ---- Performance cards --------------------------------------------------
    function renderPerfCards() {
        const container = document.getElementById('perfCards');
        if (!container) return;

        // Single server: perf card is rendered inline next to the stats card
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
        card.className = 'srv-card perf-card';

        const node = state.nodes[name];
        const st = node?.stats?.stats || {};
        const cachedEntries = st.cachedEntries || 0;
        const totalCached = st.totalCached || 0;
        const totalRecursive = st.totalRecursive || 0;
        const denominator = totalRecursive + totalCached;
        const statsHitRate = denominator > 0 ? Math.round(totalCached / denominator * 100) : null;

        const cacheMax = state.cacheMaxEntries?.[name] || 0;
        const cachePopHtml = cacheMax > 0
            ? Math.round(cachedEntries / cacheMax * 100) + '%'
            : fmtNum(cachedEntries);
        const cachePopLabel = cacheMax > 0 ? 'Cache Pop.' : 'Entries';

        if (!perf) {
            card.innerHTML =
                '<div class="srv-card-header">' +
                '<span class="srv-card-name">' + esc(node?.dnsServerDomain || name) + '</span>' +
                '</div>' +
                '<div class="srv-card-role"><span class="perf-section-label" title="Upstream recursive resolution times only. Cache hits, blocked, and authoritative responses are excluded.">Recursive RTT <span class="perf-section-unit">(ms)</span></span></div>' +
                '<div class="srv-stats-grid srv-stats-grid--rtt">' +
                statMini('Median', '--', 'teal') +
                statMini('Mean',   '--', 'blue') +
                statMini('P95',    '--', 'yel') +
                statMini('P99',    '--', 'yel') +
                statMini('Jitter', '--', 'ora') +
                '</div>' +
                '<div class="srv-card-role" style="margin-top:6px"><span class="perf-section-label">Cache</span></div>' +
                '<div class="srv-stats-grid">' +
                statMini('Hit Rate',     fmtPct(statsHitRate), 'green') +
                statMini('Miss Rate',    fmtPct(statsHitRate !== null ? 100 - statsHitRate : null), 'red') +
                statMini(cachePopLabel,  cachePopHtml,      'teal') +
                statMini('Impact',       '--',              'pur') +
                '</div>';
            return card;
        }

        const rtt   = perf.rtt   || {};
        const hitRate = perf.cache?.hitRate || 0;
        const missRate = 100 - hitRate;

        card.innerHTML =
            '<div class="srv-card-header">' +
            '<span class="srv-card-name">' + esc(node?.dnsServerDomain || name) + '</span>' +
            '</div>' +
            '<div class="srv-card-role"><span class="perf-section-label" title="Upstream recursive resolution times only. Cache hits, blocked, and authoritative responses are excluded.">Recursive RTT <span class="perf-section-unit">(ms)</span></span></div>' +
            '<div class="srv-stats-grid srv-stats-grid--rtt">' +
            statMini('Median',  fmtMsBare(rtt.median), 'teal') +
            statMini('Mean',    fmtMsBare(rtt.mean),   'blue') +
            statMini('P95',     fmtMsBare(rtt.p95),    'yel') +
            statMini('P99',     fmtMsBare(rtt.p99),    'yel') +
            statMini('Jitter',  fmtMsBare(rtt.jitter), 'ora') +
            '</div>' +
            '<div class="srv-card-role" style="margin-top:6px"><span class="perf-section-label">Cache</span></div>' +
            '<div class="srv-stats-grid">' +
            statMini('Hit Rate',    fmtPct(hitRate), 'green') +
            statMini('Miss Rate',   fmtPct(missRate), 'red') +
            statMini(cachePopLabel, cachePopHtml,                  'teal') +
            statMini('Impact',      fmtMs(perf.impact),            'pur') +
            '</div>';

        return card;
    }

    // ---- Top lists ----------------------------------------------------------
    function topPresence() {
        const effective = state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer;
        const names = items => (items || [])
            .map(item => item && item.name)
            .filter(name => name != null);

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
        const effectiveServer = state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer;
        const top = state.top[effectiveServer];
        let items = [], colorClass = 'blue';
        if (top) {
            if (state.topTab === 'domains') { items = top.domains || []; colorClass = 'blue'; }
            else if (state.topTab === 'blocked') { items = top.blocked || []; colorClass = 'red'; }
            else if (state.topTab === 'clients') { items = top.clients || []; colorClass = 'pur'; }
        }
        renderTopListItems(items, colorClass);
    }

    function blockListScope() {
        const serverSelect = document.getElementById('domainSearchServerSelect');
        const server = serverSelect?.value || state.domainSearchServer || 'all';
        let label;
        let scope;
        if (server === CLUSTER_KEY && state.isCluster) {
            label = 'Cluster';
            scope = 'the cluster';
        } else if (server === 'all' || server === CLUSTER_KEY) {
            label = 'All servers';
            scope = 'all servers';
        } else {
            label = serverSelect?.selectedOptions?.[0]?.text || server;
            scope = label;
        }
        return { server, scope, label, key: server };
    }

    // Each server (and the cluster) keeps its own last count, so switching the
    // search selection shows that scope's result, or a blank card if it has none.
    const blockListResults = new Map();
    let blockListCounting = null;

    function showBlockListResult() {
        const el = document.getElementById('blockListTotals');
        if (!el) return;
        const { key } = blockListScope();
        if (blockListCounting === key) {
            el.innerHTML = '<div class="block-list-empty">Reading the blocked log...</div>';
            return;
        }
        const stored = blockListResults.get(key);
        if (stored) renderBlockListTotals(stored.data, stored.scope);
        else el.innerHTML = 'Not counted yet.';
    }

    function updateBlockListScope() {
        const pill = document.getElementById('blockListScopePill');
        if (!pill) return;
        const { label } = blockListScope();
        pill.textContent = label;
        showBlockListResult();
    }

    function renderBlockListTotals(data, scope) {
        const el = document.getElementById('blockListTotals');
        if (!el) return;
        if (!data) {
            el.innerHTML = 'Not counted yet.';
            return;
        }
        if (data.error && !data.ok) {
            el.innerHTML = '<div class="block-list-empty">' + esc(data.error) + '</div>';
            return;
        }

        const lists = Array.isArray(data.lists) ? data.lists : [];
        const extras = [];
        if (data.unmatched?.hits) extras.push({ name: 'No list reported', hits: data.unmatched.hits, domains: data.unmatched.domains, dim: true });
        if (data.unresolved?.hits) extras.push({ name: 'Lookup failed', hits: data.unresolved.hits, domains: data.unresolved.domains, dim: true });
        const max = Math.max(1, ...lists.map(list => list.hits || 0), ...extras.map(list => list.hits || 0));

        function row(list) {
            const hits = list.hits || 0;
            const pct = Math.max(hits ? 2 : 0, Math.round((hits / max) * 100));
            const names = list.domains
                ? ' · ' + fmtNum(list.domains) + (list.domains === 1 ? ' name' : ' names')
                : '';
            const queries = fmtNum(hits) + (hits === 1 ? ' query' : ' queries');
            const title = list.url ? ' title="' + esc(list.url) + '"' : '';
            return '<div class="block-list-stat-row' + (list.dim ? ' dim' : '') + '"' + title + '>' +
                '<div class="block-list-stat-top"><span class="block-list-stat-name">' + esc(list.name || 'Block list') + '</span>' +
                '<span class="block-list-stat-hits">' + esc(queries + names) + '</span></div>' +
                '<div class="block-list-stat-bar"><span style="width:' + pct + '%"></span></div></div>';
        }

        const when = data.updatedAt ? new Date(data.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
        const exact = n => Number(n || 0).toLocaleString();
        const looked = 'Last hour. This click sent ' + exact(data.lookups) + (data.lookups === 1 ? ' lookup' : ' lookups')
            + (data.cacheHits ? ' and reused ' + exact(data.cacheHits) + ' cached names.' : '.');
        const extraNotes = [];
        if (data.truncated) {
            const scanned = data.blockedQueries || 0;
            const pages = data.totalPages > 0
                ? ' (' + exact(data.pagesFetched) + ' of ' + exact(data.totalPages) + ' pages)'
                : '';
            extraNotes.push(scanned
                ? 'Showing newest ' + exact(scanned) + ' blocked entries' + pages + '.'
                : 'Showing the newest blocked queries only.');
        }
        if (data.limited?.names) {
            const limit = data.lookupLimit || 0;
            extraNotes.push('Top ' + exact(limit) + ' names by hits; ' + exact(data.limited.names)
                + (data.limited.names === 1 ? ' name / ' : ' names / ') + exact(data.limited.hits)
                + (data.limited.hits === 1 ? ' hit excluded.' : ' hits excluded.'));
        }
        const body = lists.length || extras.length
            ? lists.map(row).join('') + extras.map(row).join('')
            : '<div class="block-list-empty">No blocked queries in the last hour.</div>';

        el.innerHTML =
            '<div class="block-list-stats-head"><span>' + fmtNum(data.blockedQueries || 0) + ' blocked queries counted' +
            (data.skippedLoopback ? ', ' + fmtNum(data.skippedLoopback) + ' skipped from 127.0.0.1 and ::1' : '') + '</span>' +
            (when ? '<span class="block-list-stats-time">Counted for ' + esc(scope || 'the cluster') + ' at ' + esc(when) + '</span>' : '') + '</div>' +
            (lists.length || extras.length
                ? '<div class="block-list-stat-cols"><span>Block list</span><span>Queries · distinct names</span></div>'
                : '') +
            body +
            '<div class="block-list-stats-note">' + esc(looked)
            + (extraNotes.length ? '<br>' + esc(extraNotes.join(' ')) : '') + '</div>';
    }

    async function countBlockLists() {
        const btn = document.getElementById('countBlockListsBtn');
        const { server, scope, key } = blockListScope();
        if (btn) btn.disabled = true;
        blockListCounting = key;
        showBlockListResult();
        try {
            const res = await fetch('/api/block-list-stats?server=' + encodeURIComponent(server), {
                method: 'POST',
                cache: 'no-store',
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Count failed');
            blockListResults.set(key, { data, scope });
        } catch (e) {
            blockListResults.set(key, { data: { ok: false, error: e.message || 'Count failed' }, scope });
        } finally {
            blockListCounting = null;
            if (btn) btn.disabled = false;
            showBlockListResult();
        }
    }

    function initBlockListCount() {
        const btn = document.getElementById('countBlockListsBtn');
        if (!btn || btn.dataset.ready === 'true') return;
        btn.dataset.ready = 'true';
        btn.addEventListener('click', e => {
            e.preventDefault();
            countBlockLists();
        });
    }

    function createTopRow() {
        const row = document.createElement('div');
        row.className = 'top-row';
        row.setAttribute('role', 'option');
        row.tabIndex = 0;
        row.innerHTML =
            '<span class="top-rank"></span>' +
            '<span class="top-name"></span>' +
            '<div class="top-bar-wrap"><div class="top-bar"><div class="top-bar-fill"></div></div></div>' +
            '<span class="top-hits"></span>';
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
        const hitsText = fmtNum(item.hits);
        if (hits.textContent !== hitsText) hits.textContent = hitsText;

        let btn = row.querySelector('.top-row-action');
        if (state.topTab === 'blocked') {
            if (!btn) {
                btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'top-row-action';
                btn.innerHTML = TOP_BLOCKLIST_ICON;
                row.insertBefore(btn, hits);
            }
            row.classList.add('top-row-actionable');
            if (btn.dataset.name !== item.name) btn.dataset.name = item.name;
            const label = 'Show blocklist(s) for ' + item.name;
            if (btn.title !== label) btn.title = label;
            if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
        } else {
            if (btn) btn.remove();
            row.classList.remove('top-row-actionable');
        }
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

        rowsBefore.forEach(row => { if (!desired.includes(row)) row.remove(); });
        desired.forEach((row, i) => {
            const current = container.children[i];
            if (current !== row) container.insertBefore(row, current || null);
        });

        Selection.applyToRows();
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

    // ---- Range-aware chart / top refresh ------------------------------------
    function updateChartHeading() {
        const headingMap = {
            'LastHour':  'Queries per minute',
            'LastDay':   'Queries per hour',
            'LastWeek':  'Queries per day',
            'LastMonth': 'Queries per day',
            'LastYear':  'Queries per month'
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

    // The RTT overlay only exists for the live LastHour chart; disable the toggle
    // (rather than silently doing nothing) for the historical ranges.
    function syncRttToggle() {
        const wrap = document.getElementById('chartRttToggleWrap');
        const cb = document.getElementById('chartRttToggle');
        if (!wrap || !cb) return;
        const enabled = state.timeRange === 'LastHour';
        cb.disabled = !enabled;
        wrap.style.opacity = enabled ? '' : '0.4';
        wrap.title = enabled
            ? 'Overlay mean recursive RTT'
            : 'Recursive RTT overlay is available on the Last Hour range only';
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
            const data = state.rangeCache[cacheKey];
            if (data.mainChartData) data.mainChartData.tzOffset = new Date().getTimezoneOffset();
            Charts.updateFromData(data, getDatasetMode());
            return;
        }
        showRangeLoading();
    }

    function refreshTopLists() {
        Selection.setTopPresence(topPresence());
        const effectiveServer = state.topServer === FOLLOW_CHART_KEY ? state.chartServer : state.topServer;
        if (state.timeRange === 'LastHour') {
            renderTopLists();
            return;
        }
        const statsTypeMap = { domains: 'TopDomains', blocked: 'TopBlockedDomains', clients: 'TopClients' };
        const statsType = statsTypeMap[state.topTab] || 'TopDomains';
        const cacheKey = effectiveServer + ':' + state.timeRange + ':' + statsType;
        if (state.rangeCache[cacheKey]) {
            renderTopListsFromData(state.rangeCache[cacheKey], statsType);
            return;
        }
        document.getElementById('topContent').innerHTML = '<div class="no-data">Waiting for data…</div>';
    }

    // ---- Helpers ------------------------------------------------------------
    function relativeTime(isoStr) {
        const ms = Date.now() - new Date(isoStr).getTime();
        const s = Math.floor(ms / 1000);
        if (s < 60)   return s + 's';
        const m = Math.floor(s / 60);
        if (m < 60)   return m + 'm';
        const h = Math.floor(m / 60);
        if (h < 24)   return h + 'h ' + (m % 60) + 'm';
        return Math.floor(h / 24) + 'd';
    }

    function setFeedStall(stalled) {
        const el = document.getElementById('feedStallBanner');
        if (!el) return;
        el.hidden = !stalled;
        if (stalled && state.lastFeedEvent) {
            const secs = Math.round((Date.now() - state.lastFeedEvent) / 1000);
            const age  = secs >= 60 ? Math.floor(secs / 60) + 'm' : secs + 's';
            console.warn('[feed] feed stall: last event ' + age + ' ago');
            el.textContent = 'Feed paused: no data received for ' + age + '. Check tdns-stats console for errors.';
        }
    }

    function setConnDot(cls) {
        const dot = document.getElementById('connIndicator')?.querySelector('.conn-dot');
        if (dot) dot.className = 'conn-dot ' + cls;
    }

    function updateLastUpdated() {
        const el = document.getElementById('lastUpdated');
        if (el && state.lastUpdated) {
            el.textContent = 'Updated ' + state.lastUpdated.toLocaleTimeString('en-GB', { hour12: false });
        }
    }

    function fmtNum(n) {
        if (n >= 1000000) return parseFloat((n / 1000000).toFixed(1)) + 'M';
        if (n >= 1000)    return parseFloat((n / 1000).toFixed(1)) + 'K';
        return String(n);
    }

    function fmtPct(n) {
        if (n == null || n <= 0) return '--';
        return Number.isInteger(n) ? n + '%' : n.toFixed(1) + '%';
    }

    function fmtMs(n) {
        if (n == null) return '--';
        if (n >= 1000) return parseFloat((n / 1000).toFixed(2)) + 's';
        return parseFloat(n.toFixed(1)) + 'ms';
    }

    // Bare millisecond value (no unit) for grids that carry the unit in their header.
    function fmtMsBare(n) {
        if (n == null) return '--';
        return String(parseFloat(n.toFixed(n < 100 ? 1 : 0)));
    }

    function esc(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function safeUrl(url) {
        try {
            const p = new URL(url);
            return (p.protocol === 'http:' || p.protocol === 'https:') ? url : '#';
        } catch (_) { return '#'; }
    }

    const THEME_ICONS = {
        system: `<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M0 4s0-2 2-2h12s2 0 2 2v6s0 2-2 2h-4l1 2h1a.5.5 0 010 1H4a.5.5 0 010-1h1l1-2H2s-2 0-2-2zm1.398 0A1 1 0 001 4.5v5.086l.002.051c.014.24.117.48.307.67.19.189.43.293.691.293H14c.261 0 .501-.104.691-.293.19-.19.293-.43.307-.67L15 9.586V4.5a1 1 0 00-1-1H2a1 1 0 00-.602.5z"/></svg>`,
        light:  `<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M8 11a3 3 0 100-6 3 3 0 000 6zm0 1a4 4 0 100-8 4 4 0 000 8zm.5-9.5v-1a.5.5 0 00-1 0v1a.5.5 0 001 0zm0 9v1a.5.5 0 01-1 0v-1a.5.5 0 011 0zm-7.5-4.5h-1a.5.5 0 000 1h1a.5.5 0 000-1zm9 0h1a.5.5 0 010 1h-1a.5.5 0 010-1zM3.05 3.757a.5.5 0 00-.707.707l.707.707a.5.5 0 00.707-.707l-.707-.707zm9.193 9.193a.5.5 0 00-.707.707l.707.707a.5.5 0 00.707-.707l-.707-.707zm-9.9 0l-.707.707a.5.5 0 00.707.707l.707-.707a.5.5 0 00-.707-.707zm9.193-9.193l.707-.707a.5.5 0 10-.707-.707l-.707.707a.5.5 0 10.707.707z"/></svg>`,
        dark:   `<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M6 .278a.768.768 0 01.08.858 7.208 7.208 0 00-.878 3.46c0 4.021 3.278 7.277 7.318 7.277.527 0 1.04-.055 1.533-.16a.787.787 0 01.81.316.733.733 0 01-.031.893A8.349 8.349 0 018.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.752.752 0 016 .278z"/></svg>`,
    };

    function applyTheme(theme) {
        const root = document.documentElement;
        if (theme === 'dark') {
            root.setAttribute('data-theme', 'dark');
        } else if (theme === 'light') {
            root.setAttribute('data-theme', 'light');
        } else {
            root.removeAttribute('data-theme');
        }
        document.querySelectorAll('.theme-btn').forEach(b => b.classList.toggle('active', b.dataset.theme === theme));
        const trigger = document.getElementById('themeTrigger');
        if (trigger) trigger.innerHTML = THEME_ICONS[theme] || THEME_ICONS.system;
    }

    function initTheme() {
        const saved = localStorage.getItem('tdns-theme') || 'system';
        applyTheme(saved);

        const switcher = document.getElementById('themeSwitcher');
        const trigger  = document.getElementById('themeTrigger');
        const dropdown = document.getElementById('themeDropdown');

        if (!switcher || !trigger || !dropdown) return;

        // Toggle dropdown open/close on trigger click
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            switcher.classList.toggle('open');
        });

        // Select a theme from the dropdown
        document.querySelectorAll('.theme-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const t = btn.dataset.theme;
                applyTheme(t);
                localStorage.setItem('tdns-theme', t);
                switcher.classList.remove('open');
            });
        });

        // Close on outside click
        document.addEventListener('click', (e) => {
            if (!switcher.contains(e.target)) {
                switcher.classList.remove('open');
            }
        });

        // Close on Escape
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') switcher.classList.remove('open');
        });
    }

    // ---- Main page tabs (Dashboard / Cache & Blocked) ----------------------
    function initMainTabs() {
        const btns = document.querySelectorAll('.main-tab-btn');
        const dashView      = document.getElementById('dashboardView');
        const cacheBlockedView = document.getElementById('cacheBlockedView');

        function setMainTab(tab) {
            const isDash = tab === 'dashboard';
            dashView.hidden        = !isDash;
            cacheBlockedView.hidden = isDash;
            btns.forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
            localStorage.setItem('tdns-main-tab', tab);
        }

        btns.forEach(btn => {
            btn.addEventListener('click', () => setMainTab(btn.dataset.tab));
        });

        // Restore last active tab
        const saved = localStorage.getItem('tdns-main-tab') || 'dashboard';
        setMainTab(saved);
    }

    // ---- Chart persistence ---------------------------------------------------
    function getChartStorageKey(viewMode) {
        return 'tdns-chart-hidden-' + viewMode;
    }

    function loadHiddenChartState(viewMode) {
        const stored = localStorage.getItem(getChartStorageKey(viewMode));
        return stored ? new Set(JSON.parse(stored)) : new Set();
    }

    function saveHiddenChartState(viewMode, hiddenSet) {
        localStorage.setItem(
            getChartStorageKey(viewMode),
            JSON.stringify(Array.from(hiddenSet))
        );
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

    // ---- Update functionality ---------------------------------------------------
    function handleUpdateStatus(data) {
        state.updateStatus = data.status;
        updateStatusDisplay();

        if (data.status === 'done') {
            setTimeout(() => {
                state.updateStatus = null;
                document.getElementById('updateStatus').hidden = true;
                document.getElementById('updateBtn').hidden = true;
            }, 3000);
        }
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
            'checking': 'Checking...',
            'checked': 'Up to date',
            'update-available': 'Update available',
            'updating': 'Updating...',
            'restarting': 'Service is restarting...',
            'reconnecting': 'Reconnecting...',
            'done': 'Update complete!'
        };
        statusEl.textContent = messages[state.updateStatus] || state.updateStatus;
        statusEl.className = 'update-status';

        if (state.updateStatus === 'checking') {
            checkBtn.classList.add('checking');
            statusEl.classList.remove('success', 'error');
            overlay.hidden = true;
        } else if (state.updateStatus === 'checked') {
            checkBtn.classList.remove('checking');
            statusEl.classList.add('success');
            overlay.hidden = true;
        } else if (state.updateStatus === 'update-available') {
            statusEl.classList.remove('success', 'error');
            updateBtn.classList.add('update-ready');
            updateBtn.hidden = false;
            overlay.hidden = true;
        } else if (state.updateStatus === 'updating' || state.updateStatus === 'restarting' || state.updateStatus === 'reconnecting') {
            updateBtn.classList.add('updating');
            checkBtn.classList.add('checking');
            overlay.hidden = false;
            overlayText.textContent = messages[state.updateStatus];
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
            el.textContent = 'Node.js ' + data.nodeVersion + ' is too old. tdns-stats itself still updates, but the ' +
                'libraries it runs on cannot, so they stay on old versions with known security vulnerabilities. ' +
                'Upgrade Node.js to ' + data.nodeRequired + ' or later (26 recommended), then restart tdns-stats.';
            // The navbar is fixed, so push the page down by the notice height (margins included).
            const setOffset = () => document.documentElement.style.setProperty('--notice-h', (el.offsetHeight + 16) + 'px');
            setOffset();
            window.addEventListener('resize', setOffset);
        }
    }

    async function fetchVersion() {
        try {
            const res = await fetch('/api/version');
            const data = await res.json();
            if (data.version) {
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
                state.updateStatus = null;
                updateStatusDisplay();
                return;
            }

            state.updateStatus = 'restarting';
            updateStatusDisplay();

            // Poll for service recovery
            await pollHealth();
        } catch (e) {
            console.error('[update] failed to trigger update:', e);
            state.updateStatus = null;
            updateStatusDisplay();
        }
    }

    async function pollHealth() {
        const maxAttempts = 90; // 90 * 2 seconds = 3 minutes max
        let attempts = 0;
        let initialStartedAt = null;

        state.updateStatus = 'reconnecting';
        updateStatusDisplay();

        // Capture initial started_at before polling
        try {
            const res = await fetch('/api/health', { cache: 'no-store' });
            if (res.ok) {
                const data = await res.json();
                initialStartedAt = data.started_at;
            }
        } catch (e) {
            // Ignore - will get it on first poll attempt
        }

        const poll = async () => {
            attempts++;
            try {
                const res = await fetch('/api/health', { cache: 'no-store' });
                if (res.ok) {
                    const data = await res.json();
                    // Service only considered "back" if started_at has changed
                    if (initialStartedAt && data.started_at && data.started_at > initialStartedAt) {
                        state.updateStatus = 'done';
                        updateStatusDisplay();
                        // Clear caches and reload
                        try {
                            if ('caches' in window) {
                                const keys = await caches.keys();
                                await Promise.all(keys.map(k => caches.delete(k)));
                            }
                        } catch (e) {}

                        // Clear any pending reconnection timer before reload
                        if (reconnectTimer) {
                            clearInterval(reconnectTimer);
                            reconnectTimer = null;
                        }

                        setTimeout(() => location.reload(), 1500);
                        return;
                    }
                }
            } catch (e) {
                // Service not ready yet
            }

            if (attempts < maxAttempts) {
                setTimeout(poll, 2000);
            } else {
                state.updateStatus = null;
                updateStatusDisplay();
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
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) hideChangelog();
        });
        document.addEventListener('keydown', (e) => {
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
        initMainTabs();
        fetchVersion();
        updateChartHeading();
        Charts.init();
        Charts.setPersistCallback(saveHiddenChartState);
        Charts.setLoadCallback(loadHiddenChartState);
        Selection.init({
            onChange: () => {
                Feed.setSelectionFilters(Selection.getFilters());
                Feed.render(state.feedServer, state.feedFilters);
            },
        });
        Selection.setTab(state.topTab);
        initTopBlockListActions();
        initBlockListCount();
        fetch('/api/config')
            .then(r => r.json())
            .then(cfg => {
                if (cfg.serverColors && typeof cfg.serverColors === 'object') state.serverColorMap = cfg.serverColors;
                if (cfg.cacheMaxEntries && typeof cfg.cacheMaxEntries === 'object') state.cacheMaxEntries = cfg.cacheMaxEntries;
                Feed.init(cfg.maxEntries);
            })
            .catch(() => {})
            .finally(() => connect());

        // Show a warning banner if the feed has gone silent while SSE is connected
        setInterval(() => {
            if (!state.connected || state.lastFeedEvent === null) return;
            setFeedStall(Date.now() - state.lastFeedEvent > 120000);
        }, 15000);

        // Trigger a render refresh after extended idle (DPMS sleep, tab backgrounded, etc) -
        // browser can stall compositing until a user interaction event, leaving stale DOM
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
            Feed.render(state.feedServer, state.feedFilters);
        }
        document.addEventListener('pointermove', refreshAfterIdle);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') refreshAfterIdle();
        });

    }

    return { init };
})();

document.addEventListener('DOMContentLoaded', () => App.init());
