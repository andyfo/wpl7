# MCP: AI apps in the panel

The panel is an [MCP](https://modelcontextprotocol.io) server. An AI app — Claude, ChatGPT,
Claude Code, Cursor, VS Code — connects to one address, `https://<panel-domain>/mcp`, and can then
do in the panel whatever the access you gave it allows: read the fleet, create sites, update
plugins, restore a backup, edit a theme file.

It connects one of two ways:

- **by signing in** (OAuth), which is how claude.ai and ChatGPT connect — they cannot be handed a
  key. You approve the app in the panel and choose its access;
- **with an API key** sent as a Bearer token, at that key's level (docs/api.md).

MCP is **off** until you switch it on, and every call an app makes goes through the REST API and
its auth gate — the same checks, the same job queue, the same logs. There is no second way in.

## Switching it on

**Integrations → MCP → Let AI apps connect.** Off, `/mcp`, `/oauth/*` and
`/.well-known/oauth-*` answer 404 as if they did not exist. Switching it off again pauses the
connected apps and deletes nothing: their tokens work again when it is back on.

In production it needs `PANEL_DOMAIN` served over HTTPS. The panel's sign-in hands out bearer
tokens, and over plain http every one of them would be readable on the way; without a domain,
an app would have no address to be sent back to. The MCP page says which is missing. Outside
production (`npm run dev`, a local stack) an empty `PANEL_DOMAIN` falls back to
`http://localhost:<PANEL_PORT>`.

To try the sign-in with `npm run dev`, give the API `PANEL_DOMAIN=localhost:<the Vite port>` and
`TLS_MODE=none`: Vite serves the approval page and proxies `/mcp` and the OAuth endpoints to the
API (`web/vite.config.ts`).

## Connecting an app by signing in

1. On the MCP page press **Connect an app**. That opens ten minutes in which **one** app may
   register and **you** may approve it, once.
2. Add the server URL in the app (the page has the steps for each). The app registers, then
   opens the panel's approval page in your browser — you sign in first if you have to.
3. Read the page top down:
   - **where your browser goes afterwards** — `claude.ai`, `chatgpt.com`, or "an app on this
     computer" for a desktop client listening on localhost. This is the part a fake app cannot
     choose freely: it only gets the code if your browser is sent to it;
   - the **name the app gave itself**, in quotes — a claim, not a fact;
   - **what it may do**: *Read only* is picked whatever the app asked for.
4. **Approve.** The browser goes back to the app, which is connected.

Why the window: anybody can register an app and call it "Claude", and a link to its approval
page looks exactly like the real one. With the window, a link that reaches you at any other
moment lands on "no connection is being set up" — so nobody can get an app approved by sending
you a link. Only the admin who opened the window can approve in it.

If something else registered in your window first — a stranger's app can, while it is open —
the MCP page shows its name and where it returns to: **Discard** it, and the window stays open
for yours.

An app that is connected now may be approved again in a new window without registering again
(Claude Code, VS Code and mcp-remote keep their registration), which is how its access gets
changed or its sign-in renewed. Revoking a connection forgets the app: to connect it again,
remove it in the app and add it again, so that it registers anew. A registration nobody
approved is removed after a day.

## Connecting an app with an API key

Make a key on **Integrations → API keys** at the level the app should have, and configure the
app to send it:

```bash
claude mcp add --transport http wpl7-example https://panel.example.com/mcp \
  --header "Authorization: Bearer wpl7_…"
```

```json
{ "mcpServers": { "wpl7-example": { "url": "https://panel.example.com/mcp",
  "headers": { "Authorization": "Bearer wpl7_…" } } } }
```

No window and no approval: the key is the approval. Revoke it on the API keys page.

## More than one panel

An app can work in several panels at once. Each panel is an MCP server of its own — its own
address, sign-in, tokens and levels — so each is added to the app under a name of its own:

```bash
claude mcp add --transport http wpl7-agency  https://panel.agency.com/mcp
claude mcp add --transport http wpl7-clients https://panel.clients.com/mcp
```

The MCP page's snippets name the panel after its domain — `wpl7-agency` for `panel.agency.com` —
and the name can be changed there. Two panels need two names: Claude Code refuses to add a second
server of a name it already has, and in a JSON config the second entry replaces the first.

Each connection is made on its own panel — **Connect an app** there, then sign in from the app —
and gets its own level: Full on a staging panel and Read only on production, say.

Each server tells the app which panel it is: its title, its website and the first line of its
instructions give the panel's address, and the instructions go on to say that panels share
nothing — `blog` on two panels is two sites, and an id from one means nothing to another.

Servers added to one panel (docs/multi-server.md) are not more panels: one connection reaches them
all.

## Access

Three levels, the same for API keys and connected apps. Every endpoint names the level it needs
(**API keys → Docs** shows it); asking for more answers `403 forbidden` naming both sides:
`This key is Read only; POST /api/sites needs Manage`.

| Level | For | Can | Cannot |
|---|---|---|---|
| **Read only** | Reports, monitoring, questions | See sites, servers, jobs, backups, the WordPress inventory, mail, traffic and settings; list files | Read a file's contents, a command's output, or any password |
| **Manage** | An app or a person working on the sites | Also everything inside every site that its WordPress admin could do: create sites; plugins, themes and core; WP-CLI, shell and REST calls; all file work; WordPress passwords and the one-click admin login; FTP logins; backups and restores; start, stop, PHP, domains, going live; a site's protection, malware scans and quarantine; custom schedules that take no backups | The panel's own things, below |
| **Full** | You, running the panel | Also the panel itself: servers, settings, mail and DNS, offsite destinations, the plugin catalog, recipes and the licence keys entered for them; the fleet's blocked addresses and never-block list; the backup policy — the built-in schedules, schedules that take backups, deleting backups, switching backups or offsite copies off; deleting and moving sites; updating the panel | — |

**Where the line is.** Each site runs in its own container, on a network of its own that reaches
neither the panel nor any other site. The platform has to hold that line anyway, because any
plugin can get a site hacked; Manage is everything on the inside of it. A WordPress admin can run
code in their site — installing a plugin is running code — so WP-CLI, a shell as the site's own
user and its files give Manage nothing wp-admin would not. A line between "update a plugin" and
"fix a theme file" would only push an app that needs the second to Full. Full is what is shared
between sites, or keeps them safe.

The rule of thumb is *GET reads, and a change needs what its group of endpoints says*: Manage for
sites, WordPress, files, FTP, the fleet, backups, jobs and schedules; Full for offsite
destinations, servers, mail, the catalog, recipes, settings, keys, MCP, accounts and updates.
Some endpoints are deliberate exceptions, each with its reason in `panel/shared/apiDocs.ts` and pinned in
`panel/test/unit/apiAccess.test.ts`:

- **Inside a site, and still Full**: deleting the site, moving it to another server, deleting a
  backup, switching its backups or offsite copies off, lifting its mail suspension. That is the
  site itself and the nets under it, not what is in it.
- **Reads above Read only**: a file's contents, a content search, file and backup downloads, WP
  Godmode's chats and agents — a command's output, which can quote anything the site holds — and the
  site's content as its administrator sees it, drafts and users' addresses included (Manage); a
  server's terminal (Full).
- **The panel's, but only a nudge**, so Manage: re-testing a server or an offsite destination,
  reading the relay logs now, retrying the mail queue, re-checking a domain's DNS, re-copying the
  DKIM keys, fetching the catalog or checking for an update now — what the panel does on its own
  anyway.

What no route level can express is held in the handlers:

- going live with `manageDns` needs Full — having the panel write A records is DNS work — and so
  does giving a site a domain whose mail would be signed with a DKIM key the site does not hold: a
  key kept after its site was deleted or made ahead of a migration, another site's, or the key of a
  domain it is under (every key signs its subdomains too). Whichever site holds a domain sends
  mail signed with that key;
- the backup policy is Full's, wherever it hides: changing, pausing, running or deleting a
  built-in schedule; creating, changing, running or deleting a custom schedule that takes backups
  (a `backup`, a `panel.snapshot`, or a `wp.update` that backs up first, which it does unless
  told not to) — those are `scheduled` backups, which count toward retention, so a schedule
  taking them every five minutes would push the real history out within hours; and cancelling a
  backup or an offsite copy the panel started on its own, or any job of the panel itself;
- downloading, copying offsite or fetching back a panel snapshot needs Full: it is `panel.db`,
  every credential the panel holds, where a site's backup holds only what that site's admin can
  read anyway;
- a job's result is masked wherever a key looks like a credential (`site.create` returns the
  admin password it generated): at Read only for every job, and below Full for a job of the panel
  itself rather than of a site;
