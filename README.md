# tdns-stats

[![License](https://img.shields.io/github/license/Hemsby/tdns-stats)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Hemsby/tdns-stats)](https://github.com/Hemsby/tdns-stats/releases/latest)

A self-hosted dashboard for [Technitium DNS Server](https://technitium.com/dns/) v15 and later, with a live map of your DNS traffic, a live query feed and statistics for one server or a whole cluster.

![Live Flow: every query travels from the client, through the DNS server, to the result](docs/live-flow.webp)

- **Live Flow:** watch each query travel from the client, through the DNS server, to the result.
- **Live feed:** every query as it arrives, with filters for domains, clients and results.
- **Statistics:** counters, charts, top domains and clients, response times and cache hit rate, from the last hour to the last year.
- **Highlights:** a plain sentence when something is unusual, such as a jump in blocked queries.
- **Client activity:** what a single device asks for, and how much of it is blocked.
- **Cache and block lists:** see which servers hold a domain, and which list blocks it.

Everything updates by itself, without reloading the page.

See the [CHANGELOG](CHANGELOG.md) for a full history of changes.

## Screenshots

### Dark mode

![Cluster overview (dark)](docs/dark-cluster.png)

![Top stats and live feed (dark)](docs/dark-feed.png)

![Live Flow (dark)](docs/dark-flow.png)

![Client activity (dark)](docs/dark-client.png)

### Light mode

![Cluster overview (light)](docs/light-cluster.png)

![Top stats and live feed (light)](docs/light-feed.png)

![Live Flow (light)](docs/light-flow.png)

![Client activity (light)](docs/light-client.png)

## Requirements

- Node.js 22 or later (the current LTS, Node.js 26, is recommended). On minimal Debian or Ubuntu systems the official Node.js 26 binaries also need the `libatomic1` package.
- Technitium DNS Server v15 or later
- A query log app installed on each DNS server (e.g. Query Logs SQLite, MySQL, PostgreSQL) if you want the live feed and RTT metrics

## Running locally

### 1. Clone the repository

```bash
git clone https://github.com/Hemsby/tdns-stats.git
cd tdns-stats
```

### 2. Install dependencies

```bash
npm install --omit=dev
```

### 3. Configure

```bash
cp config.example.yml config.yml
```

Edit `config.yml` and fill in your server details. At minimum you need the `name`, `url`, and `token` for each server. See `config.example.yml` for all available options with descriptions.

To get your API token: open the Technitium web UI, go to **Administration > Sessions**, and create a token with at least read access.

### 4. Run

```bash
node backend/src/server.js
```

Then open `http://your-host:3000` in a browser.

## Running with Docker

### 1. Clone the repository

```bash
git clone https://github.com/Hemsby/tdns-stats.git /opt/tdns-stats
cd /opt/tdns-stats
```

### 2. Configure

```bash
cp config.example.yml config.yml
# edit config.yml with your server details
```

Before building/starting, if you cloned to a different location than mentioned above, you **must** ensure you update the volume mounts in `docker-compose.yml` to point to the absolute path of the project directory on the host:

```yaml
services:
  tdns-stats:
    build: .
    container_name: tdns-stats
    ports:
      - "3000:3000"
    volumes:
      - <path-to-project>/config.yml:/etc/tdns-stats/config.yml:ro
      - /var/run/docker.sock:/var/run/docker.sock
      - <path-to-project>:/app/host-project
    restart: unless-stopped
```

Replace `<path-to-project>` with the path where you cloned the project to on the host. This mounts the full project directory into the container, which is required for the auto-update feature to rebuild the container using the host compose file.

### 3. Build and Start

```bash
docker compose up -d --build # must be run from inside the project directory
```

The `config.yml` is mounted read-only into the container at `/etc/tdns-stats/config.yml`. To apply config changes, edit the file and run `docker compose restart`.

To build and run without Compose:

```bash
docker build -t tdns-stats .
docker run -d \
  -p 3000:3000 \
  -v $(pwd)/config.yml:/etc/tdns-stats/config.yml:ro \
  --restart unless-stopped \
  tdns-stats
```

> **Note:** Running without Compose disables the auto-update feature, as it requires access to the Docker socket and the full project directory.

## Running as a systemd service

Follow the same instructions for cloning as described above in [Running with Docker](#running-with-docker)

Create `/etc/systemd/system/tdns-stats.service`:

```ini
[Unit]
Description=Technitium DNS Statistics Dashboard
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/tdns-stats
ExecStart=/usr/bin/node /opt/tdns-stats/backend/src/server.js
Restart=always
RestartSec=5
Environment="DEPLOYMENT_TYPE=systemd"
# Only needed if your DNS servers use certificates from a private CA, see below
# Environment="NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/my-root-ca.crt"

[Install]
WantedBy=multi-user.target
```

**Important:** Use `Restart=always` (not `on-failure`) to enable the auto-update feature. When updates are triggered, the service exits gracefully and systemd automatically restarts it with the latest code.

Ensure `config.example.yml` is copied to `/etc/tdns-stats/config.yml` (you **must** create this directory if it doesn't exist) and edited with your server details.

The dependencies are installed once, from the project root:

```bash
cd /opt/tdns-stats
npm install --omit=dev
```

Then enable and start the service:

```bash
systemctl daemon-reload
systemctl enable tdns-stats
systemctl start tdns-stats
```

## Servers with certificates from a private CA

If your Technitium servers use HTTPS certificates issued by your own certificate authority (for example a home lab or internal company CA), Node.js may refuse to connect to them, even when the CA is installed on the host. The log then shows errors such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE` or `SELF_SIGNED_CERT_IN_CHAIN`.

This happens because the official Node.js builds only trust their own bundled list of public CAs, not the operating system's certificate store. Some Linux distributions package Node.js so that it does use the system store, so a setup that worked before can break after switching to the official Node.js packages or upgrading Node.js.

The fix is to tell Node.js about your CA with the `NODE_EXTRA_CA_CERTS` environment variable, pointing at your root CA certificate in PEM format. This works on every supported Node.js version and is preferred over setting `ignoreSsl: true`, which turns off certificate checking completely.

**Systemd:** add this line to the `[Service]` section of the unit file, then run `systemctl daemon-reload` and `systemctl restart tdns-stats`:

```ini
Environment="NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/my-root-ca.crt"
```

On Node.js 26 you can instead use `Environment="NODE_USE_SYSTEM_CA=1"`, which makes Node.js trust every CA installed in the operating system's certificate store.

**Docker:** the container does not see the host's certificate store, so mount the CA file into it and set the variable in `docker-compose.yml`:

```yaml
services:
  tdns-stats:
    # ...
    environment:
      - NODE_EXTRA_CA_CERTS=/etc/tdns-stats/my-root-ca.crt
    volumes:
      - /usr/local/share/ca-certificates/my-root-ca.crt:/etc/tdns-stats/my-root-ca.crt:ro
      # ...existing volumes
```

Then run `docker compose up -d` to recreate the container.

## Auto-Update

The dashboard includes a built-in update checker that works with GitHub releases.

**In the UI:**

- Version number appears in the top-right corner
- Click **Check for updates** to fetch the latest release from GitHub
- If a newer version is available, click **Update** to trigger the update
- The service automatically detects when it comes back online and refreshes the page

**How it works by deployment method:**

| Method  | Mechanism                                                 |
| ------- | --------------------------------------------------------- |
| Docker  | `git fetch` + `git reset --hard origin/master`, then `docker compose up -d --build` |
| Systemd | `git pull origin master`, then `systemctl restart tdns-stats`; dependencies are updated on startup |

**Requirements by deployment method:**

- **Systemd:** `Restart=always` in the service file (see above)
- **Docker:** Requires two things in `docker-compose.yml`:
  - The Docker socket mounted: `/var/run/docker.sock:/var/run/docker.sock`
  - The full project directory mounted: `/your/path/tdns-stats:/app/host-project`

After an update, a systemd install checks on startup whether the dependencies in `package.json` changed or a new version was installed, and runs `npm update` itself if so, so no manual step is needed. This needs `npm` to be installed alongside Node.js and the service to be able to write to the project directory. If the installed Node.js is older than the version tdns-stats requires, the dependencies are left as they are and a warning is written to the log; upgrade Node.js and restart the service to complete the update.

## Configuration reference

All configuration lives in `config.yml` (see `config.example.yml` for a fully annotated example).

| Key                      | Default       | Description                                                  |
| ------------------------ | ------------- | ------------------------------------------------------------ |
| `port`                   | `3000`        | Port the web interface listens on                            |
| `debug`                  | `false`       | Enable verbose debug logging (see [Debug logging](#debug-logging)) |
| `servers[].name`         | required      | Display name for the server                                  |
| `servers[].url`          | required      | Technitium API base URL (e.g. `http://ns1.example.com:5380`) |
| `servers[].token`        | required      | API token                                                    |
| `servers[].ignoreSsl`    | `false`       | Skip TLS certificate verification                            |
| `servers[].queryLogsApp` | auto-detect   | Name of the query log app on this server                     |
| `servers[].color`        | auto-assigned | Colour for this server in the UI                             |
| `serverColors`           | see below     | Order in which colours are auto-assigned to servers          |
| `poll.statsInterval`     | `10`          | Seconds between stats refreshes                              |
| `poll.feedInterval`      | `3`           | Seconds between live feed polls                              |
| `poll.topInterval`       | `30`          | Seconds between top-list refreshes                           |
| `poll.perfInterval`      | `30`          | Seconds between RTT/cache samples                            |
| `feed.pageSize`          | `20`          | Log entries fetched per poll cycle                           |
| `feed.maxEntries`        | `200`         | Maximum entries kept in the browser feed                     |
| `top.limit`              | `20`          | Number of items in top domains/clients lists                 |

### Server colours

Available values for `servers[].color`: `blue`, `green`, `ora`, `teal`, `pur`, `yel`, `red`.

If `color` is omitted, servers are auto-assigned colours by their position in the list, in the order `blue`, `green`, `ora`, `pur`, `teal`, `yel`. Set `serverColors` to a list of colours to change that order.

The colour is used to identify each server in the live feed when **All Servers** is selected, where entries from multiple servers are shown together. Each server name in the feed is highlighted in its assigned colour so you can tell at a glance which server handled each query.

### HTTPS

To serve over HTTPS without a reverse proxy, add an `https` block to `config.yml`:

```yaml
https:
  cert: /etc/ssl/certs/tdns-stats.crt
  key: /etc/ssl/private/tdns-stats.key
```

Or using a single combined PEM file (certificate and private key in one file):

```yaml
https:
  pem: /etc/ssl/private/tdns-stats-combined.pem
```

### Cluster support

If your Technitium servers are configured as a cluster, the dashboard automatically detects this and adds a **Cluster** tab showing aggregate stats across all nodes alongside the per-node view.

### Debug logging

Verbose logging is off by default. Enable it with `debug: true` in `config.yml`:

```yaml
debug: true
```

Debug lines are categorised (`[discovery]`, `[feed]`, `[stream]`, `[update]`, ...) so you can filter them easily.

The browser console has its own toggle, independent of the backend setting. Run `Log.enable()` in the devtools console to turn on frontend debug output and `Log.disable()` to turn it off. The choice is stored in `localStorage` and survives reloads.

## Cache & Blocked

The **Cache & Blocked** page shows which servers have a domain in their DNS cache. Tick **Blocked check** to also ask the cluster whether the domain is blocked and by which list.

The check sends a real query to a DNS server (the primary when searching the whole cluster), so it appears in that server's query log and the live feed as a blocked query from `127.0.0.1`. When the first response does not already name a block list, it sends one TXT lookup. For built-in block lists Technitium must have **Allow TXT Blocking Report** enabled, otherwise a blocked name shows as not blocked, and the result says when the setting is off. A name on more than one built-in list shows every match, including a match on a parent name. The Advanced Blocking App reports only the first matching list, so overlap is complete for built-in lists only. Secrets in block list URLs (token, key, secret, and password values, and embedded credentials) are hidden.

**Count lists** on the same tab reads the last hour of the blocked query log once, for all servers/cluster or the individual server chosen in the Cache & Blocked server dropdown, and the pill beside the button shows which. Each server keeps its own last result until the page is reloaded. It does not run on a timer or when the dashboard opens. Queries from 127.0.0.1 and ::1 are ignored, so the dashboard does not count its own lookups. Those lookups still appear in the log. A name on two built-in lists is counted on both. The Advanced Blocking App names only the first list, so those totals credit a single list. It sends one TXT lookup per distinct blocked name it has not resolved in the last few minutes, so a click on a busy log can send a few hundred lookups. The count covers the last hour only, reads at most the newest 20,000 blocked queries per server, and looks up at most the 1,000 most blocked names per server. When either limit applies, a note under the results says so. It requires a query log app to function.

## Highlights

The line at the top of the dashboard says what is unusual right now, or that nothing is. It reports a server that does not answer or has gone silent, a jump in traffic, more blocked queries than usual, failing queries and slow recursive lookups. When one client is behind most of it, the line names it, and **Show client** opens its [activity](#client-activity). A jump means at least three times the usual level and enough queries to matter, so quiet networks do not raise alarms. Usual is the rest of the last hour for traffic and response times, and the last day for blocked queries.

## Client activity

Move the mouse over a client in **Top Stats** or the **Live Feed** and select the activity button to see how much it asks for, how much is blocked, and its busiest and blocked domains. Apart from the last hour count, the panel covers what the page has received in the last 10 minutes. On a touch screen the button is always visible in **Top Stats**. You can also open the panel with **Show client** on **Live Flow**, or by typing a client name in the [jump box](#jump-box).

The buttons at the bottom filter the live feed to that client, or follow it on **Live Flow**. Everything except the last hour count needs a query log app.

## Jump box

Press Ctrl+K (Cmd+K on a Mac), or the magnifier at the top, to jump to a page, server, client or domain. Choosing a client opens its activity, and choosing a domain filters the live feed. Type a full domain name to look it up in the cache.

## Trend lines

Each server card has a small line for the total (blue) and blocked (red) queries over the chosen time range.

## Live flow

The **Live Flow** page draws each query as it moves from the client, through the DNS server, to the result. The busiest clients are at the top, sorted again every 10 seconds. Select a client, a server or a result to follow only its queries, and press Esc to clear the selection. The server tabs limit the map to one server. The full screen button suits a wall display.

The map uses the entries the live feed already receives, so it adds no load on the DNS servers and needs a query log app. It runs a few seconds behind, and the counts cover the queries the page has received in the last 10 minutes. They are kept when you reload the page, but not when you close the browser tab. The eight busiest clients get their own row, with a name when Technitium has one in its top clients list. **Showing a sample** means queries arrive faster than the feed fetches them, see [Tuning the feed polling rate](#tuning-the-feed-polling-rate).

A server that cannot be reached is marked **Offline**. When none of them answer, or the connection to the dashboard is lost, a message above the map says so. The last counts stay until they are 10 minutes old, and the map continues by itself when the connection is back.

## Live feed

The live feed requires a query log app to be installed on each DNS server. Supported apps include:

- Query Logs (SQLite)
- Query Logs (MySQL)
- Query Logs (PostgreSQL)
- Query Logs (SQL Server)

If you have more than one query log app installed, specify which one to use with `servers[].queryLogsApp`. Otherwise the first one found is used automatically.

### Filtering the feed

Click a row in **Top Stats**, or a domain or client in the **Live Feed**, to filter the feed. Selections from different Top Stats tabs can be combined (e.g. a specific domain from a specific client). Ctrl/Cmd+click (long-press on mobile) toggles individual Top Stats rows and Shift+click selects a range; active filters appear as chips above the feed and can be removed individually or with **Clear All**.

The **Blocked** tab of **Top Stats** also has a shield button on each row. Select it to see which block list(s) matched that domain in a popover, without leaving the dashboard.

A domain / client value in the feed can be filtered even if it's not in Top Stats; the Top Stats selected count only includes filters which are present there.

Filters only apply to entries already in the live feed, not the entire count shown by the Top Stats window, so a selected domain can show "No feed entries match the selected filters" until a matching query arrives.

### Tuning the feed polling rate

By default the backend polls every 3 seconds and asks Technitium for the 20 newest query log entries each cycle. Technitium returns only the top-N entries per request, so any queries that land faster than `pageSize / feedInterval` (about 6.7 qps with the defaults) overflow the request and are skipped that cycle.

If your environment produces higher sustained rates or bursty peaks (e.g. an office first thing in the morning), increase `feed.pageSize` so the dashboard can keep up. There is no automatic tuning, so raise the value if you notice entries missing from the feed, or if you see frequent `feed cursor reset` lines in the tdns-stats logs (these only appear with `debug: true`). Each Technitium query log app has a per-request cap, so profile before setting it to the maximum.

## Installing as an app

Open the dashboard on a phone, tablet or computer and choose **Install app** or **Add to Home Screen** in the browser menu. Most browsers only offer this over HTTPS, see [HTTPS](#https). It opens in its own window, but it is still the same page from your tdns-stats server, so it does not work without a connection to it.

## Themes

The dashboard supports light, dark, and system themes. The preference is stored in the browser and applied on next load with no flash of unstyled content.

## Development

Install the dependencies including the lint and format tools, then run the checks from the project root:

```bash
npm install
npm test
npm run lint
```

The same checks run on GitHub for every push and pull request. See [backend/tests/README.md](backend/tests/README.md) for how the tests are organised and how to run the dashboard against a mock Technitium server.
