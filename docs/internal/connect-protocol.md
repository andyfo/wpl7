# Connect protocol, version 1

How the panel manages a WordPress site hosted elsewhere through the WPL7 Connect plugin. This
document is normative: the plugin (`panel/connect-plugin/wpl7-connect/`) implements it, and the
panel's client (`panel/src/services/connectClient.ts`) must follow it. Change them together, and
change this document in the same pull request.

It shares its shape with the import protocol (`docs/internal/import-protocol.md`). Where this
document says nothing, that one holds, with "the plugin" meaning WPL7 Connect and `wpl7-migrate`
read as `wpl7-connect`. The paging code (`snapshot`, `files`, `range`, `bundle`, `tables`, `sql`)
is a copy of WPL7 Migrate's, so the two plugins can be active on one site: a fix to one plugin's
paging code is made in the other's in the same change.

The shared test vectors are in `panel/test/fixtures/connectProtocol.json`. The plugin checks itself
against them, and against the SQL vectors of `panel/test/fixtures/migrateProtocol.json`, with
`php panel/connect-plugin/tests/run.php` (CI runs it on PHP 7.0 and 8.5). The panel's tests read the
same files. `panel/connect-plugin/tests/client.php` is a signed client for trying a real site by
hand.

The differences from the import protocol, in short:

- The plugin is permanent. It never deactivates itself.
- Requests are signed with Ed25519. The site keeps only the panel's public key, so a copy of its
  database or of a backup cannot be used to drive it.
- The canonical string carries the site's home, and a site whose address changed says so.
- There is no `maintenance` and no `finish`. There are actions for updates, rollback, plugin and
  theme changes, the REST API, registered commands, login links and disconnecting.
- From plugin version 1.1.0, actions for the site's files and its database: the panel's Files tab
  and database browser (section 6, Files and Database).
- From plugin version 1.2.0, an action that reads the site's content with its database read-only
  (section 6, read).
- A must-use loader lets the panel reach a site that a plugin or theme update broke.

## 1. The download

The plugin is installed from a zip the panel builds for one connection: the plugin's folder as the
panel ships it, with `connection.php` written into it:

```php
<?php
// WPL7 Connect: the panel this download came from. Read once at activation, then deleted.
defined('ABSPATH') || exit;
return array('panel' => 'https://panel.example.com', 'connection' => 7, 'token' => '<43 chars>', 'key' => '<43 chars>', 'issued' => 1759843200);
```

- `token`: the enrollment token, 32 random bytes in base64url without padding (43 characters of
  `[A-Za-z0-9_-]`). It authenticates the plugin's one call to the panel (section 4) and nothing
  else. The panel accepts it for 24 hours, and forgets it once the site is added.
- `key`: the panel's Ed25519 public key for this connection, 32 bytes in base64url without
  padding (43 characters).
- `connection`: the connection's id, a positive integer.

The plugin's admin page can take the same by hand: the panel's address, and a connection code
`<token>.<key>` (87 characters). A connection entered by hand gets its id from the panel's answer
to `enroll`.

The panel serves the plugin without `connection.php` too, for self-update (section 12).

## 2. Addresses and transports

The panel reaches the plugin at the report's `endpoint`, `rest_url('wpl7-connect/v1/')`, an
absolute URL on the same host as `home`. Two transports, both a POST with a JSON body, both
answering byte for byte the same:

- **REST**: `{endpoint}{action}`.
- **Query**: `{home}/?wpl7-connect={action}`, handled on WordPress's `init` at priority 0, before
  page caches, for hosts that block `/wp-json/`. Only a POST that carries the query variable is the
  plugin's; a GET with it is the site's ordinary page. It defines `DONOTCACHEPAGE`. `commands`,
  `help`, `run`, `rest` and `read` run other plugins' code, which may need what plugins set up on
  `init` (post types, and some of them their commands): those five are answered on `wp_loaded` at its
  earliest priority instead, as the REST transport answers after WordPress has loaded. What
  plugins print in between is buffered from `init` on and dropped with the answer (from plugin
  version 1.0.2).

Every response from the plugin, errors included, carries `X-WPL7-Connect: 1` and
`Cache-Control: no-store, no-transform`, with `X-Content-Type-Options: nosniff` and
`X-Robots-Tag: noindex, nofollow`, unless output was sent before the plugin answered. A response
without `X-WPL7-Connect` is not the plugin's: the panel reports that the site "answered with
something else" and names the fix (allow the panel's address, or skip `/wp-json/wpl7-connect/` and
`?wpl7-connect=` in the firewall). The rest is as the import protocol's section 1: content types,
`Content-Length`, the response ending before WordPress's shutdown hooks.

The panel's side of the connection is the import's: `https:` only unless the connection allows
plain HTTP, ports 80 and 443, no user info, public addresses only (a mixed answer fails closed),
the connection pinned to the vetted address, and any 3xx an error.

## 3. Signing (panel to plugin)

Every request from the panel is signed. Five values travel as headers:

```
X-WPL7-Site: <connection id>           decimal, no leading zero
X-WPL7-Home: <home as bound, percent-encoded>
X-WPL7-Timestamp: <unix seconds>       decimal, no leading zero
X-WPL7-Nonce: <32 lowercase hex>
X-WPL7-Signature: ed25519=<signature, 64 bytes in base64url without padding: 86 characters>
```

For hosts that strip custom headers, the same five may travel as query parameters `_site`,
`_home`, `_ts`, `_nonce` and `_sig`. Each value is taken from its header when that is present and
not empty, else from its query parameter.

`X-WPL7-Home` (and `_home`, as its value after the query string is decoded) is the home URL
percent-encoded as JavaScript's `encodeURIComponent` does it. The plugin decodes it with
`rawurldecode()`; any percent-encoding of the same text decodes to the same home. The vectors'
`homes` cases pin it.

```
canonical = "WPL7-CONNECT-V1\n" + connection_id + "\n" + home + "\n" + action + "\n" + timestamp + "\n" + nonce + "\n" + sha256_hex(body_bytes)
signature = Ed25519(private key of this connection, canonical as UTF-8 bytes)
```

`home` is the decoded value. `action` is the action's name as the URL gives it. The body hash
covers the exact bytes sent; an empty body hashes as the empty string.

The plugin answers only while it holds a public key and a connection id, and checks in this order:

1. The action is one it knows, else **404** `not_found` with `detail: "action"`. On the REST
   transport a method other than POST is **405** `method_not_allowed`, with `Allow: POST`. A body
   over 1 MiB is **413** `too_large` with `detail: "body"`.
2. A public key and a connection id are stored, the five values are well formed, and the
   connection id equals the stored one, else **401** `unauthorized`.
3. `sodium_crypto_sign_verify_detached(signature, canonical, public_key)`, with the canonical
   string built from the request's own home, else **401** `unauthorized`.
4. The request's home equals the site's home now, `untrailingslashit(home_url('', <scheme>))`
   with the scheme of the `home` option itself, else **409**
   `home_changed` with the home now: `{ "error": { "code": "home_changed", "home": "https://new.example" } }`.
   Only a request the panel signed gets this far, so only the panel learns the new address. The
   scheme is the option's own because plain `home_url()` follows the request's scheme when the
   option is http, and the same site would then answer `home_changed` depending on how it was
   reached. The report's `home` is made the same way.
