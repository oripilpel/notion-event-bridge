# Notion event bridge

A small long-running process that polls Notion, compares each page with a SQLite snapshot, and POSTs one webhook per matching rule. The rules engine and the delivery path do not know about Notion. A later source (GitHub, Gmail, anything else) is a new `SourceAdapter`.

The first successful poll of a database is a baseline: the snapshot is stored and no events are sent. Later polls emit only the rules that match the diff. The same inputs always produce the same event, including a sha256 id used as the webhook idempotency key.

## Requirements

- Node.js 22.5 or newer. The snapshot and outbox use the built-in `node:sqlite` module, which is not in Node 20. On Node 22 it is still marked experimental; the npm scripts disable that warning.
- A Notion internal integration that can read the databases in `rules.yaml`.
- An HTTPS endpoint that accepts the event JSON.

## Notion setup

1. Open [Notion integrations](https://www.notion.so/my-integrations) and create an internal integration.
2. Copy the internal integration secret into `NOTION_API_TOKEN`. The process never logs this value.
3. On each database (or its parent page), open the `...` menu, choose **Connections**, and add the integration. An integration cannot see a database that has not been shared with it.
4. The databases this rules file polls are:
   - Verified employer sources `42ede16f-b762-8141-9377-e51096f54228`
   - Job Leads `42ede16f-b762-811e-8a0a-fb0bf80690e1`
   - Job Bot Tasks `42ede16f-b762-81ab-9b0c-cc91afbc962d`
   - Staffstep Bot Handoffs `42dde16f-b762-81d5-8e63-e003a8391f79`

The Notion client sends `Notion-Version: 2022-06-28` and reads pages with `POST /v1/databases/{database_id}/query`, filtered by `last_edited_time` after the first poll. Requests are paced under Notion's average of about 3 per second. A `429` waits for `Retry-After` and tries again.

## Configure

```bash
cp .env.example .env
```

| Variable | Required | Purpose |
| --- | --- | --- |
| `NOTION_API_TOKEN` | for Notion sources | Internal integration secret |
| `WEBHOOK_URL` | for `start`, `once`, and `replay` | Where each event is POSTed |
| `WEBHOOK_SECRET` | same | Sent as `Authorization: Bearer <secret>` |
| `DELIVERY_MIN_INTERVAL_MS` | no | Minimum ms between successful webhook posts globally (default 20000). Overridden by config `deliveryMinIntervalMs`. |
| `STATE_DIR` | no | Overrides `stateDir`. Default `./state` |
| `CONFIG_PATH` | no | Overrides the rules file. Default `./rules.yaml` |

`rules.yaml` is the live routing. `rules.example.yaml` is the same routing, kept as the documented copy. A mock source for local dry-runs lives in `fixtures/dry-run.yaml`.

Each rule has `id`, `source`, `database`, a `kind`, and a `target`. The target is copied into the event as written, so the receiver can route on `target.kind` without guessing.

- `created` — the page was not in the snapshot.
- `changed` — the named property differs from the snapshot. This does not fire for a brand-new page.
- `transition` — the named property arrives at `to`. `from` is optional. A page that first shows up already at `to` matches, because the previous value is empty.
- `where` — extra checks on the new property values: `equals`, `in`, `isEmpty`, or `notEmpty`. `false` and `0` are not empty.

`stateDir` defaults to `./state` and cannot be `dist`, `build`, `out`, or `.cache`.

## Run

```bash
npm ci
npm run build
npm test
npm run dry-run -- --config fixtures/dry-run.yaml
npm start
```

Commands:

| Command | What it does |
| --- | --- |
| `start` | Poll forever. Interval is `pollIntervalSeconds` (default 60). `SIGINT` and `SIGTERM` finish the current cycle and exit 0. |
| `once` | One poll, then one delivery attempt for due outbox rows. |
| `dry-run` | Print the events that would fire. Nothing is delivered and the snapshot is not advanced. |
| `status` | Last successful poll per database, outbox counts, and dead letters. |
| `replay <eventId>` | Send that outbox row again. This is the only path that re-sends an id. |

`dry-run` writes a JSON array to stdout. Logs go to stderr. A first poll with an empty snapshot prints `[]` and reports a baseline.

The webhook body is the event. Headers are `Content-Type: application/json`, `Authorization: Bearer $WEBHOOK_SECRET`, and `Idempotency-Key: <event id>`. Redirects are not followed. `2xx` and `409` count as delivered. Other responses are retried with exponential backoff and up to 25% jitter. After `maxDeliveryAttempts` (default 8) the row is dead-lettered. A row that is already delivered is not sent again.

```json
{
  "id": "<sha256>",
  "ruleId": "job-tasks-ready-reviewers",
  "source": "notion",
  "database": "42ede16f-b762-81ab-9b0c-cc91afbc962d",
  "recordId": "<page id>",
  "recordUrl": "https://www.notion.so/...",
  "title": "Task title",
  "change": { "property": "Status", "from": "Claimed", "to": "Ready" },
  "record": { "Status": "Ready", "Owner": "Grok backend reviewer" },
  "target": { "kind": "bot", "name": "Grok Bot", "id": "a65551f8-71bb-4b6f-a215-917aac9dd86d" },
  "occurredAt": "2026-04-01T03:04:05.000Z"
}
```

`id` is the sha256 of the source, record id, rule id, the change, and `last_edited_time`. `occurredAt` is that same `last_edited_time`, not the poll clock.

## Run on a Linux box without systemd

The supervisor restarts the process when it crashes and appends to `state/bridge.log`. A clean shutdown (Ctrl-C, or `SIGTERM` to the supervisor) does not restart it.

```bash
npm ci
npm run build
cp .env.example .env
# edit .env — do not commit it

chmod +x scripts/run-forever.sh
mkdir -p state
nohup ./scripts/run-forever.sh >/dev/null 2>&1 &
echo $! > state/supervisor.pid
```

Watch it with `tail -f state/bridge.log` and `npm run status`. Stop it with `kill "$(cat state/supervisor.pid)"`. The script forwards `SIGTERM` to the Node process, which finishes the current poll and exits.

You can also leave `npm start` in `tmux` or `screen`. Nothing here depends on systemd, Docker, or a process manager.

The first poll of each database only fills `state/bridge.sqlite`. Check `npm run status`, change a row in Notion, and the next poll delivers the matching rules.

## Adding a source

Implement `SourceAdapter` (`id` plus `poll(resourceId, since)`) and register it in `src/sources/factory.ts`. `resourceId` is the database id for Notion. Return flat records. Do not import the rules engine or the webhook code from the adapter.

## Assumptions

- Polling sees the net change since the snapshot, not every intermediate edit between polls.
- Deleting a Notion page does not emit an event. The old snapshot row stays.
- Notion queries overlap the previous cursor by two minutes so a clock skew cannot skip an edit. The event id drops the duplicate.
- `changed` does not fire when a page is first seen. `transition` does, when the page already has the `to` value. That is why a new Job Bot Task created as Ready notifies the reviewer, and a new Staffstep handoff created as Proposed notifies the owner.
- The reviewer rule fires when Status becomes Ready and Owner is already one of the two Grok reviewer roles. Changing Owner later, while Status stays Ready, does not fire that rule. The reconciler rule is the Owner transition.
- Job Leads has Stage, Fit, and CV URL. It does not yet have a "Selected for CV" checkbox. That rule is armed for a checkbox of that name and does nothing until the column exists.
- Staffstep bot targets use the mission name as `target.name`. The ids are the ones in the routing request. Development and Orchestration are two Mission options, both routed to `{ "kind": "owner" }`.
- People and relation properties are sorted id lists. Select and status properties are the option name. A very large relation is limited to the ids Notion includes on the page object.
- Delivery is at-least-once if the process dies after the HTTP call and before the outbox commit. The idempotency key is the event id. The outbox will not enqueue or complete the same id twice. `replay` is the explicit exception.
- `node:sqlite` requires Node 22.5+. This project does not use `better-sqlite3`.

## Tests

```bash
npm test
```

Vitest covers rule matching, the baseline, deterministic ids, outbox retry and dead-letter, the Notion normalizer against mocked query responses, the shipped rules file, and `dry-run` against a mock adapter.

## Claude CV Tailor receiver

A Job Leads card moved to **CV preparation** fires `job-leads-stage-cv-preparation`, whose target is the bot `Claude CV Tailor`. `src/receiver/` is a small local server that turns that event into one headless Claude Code run (`claude -p`) per lead. The prompt is `prompts/cv-tailor.md`: write a one-page CV from the verified baseline, save `Ori Pilpel.pdf` under `Desktop\CV\<Company>\<date> <Job> [<id>]\`, set CV URL and move the card to **Tailor CV**. It never sends an application.

The stage names are CV preparation → Tailor CV → Sent. The old "Ready for CV preparation" rules and the "Selected for CV" checkbox rule were removed.

Setup:

1. Install the Claude Code CLI on the machine that runs the bridge, sign in, and make the Notion connector available to it.
2. Pick a secret of at least 16 characters and start the receiver (loopback only, default port 8787):

   ```bash
   RECEIVER_SECRET=... npm run receive
   ```

   Optional: `RECEIVER_PORT`, `CLAUDE_BIN`, `CLAUDE_EXTRA_ARGS` (extra CLI flags such as `--allowedTools ...` so the run is not blocked on permission prompts), `CLAUDE_TIMEOUT_MS`, `CV_PROMPT_PATH`, `STATE_DIR`.
3. Point the bridge at it with the same secret on stdin:

   ```bash
   echo "$RECEIVER_SECRET" | node --disable-warning=ExperimentalWarning dist/cli.js register-target --id aba6eb39-8449-4169-8f69-227471aa4a36 --name "Claude CV Tailor" --url http://127.0.0.1:8787/ --test
   ```

Behaviour: the bearer token is checked, an event id already seen gets `409`, any other rule is acknowledged with `200` and ignored, and runs go one at a time. Run output is appended to `state/claude-runs.log`.
