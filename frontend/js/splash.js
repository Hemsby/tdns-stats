/**
 * The opening animation.
 *
 * Queries reach the server, one of them circles it and runs into a block, and
 * that picture is the logo. It plays once when the dashboard is opened, not
 * on a refresh or the reload after an update: session storage lasts as long as
 * the tab. A click or any key skips it.
 *
 * A plain script at the top of the body, not a module, so it covers the page
 * before the first paint. app.js hands it the version.
 */
(function () {
    const KEY = 'tdns-splash';
    const SHOW_MS = 4800;
    const FADE_MS = 500;

    // The way the blocked query travels: in from the corner, then around the server.
    const ORBIT = 'M62 -34C34 -26 20.6 -8 20.6 12A8.6 8.6 0 1 1 8.5 4.14';
    const STREAMS = [
        ['M-62 -20C-30 -20 -20 12 12 12', 'teal', 0.15],
        ['M-62 34C-28 34 -18 12 12 12', 'pur', 0.4],
        ['M86 40C54 40 44 12 12 12', 'green', 0.3],
        ['M-62 8C-30 8 -20 12 12 12', 'yel', 0.6],
    ];

    function seenBefore() {
        try {
            const seen = sessionStorage.getItem(KEY) === '1';
            sessionStorage.setItem(KEY, '1');
            return seen;
        } catch (_) {
            // Without storage a refresh looks like an opening, so never play it.
            return true;
        }
    }

    function streams() {
        return STREAMS.map(
            ([path, color, delay]) =>
                `<path class="splash-wire" d="${path}" />` +
                `<path class="splash-stream" d="${path}" pathLength="1" style="stroke: var(--accent-${color}); animation-delay: ${delay}s" />` +
                `<circle class="splash-ping" cx="12" cy="12" r="2.8" style="stroke: var(--accent-${color}); animation-delay: ${delay + 0.65}s" />`,
        ).join('');
    }

    function sparks() {
        return Array.from({ length: 8 }, (_, i) => {
            const angle = Math.PI * (0.85 + i * 0.14);
            const reach = 5 + (i % 3) * 2.5;
            const x = (Math.cos(angle) * reach).toFixed(1);
            const y = (Math.sin(angle) * reach).toFixed(1);
            return `<circle class="splash-spark" cx="13.49" cy="3.53" r="0.6" style="--x: ${x}px; --y: ${y}px" />`;
        }).join('');
    }

    function letters(text) {
        let index = 0;
        return text
            .split(' ')
            .map(word => {
                const spans = [...word].map(
                    letter => `<span style="animation-delay: ${(2 + index++ * 0.03).toFixed(2)}s">${letter}</span>`,
                );
                return `<span class="splash-word">${spans.join('')}</span>`;
            })
            .join(' ');
    }

    const picture = () => `
        <svg class="splash-logo" viewBox="0 0 24 24">
            <mask id="splashTail" maskUnits="userSpaceOnUse" x="-2" y="-2" width="28" height="28">
                <path class="splash-reveal" d="${ORBIT}" pathLength="1" />
            </mask>
            ${streams()}
            <circle class="splash-server" cx="12" cy="12" r="2.8" />
            <path class="splash-trail" d="${ORBIT}" pathLength="1" />
            <g mask="url(#splashTail)">
                <path class="splash-tail" d="M21.61 13.35C21.32 16.02 19.87 18.6 17.64 20.23C15.41 21.87 12.44 22.55 9.66 21.99C6.87 21.43 4.3 19.64 2.8 17.14C1.29 14.64 0.88 11.46 1.73 8.58C2.59 5.71 4.72 3.2 7.49 1.86L9.52 6.43C7.94 7.03 6.59 8.34 5.95 9.99C5.3 11.63 5.37 13.59 6.19 15.25C7 16.9 8.57 18.23 10.42 18.76C12.27 19.29 14.38 19.01 16.08 17.96C17.78 16.9 19.05 15.09 19.43 13.04A1.1 1.1 0 0 1 21.61 13.35Z" />
            </g>
            <circle class="splash-query" r="2.5" style="offset-path: path('${ORBIT}')" />
            <path class="splash-block" d="M14.08 3.66A8.6 8.6 0 0 1 19.73 8.23" />
            ${sparks()}
        </svg>
        <p class="splash-name">${letters('Technitium Statistics')}</p>
        <p class="splash-line">Your DNS traffic, live and over time</p>
        <p class="splash-version"></p>`;

    let cover = null;

    let version = '';
    function showVersion() {
        const el = cover?.querySelector('.splash-version');
        if (el && version) el.textContent = 'v' + version;
    }

    function close() {
        window.removeEventListener('keydown', skip);
        if (!cover) return;
        const closing = cover;
        cover = null;
        closing.classList.add('splash-out');
        setTimeout(() => closing.remove(), FADE_MS);
    }

    // A key still held down from opening the page does not count.
    function skip(e) {
        if (!e.repeat) close();
    }

    function play() {
        cover.innerHTML = picture();
        showVersion();
        cover.addEventListener('click', close);
        window.addEventListener('keydown', skip);
        setTimeout(close, SHOW_MS);
    }

    window.TdnsSplash = {
        version: value => {
            version = value;
            showVersion();
        },
    };

    if (seenBefore() || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    cover = document.createElement('div');
    cover.className = 'splash';
    cover.setAttribute('aria-hidden', 'true');
    document.body.append(cover);

    // A tab opened in the background, or loaded early by the browser, waits until it is looked at.
    if (document.visibilityState === 'visible') play();
    else document.addEventListener('visibilitychange', play, { once: true });
})();