5. `|now - timestamp| <= 300`, else **401** `stale` with the plugin's clock in `time`.
6. The plugin's tables exist, or are created again (section 11).
7. The nonce is new, else **401** `replay`. Nonces are kept in `{prefix}wpl7_connect_nonces` for
   600 seconds. Older rows are deleted on every signed request.

Steps 1 to 5 read options and write nothing. The first request that passes all seven moves the
plugin to `connected` and deletes the enrollment token (section 11).

`sodium_crypto_sign_verify_detached` is native from PHP 7.2; WordPress bundles `sodium_compat`
from 5.2, which is why the plugin needs WordPress 5.2. Where the function is still missing when the
plugin needs it, the plugin requires `wp-includes/sodium_compat/autoload.php` itself. The vectors'
`keyPair` and `signature` cases pin the canonical string and the signatures, `badAuth` the values
that are not well formed, and `timestamps` the edges of the window.

## 4. Plugin to panel

| Call | Request | Success | Failures |
|---|---|---|---|
| enroll | `POST {panel}/api/connect/enroll`, header `X-WPL7-Connect-Token: <token>`, body the report (section 5) | `200 { "ok": true, "connection": { "id": 7, "status": "enrolled" }, "panel_version": "0.4.0" }` | 401 `unauthorized` (an unknown or expired token), 409 `conflict` (bound to another home, or the site was added already), 410 `gone` (deleted in the panel), 422 `invalid_report`, 426 `protocol_unsupported { min, max }`, 503 (maintenance; retry) |

The transport rules are the import's (its section 3): `wp_remote_post` with `timeout` 15 seconds,
`sslverify` on, `redirection` 0, `User-Agent: WPL7-Connect/<version>`, and plain http only to an
address on this machine or a private network.

`enroll` is idempotent for the same `home` until the site is added. The panel binds the token to
the first `home` it sees and refuses another. The plugin calls it only from its admin page,
Settings > WPL7 Connect, which activation takes the administrator to (not from WP-CLI, not in a
bulk activation). The page enrolls on its own when the plugin has a code and is `bound`, at most
once a minute, and on **Connect** and **Check again** while it is `bound` or `enrolled`. A page
opened before the site was added, or disconnected, still has the button, and the token is gone by
then: the button then only shows the page again (from plugin version 1.0.3).

On 200 the plugin stores the connection id from the answer, which must be a JSON integer and
replaces the one `connection.php` gave, and moves to `enrolled`. A 410 moves it
to `disconnected` and forgets the token and the key. Any other failure leaves the state as it
was, with the reason on the page.

## 5. The report

The body of `enroll`, and the answer to `info`. It is the import report (import protocol section
4) **without** `constants`, `htaccess`, `user_ini` and `php_ini`, and **with**:

```json
{
  "admins": [{ "id": 1, "login": "admin", "name": "Admin" }],
  "fs_method": "direct",
  "file_mods": true,
  "loader": true,
  "commands": ["godmode"]
}
```

- `admins`: the users with the `administrator` role, by id, at most 50.
- `fs_method`: `get_filesystem_method()`: `direct`, `ssh2`, `ftpext` or `ftpsockets`.
- `file_mods`: false when `DISALLOW_FILE_MODS` is true. The site then takes no updates.
- `loader`: the must-use loader (section 10) is in place and is this version's.
- `commands`: the names of the registered commands (section 8).
- `plugin` is WPL7 Connect's version; `protocol` is 1.
- `endpoint` is `rest_url('wpl7-connect/v1/')`.

The panel refuses to add a site whose report says `multisite` or `windows`. It warns, without
refusing, when `fs_method` is not `direct`, when `file_mods` is false, when `loader` is false, and
when `home` is not https.

## 6. Actions

All POST with a JSON object as the body. Parameters of the wrong type or out of range are **422**
`unsupported` with `detail` naming the parameter.

**From the import protocol, unchanged:** `ping`, `info`, `snapshot`, `files`, `range`, `bundle`,
`tables` and `sql`, except that:

- `files`, `bundle` and `sql` take `budget_ms` as `snapshot` does: a positive integer that
  shortens the request's time (section 9), else **422** with `detail: "budget_ms"`;
- the excludes are Connect's (section 7);
- `sql` and `tables` leave out the plugin's own three tables, and `sql` keeps every row of
  `{prefix}options`, the plugin's own options included (section 7).

There is no `maintenance` and no `finish`.

### ping

As the import's, plus:

```json
{
  "home": "https://example.com",
  "wp": "7.1.2",
  "php": "8.3.35",
  "commands": ["godmode"],
  "loader": true,
  "fs_method": "direct",
  "file_mods": true,
  "blog_public": 1,
  "offer_seen": "1.2.4"
}
```

`actions` lists every action of this section. `blog_public` is the report's, from plugin version
1.2.1: 1 while WordPress lets search engines in, else 0. `offer_seen` is the version of the update
offer the plugin holds (section 12), or null.

The body may be `{}` or `{ "offer": { "version": "1.2.4", "package": "<url>", "expires": 1759850400 } }`
(section 12).

### inventory

`{ "check": true }`. With `check` true (the default), the plugin asks for fresh update data first,
as WP-CLI's `plugin list`, `theme list` and `core check-update --force-check` do: it deletes the
`update_plugins` and `update_themes` site transients and calls `wp_update_plugins()`,
`wp_update_themes()` and `wp_version_check(array(), true)`. A premium plugin's updater that hooks
WordPress's update check reports through that. With `check` false it reads what is cached.

```json
{
  "core": { "version": "7.1.2", "update": { "version": "7.1.3", "type": "minor" } },
  "plugins": [
    { "name": "akismet", "title": "Akismet Anti-spam", "status": "active", "version": "5.7.2", "update": "available",
      "update_version": "5.8", "auto_update": "off", "file": "akismet/akismet.php" }
  ],
  "themes": [
    { "name": "twentytwentyfive", "title": "Twenty Twenty-Five", "status": "active", "version": "1.5", "update": "none",
      "update_version": "", "auto_update": "off" }
  ],
  "partial": false
}
```

The rows are what `wp plugin list --format=json --fields=name,title,status,version,update,update_version,auto_update,file`
and `wp theme list --format=json --fields=name,title,status,version,update,update_version,auto_update`
print on the same site, and are made the same way:

- **Plugins:** every plugin `get_plugins()` lists, then the must-use plugins (`status`
  `must-use`, `file` the file name), then the drop-ins (`status` `dropin`, `name` the file name).
  - `name` is the plugin's folder, or the file name without `.php` for a plugin of one file. When
    two plugins would get the same name, each takes its file path without the extension.
  - `status` is `active-network`, `active` or `inactive`.
  - `update` is `available` when `update_plugins` has a response for the file, and
    `unavailable` when that update needs a newer PHP (`requires_php`) or WordPress (`requires`)
    than the site runs; `version higher than expected` when the installed version is above the
    `no_update` entry's `new_version`; otherwise `none`.
  - `update_version` is the response's `new_version`, or `""`.
  - `auto_update` is `on` when the file is in the `auto_update_plugins` site option, else `off`.
- **Themes:** every theme `wp_get_themes()` lists, `name` its directory. `status` is `active` for
  the active stylesheet, `parent` for the active theme's parent, else `inactive`. `update`,
  `update_version` and `auto_update` (the `auto_update_themes` site option) as for plugins, from
  `update_themes`.
- **Core:** `version` is `$wp_version`. `update` is the newest offer in `update_core` above the
  installed version, or null. `type` is WP-CLI's word: `minor` for a new release of the installed
  branch (7.1.2 to 7.1.3), `major` for anything newer.
