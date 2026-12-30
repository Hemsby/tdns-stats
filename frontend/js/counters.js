'use strict';

/**
 * The counting numbers.
 *
 * The cards are drawn again with every update. A number that carries a key
 * remembers what it showed before, and counts from there to the new value.
 */

import { formatNumber } from './helpers.js';

const DURATION_MS = 900;

/** The value a number shows part of the way, with a soft landing. */
export function countAt(from, to, progress) {
    if (progress >= 1) return to;
    const eased = 1 - (1 - Math.max(0, progress)) ** 3;
    return Math.round(from + (to - from) * eased);
}

const Counters = (() => {
    const shown = new Map(); // key -> { from, to, start }
    let frameId = null;

    function draw() {
        const now = performance.now();
        let running = false;
        for (const el of document.querySelectorAll('[data-count-key]')) {
            const c = shown.get(el.dataset.countKey);
            if (!c) continue;
            const progress = (now - c.start) / DURATION_MS;
            if (progress < 1) running = true;
            const text = formatNumber(countAt(c.from, c.to, progress));
            if (el.textContent !== text) el.textContent = text;
        }
        frameId = running ? requestAnimationFrame(draw) : null;
    }

    /** Call after the numbers have been put on the page. */
    function update() {
        const now = performance.now();
        const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        for (const el of document.querySelectorAll('[data-count-key]')) {
            const to = Number(el.dataset.count);
            const c = shown.get(el.dataset.countKey);
            if (!c || calm || document.hidden) shown.set(el.dataset.countKey, { from: to, to, start: 0 });
            else if (c.to !== to) {
                shown.set(el.dataset.countKey, { from: countAt(c.from, c.to, (now - c.start) / DURATION_MS), to, start: now });
            }
        }
        // Drawn at once, so a card that was just replaced does not flash the final number.
        cancelAnimationFrame(frameId);
        draw();
    }

    return { update };
})();

export { Counters };
