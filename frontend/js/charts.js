'use strict';

/**
 * The chart.
 *
 * Draws the counters the server sends, with the mean recursive RTT as an
 * overlay on its own axis, and remembers which labels the user has hidden.
 */

const Charts = (() => {
    let chart = null;
    let lastView = null;
    const hiddenByView = { overview: new Set(), all: new Set() };
    let persistCallback = null;

    /**
     * Mean recursive RTT overlay: plotted on its own right-hand axis, so it never
     * participates in the per-view legend hide/show persistence. Its legend toggle
     * state lives in this single flag instead (dataset index is not stable across
     * the overview/all dataset-count change).
     */
    const RTT_LABEL = 'Recursive RTT';
    let rttHidden = false;

    /** Maps the dataset labels to CSS variable names, so the chart colours follow the UI theme. */
    const DATASET_COLORS = {
        Total: { borderVar: '--accent-blue', bgVar: '--accent-blue-bg' },
        'No Error': { borderVar: '--accent-green', bgVar: '--accent-green-bg' },
        Blocked: { borderVar: '--accent-red', bgVar: '--accent-red-bg' },
        Cached: { borderVar: '--accent-teal', bgVar: '--accent-teal-bg' },
        Recursive: { borderVar: '--accent-pur', bgVar: '--accent-pur-bg' },
        Authoritative: { borderVar: '--accent-yel', bgVar: '--accent-yel-bg' },
        'NX Domain': { borderVar: '--accent-ora', bgVar: '--accent-ora-bg' },
        'Server Failure': { borderVar: '--accent-red', bgVar: '--accent-red-bg' },
        Dropped: { borderVar: '--accent-slate' },
        Clients: { borderVar: '--accent-pur', bgVar: '--accent-pur-bg' },
        Refused: { borderVar: '--accent-slate' },
    };

    // ---- Colours ---------------------------------------------------------------------
    function cssVar(name) {
        try {
            return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || null;
        } catch (e) {
            return null;
        }
    }

    function hexToRgba(hex, alpha) {
        if (!hex) return null;
        const h = hex.replace('#', '');
        if (h.length === 3) {
            const r = parseInt(h[0] + h[0], 16);
            const g = parseInt(h[1] + h[1], 16);
            const b = parseInt(h[2] + h[2], 16);
            return `rgba(${r}, ${g}, ${b}, ${alpha})`;
        }
        if (h.length === 6) {
            const r = parseInt(h.slice(0, 2), 16);
            const g = parseInt(h.slice(2, 4), 16);
            const b = parseInt(h.slice(4, 6), 16);
            return `rgba(${r}, ${g}, ${b}, ${alpha})`;
        }
        return null;
    }

    function resolveColor(entry) {
        const border = entry.borderVar ? cssVar(entry.borderVar) : null;
        let bg = entry.bgVar ? cssVar(entry.bgVar) : null;

        if (!bg) {
            // Try to synthesise a translucent background from the border colour.
            if (border && border.startsWith('rgb(')) {
                bg = border.replace('rgb(', 'rgba(').replace(')', ', .08)');
            } else if (border && border.startsWith('#')) {
                bg = hexToRgba(border, 0.08) || 'rgba(139,148,158,.08)';
            }
        }

        return { border: border || entry.border || '#8b949e', bg: bg || entry.bg || 'rgba(139,148,158,.08)' };
    }

    const OVERVIEW_DATASETS = ['Total', 'Blocked', 'Cached', 'Recursive'];

    /**
     * The chart takes its colours from the stylesheet, so they have to be
     * resolved again whenever the theme changes.
     */
    function themeColors() {
        const text = cssVar('--text');
        const muted = cssVar('--text-muted');
        const dim = cssVar('--text-dim');
        return {
            legend: muted || '#94a3b8',
            tick: dim || '#475569',
            grid: hexToRgba(dim, 0.12) || 'rgba(34,211,238,.06)',
            tooltipBg: cssVar('--bg-card') || '#0b1222',
            tooltipBorder: hexToRgba(cssVar('--accent-blue'), 0.2) || 'rgba(34,211,238,.2)',
            title: text || '#e2e8f0',
            body: muted || '#94a3b8',
        };
    }

    function applyThemeColors() {
        if (!chart) return;
        const c = themeColors();
        const options = chart.options;
        options.plugins.legend.labels.color = c.legend;
        options.plugins.tooltip.backgroundColor = c.tooltipBg;
        options.plugins.tooltip.borderColor = c.tooltipBorder;
        options.plugins.tooltip.titleColor = c.title;
        options.plugins.tooltip.bodyColor = c.body;
        options.scales.x.ticks.color = c.tick;
        options.scales.y.ticks.color = c.tick;
        options.scales.y1.ticks.color = c.tick;
        options.scales.x.grid.color = c.grid;
        options.scales.y.grid.color = c.grid;

        // The dataset colours come from the stylesheet as well.
        for (const ds of chart.data.datasets) {
            const entry = ds.label === RTT_LABEL ? { borderVar: '--accent-pink' } : DATASET_COLORS[ds.label];
            if (!entry) continue;
            const resolved = resolveColor(entry);
            ds.borderColor = resolved.border;
            ds.backgroundColor = resolved.bg;
        }

        chart.update('none');
    }

    // ---- Chart -----------------------------------------------------------------------
    function setPersistCallback(callback) {
        persistCallback = callback;
    }

    function init() {
        const canvas = document.getElementById('mainChart');
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        const colors = themeColors();

        chart = new Chart(ctx, {
            type: 'line',
            data: { labels: [], datasets: [] },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: { duration: 300 },
                interaction: { mode: 'index', intersect: false },
                plugins: {
                    legend: {
                        position: 'bottom',
                        labels: {
                            color: colors.legend,
                            boxWidth: 12,
                            padding: 16,
                            font: { size: 11 },
                        },
                        onClick: (e, legendItem, _legend) => {
                            const index = legendItem.datasetIndex;
                            const dataset = chart.data.datasets[index];
                            const meta = chart.getDatasetMeta(index);

                            meta.hidden = !meta.hidden;

                            // RTT overlay is gated by its own checkbox and stays out
                            // of the per-view hide/show persistence; its toggle state
                            // is tracked separately.
                            if (dataset.label === RTT_LABEL) {
                                rttHidden = meta.hidden;
                                chart.update('none');
                                return;
                            }

                            if (meta.hidden) {
                                hiddenByView[lastView || 'overview'].add(dataset.label);
                            } else {
                                hiddenByView[lastView || 'overview'].delete(dataset.label);
                            }

                            if (persistCallback) {
                                persistCallback(lastView || 'overview', hiddenByView[lastView || 'overview']);
                            }

                            chart.update('none');
                        },
                    },
                    tooltip: {
                        backgroundColor: colors.tooltipBg,
                        borderColor: colors.tooltipBorder,
                        borderWidth: 1,
                        titleColor: colors.title,
                        bodyColor: colors.body,
                        callbacks: {
                            label: ctx => {
                                const v = ctx.parsed.y;
                                if (ctx.dataset.label === RTT_LABEL) {
                                    return ` ${ctx.dataset.label}: ${v == null ? 'n/a' : v + ' ms'}`;
                                }
                                return ` ${ctx.dataset.label}: ${v}`;
                            },
                        },
                    },
                },
                scales: {
                    x: {
                        ticks: { color: colors.tick, font: { size: 10 }, maxTicksLimit: 12 },
                        grid: { color: colors.grid },
                    },
                    y: {
                        ticks: { color: colors.tick, font: { size: 10 } },
                        grid: { color: colors.grid },
                        beginAtZero: true,
                    },
                    y1: {
                        position: 'right',
                        display: false,
                        beginAtZero: true,
                        ticks: { color: colors.tick, font: { size: 10 }, callback: v => v + ' ms' },
                        grid: { drawOnChartArea: false },
                    },
                },
            },
        });
    }

    function update(nodeData, serverName, datasetMode, opts) {
        if (!chart) init();
        if (!chart) return;
        const node = nodeData[serverName];
        const chartData = node?.stats?.mainChartData;
        if (!chartData) {
            // The lines on the chart may belong to another server.
            if (node?.error) clear();
            return;
        }
        updateFromData(chartData, datasetMode, opts);
    }

    function clear() {
        chart.data.labels = [];
        chart.data.datasets = [];
        chart.options.scales.y1.display = false;
        chart.update('none');
    }

    // ---- Chart data ------------------------------------------------------------------
    /**
     * The labels a view shows.
     *
     * The overview shows the four headline counters and the all view shows
     * every counter the server sends.
     */
    function allowedDatasets(datasetMode) {
        return datasetMode === 'all' ? Object.keys(DATASET_COLORS) : OVERVIEW_DATASETS;
    }

    /**
     * The mean RTT for each label of the chart.
     *
     * The overlay lines up with the raw labels, so a minute the server did not
     * report has no value rather than the value of the minute before it.
     */
    function rttForLabels(labels, rttSeries) {
        if (!Array.isArray(rttSeries) || !rttSeries.length) return { data: [], hasRtt: false };
        const byMinute = new Map(rttSeries.map(p => [p.t, p.mean]));
        const data = labels.map(l => (byMinute.has(l) ? byMinute.get(l) : null));
        return { data, hasRtt: data.some(v => v != null) };
    }

    /** The times are shown in local time. The days and months are cut in UTC, so they keep their UTC date. */
    function formatLabels(labels, fmt) {
        if (!fmt || !labels?.length) return labels;
        const utc = !/HH|mm/.test(fmt);
        return labels.map(l => {
            if (typeof l !== 'string') return l;
            const d = new Date(l);
            if (isNaN(d.getTime())) return l;
            const pad = n => String(n).padStart(2, '0');
            const part = n => (utc ? d['getUTC' + n]() : d['get' + n]());
            return fmt
                .replace(/yyyy|YYYY/g, part('FullYear'))
                .replace(/dd|DD/g, pad(part('Date')))
                .replace(/HH/g, pad(part('Hours')))
                .replace(/mm/g, pad(part('Minutes')))
                .replace(/MM/g, pad(part('Month') + 1));
        });
    }

    function updateFromData(responseOrChartData, datasetMode, opts) {
        if (!chart) init();
        if (!chart) return;
        // Accept either the raw API response object or mainChartData directly.
        const chartData = responseOrChartData?.mainChartData || responseOrChartData;
        if (!chartData?.labels) return;

        // Preserve hidden label state across polling updates. The RTT overlay lives
        // on its own axis and is gated by a checkbox, so it never enters this set.
        if (lastView && chart.data.datasets.length > 0) {
            const currentSet = hiddenByView[lastView];

            if (currentSet) {
                currentSet.clear();

                for (let i = 0; i < chart.data.datasets.length; i++) {
                    const label = chart.data.datasets[i].label;
                    if (label !== RTT_LABEL && !chart.isDatasetVisible(i)) {
                        currentSet.add(label);
                    }
                }
            }
        }

        if (lastView !== datasetMode && hiddenByView[datasetMode].size === 0) {
            // Only load if we have not already populated this view.
            if (typeof loadChartHiddenState !== 'undefined') {
                hiddenByView[datasetMode] = loadChartHiddenState(datasetMode);
            }
        }

        lastView = datasetMode;

        const allowed = new Set(allowedDatasets(datasetMode));

        const datasets = (chartData.datasets || [])
            .filter(ds => allowed.has(ds.label))
            .map(ds => {
                const entry = DATASET_COLORS[ds.label] || { border: '#8b949e', bg: 'rgba(139,148,158,.08)' };
                const c = resolveColor(entry);
                return {
                    label: ds.label,
                    data: ds.data,
                    borderColor: c.border,
                    backgroundColor: c.bg,
                    borderWidth: 1.5,
                    pointRadius: 0,
                    pointHoverRadius: 4,
                    fill: false,
                    tension: 0.3,
                };
            });

        // Mean recursive RTT overlay, aligned to the raw (pre-format) ISO labels.
        const rttSeries = opts?.rttSeries;
        const rtt = rttForLabels(chartData.labels, rttSeries);
        let hasRtt = rtt.hasRtt;
        if (hasRtt) {
            const c = resolveColor({ borderVar: '--accent-pink' });
            datasets.push({
                label: RTT_LABEL,
                hidden: rttHidden,
                data: rtt.data,
                yAxisID: 'y1',
                borderColor: c.border,
                backgroundColor: c.bg,
                borderWidth: 1.75,
                borderDash: [5, 3],
                pointRadius: 0,
                pointHoverRadius: 4,
                fill: false,
                tension: 0.3,
                spanGaps: true,
            });
        }
        chart.options.scales.y1.display = hasRtt;

        chart.data.labels = formatLabels(chartData.labels, chartData.labelFormat);
        chart.data.datasets = datasets;

        // Restore hidden label state after update. The RTT overlay is never in the
        // per-view set; its own flag drives it.
        const hidden = hiddenByView[datasetMode];
        for (let i = 0; i < chart.data.datasets.length; i++) {
            const label = chart.data.datasets[i].label;
            if (label === RTT_LABEL) {
                chart.getDatasetMeta(i).hidden = rttHidden;
            } else if (hidden) {
                chart.getDatasetMeta(i).hidden = hidden.has(label);
            }
        }

        chart.update('none');

        if (persistCallback) {
            persistCallback(datasetMode, hiddenByView[datasetMode]);
        }
    }

    function setLoadCallback(loadFn) {
        // Store the load function for use when the view mode changes.
        window.loadChartHiddenState = loadFn;
    }

    return {
        init,
        update,
        updateFromData,
        setPersistCallback,
        setLoadCallback,
        applyThemeColors,
        formatLabels,
        DATASET_COLORS,
        allowedDatasets,
        rttForLabels,
        RTT_LABEL,
    };
})();

export { Charts };
