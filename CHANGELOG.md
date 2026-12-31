# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

## [3.1.0] - 2026-12-31

### Added

- An opening animation with the version number, shown once when the dashboard is opened.

### Changed

- New logo in the header, the browser tab and the app icons.

## [3.0.3] - 2026-12-31

### Changed

- Live Flow now sorts the clients by their number of queries, and they slide to their new place.
- Live Flow uses less CPU, most of all while it is paused or on a fast screen.

### Fixed

- The update screen no longer uses a lot of CPU on computers without a graphics card.
- The text on the update screen is easy to read in the light theme.

## [3.0.2] - 2026-12-31

### Fixed

- The message during an update now always goes from Updating to Reconnecting to Update complete.
- Top Stats now shows the longer time ranges of a server other than the one in the chart.
- Top Stats for the longer time ranges stays up to date when two people view different servers.
- A paused live feed stays as it was after the page has been idle.
- The cache search no longer shows the result of a search that was cleared or replaced.
- The slow lookup highlight goes away once the slow lookups are over.

## [3.0.1] - 2026-12-31

### Changed

- Cache & Blocked has a new icon, so it no longer looks like the jump box.
- The card of an offline server is easy to read and shows why the server is offline.

### Fixed

- The Last Week and Last Month charts now show the right dates; they were one day late.
- The chart no longer shows the lines of another server when the chosen server is offline.
- Top Stats keeps its last list when a DNS server fails to answer once.
- Queries blocked by an upstream server now count as blocked in the live feed.
- The Cluster view and the chosen feed server stay in place when the main server of the cluster goes down.
- The live feed shows the newest queries right after a page reload.
- The cache search no longer says a name is cached when only names below it are.
- The cache search no longer lists a cluster server twice.
- The blocked check no longer reports a failed lookup as blocked.
- Times that were never set are left empty instead of showing a very old date.
- Counts just under a million show as 1M instead of 1000K.
- Various layout fixes and improvements, mostly on phones.

## [3.0.0] - 2026-12-30

### Added

- A Live Flow page that shows each query moving from the client, through the DNS server, to the result.
- Highlights at the top of the dashboard that say in plain words when something is unusual.
- A client activity panel, opened from Top Stats, the live feed or Live Flow.
- A jump box (Ctrl+K) for pages, servers, clients and domains.
- Trend lines in the server cards.
- The dashboard can be installed as an app on phones and computers.

### Changed

- The numbers in the server cards count up to their new value.

### Fixed

- The DNS servers are no longer polled after a page is closed while it is still loading.
- Cache searches and block list lookups keep working after another tab of the dashboard is closed.
- Names with an underscore, such as `_dmarc.example.com`, can now be looked up in the cache.

## [2.9.0] - 2026-12-30

### Changed

- Switching tabs and loading the page now send far fewer requests to the DNS servers.
- Dependencies are now installed in the project folder instead of `backend/`; existing installs are moved automatically.
- The update button now shows a message when an update fails.

### Fixed

- The live feed now stays still while it is paused.
- The query log app is now found when a DNS server was offline while tdns-stats started.
- Every open dashboard now reloads after an update, not only the one that started it.
- Other open dashboards no longer show "Up to date" when an update is available.

### Removed

- The `updates` settings in the example config, which had no effect.

## [2.8.0] - 2026-12-11

### Added

- The dashboard warns when the server runs a Node.js version too old to receive dependency updates.

### Changed

- Updated Express to 5.x.
- Docker updates now remove the previous tdns-stats image instead of leaving it behind.

### Removed

- The unused `/api/servers` endpoint.

## [2.7.0] - 2026-12-10

### Changed

- The Docker image now runs on Node.js 26 LTS, and Node.js 22 or later is now required.
- Updated Express to the latest 4.x release and Helmet, js-yaml, Chart.js and marked to their latest versions, which fixes two known security issues.
- Chart.js and marked are now loaded with integrity checks, so a tampered copy from the CDN is refused.
- The example systemd unit in the README now waits for the network before starting.
- Systemd installs now bring their dependencies up to date automatically when they start after an update.

### Added

- The README explains how to trust a private certificate authority, for servers whose certificates Node.js rejects.

