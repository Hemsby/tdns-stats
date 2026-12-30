'use strict';

/**
 * The jump box.
 *
 * Ctrl+K (or Cmd+K) opens a search over the pages, the servers, the clients
 * and the domains the dashboard knows about.
 */

import { escapeHtml } from './helpers.js';

const MAX_RESULTS = 12;

/**
 * The entries that match what was typed, best first.
 *
 * A name that starts with the text comes before one with a word that does, and
 * that before one that only contains it. Entries that match equally well keep
 * the order they were given in.
 */
export function rankItems(items, query, max = MAX_RESULTS) {
    const text = query.trim().toLowerCase();
    if (!text) return items.filter(item => item.always).slice(0, max);
    const score = item => {
        let best = Infinity;
        for (const field of [item.label, item.sub]) {
            const value = (field || '').toLowerCase();
            const at = value.indexOf(text);
            if (at < 0) continue;
            best = Math.min(best, at === 0 ? 0 : /[^a-z0-9]/.test(value[at - 1]) ? 1 : 2);
        }
        return best;
    };
    return items
        .map(item => ({ item, rank: score(item) }))
        .filter(({ rank }) => rank < Infinity)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, max)
        .map(({ item }) => item);
}

/** Whether the text could be a domain name worth looking up. */
export function looksLikeDomain(text) {
    return /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(text.trim()) && !/^[\d.]+$/.test(text.trim());
}

const Palette = (() => {
    let context = null;
    let overlay = null;
    let items = [];
    let results = [];
    let index = 0;
    let returnFocus = null;

    function render() {
        const query = overlay.querySelector('input').value;
        results = rankItems(items, query);
        if (looksLikeDomain(query)) {
            const domain = query.trim().toLowerCase();
            results = results.filter(r => !(r.kind === 'Domain' && r.label.toLowerCase() === domain));
            results.push({ kind: 'Search', label: `Look up ${domain} in the cache`, run: () => context.lookUp(domain) });
        }
        index = Math.min(index, Math.max(0, results.length - 1));
        const list = overlay.querySelector('.palette-list');
        list.innerHTML = results.length
            ? results
                  .map(
                      (r, i) =>
                          `<div class="palette-item${i === index ? ' active' : ''}" id="palette-${i}" role="option" aria-selected="${i === index}" data-index="${i}"><span class="palette-label">${escapeHtml(r.label)}</span><span class="palette-sub">${escapeHtml(r.sub || '')}</span><span class="palette-kind">${r.kind}</span></div>`,
                  )
                  .join('')
            : '<div class="no-data">Nothing found</div>';
        overlay.querySelector('input').setAttribute('aria-activedescendant', results.length ? 'palette-' + index : '');
        list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    }

    function choose(i) {
        const result = results[i];
        if (!result) return;
        close();
        result.run();
    }

    function onKey(e) {
        if (e.key === 'Escape') close();
        else if (e.key === 'Enter') choose(index);
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const step = e.key === 'ArrowDown' ? 1 : -1;
            index = results.length ? (index + step + results.length) % results.length : 0;
            render();
        } else if (e.key === 'Tab') {
            // The box is the only thing to tab to while it is open.
        } else return;
        e.preventDefault();
        e.stopPropagation();
    }

    function open() {
        // The changelog and a running update cover the page, so the box would open behind them.
        if (overlay || document.querySelector('.changelog-overlay:not([hidden]), .update-overlay:not([hidden])')) return;
        items = context.items();
        index = 0;
        returnFocus = document.activeElement;
        overlay = document.createElement('div');
        overlay.className = 'palette-overlay';
        overlay.innerHTML =
            '<div class="palette" role="dialog" aria-label="Jump to">' +
            '<input class="palette-input" type="text" placeholder="Jump to a page, server, client or domain" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="true" aria-controls="paletteList" />' +
            '<div class="palette-list" id="paletteList" role="listbox"></div></div>';
        overlay.addEventListener('pointerdown', e => {
            if (e.target === overlay) close();
        });
        overlay.querySelector('.palette-list').addEventListener('click', e => {
            const item = e.target.closest('.palette-item');
            if (item) choose(Number(item.dataset.index));
        });
        const input = overlay.querySelector('input');
        input.addEventListener('input', () => {
            index = 0;
            render();
        });
        // Only the full screen element is visible while there is one.
        (document.fullscreenElement || document.body).appendChild(overlay);
        render();
        input.focus();
        // On the window, so it is heard before the shortcuts of the page.
        window.addEventListener('keydown', onKey, true);
    }

    function close() {
        if (!overlay) return;
        window.removeEventListener('keydown', onKey, true);
        overlay.remove();
        overlay = null;
        if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    }

    function init(opts) {
        context = opts;
        document.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                if (overlay) close();
                else open();
            }
        });
        document.getElementById('paletteBtn')?.addEventListener('click', open);
    }

    return { init, open };
})();

export { Palette };