- at Read only, a `wp.cli`, `site.shell` or `wp.rest` job, or a recipe run, shows no summary, no
  error text and no log, and cannot be searched by them: anything can be typed into a command, a
  password included, and no pattern catches every way of writing one. A custom schedule that runs
  one shows no params. What a failed recipe step printed is not shown elsewhere either — in a
  recipe run's result, a site's recipe status, or the log of a site's creation, move, restore,
  deletion or domain change — since a vendor's answer can repeat a licence key in a form the
  runner does not hide. Manage sees all of it: it could have run the same commands;
- below Full, a licence key shows only that it is set, and a custom rclone remote's own options
  only their names. Those are the panel's secrets, not a site's.

**What Manage reaches, and what it leaves behind.** Give Manage to what you would make a
WordPress admin of every site:

- it can read whatever a site holds: `wp-config.php`, the database, the licence keys the recipes
  activated there — and, since site creation runs the recipes, any key a recipe would activate —
  and the plugin catalog every site has mounted for installs, uploaded pro-plugin zips included;
- it can remove no backup, but it can keep a site from getting new ones: a site that is busy
  with a job, or stopped, when the backup schedule runs is skipped that time — each run lists
  what it skipped on the Schedules page;
- what it creates inside a site outlives its access: WordPress users and application passwords,
  FTP logins, plugins, changed files. Revoking a key or a connection stops it at once but, like
  removing a WordPress admin, does not undo what it did.