## [2.6.1] - 2026-11-09

### Fixed

- The live feed no longer appears to be potentially stalled on one or more servers when older queries leave the log; entries here are now tracked by timestamp as well as row number.
- Corrected a small visual issue on the Blocked tab of Top Stats, where the keyboard focus ring on the shield button could exceed the selection border on a filtered row.

## [2.6.0] - 2026-11-08

### Added

- The Blocked tab of Top Stats shows a small shield button on each row; select it to see which blocklist(s) the domain appears on, without leaving the dashboard.

## [2.5.3] - 2026-11-05

### Changed

- Count lists now supports showing readable names for two further blocklists, DandelionSprout's Anti-Malware list and Phishing Army's domains list.

## [2.5.2] - 2026-11-05

### Changed

- Count lists now shows readable names for every built-in Technitium Quick Add block list, including the StevenBlack and OISD sets, HaGeZi Multi and TIF tiers, DOH variants, Most Abused TLDs, and HaGeZi and Shreshta NRD range lists.
- The Count lists scope pill now distinguishes Cluster, All servers, and a single server; the counted-at line and card note use the same wording.

## [2.5.1] - 2026-11-05

### Changed

- Count lists now covers the last hour of blocked queries and looks up at most the 1,000 most blocked names per server, so each click sends a bounded number of lookups.
- Count lists notes under the results when the page limit or name limit cut the count short.

## [2.5.0] - 2026-11-05

### Added

- Cache & Blocked names the block lists that matched a domain, and a name on more than one built-in list shows every match.
- Cache & Blocked has a Count lists button that shows how many blocked queries and distinct names each block list matched, for the cluster or a single server.

## [2.4.4] - 2026-11-04

### Fixed

- In-app updates on systemd installs no longer fail when a local release tag differs from the one on GitHub.

## [2.4.3] - 2026-11-04

### Added

- The Blocked check now notes when a result comes from the Advanced Blocking App, which reports only the first matching list.

### Fixed

- The Blocked check on Cache & Blocked now says when Allow TXT Blocking Report is off, because a name on a built-in block list then looks unblocked.
- Block list URLs shown in the Blocked check now have token, key, secret, and password values and embedded credentials hidden.

## [2.4.2] - 2026-11-04

### Fixed

- The in-app changelog now shows the 2.4.1 entries, which were missing from the window.
- In-app updates on systemd installs now also fetch the new release tag.

## [2.4.1] - 2026-11-04

### Changed

- The dashboard now no longer polls feed, Top Stats, and performance data on startup without active viewers, instead of continuously in the background. Server, cluster, and health monitoring still run all the time, so status stays live while idle network traffic and load are reduced.
- Top Stats polling now runs in parallel and skips servers that are unreachable, and the last known Top Stats are shown immediately when the dashboard opens. First loads and reconnects are noticeably faster, especially when a server is slow or not responding.

### Fixed

- Top Stats no longer sits on "Waiting for data…" when the dashboard first opens; the Domains list appears immediately instead of waiting for the next poll or a tab switch.

## [2.4.0] - 2026-11-04

### Added

- Domain and client values in the Live Feed are now clickable filters as well, even when they're not present in Top Stats. On mobile devices, long-press now toggles a value in a multi-selection for Top Stats.

## [2.3.0] - 2026-11-01

### Added

