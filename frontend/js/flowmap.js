'use strict';

/**
 * The live flow map.
 *
 * Draws every query the live feed receives as a light that travels from the
 * client, through the DNS server, to the result. It only uses what the feed
 * already brings in, so it costs the DNS servers nothing.
 */

import { escapeHtml, formatNumber, formatMs } from './helpers.js';
import {
    FLOW_WINDOW_MS,
    OTHER_CLIENTS,
    OUTCOMES,
    toFlow,
    splitBatch,
    summarize,
    pickClients,
    describe,
    stoppedNote,
    packFlow,
    unpackFlow,
} from './flow-data.js';

const FlowMap = (() => {
    const MAX_CLIENTS = 8;
    const MAX_HISTORY = 20000;
    const MAX_PARTICLES = 400;
    const REFRESH_MS = 500;
    const RESLOT_MS = 10000;
    const GLIDE_MS = 900;
    const MIN_FRAME_MS = 9.5; // a 120 Hz screen gets every other frame
    const SAMPLE_NOTE_MS = 30000;
    const STORAGE_KEY = 'tdns-flow-recent';
    const COLORS = ['blue', 'green', 'red', 'yel', 'pur', 'teal', 'ora', 'slate'];

    const OUTCOME_ICONS = {
        Blocked: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 9l6 6M15 9l-6 6"/>',
        Cached: '<path d="M13 2L5 14h6l-1 8 8-12h-6z"/>',
        Authoritative: '<path d="M4 11l8-7 8 7v9H4z"/><path d="M10 20v-6h4v6"/>',
        'NX Domain': '<circle cx="12" cy="12" r="9"/><path d="M6 18L18 6"/>',
        Failed: '<path d="M12 4l9 16H3z"/><path d="M12 10v5M12 17.5v.5"/>',
        Recursive: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    };
    const ICON_PAUSE =
        '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M5.5 3.5A1.5 1.5 0 017 5v6a1.5 1.5 0 01-3 0V5a1.5 1.5 0 011.5-1.5zm5 0A1.5 1.5 0 0112 5v6a1.5 1.5 0 01-3 0V5a1.5 1.5 0 011.5-1.5z"/></svg>';
    const ICON_PLAY =
        '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M10.804 8L5 4.633v6.734L10.804 8zm.792-.696a.802.802 0 010 1.392l-6.363 3.692C4.713 12.69 4 12.345 4 11.692V4.308c0-.653.713-.998 1.233-.696l6.363 3.692z"/></svg>';

    let feedInterval = 3000;
    let pageSize = 20;

    let servers = []; // { id, label, color, offline }
    let clientNames = new Map(); // address -> name, from the Top Clients lists
    let scope = null; // the server tab that is open, or null for all of them
    let connected = true; // to the dashboard itself
    let emptyMessage = () => '';
    let openClient = () => {};

    let history = []; // the queries of the last ten minutes that have been shown
    let queue = []; // queries waiting for their turn, with the time they are due
    const seenServers = new Set();
    const newest = new Map(); // server -> the time of its newest query
    let sampledAt = 0;

    let active = false;
    let paused = false;
    let frameId = null;
    let lastFrame = 0;
    let stale = true; // something other than the lights has changed
    let lastRefresh = 0;
    let lastReslot = -Infinity;

    let stage = null;
    let canvas = null;
    let ctx = null;
    let width = 0;
    let height = 0;
    const nodes = new Map(); // "kind:id" -> { el, x, y, r, pulse, glide }
    let clientRows = [];
    let builtFor = '';
    let builtServers = '';

    let particles = [];
    let sparks = [];
    let labels = [];
    const heat = new Map(); // "from>to" -> how busy the line has been lately
    let pinned = null;
    let hovered = null;
    let picked = null; // the queries of the focus: { lines, nodes }

    // How a light looks on its way to the result, and the answer on its way back.
    const QUERY = { size: 3.4, tail: 0.28, parts: 6, tailAlpha: 0.85, glow: 22, glowAlpha: 1, dotAlpha: 1 };
    const ANSWER = { size: 1.8, tail: 0.14, parts: 3, tailAlpha: 0.4, glow: 10, glowAlpha: 0.6, dotAlpha: 0.5 };

    const colors = {};
    const sprites = {}; // color -> [query, answer]
    let additive = true;

    const el = id => document.getElementById(id);
    const key = (kind, id) => kind + ':' + id;
    const node = (kind, id) => nodes.get(key(kind, id));
    const focus = () => hovered || pinned;
    const same = (a, b) => !!a && !!b && a.kind === b.kind && a.id === b.id;
    const rowOf = client => (clientRows.includes(client) ? client : OTHER_CLIENTS);
    const colorOf = outcome => OUTCOMES.find(o => o.id === outcome).color;
    const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    function matches(e, f = focus()) {
        if (scope && e.server !== scope) return false;
        if (!f) return true;
        return (f.kind === 'client' ? rowOf(e.client) : e[f.kind]) === f.id;
    }

    // ---- Data in ---------------------------------------------------------------------
    function configure(cfg) {
        if (cfg.feedInterval > 0) feedInterval = cfg.feedInterval * 1000;
        if (cfg.feedPageSize > 0) pageSize = cfg.feedPageSize;
    }

    function setServers(list) {
        const next = JSON.stringify(list);
        if (next === JSON.stringify(servers)) return;
        servers = list;
        if (active) refresh();
    }

    function setConnected(value) {
        if (value === connected) return;
        connected = value;
        // After a reconnect the servers send their newest rows again.
        if (!connected) seenServers.clear();
        if (active) refresh();
    }

    function setScope(server) {
        scope = server;
        lastReslot = -Infinity; // the busiest clients of this server
        pinned = null;
        hovered = null;
        if (active) refresh();
    }

    /** The Top Clients lists carry the names Technitium knows its clients by. */
    function addClientNames(clients) {
        for (const c of clients || []) {
            if (c.name && c.domain) clientNames.set(String(c.name).toLowerCase(), c.domain);
        }
    }

    /**
     * Takes the new rows of one feed message.
     *
     * The rows arrive as one lump every few seconds. They are played back at the
     * pace of their own timestamps, one poll behind, so the map flows evenly.
     */
    function add(server, entries, cursorReset) {
        // After a reset the servers send rows the map has already counted.
        if (cursorReset) return;
        // The first rows after a reload or a reconnect can include ones that were counted before it.
        const counted = seenServers.has(server) ? undefined : newest.get(server);
        const flow = toFlow(server, entries).filter(e => !(e.t <= counted));
        for (const e of flow) newest.set(server, Math.max(e.t, newest.get(server) || 0));
        const now = Date.now();
        if (seenServers.has(server) && entries.length >= pageSize) sampledAt = now;
        seenServers.add(server);
        if (!flow.length) return;

        if (!active || paused || document.hidden) {
            record(flow);
            return;
        }
        const { past, live } = splitBatch(flow, feedInterval);
        record(past);
        const start = now + feedInterval - live[live.length - 1].t;
        queue.push(...live.map(e => ({ e, due: start + e.t })));
        queue.sort((a, b) => a.due - b.due);
    }

    function record(flow) {
        for (const e of flow) history.push(e);
        // Nobody else clears out the old ones while the map is closed.
        if (history.length && history[0].t < Date.now() - FLOW_WINDOW_MS * 1.1) history = recent();
        if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
    }

    function recent() {
        const from = Date.now() - FLOW_WINDOW_MS;
        return history.filter(e => e.t > from);
    }

    /** Every query of the last ten minutes, also the ones the map has yet to play. */
    function queries() {
        return recent().concat(queue.map(q => q.e));
    }

    /** Keeps the counts over a reload of the page. They go away with the browser tab. */
    function store() {
        try {
            sessionStorage.setItem(STORAGE_KEY, packFlow(queries()));
        } catch (_) {
            // Without storage the counts start again, which is all that is lost.
        }
    }

    function restore() {
        try {
            history = unpackFlow(sessionStorage.getItem(STORAGE_KEY));
        } catch (_) {
            history = [];
        }
        history = recent();
        for (const e of history) newest.set(e.server, Math.max(e.t, newest.get(e.server) || 0));
    }

    /** Counts whatever is still waiting, for when nobody is watching it move. */
    function settle() {
        record(queue.map(q => q.e));
        queue = [];
        particles = [];
        sparks = [];
        labels = [];
    }

    // ---- Nodes -----------------------------------------------------------------------
    function makeNode(kind, id, color, html) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'flow-node flow-' + kind;
        button.style.setProperty('--node-color', `var(--accent-${color})`);
        button.innerHTML = html;
        const me = { kind, id };
        button.addEventListener('pointerenter', e => {
            if (e.pointerType === 'mouse') setHover(me);
        });
        button.addEventListener('pointerleave', () => setHover(null));
        button.addEventListener('click', () => {
            pinned = same(pinned, me) ? null : me;
            refresh();
        });
        stage.appendChild(button);
        nodes.set(key(kind, id), { el: button, x: 0, y: 0, r: 0, pulse: 0, glide: null });
    }

    function setHover(f) {
        hovered = f;
        refresh();
    }

    /** Builds the nodes again, but only when the clients or the servers have changed. */
    function build(hasOthers) {
        const rows = hasOthers ? [...clientRows, OTHER_CLIENTS] : clientRows;
        const fingerprint = JSON.stringify([rows, servers.map(s => [s.id, s.label, s.color])]);
        if (fingerprint === builtFor) return;
        builtFor = fingerprint;
        hovered = null;

        // The same servers means only the clients changed, and those glide to their new rows.
        const serverPrint = JSON.stringify(servers.map(s => [s.id, s.label, s.color]));
        if (serverPrint === builtServers) {
            moveClients(rows);
            return;
        }
        builtServers = serverPrint;

        for (const n of nodes.values()) n.el.remove();
        nodes.clear();
        for (const id of rows) makeClient(id);
        for (const s of servers) {
            makeNode(
                'server',
                s.id,
                s.color,
                `<span class="flow-node-name">${escapeHtml(s.label)}</span><span class="flow-node-count"></span><span class="flow-node-sub"></span>`,
            );
        }
        for (const o of OUTCOMES) {
            makeNode(
                'outcome',
                o.id,
                o.color,
                `<svg viewBox="0 0 24 24" aria-hidden="true">${OUTCOME_ICONS[o.id]}</svg>` +
                    `<span class="flow-node-text"><span class="flow-node-name">${o.id}</span><span class="flow-node-count"></span></span>`,
            );
        }
        if (pinned && !node(pinned.kind, pinned.id)) pinned = null;
        layout();
    }

    function makeClient(id) {
        makeNode(
            'client',
            id,
            'blue',
            '<span class="flow-node-text"><span class="flow-node-name"></span><span class="flow-node-sub"></span></span>' +
                '<span class="flow-node-count"></span><span class="blocked-bar"><span class="blocked-bar-fill"></span></span>',
        );
    }

    /**
     * Gives the clients their new rows.
     *
     * A newcomer comes out of the row of the other clients, and one that has
     * to go sinks back into it.
     */
    function moveClients(rows) {
        const fade = { duration: calm() ? 0 : GLIDE_MS, easing: 'ease-in-out', fill: 'forwards' };
        const home = node('client', OTHER_CLIENTS)?.y ?? height;
        for (const [k, n] of [...nodes]) {
            if (!k.startsWith('client:') || rows.some(id => key('client', id) === k)) continue;
            nodes.delete(k);
            n.el.classList.add('leaving');
            n.el.animate([{ opacity: 1 }, { top: home + 'px', opacity: 0 }], fade).onfinish = () => n.el.remove();
        }
        for (const id of rows) {
            if (node('client', id)) continue;
            makeClient(id);
            const n = node('client', id);
            n.y = home;
            // Solid before it reaches the first row, so the names never show through each other.
            n.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: fade.duration / 5 });
        }
        if (pinned && !node(pinned.kind, pinned.id)) pinned = null;
        placeClients(rows, !calm());

        // The Tab key follows the order on the screen. Moving a button would take the focus from it.
        const first = servers.length && node('server', servers[0].id);
        if (first && !stage.contains(document.activeElement)) first.el.before(...rows.map(id => node('client', id).el));
    }

    const edge = () => (width < 860 ? 8 : 16);
    const spread = (i, n, margin) => margin + ((height - 2 * margin) * (i + 0.5)) / n;

    function place(n, left, y) {
        n.y = y;
        n.el.style.left = left + 'px';
        n.el.style.top = y + 'px';
    }

    /** Puts the clients in their rows, at once or in one smooth move. */
    function placeClients(rows, smooth) {
        const pad = edge();
        rows.forEach((id, i) => {
            const n = node('client', id);
            const y = spread(i, Math.max(rows.length, 4), 6);
            const rises = y < n.y;
            n.el.classList.remove('moving', 'rising');
            n.glide = null;
            n.x = pad + n.el.offsetWidth;
            if (!smooth || Math.abs(y - n.y) < 1) {
                place(n, pad, y);
                return;
            }
            place(n, pad, n.y);
            n.glide = { from: n.y, to: y, x: n.x, start: performance.now(), lift: rises ? pad * 1.5 : 0 };
            n.el.classList.add('moving');
            n.el.classList.toggle('rising', rises);
        });
    }

    /** One frame of the moving rows. The lines and the lights follow, as they are drawn from the same place. */
    function glide(now) {
        for (const n of nodes.values()) {
            const g = n.glide;
            if (!g) continue;
            stale = true;
            const u = Math.min(Math.max((now - g.start) / GLIDE_MS, 0), 1);
            const eased = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(2 - 2 * u, 3) / 2;
            // A client that climbs swings out a little, so it passes in front of the others.
            const out = g.lift * Math.sin(Math.PI * u);
            n.x = g.x + out;
            place(n, edge() + out, g.from + (g.to - g.from) * eased);
            if (u < 1) continue;
            n.glide = null;
            n.el.classList.remove('moving', 'rising');
        }
    }

    function layout() {
        if (!stage || !stage.clientWidth) return;
        width = stage.clientWidth;
        height = stage.clientHeight;
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = width * ratio;
        canvas.height = height * ratio;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        stale = true;

        const small = width < 860;
        const pad = edge();
        placeClients(
            [...clientRows, OTHER_CLIENTS].filter(id => node('client', id)),
            false,
        );

        const size = Math.min(small ? 62 : 92, height / Math.max(servers.length, 1) - 12);
        servers.forEach((s, i) => {
            const n = node('server', s.id);
            n.x = width * (small ? 0.5 : 0.42);
            n.r = size / 2;
            n.el.style.width = n.el.style.height = size + 'px';
            place(n, n.x, spread(i, servers.length, servers.length < 4 ? height * 0.06 : 0));
        });

        OUTCOMES.forEach((o, i) => {
            const n = node('outcome', o.id);
            const right = width - pad - n.el.offsetWidth;
            n.x = small ? right : width * 0.62 + (right - width * 0.62) * o.far;
            place(n, n.x, spread(i, OUTCOMES.length, 6));
        });
    }

    // ---- Colours ---------------------------------------------------------------------
    /** The colours come from the stylesheet, so they have to be read again when the theme changes. */
    function applyThemeColors() {
        const css = getComputedStyle(document.documentElement);
        const read = name => css.getPropertyValue(name).trim();
        colors.border = read('--border');
        for (const c of COLORS) {
            colors[c] = read('--accent-' + c);
        }
        // Light only adds up on a dark background.
        const hex = read('--bg').replace('#', '');
        additive = parseInt(hex.slice(0, 2), 16) < 128;
        for (const c of COLORS) {
            sprites[c] = [makeLight(colors[c], QUERY), makeLight(colors[c], ANSWER)];
        }
        stale = true;
    }

    /** The glow and the dot of a light, drawn once and then copied for every light. */
    function makeLight(color, look) {
        const scale = 2; // sharp on a high resolution screen
        const sprite = document.createElement('canvas');
        const middle = look.glow * scale;
        sprite.width = sprite.height = middle * 2;
        const g = sprite.getContext('2d');
        const glow = g.createRadialGradient(middle, middle, 0, middle, middle, middle);
        glow.addColorStop(0, color + 'cc');
        glow.addColorStop(0.3, color + '55');
        glow.addColorStop(1, color + '00');
        g.globalAlpha = look.glowAlpha * (additive ? 1 : 0.45);
        g.fillStyle = glow;
        g.fillRect(0, 0, middle * 2, middle * 2);
        g.globalAlpha = look.dotAlpha;
        g.fillStyle = additive ? '#ffffff' : color;
        g.beginPath();
        g.arc(middle, middle, look.size * 0.75 * scale, 0, 7);
        g.fill();
        return sprite;
    }

    // ---- Movement --------------------------------------------------------------------
    function touch(kind, id) {
        const n = node(kind, id);
        if (n) n.pulse = 1;
    }

    function warm(line) {
        heat.set(line, Math.min((heat.get(line) || 0) + 0.25, 1));
    }

    function launch(e) {
        record([e]);
        const row = rowOf(e.client);
        if (calm() || particles.length >= MAX_PARTICLES || !node('client', row)) {
            warm(row + '>' + e.server);
            warm(e.server + '>' + e.outcome);
            return;
        }
        particles.push({ e, leg: 0, u: 0, color: colorOf(e.outcome) });
    }

    /** Seconds from the server to the result. The real response time is stretched so it can be seen. */
    function tripTime(e) {
        if (e.outcome === 'Recursive') return 0.7 + Math.min(e.rtt || 0, 400) * 0.006;
        return e.outcome === 'Cached' ? 0.35 : 0.55;
    }

    function burst(e) {
        const { x, y } = node('outcome', 'Blocked');
        for (let i = 0; i < 16; i++) {
            const angle = Math.PI * (0.55 + Math.random() * 0.9); // back towards the servers
            const speed = 50 + Math.random() * 150;
            sparks.push({ e, x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 1 });
        }
        if (labels.length >= 3) return;
        for (const l of labels) l.y -= 15; // make room, so the names never overlap
        labels.push({ e, x: x - 14, y: y - 14, life: 1 });
    }

    /** Legs: 0 client to server, 1 server to result, 2 and 3 the answer on its way back. */
    function stepParticle(p, dt) {
        const e = p.e;
        const seconds = [0.6, tripTime(e), tripTime(e) * 0.7, 0.4][p.leg];
        p.u += dt / seconds;
        if (p.u < 1) return true;
        p.u = 0;
        if (p.leg === 0) {
            touch('server', e.server);
            warm(rowOf(e.client) + '>' + e.server);
        } else if (p.leg === 1) {
            touch('outcome', e.outcome);
            warm(e.server + '>' + e.outcome);
            if (e.outcome === 'Blocked') {
                burst(e);
                return false;
            }
        }
        return ++p.leg < 4;
    }

    function step(dt, now) {
        while (queue.length && queue[0].due <= now) launch(queue.shift().e);
        particles = particles.filter(p => stepParticle(p, dt));
        sparks = sparks.filter(s => {
            s.x += s.vx * dt;
            s.y += s.vy * dt;
            s.vy += 160 * dt;
            return (s.life -= dt * 1.5) > 0;
        });
        labels = labels.filter(l => {
            l.y -= 8 * dt;
            return (l.life -= dt * 0.7) > 0;
        });
        for (const n of nodes.values()) n.pulse = Math.max(0, n.pulse - dt * 1.8);
        for (const [line, h] of heat) {
            if (h < 0.01) heat.delete(line);
            else heat.set(line, h * Math.exp(-dt * 0.5));
        }
    }

    /** Whether the next frame would look any different from this one. */
    function moving() {
        if (stale) return true;
        if (paused) return false;
        if (particles.length || sparks.length || labels.length || heat.size) return true;
        for (const n of nodes.values()) if (n.pulse > 0) return true;
        return false;
    }

    function frame(time) {
        frameId = requestAnimationFrame(frame);
        if (time - lastFrame < MIN_FRAME_MS) return;
        const dt = Math.min((time - lastFrame) / 1000, 0.1);
        lastFrame = time;
        if (!paused) {
            step(dt, Date.now());
            if (time - lastRefresh > REFRESH_MS) refresh();
        }
        glide(time);
        if (!moving()) return;
        stale = false;
        draw();
    }

    // ---- Drawing ---------------------------------------------------------------------
    /** A point on the curve between two nodes, which leaves and arrives level. */
    function point(a, b, u) {
        const mid = (a.x + b.x) / 2;
        const v = 1 - u;
        const near = 3 * v * v * u;
        const far = 3 * v * u * u;
        return [v * v * v * a.x + (near + far) * mid + u * u * u * b.x, (v * v * v + near) * a.y + (far + u * u * u) * b.y];
    }

    function drawLine(a, b, line, color) {
        const warmth = heat.get(line) || 0;
        const lit = picked && picked.lines.has(line);
        const mid = (a.x + b.x) / 2;
        ctx.globalAlpha = picked ? (lit ? 0.8 : 0.1) : 0.35 + warmth * 0.4;
        ctx.strokeStyle = lit || warmth > 0.05 ? colors[color] : colors.border;
        ctx.lineWidth = 0.6 + warmth * 1.4;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.bezierCurveTo(mid, a.y, mid, b.y, b.x, b.y);
        ctx.stroke();
    }

    /**
     * Draws all the lights.
     *
     * With many queries on their way it is the number of drawing calls that
     * costs, so the same piece of every tail in one color is drawn as one line.
     */
    function drawParticles() {
        const groups = new Map();
        const heads = [];
        for (const p of particles) {
            const client = node('client', rowOf(p.e.client));
            const server = node('server', p.e.server);
            const outcome = node('outcome', p.e.outcome);
            if (!client || !server) continue;
            const [a, b] = [
                [client, server],
                [server, outcome],
                [outcome, server],
                [server, client],
            ][p.leg];
            const answer = p.leg > 1;
            const look = answer ? ANSWER : QUERY;
            const strength = matches(p.e) ? 1 : 0.06;
            const group = `${p.color}|${answer}|${strength}`;
            let parts = groups.get(group);
            if (!parts) {
                parts = { look, strength, color: colors[p.color], paths: Array.from({ length: look.parts }, () => new Path2D()) };
                groups.set(group, parts);
            }
            let [x, y] = point(a, b, Math.max(0, p.u - look.tail));
            for (let i = 0; i < look.parts; i++) {
                const u = p.u - look.tail + (look.tail * (i + 1)) / look.parts;
                if (u <= 0) continue;
                const [nextX, nextY] = point(a, b, u);
                parts.paths[i].moveTo(x, y);
                parts.paths[i].lineTo(nextX, nextY);
                [x, y] = [nextX, nextY];
            }
            heads.push({ x, y, glow: look.glow, strength, sprite: sprites[p.color][answer ? 1 : 0] });
        }

        // The tail narrows and fades towards its end.
        for (const { look, strength, color, paths } of groups.values()) {
            ctx.strokeStyle = color;
            paths.forEach((path, i) => {
                const u = (i + 0.5) / look.parts;
                ctx.globalAlpha = strength * look.tailAlpha * (u < 0.5 ? u * 0.5 : 0.25 + (u - 0.5) * 1.5);
                ctx.lineWidth = 2 * look.size * (0.2 + 0.4 * u);
                ctx.stroke(path);
            });
        }
        for (const h of heads) {
            ctx.globalAlpha = h.strength;
            ctx.drawImage(h.sprite, h.x - h.glow, h.y - h.glow, h.glow * 2, h.glow * 2);
        }
    }

    function drawRing(x, y, radius, start, end, alpha, color) {
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = colors[color];
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x, y, radius, start, end);
        ctx.stroke();
    }

    function draw() {
        ctx.clearRect(0, 0, width, height);
        ctx.globalCompositeOperation = 'source-over';
        for (const s of servers) {
            const server = node('server', s.id);
            if (!server) continue;
            for (const [k, n] of nodes) {
                const id = k.slice(k.indexOf(':') + 1);
                if (k.startsWith('client:')) drawLine(n, server, id + '>' + s.id, s.color);
                else if (k.startsWith('outcome:')) drawLine(server, n, s.id + '>' + id, colorOf(id));
            }
        }

        if (additive) ctx.globalCompositeOperation = 'lighter';
        for (const s of servers) {
            const n = node('server', s.id);
            if (n && n.pulse > 0.02) drawRing(n.x, n.y, n.r + 3 + (1 - n.pulse) * 16, 0, 7, n.pulse * 0.45, s.color);
        }
        drawParticles();

        // The shield flares for a moment when it stops something.
        const shield = node('outcome', 'Blocked');
        if (shield && shield.pulse > 0.02) {
            const r = 30 + (1 - shield.pulse) * 34;
            drawRing(shield.x + r * 0.6, shield.y, r, Math.PI * 0.72, Math.PI * 1.28, shield.pulse * 0.8, 'red');
        }
        ctx.fillStyle = colors.red;
        for (const s of sparks) {
            ctx.globalAlpha = s.life * (matches(s.e) ? 1 : 0.06);
            ctx.beginPath();
            ctx.arc(s.x, s.y, 0.6 + s.life * 1.6, 0, 7);
            ctx.fill();
        }

        ctx.globalCompositeOperation = 'source-over';
        ctx.font = '500 11px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        for (const l of labels) {
            // Gone before the top edge would cut through the name.
            const room = Math.min(1, Math.max(0, (l.y - 10) / 8));
            ctx.globalAlpha = Math.min(1, l.life * 2) * room * (matches(l.e) ? 1 : 0.06);
            ctx.fillText(l.e.qname, l.x, l.y);
        }
        ctx.globalAlpha = 1;
    }

    // ---- Counts and text -------------------------------------------------------------
    function share(part, total) {
        if (!total || !part) return '0%';
        const pct = (part / total) * 100;
        return pct < 1 ? '<1%' : Math.round(pct) + '%';
    }

    function setText(target, text) {
        if (target && target.textContent !== text) target.textContent = text;
    }

    function clientLabel(id) {
        if (id === OTHER_CLIENTS) return 'Other clients';
        return clientNames.get(id) || id;
    }

    function labelOf(f) {
        if (f.kind === 'client') return clientLabel(f.id);
        if (f.kind === 'server') return servers.find(s => s.id === f.id)?.label || f.id;
        return f.id;
    }

    function refresh() {
        if (!stage) return;
        const time = performance.now();
        lastRefresh = time;
        stale = true;
        const now = Date.now();
        history = recent();

        const sum = summarize(history, scope);
        // Nothing moves away under the pointer, or while a client is followed.
        const hold = pinned?.kind === 'client' || !!hovered || paused;
        const hasRoom = clientRows.length < Math.min(MAX_CLIENTS, sum.clients.size);
        if (hasRoom || (time - lastReslot > RESLOT_MS && !hold)) {
            clientRows = pickClients(clientRows, sum.clients, MAX_CLIENTS, hold);
            lastReslot = time;
        }
        build([...sum.clients.keys()].some(id => !clientRows.includes(id)));

        const f = focus();
        const mine = f || scope ? history.filter(e => matches(e, f)) : history;
        picked = null;
        if (f || scope) {
            picked = { lines: new Set(), nodes: new Set() };
            if (f) picked.nodes.add(key(f.kind, f.id));
            if (scope) picked.nodes.add(key('server', scope));
            for (const e of mine) {
                const row = rowOf(e.client);
                picked.lines.add(row + '>' + e.server).add(e.server + '>' + e.outcome);
                picked.nodes.add(key('client', row)).add(key('server', e.server)).add(key('outcome', e.outcome));
            }
        }

        renderNodes(sum);
        renderDetail(f, mine);

        const note = stoppedNote(servers, scope, connected);
        const hasData = history.length > 0 || queue.length > 0;
        el('flowStopped').hidden = !note;
        setText(el('flowStopped'), note && hasData ? note + ' The counts are from the last queries that came in.' : note);

        const empty = el('flowEmpty');
        empty.hidden = hasData || !!note;
        if (!empty.hidden) empty.innerHTML = emptyMessage();
        el('flowSample').hidden = now - sampledAt > SAMPLE_NOTE_MS;
    }

    function renderNodes(sum) {
        const others = { total: 0, blocked: 0 };
        let otherCount = 0;
        for (const [id, n] of sum.clients) {
            if (clientRows.includes(id)) continue;
            others.total += n.total;
            others.blocked += n.blocked;
            otherCount++;
        }

        for (const [k, n] of nodes) {
            const [kind, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
            const none = { total: 0, blocked: 0 };
            const isPinned = !!pinned && pinned.kind === kind && pinned.id === id;
            n.el.classList.toggle('dim', !!picked && !picked.nodes.has(k));
            n.el.classList.toggle('active', isPinned || same(hovered, { kind, id }));
            n.el.setAttribute('aria-pressed', String(isPinned));
            const countEl = n.el.querySelector('.flow-node-count');

            if (kind === 'client') {
                const count = id === OTHER_CLIENTS ? others : sum.clients.get(id) || none;
                const label = clientLabel(id);
                const sub = id === OTHER_CLIENTS ? otherCount + (otherCount === 1 ? ' client' : ' clients') : label === id ? '' : id;
                setText(n.el.querySelector('.flow-node-name'), label);
                setText(n.el.querySelector('.flow-node-sub'), sub);
                setText(countEl, formatNumber(count.total));
                n.el.querySelector('.blocked-bar-fill').style.width = (count.total ? (count.blocked / count.total) * 100 : 0) + '%';
                n.el.title = `${label}${sub ? ` (${sub})` : ''}, ${share(count.blocked, count.total)} blocked`;
            } else if (kind === 'server') {
                const offline = !!servers.find(s => s.id === id)?.offline;
                n.el.classList.toggle('offline', offline);
                n.el.title = id;
                setText(countEl, formatNumber((sum.servers.get(id) || none).total));
                setText(n.el.querySelector('.flow-node-sub'), offline ? 'Offline' : '');
            } else {
                const count = (sum.outcomes.get(id) || none).total;
                setText(countEl, `${formatNumber(count)} (${share(count, sum.total)})`);
            }
        }
    }

    function stat(label, value, color) {
        return `<div class="stat-mini"><span class="stat-mini-label">${label}</span><span class="stat-mini-value ${color}">${value}</span></div>`;
    }

    function renderDetail(f, mine) {
        const d = describe(mine);
        const title = f ? labelOf(f) : scope ? labelOf({ kind: 'server', id: scope }) : 'All queries';
        const busiest = d.busiest.map(([name, n]) => `${name} (${n})`).join(', ');
        const note = !f
            ? 'Select a client, a server or a result to follow its queries. Recursive queries travel slower when the response time is longer.'
            : busiest
              ? 'Busiest: ' + busiest
              : 'No queries in the last 10 minutes';
        const details = pinned?.kind === 'client' && pinned.id !== OTHER_CLIENTS;
        el('flowDetails').hidden = !details;
        el('flowDetail').innerHTML =
            `<div class="server-card-name">${escapeHtml(title)}</div><div class="flow-stats">` +
            stat('Total', formatNumber(d.total), 'blue') +
            stat('Blocked', share(d.blocked, d.total), 'red') +
            stat('Cached', share(d.cached, d.total), 'teal') +
            stat('Mean RTT', formatMs(d.meanRtt), 'pur') +
            `</div><p class="block-list-count-note">${escapeHtml(note)}</p>`;

        el('flowLatest').innerHTML = mine
            .slice(-5)
            .reverse()
            .map(e => {
                const time = new Date(e.t).toLocaleTimeString('en-GB', { hour12: false });
                const server = servers.find(s => s.id === e.server);
                return (
                    `<div class="flow-latest-row"><span class="feed-time">${time}</span>` +
                    `<span class="feed-server ${server?.color || ''}">${escapeHtml(server?.label || e.server)}</span>` +
                    `<span class="flow-latest-client">${escapeHtml(clientLabel(e.client))}</span>` +
                    `<span class="flow-latest-domain">${escapeHtml(e.qname)}</span>` +
                    `<span class="feed-type ${e.outcome === 'Failed' ? 'servfail' : e.outcome.toLowerCase().replace(' ', '')}">${e.outcome}</span></div>`
                );
            })
            .join('');
    }

    // ---- Controls --------------------------------------------------------------------
    function setPaused(value) {
        paused = value;
        if (paused) {
            // What was still waiting is counted; the lights in the air stand still.
            record(queue.map(q => q.e));
            queue = [];
        }
        const btn = el('flowPauseBtn');
        btn.classList.toggle('paused', paused);
        btn.innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
        btn.title = paused ? 'Resume live flow' : 'Pause live flow';
        if (!paused) refresh();
    }

    function initFullScreen() {
        const card = el('flowCard');
        const btn = el('flowFullBtn');
        let idleTimer = null;
        // The buttons and the pointer go away when nobody touches a full screen map.
        const wake = () => {
            card.classList.remove('idle');
            clearTimeout(idleTimer);
            if (document.fullscreenElement === card) idleTimer = setTimeout(() => card.classList.add('idle'), 3000);
        };
        btn.hidden = !document.fullscreenEnabled;
        btn.addEventListener('click', () => {
            if (document.fullscreenElement) document.exitFullscreen();
            else card.requestFullscreen().catch(() => {});
        });
        document.addEventListener('fullscreenchange', () => {
            btn.title = document.fullscreenElement ? 'Leave full screen' : 'Full screen';
            wake();
        });
        card.addEventListener('pointermove', wake);
        card.addEventListener('keydown', wake);
    }

    /** Follows one client, which gets a row of its own for as long as it is followed. */
    function follow(client) {
        if (!clientRows.includes(client)) {
            if (clientRows.length >= MAX_CLIENTS) clientRows.pop();
            clientRows.push(client);
        }
        pinned = { kind: 'client', id: client };
        refresh();
    }

    function setActive(value) {
        if (value === active || !stage) return;
        active = value;
        if (active) {
            lastFrame = performance.now();
            refresh(); // builds the nodes the layout places
            layout();
            frameId = requestAnimationFrame(frame);
        } else {
            cancelAnimationFrame(frameId);
            settle();
        }
    }

    function init(opts) {
        restore();
        window.addEventListener('pagehide', store);
        stage = el('flowStage');
        if (!stage) return;
        canvas = el('flowCanvas');
        ctx = canvas.getContext('2d');
        emptyMessage = opts.emptyMessage;
        openClient = opts.openClient;
        el('flowDetails').addEventListener('click', () => pinned && openClient(pinned.id));
        applyThemeColors();
        initFullScreen();
        el('flowPauseBtn').addEventListener('click', () => setPaused(!paused));
        new ResizeObserver(() => active && layout()).observe(stage);

        // Before the feed filters see it, so one press does not clear both.
        document.addEventListener(
            'keydown',
            e => {
                if (e.key !== 'Escape' || !active || !pinned) return;
                e.stopPropagation();
                pinned = null;
                refresh();
            },
            true,
        );
        // The browser stops drawing a hidden page, so nothing may pile up there.
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && active && !paused) settle();
        });
    }

    return {
        init,
        configure,
        setServers,
        setConnected,
        setScope,
        addClientNames,
        add,
        applyThemeColors,
        setActive,
        queries,
        follow,
        nameOf: clientLabel,
    };
})();

export { FlowMap };