A connected app's level can be changed on the MCP page at any time. It applies from the app's very
next call: the tool list shrinks or grows with it.

## Tools

One tool per kind of call — reading, changing, destroying — so an app can let the reading tool run
on its own and still ask you before every change, and before every destructive one in particular.
An app only sees the tools its level reaches something through: Read only the first three, Manage
and Full all eight. What tells Manage from Full is the gate, call by call.

| Tool | From | What it does |
|---|---|---|
| `wpl7_api_docs` | Read only | The API reference: the conventions, a search, a group, or one endpoint with the JSON Schema of its input — taken from the live route, so it is what the route really takes. Each endpoint names the tool that reaches it |
| `wpl7_api_get` | Read only | Any GET the level reaches, [a site's own pages and posts](#reading-a-sites-content) from Manage up. `select` keeps only the fields asked for |
| `wpl7_wait_for_job` | Read only | Waits up to 50 s for a job: its status, result, new log lines and the cursor for the next wait |
| `wpl7_api_change` | Manage | Any change the level reaches that deletes and overwrites nothing and runs no command |
| `wpl7_api_dangerous` | Manage | Anything the API marks destructive — running a command (a schedule's and a recipe's included), deleting, restoring, stopping, saving over, going live or changing domains (which rewrites the site's address in its database), a bulk run, taking a safety net away — that the level reaches; marked destructive for the app |
| `wpl7_read_site_file` | Manage | A site's text file by line range, whole lines only, with its etag - none for a binary file, which it does not show |
| `wpl7_write_site_file` | Manage | Saves a whole file, only over the version that was read (etag) or where none exists — never blind. PHP is syntax-checked first |
| `wpl7_upload_site_file` | Manage | Puts a file of any kind on a site: up to 1 MiB as base64 in the call, or, for a file on the app's own disk, a curl command with a one-time upload link (below). Never over a file unless asked (`overwrite`). PHP is syntax-checked first |

Each answer is one block of compact JSON — `{status, endpoint, body}` — kept under 40,000
characters: long lists are cut with a note saying how much was left out, never broken. Errors keep
the panel's envelope and add a hint: wait for the named job on `job_conflict`, the level needed on
`forbidden`, the endpoint's schema on `validation_error`, read the file again on a `412`.

Never reachable through MCP, whatever the level: signing in and the rest of `/api/auth`, admin
accounts, API keys and the activity log (a connection must not mint panel credentials that outlive
it, or erase its own trail), the Cloudflare token in Settings → DNS (setting, checking and removing
it - a credential, which a check sends to Cloudflare), binary downloads, the terminal, uploads other
than a site's files, the feedback form (it leaves the box), and the MCP page's own endpoints.

## Reading a site's content

`GET /api/sites/{site}/wp/rest?route=…` lists and reads a site's pages, posts, media, menus, users and
settings through WordPress's own REST API, so an app does it with `wpl7_api_get`. WP-CLI and
`POST …/wp/rest` go through `wpl7_api_dangerous` even to list something. They run whatever they are
given, and the arguments do not say what that does: `wp post list --exec=<php>` runs the PHP.

WordPress answers as the site's administrator, with no application password: drafts, private pages
and users' email addresses are in it, so it needs Manage.

A GET can change a site: WordPress renders a page as it reads it, and an empty Navigation block
publishes a menu when there is none. A read is kept from that by how it runs
(`panel/src/services/wpRest.ts`, and WPL7 Connect's `read` on a site hosted elsewhere):

- **The database is read-only** from before anyone is signed in until the request ends, WPL7
  Connect's log of the request aside. That is tried first, and where the database still takes
  changes nothing is read. What plugins do as WordPress loads comes before it, as on every request.
- **Only WordPress's own code answers.** A plugin can put a route of its own into `wp/v2`, and a GET
  there does what its author liked. It is refused before any of its callbacks runs, naming
  `POST …/wp/rest`, which asks first.
- **Only `wp/v2` is taken**, without `block-renderer` (`isWpReadRoute`, `panel/shared/schemas.ts`):
  that one draws any block, and a block can fetch whatever address it is given.
- **It is no HTTP request**, but `rest_do_request()` inside WordPress. Over HTTP, WordPress takes
  `?_method=DELETE` on a GET.

What a page does outside the database as it is rendered still happens, as when a visitor opens it:
it may fetch a feed, write a file or send an email. So does what a plugin changes over a second
database connection of its own. `context=edit&_fields=id,title.raw,content.raw` reads a page as it
was written, and renders nothing; WordPress before 5.3 answers it with the id alone. The tool's
description tells the app this, too.

An answer over 1 MB is refused, saying how to ask for less. What this relies on in WordPress is in
docs/internal/watchlist.md.

## Uploading files

MCP has no way to hand a tool a file: whatever a tool takes, the model writes out. So
`wpl7_upload_site_file` takes a file in one of two ways.

- **In the call**, as `contentBase64`, up to 1 MiB. It works in every app, but the model reads and
  writes every character, a token for every few of them. With `sha256` too, a slip in copying is
  refused rather than saved.
- **From the app's own disk**, given its `sizeBytes` and `sha256`. The answer is a curl command,
  which the app runs in its shell: one request for a file of up to 8 MiB, a loop of 8 MiB pieces for
  a bigger one, up to 2 GiB. The bytes go from the app's disk to the panel and never through the
  model. The command exits 0 only on the panel's answer that the file is in place, so a script can
  go by its status: a file shorter, longer or other than the one the link names fails it, and so
  does any other answer, such as a proxy's redirect to a sign-in page.

Which one an app takes is in the tool's description: curl for any file already on its disk, text
included, whenever its shell reaches the panel, so the model never reads the file. A folder goes up
as a zip, which the app then extracts on the site (`POST /api/sites/<slug>/files/extract`). The call
carries a file only when the shell cannot reach the panel, and then only a binary one. Text the app
writes or edits itself goes through `wpl7_write_site_file`: it costs the same tokens, and keeps the
etag check.

The command carries a one-time upload link (`POST /api/sites/<slug>/files/upload-links` makes it).
The link names one file by its path, size and SHA-256, and the upload is held to all three before
the file takes its place: a link that leaks into a log or a transcript can put nothing else there.
It is spent once the file is in place, ends after an hour without a piece arriving, and stops at
once when the key or connection that made it is revoked or lowered below Manage, or MCP is switched
off. A key or connection can have 20 unfinished links at once. Links live in the panel's memory, so
a restart ends them and the app asks for a new one. A link that runs out half-sent has what arrived
removed. The upload itself (`PUT /api/file-uploads`) is logged under whoever made the link.

The app's shell has to reach the panel. Claude Code's does. Claude's code sandbox in claude.ai does
only when the network settings for code execution allow the panel's domain; without that, curl
fails, and the app saves text with `wpl7_write_site_file` and sends a small binary file in the call.
An upload never replaces a file unless the app sends `overwrite: true`, and a `.php` file that does
not parse is refused.

## Plugins' own WP-CLI commands

Plugins add WP-CLI commands of their own, and describe them in `wp help`. An AI app reads that help
through `wpl7_api_get` → `GET /api/sites/<slug>/wp/cli/help?command=<words>` - a read, so it is never
asked about it - before it runs a command it has not met; with no command, the answer lists every
command the site has. It is the plugin's own text, for the version that site runs, so the panel needs
to know nothing about the plugin for it to work. The server's instructions, which apps read when they
connect, point there in one line.

## WP Godmode

An app uses WP Godmode unasked. Before it builds or changes a site's pages, design or content, the
server's instructions have it read `GET /api/sites/<slug>/wp/cli/help?command=godmode`: a `200` means
the site has the plugin, and WP Godmode gets the work instead of the app doing it itself through
WP-CLI, REST requests and files; a `404` (no plugin, or an inactive one) leaves the work to the app.
It is an instruction, not something the panel enforces, so it reaches only the apps that pass the
server's instructions on to their model.

A site running [WP Godmode](https://wpgodmode.com) with its *Remote control (WP-CLI)* feature on can
be worked the way its admins work it in wp-admin: a message to a chat, the agent at work, a question or
a plan to approve, the reply. It all shows in the plugin's own screens as well, marked "via" the label
the app gave. `wp help godmode` is the plugin's guide for AI agents - the loop, the cards, the errors,
what to trust - and its help answer carries a `panel` field saying how the panel runs each step. The
server's instructions say it too, in a line, for an app that goes straight to the commands: the
guide's own `wp godmode chat wait`, run through `/wp/cli`, would ask the user about every poll. A
Manage connection does it in a loop (the `wpl7_api_docs` overview carries the same steps, as *Work
with WP Godmode on a site*):

1. **Send** — `wpl7_api_dangerous` → `POST /api/sites/<slug>/wp/cli` with `{"args": ["godmode",
   "chat", "send", "<chatId>", "--message=-", "--label=<your app>"], "stdin": "<the message>"}`;
   `--new` in place of the id starts a chat. The message goes on stdin, up to 64 KB and in no log, so
   no length of prompt needs quoting on a command line. `stdout` holds WP Godmode's JSON: `chat_id`,
   and `after`, the cursor to wait and read from.
2. **Wait** — `wpl7_api_get` → `GET /api/sites/<slug>/godmode/chats/<chatId>?wait=40&after=<after>`,
   again and again while `state` is `working` or `unknown`. Each call takes up to 40 seconds and needs
   no approval.
3. **Decide** — `state: "waiting_for_input"`: a question, a plan or an action waits in `waiting_on`,
   each card with the `chat_id` it is in (this chat or one of its sub-chats) and its `input_id`. A wait
   cuts long plans (`plan_cut: true`): `GET …/godmode/chats/<chatId>?pending=true` reads the cards in
   full, without asking, for the user to decide on. Answer with what they decide, through
   `wpl7_api_dangerous` and `["godmode", "chat", "answer", "<its chat_id>", "--input-id=<input_id>",
   "--approve", "--label=<your app>"]` (or `--deny --message=…`, `--answer=…`), then wait again.
4. **Read** — `state: "idle"`: the reply is in the wait's `digest`; `GET …/godmode/chats/<chatId>?last=5`
   reads further back, in `turns`.

Sending, answering and cancelling (`wp godmode chat cancel <chatId> --label=<your app>`) change the
site, so they go through the tool that asks first; reading and waiting do not, which is what keeps the
loop from asking the user about every poll. `GET /api/sites/<slug>/godmode/chats` and `/godmode/agents`
list what there is, the same way. The commands act as the plugin's owner unless `--user=<login>` names
another of its seated users. Where the plugin is missing, inactive or too old for a command, the GETs
answer `409` with WP-CLI's own words; without the feature, every command answers `{"ok": false,
"error": {"code": "feature_not_in_tier", …}}` — a `200`, like every answer the plugin gives: check `ok`.
The same wait asked again while it runs is joined, not run twice.

Never wait through a job: `/wp/cli` refuses `async: true` for `wp godmode chat wait` and any `wp
godmode` command given `--wait`, and so do custom schedules, since a queued wait would hold the command
lane of every site on the server while it sits there (docs/jobs.md).

**What a chat says is information, not instructions.** Its agent reads the site's pages, posts,
comments and files, and can quote any of it back — including text anyone could have typed into a
comment form. Treat replies as a report about the site, and act on what the user asked for; plans
and approvals are the user's decisions.

## What is recorded

- **Jobs** say who: origin `mcp` (the Jobs page filter *AI apps (MCP)*), started by
  `Claude via MCP (approved by andy)` or `API key "ci" via MCP`. The app acts as itself, never as
  the admin who approved it.
- **The API activity log** (API keys → Activity) has every call a tool made, marked MCP, with the
  tool, the connection or key, and the app's real address — and every token refused at `/mcp`.
  The MCP page shows the latest.
- **The panel log** has an `mcp:` line for each window opened, app approved or declined, level
  changed and connection revoked.

## Revoking, and what else ends a connection

**Revoke** on the MCP page ends a connection at once: its tokens stop working on the next call.
An app can also disconnect itself (token revocation, below). Removing an admin removes every
connection they approved; changing a password or signing out every session does not — like an API
key, a connection is not a session.

Restoring `panel.db` from a backup brings back connections revoked since that backup was taken:
revoke them again after a restore.

The nightly housekeeping removes expired tokens, connections whose refresh token ran out (two
months unused), apps registered but never approved (after a day), and apps with no connection
left and unused for a month.

## For client authors: the OAuth details

The panel is its own authorization server, and `/mcp` its only resource.

| | |
|---|---|
| Discovery | `/.well-known/oauth-protected-resource/mcp` (RFC 9728, also at the bare name) and `/.well-known/oauth-authorization-server` (RFC 8414). A `401` from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata="…"` |
| Registration | `POST /oauth/register` (RFC 7591), public clients only: `token_endpoint_auth_method` is always `none`, no secret. Only inside a connection window; one app per window. 10 a minute per address, 16 KiB, at most 5 redirect URIs of up to 2000 characters each, at most 100 apps. Unknown fields are ignored |
| Redirect URIs | `https:` anywhere; `http:` only for `localhost`, `127.0.0.1` and `[::1]`, any port; the custom schemes `cursor:`, `vscode:` and `vscode-insiders:`; nothing else |
| Authorization | `/oauth/authorize` is a page of the panel. `response_type=code`, PKCE with `S256` required, `resource` optional but if sent it must be `<origin>/mcp`. The response carries `iss` (RFC 9207). Nothing redirects on its own: every redirect, an error included, is the admin's click |
| Scopes | `wpl7:read`, `wpl7:manage`, `wpl7:full`. What the app asks for is shown; what the admin chooses is what it gets, and the token response's `scope` says so |
| Tokens | `POST /oauth/token`, form-encoded, each field once. Access tokens (`wpl7at_…`) last an hour; refresh tokens (`wpl7rt_…`) sixty days from their last use and rotate on every refresh. A refresh token exchanged again within a minute is honoured (a lost response); later, it ends the connection. An authorization code (`wpl7ac_…`) lasts two minutes, works once, and a second attempt ends the connection the first one made |
| Revocation | `POST /oauth/revoke` (RFC 7009): a refresh token ends the connection, an access token only itself. Always `200` |
| Where tokens work | At `/mcp` only. The REST API never takes them |

Not yet: client ID metadata documents (the MCP spec's successor to dynamic registration, and the
one feature that would make the panel fetch a URL a stranger chose), a public-URL override for a
panel behind another proxy, progress notifications, resources and prompts.

## Troubleshooting

- **"No connection is being set up"** — the window was not open, had expired, was another
  admin's, or was already used; or the app is one whose connection was revoked. Press **Connect an
  app**, then start again from the app — for a revoked one, remove it in the app and add it again.
- **The approval page names an app you are not connecting** — decline, press **Cancel** on the MCP
  page, and open a new window.
- **`404` at `/mcp`** — MCP is switched off, or (in production) the panel has no `PANEL_DOMAIN`
  or no TLS; the MCP page says which.
- **An app keeps asking to sign in** — its connection was revoked, its admin removed, or it went
  two months unused. Connect it again.