- Top Stats rows are now clickable filters for the Live Feed, with Ctrl/Cmd+click and Shift+click for multiple rows and removable chips above the feed.
- Opt-in debug logging. Debug lines are silent by default and can be enabled with `debug: true` in `config.yml`, see [Debug logging](https://github.com/Hemsby/tdns-stats#debug-logging) in the README for more details.

### Changed

- Log lines now all carry a category prefix (`[discovery]`, `[tls]`, `[startup]`, `[stream]`, `[update]`, ...), and `[sse]` was renamed to `[stream]` to match the backend. The per-request auth lines now report `endpoint=` and `token=` fields.

### Fixed

- The live feed now says the query log app is unreachable and retrying, instead of "not found", when the lookup fails at startup.

## [2.2.17] - 2026-09-28

### Added

- Dashboard header logo now links to the GitHub repo.

### Fixed

- Stopped requesting gzip/deflate compression from Technitium. Compressed responses could come back truncated, logged as a generic "Premature close" instead of the real error.
- Server polling failures are now logged, not just shown silently as an error state in the UI. Certificate verification failures now hint at `NODE_EXTRA_CA_CERTS` or `ignoreSsl` instead of just the raw OpenSSL error.

## [2.2.16] - 2026-09-28

### Added

- The live feed panel now shows a specific warning when a configured query log app can't be found on the server, instead of leaving it on the generic "Waiting for query data..." message that made a missing app indistinguishable from a quiet one.

## [2.2.15] - 2026-09-28

### Fixed

- Query log app discovery no longer masks the real cause of a failed lookup (auth failure, network error, timeout) behind a generic "not found" warning. The actual error is now logged. Discovery also retries every 60 seconds for any server that hasn't found its configured app yet, instead of only trying once at startup, so a server whose query log app (or Technitium itself) wasn't ready yet at boot recovers on its own without needing a manual restart.

## [2.2.14] - 2026-08-31

### Added

- Optional **Recursive RTT** overlay on the Last Hour chart. A new "RTT" toggle in the chart controls plots the mean recursive resolution time on a second (right-hand) axis, so upstream latency can be lined up against query volume and spikes. The dashboard keeps its own rolling per-minute history covering roughly the last hour, bucketed by each query's own timestamp, so the line is populated as soon as the page loads rather than filling in gradually. Available on the Last Hour range only (the toggle is disabled on the historical ranges), works for both individual servers and the cluster overview, and the choice is remembered between visits.
- **P95** recursive RTT on the perf card, shown next to the existing P99. Percentiles are still computed over the last few hundred recursive queries per poll, so they reflect recent behaviour rather than a lifetime distribution.

### Changed

- The perf card's RTT section is now labelled **Recursive RTT (ms)**. The figures were already computed only from recursive (upstream) queries, with cache hits, blocked, and authoritative responses excluded, but the old "RTT" label did not make that clear. The per-value "ms" suffix moved into the section heading so the extra P95 column does not widen the card.
- The perf card now shows each server's full domain name, matching the stats cards, instead of the short name from the configuration file.

## [2.2.13] - 2026-07-21

### Added

- Session-based authentication for the live event stream and any dashboard action that can read or change state. The dashboard now obtains a short-lived session cookie when it connects, so only an active browser session can view live DNS query logs, search cache/blocked records, or trigger an update. No user configuration changes are required.

### Changed

- Log messages have been normalized for consistency, making it easier to correlate events when troubleshooting.

### Fixed

- Live feed no longer stalls when a server returns query log entries with unparseable or missing timestamps. Previously a single bad timestamp could stop the feed from advancing until the page was reloaded.

## [2.2.12] - 2026-07-16

### Fixed

- Live feed no longer pauses when one server is slow to respond - previously a single slow server could stall the entire polling cycle and freeze every server's feed on stale data; now each server polls independently and the others keep refreshing normally.
- Perf card no longer shows stale latency and cache numbers after a connection or timeout error from a server: the affected server's metrics are cleared to `--` until the next successful poll, so the user can tell at a glance that the data is currently unavailable rather than outdated.

## [2.2.11] - 2026-07-15

### Changed

- Perf card now shows **all** fields dynamically as soon as there is enough data to reasonably compute them. The 'waiting for data' indicator has been removed. All metrics now show `--` when there is not enough data available. Example: Median is calculated as soon as there are at least 3 RTT samples available for a given server/node.
- Hit and miss rate formatting is now handled by a single helper, ensuring percentages render consistently across cards regardless of where they're shown.
- Added guidance for feed.pageSize tuning in `config.example.yml` and the README. The shipped default of 20 remains; users with high-traffic servers can increase it (Technitium per poll cap is the real ceiling).

### Removed

- Removed the unused recursivePct field from the per-server stats payload (was never displayed anywhere in the dashboard).

### Fixed

- Live feed no longer silently drops queries that happen to share a millisecond timestamp with the last seen entry, so bursts of simultaneous queries are no longer missed from the feed.
- Perf card no longer shows unstable single-sample medians, p99 values, or jitter; those values are now suppressed until enough RTT samples have been collected for them to be meaningful.

## [2.2.10] - 2026-07-07

### Fixed

- Cluster node health checks could still flood the DNS server with repeated connection attempts on an untrusted certificate even after the v2.2.9 fix, because the check retried and failed the same certificate verification every poll cycle before falling back, rather than remembering the outcome. It now remembers which nodes need the fallback and stops repeating the failing attempt.

## [2.2.9] - 2026-07-07

### Fixed

- Cluster node health checks (used for each node's last-synced status) no longer flood the DNS server with repeated connection attempts when the cluster's internal HTTPS certificate isn't trusted (e.g. Technitium's default self-signed certificate, when the admin API itself is accessed over plain HTTP). Certificate verification is now tried first and only relaxed if that specific check fails on a certificate error; failures are also now logged instead of failing silently.

## [2.2.8] - 2026-07-03

### Fixed

- Removed more dead code paths and leftover unused state objects from earlier versions.

## [2.2.7] - 2026-07-03

### Changed

- Overhauled responsive design across the dashboard for tablet and mobile breakpoints.
- Navbar tab labels and branding now hide at ≤1199px; server connection indicators auto-truncate to short names when space is tight.
- Live feed grid rebuilt for consistent column alignment and spacing across all breakpoints; QTYPE column is now visible at all viewport sizes; the server name column is removed from the live feed on individual server tabs.
- Top stats cards and the live feed now stack at ≤1199px instead of the previous 2-column layout, so feed data isn't truncated.
- Server names in the live feed are intelligently truncated to their unique part when all servers share a common parent domain.
- Cluster Nodes table now progressively hides less important columns (URL, then Role/Uptime, then Last Seen/Last Synced) as the viewport narrows, keeping Node/IP/State visible at all sizes instead of losing data or triggering horizontal scroll.
- Feed entry insertion optimized from O(n×m) to O(n+m) using a two-pointer merge, improving performance with large numbers of feed entries.

### Fixed

- Cluster stat card grid no longer forces a 380px minimum column width on narrow viewports, which previously caused horizontal overflow below that width regardless of card content.

## [2.2.6] - 2026-06-30

### Fixed

- Update trigger endpoint now returns 403 if the updater is not configured, preventing unauthenticated restarts from the network.
- Cluster server is now re-elected on the next poll after a failure, rather than serving stale aggregate data indefinitely.
- Cluster node URLs are validated to `http`/`https` only before being placed in hrefs.
- Removed `unsafe-inline` from the `scriptSrc` Content Security Policy directive; no inline scripts exist in the project.
- Removed dead code (`cluster.js`) that was never imported.

## [2.2.5] - 2026-06-30

### Added

- Cluster and individual node stat cards now follow the selected time range (Last Day, Week, Month, Year). Cards show a loading state while range data is in flight and update as each server's data arrives. RTT and performance cards are unaffected and remain live data only.

### Changed

- Backend now fetches range dashboard data for all configured servers, not just the chart-selected server, so every node card has period-correct totals regardless of which server is active in the chart.

### Fixed

- HTTP connections to the Technitium API are now reused across poll intervals via persistent keep-alive agents, eliminating redundant TCP and TLS handshakes on every request. Plain HTTP, verified HTTPS, and self-signed HTTPS each get a dedicated singleton agent.
- `getSessionInfo` was using the deprecated node-fetch v2 `timeout` option; it now uses `AbortController` consistent with all other API calls.

## [2.2.4] - 2026-06-29

### Fixed

- Auto-update no longer fails when `build:` in `docker-compose.yml` is set to an absolute path instead of `.` - the helper container now mounts the host project source at its original path so the build context is always resolvable.

## [2.2.3] - 2026-06-26

### Changed

- Replaced native `<select>` elements with custom dropdowns that respect the current theme (Chromium on Linux cannot style the native select popup, making it illegible in dark mode).

### Fixed

- Time range selection no longer falls out of sync with the chart on page refresh when the browser restores a previously selected value.
- Light theme readability improvements: muted text and orange accent now meet WCAG AA contrast requirements.
- Mid-range latency feed entries now use yellow instead of orange for better distinction from error states.
- Live feed latency display no longer shows `---` for non-finite or missing values.
- Other minor UI consistency improvements.

## [2.2.2] - 2026-06-25

### Fixed

- Resolved remaining cases where the dashboard could appear to freeze after an extended idle period (e.g. DPMS display sleep).

## [2.2.1] - 2026-06-22

### Fixed

- SSE connection handler no longer accumulates orphaned connections in memory after unexpected disconnects, preventing server memory use from growing unboundedly over time.
- Cache & Blocked tab domain search now validates input against RFC 1035 label constraints (max 253 octets, labels ≤63 octets, no leading/trailing/consecutive dots, no leading/trailing hyphens, at least one dot required) and performs checks on the raw input before normalization strips dot characters, ensuring malformed domains are rejected rather than silently sanitised.

## [2.2.0] - 2026-06-22

### Changed

- Perf card now derives its RTT sample size dynamically from the last hour's total recursive query count instead of a fixed config value - scales automatically with traffic, capped at the last 500 queries (freshest data for both low/high volume servers).
- Perf card now shows "waiting for data..." when no recursive queries are available to compute metrics instead of "collecting samples...".
- Perf card no longer displays the "X recursive samples" badge in the card header.
- Deprecated `rtt.sampleSize` configuration option - this is no longer required.

### Fixed

- Dashboard no longer freezes after extended idle periods - all time range data (LastDay - LastYear) now correctly reaches the frontend regardless of which tab or chart option is selected.
- Query Chart and Top Stats now show fresh data immediately on tab return after being backgrounded, SSE reconnect, or server restart instead of displaying stale cached data.

## [2.1.2] - 2026-06-17

### Changed

- Hide server selection dropdown on Cache & Blocked tab when only a single server is available.

## [2.1.1] - 2026-06-17

### Fixed

- Cache & Blocked tab was broken after previous Navbar changes.

## [2.1.0] - 2026-06-17

### Added

- Top Stats card now defaults to "Follow chart" on aggregate (Cluster / All servers) tabs, showing data for the same server selected in the Query Chart.

### Changed

- Server selection dropdowns (Chart, Top Stats, Feed) are now hidden on individual server/node tabs since they are not applicable.
- Navbar (topbar and server tabs) now properly stays fixed at the top of the page when scrolling on desktop.

### Fixed

- Live feed no longer clears valid entries when a server's query log rowNumber counter drifts backward - cursor comparison now uses timestamps instead of rowNumbers, eliminating false log rotation detections.
- Live feed entries from different servers are now correctly ordered by timestamp instead of by arrival order.

## [2.0.5] - 2026-06-17

### Changed

- Perf card now displays cache Hit Rate, Miss Rate, and Population immediately from dashboard stats, without waiting for RTT samples to arrive.
- All time range data (including LastDay, LastWeek, LastMonth, LastYear) is now continuously pushed via SSE from a background server-side poller, eliminating HTTP fetch requests from the browser entirely.
- All ranges now use only native Technitium API range types instead of the Custom range type. This prevents the NRE scenario entirely as the only trigger path is now completely removed.

### Fixed

- Live feed no longer potentially shows duplicate (past) entries when returning from a backgrounded tab - entries are de-duplicated before entering the display queue and are kept in correct arrival order.

## [2.0.4] - 2026-06-12

### Changed

- Last Day chart and Top Stats data is now pushed from the server instead of being polled by the browser. This prevents the NRE crash more reliably - the fix no longer relies on a browser timer that can drift or be throttled when the tab is backgrounded.

## [2.0.3] - 2026-06-12

### Changed

- Minor UI tweaks to improve consistency (button hover states, font sizing in Top Stats card).

## [2.0.2] - 2026-06-11

### Fixed

- Fixed a crash in Technitium DNS Server that would permanently stop all statistics from being saved when using the "Last Day" time range in the Query Chart for an extended period. The crash occurred when tdns-stats happened to read hourly statistics at the exact same moment the Technitium server was writing them, resulting in a `NullReferenceException` that disabled stats tracking until the server was manually restarted.

## [2.0.1] - 2026-06-10

### Changed

- Updated Theme Selector to show current selected theme, and a dropdown to change theme (reducing space required)
- Update check icon enlarged to match Theme Selector icon size.
- Improved console logging to help with any update errors.

## [2.0.0] - 2026-06-10

### Changed

**IMPORTANT:** This major release contains a breaking change related to Docker deployments (see below).

- Docker deployments **must** be manually updated, you should first back up your `config.yml` file
  and then follow the updated instructions in the [README](https://github.com/Hemsby/tdns-stats/blob/master/README.md) under the
  [Running with Docker](https://github.com/Hemsby/tdns-stats#running-with-docker) section to redeploy. This is required to fix multiple issues regarding
  Docker Compose deployments and the built-in update functionality. **NOTE:** Deployments via systemd
  service are not affected by this issue, and users do not need to take any action.
- Hide update functionality in UI for plain Docker deployments (This functionality is only available when deployed
  via Docker Compose or as a systemd service).

### Removed

- Built-in update functionality for bare-metal/development/manual `git clone` local deployments has been removed
  (this functionality never fully worked for this type of deployment anyway).

## [1.8.1] - 2026-06-09

### Fixed

- Fixed an issue where Changelog pop-up modal could not properly load the CHANGELOG.md file for users running via Docker deployment.
- Preserve user changes to `docker-compose.yml` file such as (custom port mappings, environment variables and mount points) when updating through the dashboard when deployed via Docker.

## [1.8.0] - 2026-06-08

### Added

- Added Changelog pop-up modal that opens when the current version pill is clicked, showing release history.

## [1.7.8] - 2026-06-08

### Fixed

- Restored accidentally removed style class for live feed timestamps.

## [1.7.7] - 2026-06-08

### Fixed

- Corrected Stat Cards colours (They got overridden on a previous patch update).
- Refused queries now shown correctly in live feed. They were previously masked by Authoritative queries.
- Removed Dropped and No Error from live feed filters as they individually are not required.

## [1.7.6] - 2026-06-08

### Fixed

- All time ranges now properly include all data for the given range (fixed the issue where some ranges (LastDay, LastYear) were off-by-one or otherwise not correctly including all data).
- Ensure chart periodic labels accurately reflect the data displayed for the selected time range.

## [1.7.5] - 2026-06-07

### Added

- Added connected users as Viewers on Dashboard

### Fixed

- Small tidy of code and timers functions
- Slight size increase of Check for Updates button

## [1.7.4] - 2026-06-07

### Fixed

- Docker Updates should now complete correctly.

## [1.7.3] - 2026-06-07

### Changed

- Fetch Query Chart and Top Stats immediately on page load when any time range is selected, so data appears without waiting for the first polling interval.
- Refresh both Query Chart and Top Stats every 60s for the 'Last Day' (hourly data) time range.

### Fixed

- Prevent periodic top-stats polling data (always LastHour) from overwriting the Top Stats card when another time range is selected.

## [1.7.2] - 2026-06-06

### Fixed

- Docker failing to Update due to hardcoded bin/bash in updater.js

## [1.7.1] - 2026-06-06

### Fixed

- Removed the temporary console debug options left behind from Develop

## [1.7.0] - 2026-06-06

### Added

- **Cache & Block Test:** Added a new page tab for quickly checking cache and performing a block test on domain names.

## [1.6.2] - 2026-06-04

### Changed

- **Improved Jitter Accuracy:** Replaced the simplistic "statistical skew" method with a standard RFC 3550 EWMA algorithm. This provides a much more accurate and stable health metric for DNS upstream performance by measuring actual inter-arrival delay variation.

## [1.6.1] - 2026-06-03

### Fixed

- **SSE Stability Hardening:** Fixed rapid "connected/connecting" glitch loop by implementing a 2-second connection cooldown and explicit timer cleanup in the frontend.
- **Backend Robustness:** Added formal JSON `ping` events and explicit SSE `error` listeners to prevent the backend process from crashing on write errors (e.g., due to SSL issues or abrupt disconnects).
- **Auto-Reconnect Instruction:** Added `retry: 5000` header to inform browsers to wait longer between native reconnection attempts.

## [1.6.0] - 2026-06-03

### Changed

- Improved consistency of numerical output by hiding unnecessary decimal precision on whole numbers.
- Refined live feed to hide latency for instant query types like Cached or Blocked.

### Fixed

- Resolved UI glitching during reconnection by ensuring only one recovery path is active after a restart.

## [1.5.1] - 2026-06-02

### Fixed

- **NX Domain Visibility:** Fixed logic where resolution method (Recursive/Authoritative) was masking the NXDOMAIN error status in the live feed badges.
- **Filter Accuracy:** Updated live feed filters to correctly identify NXDOMAIN and Server Failure queries using RCODE data.
- **Visual Consistency:** Ensured orange and red markers appear for all error types, not just blocked queries.
- **Code Cleanup:** Removed temporary debug logs and test-specific diagnostics.

## [1.5.0] - 2026-06-02

### Added

- **Live Latency (ms):** Added a new column to the live feed showing round-trip time (RTT) for recursive queries.
- **Query Type:** Added query type (A, AAAA, TXT, etc.) to the live feed for better visibility.
- **Vibrant UI:** Completely overhauled the color palette for high-contrast Red and Orange distinctions.

### Changed

- **Color Synchronization:** Synchronized colors across graph legends, stats cards, and feed badges (Authoritative=Yellow, NXDOMAIN=Orange, Failure=Red).
- **Layout Optimization:** Tightened feed columns to give significantly more room for domain names.
- **Top Stats:** Renamed "TOP" card to "TOP STATS" and fixed alignment of hostnames in the Clients tab.
- **Streamlined Stats:** Removed redundant text-based "Block %" figures in favor of the visual bar for a cleaner look.

### Fixed

- Fixed hostname truncation and right-alignment issues in the Top Clients list.

## [1.4.1] - 2026-05-31

### Fixed

- Update process now waits for service to fully restart (detected via started_at timestamp) instead of guessing delays
- Browser cache cleared on successful update to ensure fresh JavaScript and CSS load

## [1.4.0] - 2026-05-31

### Added

- Live feed multi-select response type filters with per-server persistence
- All/None quick selection buttons for feed filters
- Cluster nodes table with last synced timestamp and node URL links
- Smart reconnection countdown timer instead of silent wait
- Extended statistics display (Recursive, Authoritative, Refused, Dropped queries)

## [1.3.0] - 2026-05-30

### Added

- Dynamic chart heading that updates based on selected time range (Queries per minute/hour/day)
- Recursive dataset added to Overview graph for better query type visibility

## [1.2.1] - 2026-05-30

### Fixed

- Fixed auto-update not executing due to missing shell context in git and systemctl commands
- Improved error logging in update process for better troubleshooting

## [1.2.0] - 2026-05-30

### Added

- Chart legend click interactions to hide/show individual datasets
- Persist hidden chart dataset preferences to localStorage so selections survive page reloads
- Independent hidden state tracking per chart view mode (Overview vs All datasets)

## [1.1.0] - 2026-05-29

### Added

- Auto-update feature with a check-for-updates button and one-click update trigger in the UI
- Version number displayed in the UI
- Auto-update support for git clone, Docker, and systemd deployments
- Automatic service recovery detection after an update
- Performance data caching so newly connected clients receive instant dashboard population
- Smart polling that pauses when no clients are connected and resumes on reconnect
- Auto-reconnect SSE when the connection silently stalls
- Feed stall detection with a warning banner when the live feed has been silent for more than 2 minutes
- Standalone badge on server cards for non-cluster nodes
- Case-insensitive matching for `queryLogsApp` name

### Fixed

- Corrected cache impact (RTT effect) calculation which was producing inflated values due to incorrect inputs; it now considers only recursive queries with a valid upstream RTT (#4 - thanks @sjclayton)
- Fixed RTT sample size being ignored because the Technitium DNS Logs API uses `entriesPerPage` not `limit`, causing results to silently fall back to the API default of 25 (#1 - thanks @sjclayton)
- Fixed `ignoreSsl: true` incorrectly creating an HTTPS agent for plain HTTP URLs, which caused the query log app to go undiscovered
- Fixed feed cursor sticking when the query log was reset or rotated
- Fixed concurrent feed polls producing duplicate entries
- Fixed stat value text overflowing in narrow grid cells

## [1.0.0] - 2026-05-26

### Added

- Initial release