- `version` and `update_version` are `""` when empty. Text is valid UTF-8 (the import's section 7).
- Must-use plugins and drop-ins have `update` `none`, where WP-CLI prints false.
- `partial` is true when WordPress holds no update data for plugins, themes or core: a check that
  failed, or checks turned off.
- Over the rescue path (section 10), a skipped plugin shows as `inactive`: the loader leaves it
  out of `active_plugins` for the whole request.

The vectors' `inventory` cases give rows for fixed inputs.

### update, op, rollback, cleanup

`update`: `{ "op": "<id>", "kind": "plugin" | "theme" | "core" | "db", "slug"?: "<name>", "version"?: "<version>", "user"?: "<login, email or id>" }`.
`op` is the panel's id for this one change, `^[a-z0-9]{16,64}$`. One item per call.

`user`, here and in `component`, is the administrator the change runs as. The plugin signs it in
for the rest of the request (`wp_set_current_user`), as WP-CLI's `--user` does, so what the change
runs - an update's hooks, an activation or uninstall routine - sees who made it. It must be able
to `manage_options`, else **422** `unsupported` with `detail: "user"`. Without it no one is signed
in. The panel sends the administrator the site acts as.

```json
{ "op": "4f1c0e9a7b2d6e8f", "state": "done", "result": { "ok": true, "from": "5.7.2", "to": "5.8", "rollback": true } }
```

`state` is `running` or `done`; `result` comes with `done`: `ok`, `from` and `to` (the version
before and after, null when unknown), `error` when not `ok`, and `rollback`, whether a copy to roll
back to was made.

An `update` with an op id that exists runs again; it is not taken for a repeat. The copies an
update keeps are recorded in its op, and merged when several updates share one op, so one op per
item and one op per run both work. The checks come in this order: the parameters, `user` among
them (**422**), the component (**404**), `DISALLOW_FILE_MODS` (**422** `file_mods`), then the filesystem (**422**
`filesystem`).

- **plugin** (`slug` is the inventory's `name`): the plugin is found by its folder, or by its file
  for a plugin of one file, else **404** `not_found` with `detail: "plugin"`.
  1. `wp_update_plugins()`. No update on offer: `ok` false, `error` "No update is available."
  2. The plugin's folder (or file) is copied to `wp-content/wpl7-rollback/<op>/plugins/<name>`
     through `WP_Filesystem` (`copy_dir`). A copy that fails is not an error: `rollback` is
     false.
  3. `Plugin_Upgrader` with a quiet skin (`WP_Ajax_Upgrader_Skin`) runs `bulk_upgrade(array($file))`,
     as WP-CLI's `plugin update` does: WordPress's maintenance mode covers it, and an active plugin
     stays active.
  4. `from` and `to` are the plugin's `Version` header before and after. The upgrader's
     `WP_Error`, a false result, or errors collected by the skin give `ok` false with WordPress's
     message.
- **theme** (`slug` the stylesheet): the same with `Theme_Upgrader`, copied to
  `wp-content/wpl7-rollback/<op>/themes/<name>`. Not found: **404** `detail: "theme"`.
- **core** (`version` the offer to install): `find_core_update($version, get_locale())`, then the
  `en_US` offer when the site's locale has none for that version, else
  `ok` false with "WordPress <version> is not on offer." `Core_Upgrader::upgrade()` replaces the
  files. No rollback copy is made. The database upgrade is not run in this request: the old code
  is still loaded in it.
- **db**: brings the database up to the WordPress files, as `wp core update-db` does: when the
  `db_version` option is below the files' `$wp_db_version`, `wp_upgrade()`. `from` and `to` are
  the two numbers, as strings. The panel sends it after every core update, in a request of its own.

Every `update` runs with `ignore_user_abort(true)` and, where the host allows it,
`set_time_limit(0)`. A plugin, theme or db update answers `done` in the same request. A core update
answers `running` at once and goes on after the answer has gone, where PHP-FPM's
`fastcgi_finish_request()` exists; elsewhere it runs within the request and answers `done`. Either
way the state is kept in the option `wpl7_connect_op_<op>`, and a panel that lost the answer asks
`op`. A core update that never finishes (the host killed it) stays `running`; the panel gives up
after 15 minutes. WordPress ignores its own `.maintenance` file after 10 minutes.

Before it starts, `update` deletes rollback copies and op records older than 7 days.

The filesystem: a method other than `direct` without the FTP or SSH details in `wp-config.php`
(`request_filesystem_credentials()` cannot be answered in a request) is **422** `unsupported` with
`detail: "filesystem"`. `DISALLOW_FILE_MODS` is **422** `unsupported` with `detail: "file_mods"`.

`op`: `{ "op": "<id>" }` answers as `update` did, or **404** `not_found` with `detail: "op"`.

`rollback`: `{ "op": "<id>", "items": [{ "kind": "plugin" | "theme", "slug": "<name>" }] }` puts
each copy back: the current folder (or file) is deleted and the copy moved, or copied, in its place.

```json
{ "items": [{ "kind": "plugin", "slug": "akismet", "ok": true }, { "kind": "theme", "slug": "x", "ok": false, "error": "No copy to roll back to." }] }
```

After a plugin or theme update, and after a rollback, the plugin tells PHP's opcode cache that
the files changed (`opcache_invalidate`), as WordPress does on updates from 5.5 on. Without it an
older WordPress can go on running the replaced code for a moment, and a broken update answers the
panel's check as if it were fine.

`cleanup`: `{ "op": "<id>" }` deletes `wp-content/wpl7-rollback/<op>/` and the op's record:
`{ "ok": true }`, or `{ "ok": false, "error": "<why>" }` when the folder could not be removed.

### component

`{ "kind": "plugin" | "theme", "slug": "<name>", "action": "activate" | "deactivate" | "delete" | "install", "source"?: ..., "activate"?: false, "user"?: "<login, email or id>" }`

| kind, action | Does |
|---|---|
| plugin activate | `activate_plugin()` |
| plugin deactivate | `deactivate_plugins()` |
| plugin delete | deactivates it when active, then `delete_plugins()` |
| plugin install | `source` `{ "wporg": "<slug>" }`: the download link from `plugins_api('plugin_information')`; or `{ "url": "<url>" }`; then `Plugin_Upgrader::install()`, and `activate_plugin()` unless `activate` is false |
| theme activate | `switch_theme()` |
| theme delete | `delete_theme()`; refused for the active theme and its parent |
| theme install | `{ "wporg": "<slug>" }` through `themes_api()` and `Theme_Upgrader::install()`; `switch_theme()` only with `activate` true |
| theme deactivate | **422** `unsupported` with `detail: "action"`: another theme is activated instead |

Answer: `{ "ok": true, "status": "active" | "inactive" | "deleted" }`, or `{ "ok": false, "error": "<why>" }`
when WordPress refused. A component that is not installed is **404** `not_found` with `detail`
`plugin` or `theme`.

- A plugin activation (`activate`, or `install` with activation) answers by whether WordPress
  has the plugin active afterwards. Active: `ok` true, with `"warning": "<what went wrong>"` when
  something did - WordPress's error for a plugin that printed while it was activated, which it
  saves as active all the same, or a fatal error after the save. Not active: `ok` false,
  `"status": "inactive"` and the `error`; after an `install`, the plugin is installed.
- A plugin can end PHP while it is being activated, after WordPress saved it as active:
  Breakdance's first activation redirects to its onboarding and exits. The answer then comes
  from WordPress's `shutdown` action, ahead of the output it flushes. A fatal error is
  `PHP stopped: <its first line>`. Before 1.0.1 the panel got the redirect instead of an
  answer, and asked again the other way in.

- A `url` source must start with `<panel address>/api/connect/catalog/`, the panel this plugin
  enrolled with, else **422** with `detail: "source"`. The plugin downloads nothing else from a
  URL the panel names.
- The plugin refuses to deactivate or delete itself: `ok` false, "WPL7 Connect connects this site
  to the panel."
- The filesystem and `DISALLOW_FILE_MODS` rules of `update` apply to install and delete.

### rest

`{ "method": "GET" | "POST" | "PUT" | "PATCH" | "DELETE", "route": "/wp/v2/posts", "query"?: "per_page=5", "body"?: <JSON>, "user"?: "<login, email or id>" }`

Runs the request in-process through `rest_do_request()`, as `user` when given (`wp_set_current_user`)
and as no one otherwise. `route` starts with `/`, at most 2000 bytes; `query` is a query string,
parsed with `wp_parse_str()`; `body` is sent as JSON (`Content-Type: application/json`). An unknown
user is **422** with `detail: "user"`.

```json
{ "status": 200, "headers": { "content-type": "application/json; charset=UTF-8", "x-wp-total": "12", "x-wp-totalpages": "3" }, "body": "[...]", "truncated": false }
```

`body` is the response's data as WordPress's REST server would print it (`response_to_data()`,
with `_embed` when the query asks for it), JSON-encoded, cut at 1 MiB (`truncated` true).
`headers` holds `content-type`, `x-wp-total`, `x-wp-totalpages`, `link` and `allow` when the
response has them.

### read

From plugin version 1.2.0. A GET for the panel's read tool, which an AI app may use without asking:

`{ "route": "/wp/v2/pages", "query"?: "status=any&per_page=100", "user": "<login, email or id>" }`

It runs and answers as `rest` does, with three differences:

- **The database takes no changes.** Before the user is signed in, the session is made read-only
  (`SET SESSION TRANSACTION READ ONLY`) and a change that would do nothing is tried: unless it is
  refused, the answer is **422** with `detail: "database"`. WordPress renders a page as it reads it,
  and that may write: an empty Navigation block publishes a menu. The session takes changes again for
  the request's log row only, and is read-only from the start of WordPress's `shutdown` action on, to
  which code may have put a change off. A lost connection is not opened again. WordPress's cron is
  left to another request, as it could not take its lock.
- **Only WordPress's own controllers answer**: a method of a class in `wp-includes/rest-api/`. A post
  type can bring its plugin's controller into `wp/v2`. For the route itself, that is **422** with
  `detail: "plugin_route"`; for what `_embed` adds, an error in its place. None of the refused
  route's callbacks runs: its handler is swapped in the `rest_endpoints` filter, before WordPress
  checks what was asked. What a page asks the REST API for as it is rendered is part of the page,
  and runs.
- **`user` is required**, and must be able to `manage_options`, as with `login`: else **422** with
  `detail: "user"`. `rest` takes any user.

WordPress notes an option it deletes as gone in its object cache, also where the database kept it.
After a read in which one was deleted, the cached `alloptions` and `notoptions` are dropped, or a site
with a cache that lasts would go without the option.

The panel reads the sites it hosts the same way, through WP-CLI (`panel/src/services/wpRest.ts`): a
fix to one is made in the other in the same change.

### commands, help, run

The registered commands (section 8).

- `commands`: `{}` answers `{ "commands": [{ "name": "godmode", "summary": "..." }] }`, by name.
- `help`: `{ "words": ["godmode", "chat"] }` answers `{ "text": "..." }`: what the command's `help`
  returns for those words. `words` empty lists the commands. A command nobody registered, or a
  `help` that returns null, is **404** `not_found` with `detail: "command"`.
- `run`: `{ "args": ["godmode", "chat", "list"], "stdin"?: "<text>" }` answers
  `{ "stdout": "...", "stderr": "...", "exit_code": 0 }`. `args[0]` not registered is **404**
  `not_found` with `detail: "command"`. At most 200 args of at most 64 KiB each, and `stdin` at
  most 512 KiB, else **413**.

`run` treats WP-CLI's global flags, anywhere in `args`, as WP-CLI would before the command sees
them:

- `--user=<login, email or id>` sets the current user and is removed. An unknown user is
  `exit_code` 1 with `Error: Invalid user ID, email or login: '<value>'` on stderr.
- `--quiet`, `--debug`, `--debug=<group>`, `--color`, `--no-color` are removed.
- `--path`, `--url`, `--ssh`, `--http`, `--skip-plugins`, `--skip-themes`, `--skip-packages`,
  `--require`, `--exec`, `--context` and `--prompt`, with or without a value, give `exit_code` 1
  and `Error: <flag> is not available through WPL7 Connect.` on stderr. The command is not run.
- Anything else, `--` and `-` included, is the command's own and reaches it as typed.

The global flags are dealt with first. So `--path` on a command nobody registered is `exit_code` 1,
not a 404, and `args` with nothing left after the flags is **404** `not_found` with
`detail: "command"`.

With no `--user`, no user is set, as under WP-CLI. The command's handler gets the rest, `args[0]`
included, and a context `{ "deadline": <unix time, float>, "stdin": <string or null> }`. The
deadline is the request's start plus 50 seconds, or less when `max_execution_time` is lower and
cannot be raised (it is raised to 60 where the host allows). `stdout` and `stderr` are cut at
1 MiB each. An exception in the handler is `exit_code` 1 with `Error: <message>` on stderr. The
vectors' `globalFlags` cases pin the rules.

### login

`{ "user"?: "<login, email or id>" }` answers `{ "url": "<site_url('/')>?wpl7-connect-login=<selector>.<verifier>", "user": "<login>", "expires_in": 120 }`.

The link is on the address WordPress serves wp-admin from (`site_url()`), not `home`: the login
cookie is set for the host the link is opened on, and wp-admin must see it there.

The user must be able to `manage_options`, else **422** with `detail: "user"`; without `user` it
is the first administrator by id. `selector` is 24 lowercase hex, `verifier` 32 random bytes in
base64url (43 characters). The plugin keeps `{"u": <user id>, "h": "<sha256 hex of the verifier>"}`
in the transient `wpl7_connect_login_<selector>` for 120 seconds.

A GET carrying `wpl7-connect-login` that matches `^([0-9a-f]{24})\.([A-Za-z0-9_-]{43})$` is
handled on `init` at priority 1: the transient is deleted on sight, the verifier's hash compared
with `hash_equals`, the user checked to still be able to `manage_options`, and then the user is
signed in (`wp_set_auth_cookie`, `wp_login`) and sent to
`admin_url()`, with no-cache headers. Anything else is the site's ordinary page.

### disconnect

`{}` answers `{ "ok": true }`. The plugin then forgets the public key, the connection id and any
token, and moves to `disconnected`. From then on every request is **401** `unauthorized`.

### Changes and their ops

The panel's client sends a request again when it heard no answer, and by then a change may have
been made. So every action below that changes something - `fs_mkdir`, `fs_move`, `fs_copy`,
`fs_delete`, `fs_chmod`, `fs_extract`, `fs_compress`, and `db_query` when it may change the
database - carries `op`, the panel's id for that one change, `^[a-z0-9]{16,64}$`. The plugin keeps
the answer to an op for 600 seconds after the change ends (the transient
`wpl7_connect_did_<op>`), and the same op again gets the same answer, with `X-WPL7-Replayed: 1`,
without running anything, and writes no second log row. An answer over 256 KiB is not kept whole:
the op again is **409** `op_done`. An error is not kept: it changed nothing.

The op is marked started before it runs, and the mark is kept for an hour: longer than any change
runs (a statement's 15 minutes) and the panel's retries after it. A request that PHP stopped
before it answered (its time or memory limit, a server going down) leaves the mark, and the same op
again is **409** `op_unknown`: what it did is not known, and running it again could do it twice.
The panel says so, and runs nothing.

A change still running holds a named lock (MySQL's `GET_LOCK`, on WordPress's own connection, so
it is let go when the request ends however it ends), and the request that repeats it waits for the
lock, then finds its answer. Changes to files share one lock per site (per database, table prefix
and ABSPATH), so the plugin makes one change to the site's files at a time; a database change
locks only its own op. A lock not had before the request's time is up is **409** `busy`, which the
panel waits out and asks again. A server that cannot lock leaves the change unlocked.

### Files

From plugin version 1.1.0. The site's files below ABSPATH, as the site's PHP user may reach them.

Paths are relative to ABSPATH, `/`-separated, `''` for ABSPATH itself: no empty, `.` or `..` part,
no NUL, at most 4096 bytes, and 255 a name. A path is resolved before it is used, and a link on it
is followed only where it leads inside ABSPATH; one that leads elsewhere is **409** `file` with
`reason: "outside"`. A link at the end of a path is described, deleted or renamed as itself, and
read or written through only to a target inside ABSPATH. Names starting with `.wpl7-` are the
panel's temporary files: nothing makes one through these actions, and walks and searches leave
them out.

An entry, as `fs_list`, `fs_stat` and the changes answer it:

```json
{ "name": "wp-config.php", "t": "f", "s": 3482, "m": 1759843200, "md": "640", "u": 1001, "g": 1001, "r": true, "w": true }
```

`t` is `f` (file), `d` (folder), `l` (link) or `o` (anything else); `s` the size (a link's own);
`m` the mtime; `md` the permission bits in octal (three digits, four with a special bit); `u` and
`g` the owner's ids; `r` and `w` whether the site's PHP may read and write it, `w` (and `fs_list`'s
`writable`) false for everything where WordPress forbids file changes, with `file_mods: false` in
the listing. A name that is not
UTF-8 is sent as displayable text with its bytes in base64 beside it (`nb`). A link has `l`, its
target as `readlink()` gives it, and `lt`, the target's `t`, or null when there is none.

| Action | Params | Answer |
|---|---|---|
| `fs_list` | `path`, `limit` (1 to 10000) | `{ path, writable, entries, truncated, file_mods? }`: a folder's entries, names in byte order |
| `fs_stat` | `path` | `{ entry }` |
| `fs_read` | `path`, `offset`, `length`, `encoding` | part of a file, as `range` answers (import protocol section 5) |
| `fs_bundle` | `paths` (1 to 500), `max_bytes`, `encoding` | small files whole, as `bundle` answers; each with `path` and `mode` |
| `fs_walk` | `path`, `cursor`, `limit` (1 to 5000) | `{ entries, next }`: everything below a folder, depth first, `p` the path below it (`pb` its bytes when not UTF-8) |
| `fs_search` | `path`, `q`, `mode`, `case`, `regex`, `include`, `cursor`, `max` | `{ matches, truncated, next }` |
| `fs_upload` | see below | `{ received, written }` |
| `fs_abort` | `id`, `path` | `{ ok: true }`: what arrived of an upload, taken away |
| `fs_mkdir` | `op`, `path` | `{ entry }` |
| `fs_move` | `op`, `from`, `to`, `overwrite` | `{ entry }` |
| `fs_copy` | `op`, `from`, `to`, `min_free` | `{ entry }` |
| `fs_delete` | `op`, `paths` (1 to 200), `first` | `{ done, deleted }` |
| `fs_chmod` | `op`, `path`, `mode` | `{ entry }` |
| `fs_extract` | `op`, `path`, `to`, `overwrite`, `min_free`, `next`, `archive` | `{ next, entries, files, folders, bytes, skipped, archive }` |
| `fs_compress` | `op`, `paths`, `to`, `overwrite`, `min_free` | `{ files, folders, bytes, skipped, entry }` |

- `fs_read` checks the file as `range` does: the file the path leads to, opened, must be the one
  the check found, and unchanged while it is read; otherwise **409** `file` with `reason:
  "changed"`, and the panel reads it again. Its answer also says which file it read: `X-WPL7-Ino`
  (and `ino` in JSON). Ranges of one download must share size, mtime and inode: a file replaced by
  one of the same size is another file, and the panel breaks the download off.
- `fs_walk` and `fs_search` work until the request's time is up and answer `next`, an opaque
  cursor to send back, or null when they are done. A search whose time ran out inside a file goes
  on in that file, from the line it reached, in the next request. A folder found in one request and walked in a
  later one must still be at its own real path: one swapped for a link is not walked. Links below
  the folder are listed, never followed. At most 48 levels. The folder itself must be one PHP can
  list, else the first request is **409** `file` `denied`: walked as an empty folder, it would make
  an empty download or search that looks complete. A folder below it that cannot be read is left
  out, as `tar --ignore-failed-read` leaves it.
- `fs_search`: `mode` `name` matches entries whose name holds `q`; `content` matches lines of
  regular files that hold `q`, or that the PCRE `q` matches when `regex`, at most 20 a file, on
  bytes, ASCII case ignored unless `case`. A file with a NUL in its first 8 KiB, or over 32 MiB, is
  left out, and `include` (at most 20 globs) picks files by name, as grep's `--include` does. A
  match is `{ p, t }` or `{ p, n, x }`: the path, and the type or the line number and the line (at
  most 1000 bytes around the match). A pattern that does not compile is **409** `file` with `reason:
  "bad_pattern"` and the compiler's `message`. `truncated`: more than `max` (at most 1000) matched.
- `fs_delete`: the first request (`first`, the default) checks every path before anything goes, so
  a batch with one bad path deletes nothing; it then deletes until its time is up, and answers
  `done: false` when there is more. The panel asks again with `first: false`, which skips what is
  gone. Deleting needs the folder an entry is in writable; a link is removed as itself.
- `fs_copy`: a file or a folder, never over an existing entry, links copied as links. A file or a
  folder is copied under a temporary name beside `to` (`.wpl7-copy.<hex>`, which walks skip), and
  takes `to` only once whole, as a new file takes a name (below); a folder claims it with `mkdir`
  and is renamed over that empty claim. The copy's folders stay 0700 until then and get their own
  permissions and times last, so a read-only folder of the source stops neither the copy nor its
  clean-up. Files are copied a megabyte at a time, the time checked before each. A copy that fails
  takes away what it made, and only that; what does not fit in the time the request has (up to 25
  seconds where the host lets PHP run that long) is refused: **409** `file` with `reason:
  "too_large"`. A folder inside it that cannot be read fails the copy (`denied`): an empty folder
  is no copy. The panel's own temporary entries (`.wpl7-` names) are not copied. A copied file is
  its owner's alone while it is written, and gets its original's permissions once whole. Where
  `chmod` is disabled, a file whose copy would come out more open than it is (a 0600 file) fails
  the copy with `mode` before anything is written, and a folder is made with its original's
  permissions and its owner's own. A request
  the host stops outright leaves its temporary entry, which the next copy into that folder takes
  away before it measures the free space: at any age while it holds the files lock (no change of
  the panel's can be writing one then), else once it is a day old. Compress sweeps its own the
  same way. A sweep takes only names exactly as the plugin makes them - `.wpl7-copy.` and 12 hex
  digits, `.wpl7-zip.` and 12 hex digits and `.part`, `.wpl7-upload-<id>.part` - never another
  name that starts the same.
- `fs_move`: a folder is never replaced, and never moved into itself. Without an entry at `to` to
  replace (`overwrite`), the move takes the name as a new file does (below), a folder by claiming
  it with `mkdir`, so an entry that appears there meanwhile is never replaced.
- `fs_chmod`: `mode` is `^[0-7]{3,4}$`; a link is refused (`wrong_type`): chmod would change its
  target.
- `fs_extract`, with PHP's zip extension: the rules of the panel's own extraction (Files tab,
  panel/src/services/siteFilesZip.ts). Every entry is checked before anything is written: one that
  would land outside `to` refuses the archive (`unsafe_archive`), so do names that cannot all be
  extracted - a file that another entry needs as its folder, a file named twice (`bad_archive`) -,
  symlink entries and entries with a `.wpl7-` name in any folder of their path are skipped, nothing
  existing is replaced without `overwrite`
  (`exists`, with `conflicts`, at most 50, and `count`), and the declared sizes must fit in the
  free space. Then it extracts in archive
  order until its time is up, each file written beside its place and renamed into it, and answers
  `next`, the entry to go on from, with the archive's `size` and `mtime` in `archive`; the panel
  sends both back, and a changed archive is **409** `changed`. An entry that inflates past its
  declared size, or whose folder became a link meanwhile, stops it. `entries` is how many there are.
  A file replaced keeps its permissions; a new one gets 0644. Each file is its owner's alone while
  it is written; where `chmod` is disabled and PHP made it more open than it is to be, nothing is
  written (`mode`).
  Without `overwrite`, a file takes its name as a new file does (below), so one that appeared since
  the first request is never replaced (`exists`); the same file already there, from an extraction
  whose request died, counts as done.
  A folder entry only makes sure its folder is there; WPL7 Connect's own files are checked by the
  file entries that would land in them.
- `fs_compress`, with PHP's zip extension: entries of one folder into a .zip in that folder, under
  their own names, in one request that runs as long as the host lets PHP run. Links and `.wpl7-`
  names are left out. Written to a temporary name and renamed into place; without `overwrite` it
  takes its name as a new file does (below), so a file that appeared meanwhile is not replaced, and
  an archive it replaces keeps its permissions. It holds at most 100,000 entries, folders counted,
  as an extraction counts them (`too_large`). A refusal before the archive is written (too little
  free space) writes nothing: the entries added are dropped.
- `min_free`: bytes a change must leave free on the disk, where PHP may ask (`disk_free_space`).

A new file - `create` below, extraction and compress without `overwrite`, a copy, a move - takes its
name by a hard link to its finished temporary file (or to the file moved), which fails rather than
replace what appeared, and the old name then goes. For a link, and where there is no hard link (a
file system without them, or `link` in `disable_functions`), it takes the name by creating an empty
file there exclusively (`fopen` with `x`), which the rename then replaces.

PHP 8 cannot call a function the host disabled at all: it is an error, whatever `@` says. So the
Files actions call `link`, `symlink`, `readlink`, `chmod`, `touch`, `disk_free_space`,
`set_time_limit` and `ignore_user_abort` only where they exist. Without `readlink` a link is listed
without its target, and cannot be copied. Without `chmod`, `fs_chmod` is `denied`, and a file put
in place keeps the permissions PHP gives it - unless it replaces a regular file those would make
more open (a 0600 file readable by all): that is **409** `file` with `reason: "mode"`, and nothing
is replaced. An extraction checks that for every file it would replace before it writes anything
(`mode`, with `conflicts` and `count`).

`fs_upload` writes a file, whole or in pieces: `{ id, path, offset, size, data, mode, if_sha256?,
sha256?, lint?, min_free? }`. `id` is the panel's for one file, `^[A-Za-z0-9_-]{16,64}$`; `data` this
piece's bytes in base64; `size` the whole file's (at most 2 GiB). Pieces are appended, in order, to
`.wpl7-upload-<id>.part` beside the target (in the folder a link at the path leads to). Offset 0
checks the target, sweeps away parts a day old and this upload's own from an earlier start, checks
the free space, and starts the part afresh. The part is 0600 while it arrives; where `chmod` is
disabled and PHP made it more open than the file it becomes, nothing is written (`mode`). Any
other offset must be what the part holds, else **409** `file` with `reason: "offset"` and
`received`, to go on from. The piece that makes it `size` bytes checks it - `sha256` of the whole
when given (`digest`), and PHP's own parser (`token_get_all` with `TOKEN_PARSE`) on a `.php` file
with `lint: "php"`, up to 2 MiB (`syntax`, with `message` and `line`) - and renames it into place, as
`mode` allows: `create` (nothing there; the name is taken as a new file's is, and whatever took it
since the check is `exists`, never replaced), `replace` (a regular file there,
the one `if_sha256` hashes to when given; otherwise `changed`, with `missing: true` when there is
none) or `any`. The new file takes the replaced one's permissions, 0644 for a new one. It answers
`{ received, written: { entry, sha256 } }`, `written` null before then. The answer to the last piece
is kept for 600 seconds (`wpl7_connect_up_<id>`): the same piece again gets it again. Pieces are not
ops: their offsets make them safe to send again.

Every change is refused where WordPress may not change files (`DISALLOW_FILE_MODS`, or the
`file_mod_allowed` filter for the context `wpl7_connect`): **409** `file` with `reason:
"file_mods"`. Reading stays. Nothing changes WPL7 Connect's own folder or the must-use loader: a
change at either, inside the folder, or - for a delete, a move, or what replaces an entry - at a
folder they are in, is **409** `file` with `reason: "protected"`. After any change, PHP's opcode
cache is told about the PHP files changed or gone (`opcache_invalidate`).

A refusal is **409** `{ "error": { "code": "file", "reason": "<reason>", "path": "<the path it is
about>", ... } }`. Reasons: `not_found`, `wrong_type`, `denied`, `exists`, `changed`, `too_large`,
`short` (the bytes did not land; nothing changed), `offset`, `no_space`, `into_itself`,
`bad_pattern`, `syntax`, `bad_archive`, `unsafe_archive`, `digest`, `outside`, `protected`,
`file_mods`, `upload_gone` (the part of an upload is gone), `no_zip` (PHP has no zip extension).

### Database

From plugin version 1.1.0. The database WordPress uses (`DB_NAME`), on a connection of its own:
opened as `wpdb::db_connect()` opens WordPress's (`DB_HOST`, `DB_USER`, `DB_PASSWORD`,
`MYSQL_CLIENT_FLAGS`), with `CLIENT_FOUND_ROWS` (a statement counts the rows it found, not the ones
it changed), utf8mb4, LOAD DATA LOCAL off, and `NO_BACKSLASH_ESCAPES` taken out of its `sql_mode`.
WordPress's own connection is never used: a statement's `USE` or `SET` must not follow WordPress
through the rest of the request. Where `$wpdb` is not mysqli (a database drop-in), there is no
database here.

`db_info`: `{}` answers `{ "name": "wp", "server": "MariaDB 10.6.20", "prefix": "wp_", "charset":
"utf8mb4", "collation": "utf8mb4_unicode_520_ci", "problem": null }`; `problem` says why the
database cannot be reached, and `server` is then null.

`db_query`: `{ database, statements, op?, max_rows?, max_bytes?, max_cell?, time_s?, lock_wait_s?,
transaction? }`. `database` is the one the panel means, as `db_info` named it: when the connection
is on another one (`wp-config.php` changed since), nothing runs, and it is **409** `database`. The
statements (1 to 1000) run in order on one connection, and the batch stops at the first that fails.
The panel writes them with their values in, escaped as `mysqli_real_escape_string` escapes them on
such a connection; that is why the connection has no `NO_BACKSLASH_ESCAPES`. With `transaction`,
they run in one, rolled back when one fails; where the ROLLBACK could not undo everything (warning
1196: a table without transactions, such as MyISAM, keeps what the statements before did), the
answer says `"rolled_back": false`. That is the server's word for the whole transaction, a
table a trigger changed included: the panel judges a delete of several rows by the engine of its
own table (`information_schema.TABLES.ENGINE`), and by the warning only where it could not read
that. `time_s` (1 to 900, default 30) limits each statement:
MariaDB's `max_statement_time`, MySQL's `max_execution_time` (which bounds SELECT only), set once,
before the batch, so each statement sees what the one before left (`ROW_COUNT()`, `SHOW
WARNINGS`), and again after a statement that names either; past the request's own time where the
host lets PHP run that long, else cut to it. `lock_wait_s` sets `lock_wait_timeout` and
`innodb_lock_wait_timeout`. A batch that may change something carries `op`; the batch notes the
thread of its connection with the op's mark, for `db_kill`.

```json
{ "results": [
    { "kind": "rows", "columns": [{ "name": "ID", "type": 8, "charset": 63, "flags": 49699, "length": 20 }], "rows": [["1"]], "truncated": false, "ms": 2 },
    { "kind": "ok", "affected": 1, "insert_id": "0", "info": "", "warnings": 0, "ms": 3 },
    { "kind": "error", "errno": 1146, "sqlstate": "42S02", "message": "Table 'wp.x' doesn't exist" }
  ], "ms": 9 }
```

A statement may give several results (a CALL). One that fails while its rows are read (stopped, or
past its time: MariaDB sends a SELECT's columns before it runs) has the `error` as its result, not
the rows read so far. `columns` carry mysqli's field type, character set
number and flags. Values are text, null, or `{ "x": "<base64>" }` for bytes: a binary column's (a
string or blob type with character set 63, BIT, GEOMETRY), and text that is not UTF-8. Rows are read
one at a time and cut at `max_rows` (1 to 5000, default 1000), and where the answer would pass
`max_bytes` (default `limits.max_bytes`, shared by the batch's results), checked before a row is
added, by the row's JSON: the result is `truncated`, the rest is stopped on the server (`KILL
QUERY`, from a second connection), and the batch ends there. A value longer than `max_cell` bytes
(0, the default: none) comes cut, with its whole length: `{ "c": "<text>", "n": <bytes> }`, or
`{ "x": "<base64>", "n": <bytes> }`. A result's first row that alone would pass `max_bytes` has its
values cut until it fits; when nothing of it can, the result has no rows and is `truncated`. A
connection that cannot be made is **409** `database` with `message`.

`db_kill`: `{ op }` stops the statement the batch of that op runs now (`KILL QUERY` on the thread
the batch noted, from a connection of its own). `{ "killed": true }` only when the server took the
`KILL` for a connection that ran a statement (`information_schema.PROCESSLIST`, where a user sees
its own threads); false when nothing of that op runs (no thread noted yet, the connection idle or
gone) or the server refused. The panel sends it when a job is canceled, and when the SQL editor's
run or a structure change passes the panel's own limit, which MySQL's `max_execution_time` does not
enforce on anything but SELECT; it asks again each second, at most 30 times, until the batch
answers.

Where the user holds the FILE privilege (as `information_schema.USER_PRIVILEGES` shows it, or when
that cannot be read), a statement could read and write the database server's own files, past the
folder the Files actions keep to and past `DISALLOW_FILE_MODS`. There, a statement holding a comment
the server runs as code (`/*!`, MariaDB's `/*M!`), or `OUTFILE`, `DUMPFILE`, `LOAD_FILE`, `PREPARE`
or `EXECUTE` anywhere (inside another word too: the version number such a comment starts with
leaves no word boundary), or starting with `LOAD`, is not run: it is an `error` result with errno 0,
and the batch ends. The text is read as it is, comments and strings included.

### Errors

As the import protocol's, plus:

| Status | Code | When |
|---|---|---|
| 404 | `not_found` | `update`: `detail` `plugin` or `theme`; `op`: `detail: "op"`; `component`: `detail` `plugin` or `theme`; `help`, `run`: `detail: "command"` |
| 409 | `home_changed` (+ `home`) | section 3, step 4 |
| 409 | `busy` | a change's lock not had in time (Changes and their ops) |
| 409 | `op_done` | an op whose answer was too large to keep |
| 409 | `op_unknown` | an op that started and never answered (Changes and their ops) |
| 409 | `file` (+ `reason`, `path`) | Files |
| 409 | `database` (+ `message`) | Database |
| 413 | `too_large` | `run`'s args or stdin; `fs_read`'s `length` (+ `max_bytes`) |
| 422 | `unsupported` | `detail`: `filesystem`, `file_mods`, `source`, `user`, `database` and `plugin_route` (`read`), or the parameter |

## 7. Paths and excludes

The import's defaults (its section 7), **without** `wp-config.php` and
`wp-content/plugins/wpl7-migrate/**`, which a backup keeps, and **with**
`wp-content/wpl7-rollback/**` and `wp-content/upgrade-temp-backup/**`. WPL7 Connect's own folder
is not left out either: a backup restored by hand brings it back. The vectors' `excludes` cases
pin the list.

`tables` and `sql` leave out `{prefix}wpl7_connect_files`, `{prefix}wpl7_connect_nonces` and
`{prefix}wpl7_connect_log`. Rows of `{prefix}options` are all copied, the plugin's own
`wpl7_connect_*` options included: they hold the panel's public key and settings, nothing secret
once the site is connected, and a database restored by hand then keeps the connection.

## 8. Registered commands

Plugins add commands to the connector through a filter:

```php
add_filter('wpl7_connect_commands', function (array $commands) {
    $commands['hello'] = array(
        'summary' => 'Says hello',                               // one line, for the list
        'help'    => function (array $words) {                   // what `wp help <words>` would print, or null
            return "NAME\n\n  wp hello\n";
        },
        'run'     => function (array $args, array $context) {    // $args[0] === 'hello', global flags removed
            return array('stdout' => "Hello\n", 'stderr' => '', 'exit_code' => 0);
        },
    );
    return $commands;
});
```

- A name matches `^[a-z][a-z0-9-]{0,39}$`; other entries, and entries without a callable `run`,
  are ignored. `summary` is cut at 200 characters, and `help` may be left out.
- The filter runs when an action needs the list: in the REST callback, or on `wp_loaded` for the
  query transport (section 2). `ping` and the report list the names too, and through the query
  transport they do it on `init` at priority 0, so a filter added on `init` is missing there.
- `run` returns an array with `stdout`, `stderr` (strings) and `exit_code` (an integer). Anything
  else is `exit_code` 1 with `Error: The command returned no result.` on stderr. Output it prints
  is caught and added to `stdout`.
- The connector runs only what is registered: nothing falls back to WP-CLI, a shell or PHP.
- The panel answers `wp help …` that comes to it as a command (the console, a schedule, the API)
  with `help`, after the global flags as `run` deals with them (`connectGlobalFlags()`, held to
  the same vectors), and once, within the caller's time. A command registered as `help` is listed
  but never run.

The vectors' `commandNames` cases pin the names.

Plugin authors read this section's public version, docs/site's `integrations/connect-commands`
page (wpl7.com/docs/integrations/connect-commands/). A change here changes that page too.

## 9. Limits

As the import protocol's section 11. `budget_ms` on `snapshot`, `files`, `bundle` and `sql` asks
for less time than `max_ms`. The panel halves it after two gateway timeouts in a row (a 502 or 504
without the protocol header), down to 2000, and keeps it with the connection.

## 10. The must-use loader

`wp-content/mu-plugins/wpl7-connect-loader.php` is written at activation where that folder is
writable (created when missing), and removed at deactivation and by `uninstall.php`. It carries
the plugin's version in a comment. The plugin compares the whole file with its own copy at
activation and on every `ping` and `info`, and writes it again when it differs: a self-update
reaches the loader without an administrator's visit. It is self-contained: it loads nothing of
the plugin, so a broken copy of the plugin cannot break it.

On a POST carrying `wpl7-connect=<action>` in the query string (the query transport), and only
there, it checks the request at must-use time, as section 3 does: steps 1 to 7, the nonce
recorded then. WordPress has loaded its options and `sodium_compat` by then. A request that fails
any step is left alone, and the plugin answers it as usual.

A request that passes may carry, in its JSON body:

- `"skip_plugins": ["<plugin file>", ...]`: the loader filters `option_active_plugins` (and
  `site_option_active_sitewide_plugins`) to leave those out of this one request;
- `"skip_theme": true`: the loader filters the `template` and `stylesheet` options to a theme that
  does not exist for this one request, so no theme's `functions.php` loads.

It then records the verified nonce for the request, and the plugin, reaching the same request on
`init`, takes it as checked rather than as a replay. WPL7 Connect itself is never skipped. While
plugins are skipped, a save of `active_plugins` in that request keeps them in it: a skip never
becomes a deactivation.

The panel uses it when a site answers 500 after an update: `rollback`, `inventory` and `login`
then go over the query transport with the updated plugins (or the theme) skipped. REST requests
never take this path. Without the loader those requests fail as the site does, and the panel
says: "The site fails before WPL7 Connect loads. Restore the plugin's folder from the last
backup."

## 11. Tables, options and states

Tables, created at activation and again by a signed request that finds one missing (as the
import's section 6):

- `{prefix}wpl7_connect_files`: as `{prefix}wpl7_migrate_files`.
- `{prefix}wpl7_connect_nonces`: as `{prefix}wpl7_migrate_nonces`.
- `{prefix}wpl7_connect_log`: `id` bigint unsigned auto-increment primary key, `at` int unsigned,
  `action` varchar(32), `summary` varchar(255), `ok` tinyint unsigned. At most 200 rows: older ones
  are deleted as rows are added.

Every signed action writes one log row, except `ping`, `op`, `files`, `range`, `bundle`, `tables`,
`sql`, `snapshot` (`snapshot` `start` writes one: "Backup started"), the file actions that only read
(`fs_list`, `fs_stat`, `fs_read`, `fs_bundle`, `fs_walk`, `fs_search`), `fs_abort` and `db_info`.
`fs_upload` writes one once the file is in place, `fs_delete` and `fs_extract` once done,
`db_query` for a batch with an `op`, and `db_kill` when it stopped something. A `busy` answer, an
upload piece at the wrong offset, and an answer replayed for an op, write none. A row names the action and what it acted on (`Updated plugin akismet 5.7.2 → 5.8`,
`REST GET /wp/v2/posts`, `Command: godmode chat send`, `Wrote wp-content/themes/x/style.css`,
`Ran SQL: 2 statements`), never a body, a file's content, SQL, a query string, stdin or a URL. The
admin page shows the last 20, escaped.

Options are named `wpl7_connect_*` and never autoloaded. `uninstall.php` drops the three tables,
deletes the options, the transients (the answers kept for ops and uploads among them) and the
rollback folder, and removes the loader.

| State | Means |
|---|---|
| `unbound` | No panel known: a form for the panel's address and the connection code |
| `bound` | A panel and a token: the page enrolls when it opens |
| `enrolled` | The panel accepted the report: "Finish in the panel: Sites > Connect a site." |
| `connected` | A signed request passed; the token is gone |
| `disconnected` | The panel sent `disconnect`, answered 410, or the administrator pressed Disconnect; the key, the connection id and the token are gone |

Activation creates the tables, reads `connection.php` into options and deletes it (best effort; a
file that cannot be deleted is read once), writes the loader, and refuses multisite, Windows, PHP
before 7.0 and WordPress before 5.2. A new zip uploaded over the active plugin brings a new
`connection.php`, which the next admin page load reads: the new key replaces the old one at once,
and the page enrolls with the new token. Deactivation keeps the connection.

The admin page, connected, shows the panel's host, when the site connected, the last request,
the last 20 log rows, and **Disconnect**, with a confirmation. It also says, one line each, when
updates need FTP details in `wp-config.php` (`fs_method` not `direct`) and when rollback after a
broken update is off (no loader).

## 12. Self-update

`ping` may carry an offer: `{ "offer": { "version": "1.2.4", "package": "<url>", "expires": <unix> } }`.

- The offer is the WPL7 Connect the panel ships, and the panel makes it when its version is above
  the `plugin` the site last answered, as PHP's `version_compare` ranks them. The version is the
  plugin's own: its header's `Version`, which `WPL7_CONNECT_VERSION` and `readme.txt`'s
  `Stable tag` repeat. It rises with every change to the plugin's files, and only then, so a
  change reaches the sites whatever the panel's own version is (docs/development.md).
- An offer of the wrong shape is **422** `unsupported` with `detail: "offer"`. A `package` that
  does not start with `<panel address>/api/connect/package?` is ignored, silently.
- The plugin keeps the offer in the option `wpl7_connect_offer`. While it has not expired and its
  version is above the plugin's own, the plugin adds itself to the `update_plugins` site transient
  as it is read (`site_transient_update_plugins`): `new_version` the offer's, `package` its URL,
  `slug` `wpl7-connect`. WordPress, WP-CLI and the panel's `update` then see an update for WPL7
  Connect like any other. Without an offer, any other entry for the plugin is taken out of that
  transient: its updates come from the panel only.
- The plugin's header says `Update URI: false`, so WordPress 5.8 and later never ask
  wordpress.org about it. The transient filter above covers the versions before.
- The panel signs the package link with an HMAC only it knows and lets it live two hours; a ping
  every hour renews it. Before it updates the plugin itself, the panel sends a fresh offer.
- The link names the version it was offered for (`v`). Once the panel ships another version, the
  link answers 404.
