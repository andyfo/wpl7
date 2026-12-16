<?php
// The plugin's pure parts, checked without WordPress against the shared vectors in
// panel/test/fixtures/connectProtocol.json, which the panel's tests read too, and against the SQL
// vectors of panel/test/fixtures/migrateProtocol.json: the paging code is a copy of WPL7 Migrate's
// and must write the same. CI runs it on the oldest and the newest PHP the plugin supports:
//
//   php panel/connect-plugin/tests/run.php
//
// The signature checks need sodium, which PHP has from 7.2. Where it is missing (PHP 7.0 and 7.1,
// or a PHP built without it), WPL7_SODIUM_COMPAT names sodium_compat's autoload.php, as
// WordPress bundles it and CI installs it with Composer:
//
//   composer require --working-dir=/tmp/sodium paragonie/sodium_compat
//   WPL7_SODIUM_COMPAT=/tmp/sodium/vendor/autoload.php php panel/connect-plugin/tests/run.php
//
// The class files only define classes, and refuse to load without ABSPATH, so it is defined first.

error_reporting(E_ALL);
ini_set('display_errors', '1');

define('ABSPATH', __DIR__ . '/');
define('WPL7_CONNECT_VERSION', '0.0.0-dev');
define('WPL7_CONNECT_FILE', dirname(__DIR__) . '/wpl7-connect/wpl7-connect.php');

if (!function_exists('sodium_crypto_sign_verify_detached')) {
    $compat = getenv('WPL7_SODIUM_COMPAT');
    if (is_string($compat) && $compat !== '' && is_file($compat)) {
        require $compat;
    }
}
if (!function_exists('sodium_crypto_sign_verify_detached')) {
    fwrite(STDERR, "This PHP has no sodium: install paragonie/sodium_compat and name its autoload.php in WPL7_SODIUM_COMPAT.\n");
    exit(2);
}

$includes = dirname(__DIR__) . '/wpl7-connect/includes/';
foreach (['plugin', 'server', 'manifest', 'sql', 'info', 'inventory', 'updates', 'rest', 'commands', 'login', 'loader', 'selfupdate', 'ops', 'files', 'zip', 'db'] as $name) {
    require $includes . 'class-wpl7-connect-' . $name . '.php';
}

// WordPress's own helpers the pure parts use, as WordPress defines them for these inputs.
if (!function_exists('wp_parse_url')) {
    function wp_parse_url($url, $component = -1)
    {
        return parse_url($url, $component);
    }
}
if (!function_exists('untrailingslashit')) {
    function untrailingslashit($value)
    {
        return rtrim($value, '/\\');
    }
}
if (!function_exists('wp_normalize_path')) {
    function wp_normalize_path($path)
    {
        $path = str_replace('\\', '/', $path);
        return preg_replace('|(?<=.)/+|', '/', $path);
    }
}

$fixtures = dirname(__DIR__, 2) . '/test/fixtures/';
$vectors = json_decode((string) file_get_contents($fixtures . 'connectProtocol.json'), true);
$sqlVectors = json_decode((string) file_get_contents($fixtures . 'migrateProtocol.json'), true);
if (!is_array($vectors) || !is_array($sqlVectors)) {
    fwrite(STDERR, "Cannot read panel/test/fixtures/connectProtocol.json or migrateProtocol.json\n");
    exit(2);
}

$checks = 0;
$failures = [];

function same($got, $want, $what)
{
    global $checks, $failures;
    $checks++;
    if ($got !== $want) {
        $failures[] = $what . "\n    got:  " . var_export($got, true) . "\n    want: " . var_export($want, true);
    }
}

/** base64url without padding, written here rather than taken from the plugin. */
function b64url($bytes)
{
    return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}

// The must-use loader's own functions, from the source the plugin writes, without running it.
define('WPL7_CONNECT_LOADER_TEST', true);
$loaderFile = tempnam(sys_get_temp_dir(), 'wpl7-loader-');
file_put_contents($loaderFile, WPL7_Connect_Loader::source());
require $loaderFile;
unlink($loaderFile);

/**
 * The server's checks and the loader's, which must agree: [server, loader] pairs of callables.
 */
$both = [
    'server' => [
        'parse' => ['WPL7_Connect_Server', 'parse_auth'],
        'home' => ['WPL7_Connect_Server', 'decode_home'],
        'decode' => ['WPL7_Connect_Server', 'base64url_decode'],
        'canonical' => ['WPL7_Connect_Server', 'canonical'],
        'time' => ['WPL7_Connect_Server', 'timestamp_ok'],
        'verify' => ['WPL7_Connect_Server', 'verify_signature'],
    ],
    'loader' => [
        'parse' => 'wpl7_connect_loader_parse_auth',
        'home' => 'wpl7_connect_loader_decode_home',
        'decode' => 'wpl7_connect_loader_base64url_decode',
        'canonical' => 'wpl7_connect_loader_canonical',
        'time' => 'wpl7_connect_loader_timestamp_ok',
        'verify' => 'wpl7_connect_loader_verify',
    ],
];

// -- The key pair -----------------------------------------------------------------------------

$publicKey = WPL7_Connect_Server::base64url_decode($vectors['keyPair']['publicKey'], 32);
same(is_string($publicKey) ? strlen($publicKey) : null, 32, 'key pair: the public key is 32 bytes of base64url');
$seed = hex2bin($vectors['keyPair']['seedHex']);
same(b64url(sodium_crypto_sign_publickey(sodium_crypto_sign_seed_keypair($seed))), $vectors['keyPair']['publicKey'],
    'key pair: the public key is the seed\'s');
$der = base64_decode(preg_replace('/-----[A-Z ]+-----|\s+/', '', $vectors['keyPair']['privateKeyPem']));
same(bin2hex(substr($der, 0, 16)) . ':' . bin2hex(substr($der, 16)), '302e020100300506032b657004220420:' . $vectors['keyPair']['seedHex'],
    'key pair: the PEM is PKCS #8 around the seed, as tests/client.php reads it');

// -- Signing ----------------------------------------------------------------------------------

foreach ($vectors['signature'] as $v) {
    $sig = substr($v['signature'], strlen('ed25519='));
    $raw = WPL7_Connect_Server::base64url_decode($sig, 64);
    $values = ['site' => $v['connectionId'], 'home' => $v['homeHeader'], 'ts' => (string) $v['timestamp'], 'nonce' => $v['nonce'],
        'sig' => $v['signature']];
    $want = ['site' => $v['connectionId'], 'home' => $v['home'], 'ts' => $v['timestamp'], 'nonce' => $v['nonce'], 'sig' => $raw];
    same(hash('sha256', $v['body']), $v['bodySha256'], "signature, {$v['name']}: body hash");
    foreach ($both as $who => $f) {
        $canonical = call_user_func($f['canonical'], $v['connectionId'], $v['home'], $v['action'], $v['timestamp'], $v['nonce'], $v['body']);
        same($canonical, $v['canonical'], "signature, {$v['name']}, $who: canonical string");
        same(call_user_func($f['parse'], $values, []), $want, "signature, {$v['name']}, $who: the headers parse");
        same(call_user_func($f['parse'], [], $values), $want, "signature, {$v['name']}, $who: the query parameters parse");
        same(call_user_func($f['verify'], $raw, $canonical, $publicKey), true, "signature, {$v['name']}, $who: verifies");
        same(call_user_func($f['verify'], $raw, $canonical . 'x', $publicKey), false, "signature, {$v['name']}, $who: a longer message does not");
        $other = call_user_func($f['canonical'], $v['connectionId'], $v['home'] . '/', $v['action'], $v['timestamp'], $v['nonce'], $v['body']);
        same(call_user_func($f['verify'], $raw, $other, $publicKey), false, "signature, {$v['name']}, $who: another home does not");
        $flipped = $raw;
        $flipped[10] = chr(ord($flipped[10]) ^ 1);
        same(call_user_func($f['verify'], $flipped, $canonical, $publicKey), false, "signature, {$v['name']}, $who: a changed bit does not");
    }
}
foreach ($both as $who => $f) {
    $v = $vectors['signature'][0];
    $raw = WPL7_Connect_Server::base64url_decode(substr($v['signature'], 8), 64);
    // sodium throws on lengths it cannot take; the plugin never lets one through.
    same(call_user_func($f['verify'], substr($raw, 1), $v['canonical'], $publicKey), false, "verify, $who: a short signature is false, not an error");
    same(call_user_func($f['verify'], $raw, $v['canonical'], substr($publicKey, 1)), false, "verify, $who: a short key is false, not an error");
    same(call_user_func($f['verify'], $raw, $v['canonical'], str_repeat("\0", 32)), false, "verify, $who: a key of zeros is false, not an error");
    same(call_user_func($f['verify'], null, $v['canonical'], $publicKey), false, "verify, $who: no signature is false");
}

foreach ($vectors['homes'] as $v) {
    foreach ($both as $who => $f) {
        same(call_user_func($f['home'], $v['header']), $v['home'], "home, $who: {$v['header']}");
    }
}
foreach (['' => null, '%0A' => null, 'https%3A%2F%2Fexample.com%0Aping' => null, 'https://example.com%00' => null] as $header => $home) {
    foreach ($both as $who => $f) {
        same(call_user_func($f['home'], (string) $header), $home, "home, $who: refused, " . json_encode((string) $header));
    }
}

foreach ($vectors['timestamps'] as $v) {
    foreach ($both as $who => $f) {
        same(call_user_func($f['time'], $v['timestamp'], $v['now']), $v['ok'], "timestamp, $who: {$v['timestamp']} at {$v['now']}");
    }
}

foreach ($vectors['badAuth'] as $v) {
    foreach ($both as $who => $f) {
        same(call_user_func($f['parse'], $v['values'], []), null, "auth, $who: refused in headers, {$v['what']}");
        same(call_user_func($f['parse'], [], $v['values']), null, "auth, $who: refused in the query, {$v['what']}");
    }
}

$good = ['site' => '7', 'home' => 'https%3A%2F%2Fexample.com', 'ts' => '1759843200', 'nonce' => str_repeat('0f', 16),
    'sig' => $vectors['signature'][0]['signature']];
foreach ($both as $who => $f) {
    $parse = $f['parse'];
    same(call_user_func($parse, ['site' => '13'] + $good, ['site' => '99'] + $good)['site'], '13', "auth, $who: a header wins over its query parameter");
    same(call_user_func($parse, ['site' => ''] + $good, ['site' => '99'] + $good)['site'], '99', "auth, $who: an empty header gives way to the query");
    same(call_user_func($parse, ['site' => '7', 'home' => $good['home']], ['ts' => $good['ts'], 'nonce' => $good['nonce'], 'sig' => $good['sig']])['nonce'],
        $good['nonce'], "auth, $who: each value from wherever it came");
    same(call_user_func($parse, ['home' => '  ' . $good['home'] . ' '] + $good, [])['home'], 'https://example.com', "auth, $who: values are trimmed");
}

// base64url, strictly: one spelling for one value.
$key = $vectors['keyPair']['publicKey'];
foreach ($both as $who => $f) {
    $decode = $f['decode'];
    same(call_user_func($decode, $key, 32), $publicKey, "base64url, $who: the key");
    same(call_user_func($decode, substr($key, 0, -1) . 'h', 32), null, "base64url, $who: stray bits in the last character");
    same(call_user_func($decode, $key . 'A', 32), null, "base64url, $who: one character too many");
    same(call_user_func($decode, substr($key, 1), 32), null, "base64url, $who: one character short");
    same(call_user_func($decode, substr($key, 0, -1) . '=', 32), null, "base64url, $who: padding");
    same(call_user_func($decode, strtr($key, '-_', '+/'), 32), $key === strtr($key, '-_', '+/') ? $publicKey : null,
        "base64url, $who: standard base64's characters");
    same(call_user_func($decode, null, 32), null, "base64url, $who: not a string");
    $sig = substr($vectors['signature'][0]['signature'], 8);
    same(call_user_func($decode, substr($sig, 0, -1) . 'B', 64), null, "base64url, $who: a signature with stray bits");
}

// -- The loader agrees with the plugin --------------------------------------------------------

$source = WPL7_Connect_Loader::source();
same(wpl7_connect_loader_actions(), WPL7_Connect_Server::ACTIONS, 'loader: the actions are the plugin\'s');
same(strpos($source, " * Version: 0.0.0-dev\n") !== false, true, 'loader: it carries the plugin\'s version');
same(strpos($source, WPL7_Connect_Loader::MARK) !== false, true, 'loader: it carries its mark');
same(strpos($source, '{{'), false, 'loader: every placeholder is filled in');
$tail = "if (!defined('WPL7_CONNECT_LOADER_TEST')) {\n    wpl7_connect_loader_main();\n}";
same(substr(rtrim($source), -strlen($tail)), $tail, 'loader: it runs its check last, and only outside these tests');
foreach ([
    'skip what was asked' => [['akismet/akismet.php', 'hello.php', 'wpl7-connect/wpl7-connect.php'], ['hello.php'], ['akismet/akismet.php', 'wpl7-connect/wpl7-connect.php']],
    'never WPL7 Connect itself' => [['a/a.php', 'wpl7-connect/wpl7-connect.php'], ['wpl7-connect/wpl7-connect.php', 'a/a.php'], ['wpl7-connect/wpl7-connect.php']],
    'never WPL7 Connect, whatever its folder' => [['wpl7-connect-2/wpl7-connect.php'], ['wpl7-connect-2/wpl7-connect.php'], ['wpl7-connect-2/wpl7-connect.php']],
    'a network list keeps its keys' => [['a/a.php' => 1, 'b/b.php' => 2], ['a/a.php'], ['b/b.php' => 2]],
    'not a list' => [false, ['a/a.php'], false],
] as $what => $case) {
    same(wpl7_connect_loader_without($case[0], $case[1]), $case[2], "loader: skip_plugins, $what");
}
same(wpl7_connect_loader_keep(['a/a.php'], ['a/a.php', 'b/b.php', 'c/c.php'], ['b/b.php']), ['a/a.php', 'b/b.php'],
    'loader: a list saved meanwhile keeps the skipped plugins that were active');
same(wpl7_connect_loader_keep(['b/b.php'], ['b/b.php'], ['b/b.php']), ['b/b.php'], 'loader: and does not repeat one');
same(wpl7_connect_loader_skip_list(['a/a.php', 5, '', null, 'b.php']), ['a/a.php', 'b.php'], 'loader: skip_plugins takes strings only');
same(wpl7_connect_loader_skip_list('a/a.php'), [], 'loader: skip_plugins is a list');

// -- Files ------------------------------------------------------------------------------------

same(WPL7_Connect_Manifest::DEFAULT_EXCLUDES, $vectors['excludes']['defaults'], 'excludes: the default list');
foreach ($vectors['excludes']['cases'] as $v) {
    same(WPL7_Connect_Manifest::exclude_match($v['path'], WPL7_Connect_Manifest::DEFAULT_EXCLUDES), $v['excluded'], "excludes: {$v['path']}");
}
same(WPL7_Connect_Manifest::patterns([]), WPL7_Connect_Manifest::DEFAULT_EXCLUDES, 'excludes: the plugin\'s own folder is not left out');
same(WPL7_Connect_Manifest::patterns(['*.bak', '.git/**']), array_merge(WPL7_Connect_Manifest::DEFAULT_EXCLUDES, ['*.bak']), 'excludes: the panel\'s patterns are added once');
same(WPL7_Connect_Manifest::flag_names(1 | 16 | 64), ['link', 'dangling', 'unchanged'], 'flag names');
same(WPL7_Connect_Manifest::relative('/srv/www/a/b', '/srv/www'), 'a/b', 'relative: inside');
same(WPL7_Connect_Manifest::relative('/srv/wwwx/a', '/srv/www'), null, 'relative: a sibling with the same start');
$root = realpath(sys_get_temp_dir()) . '/wpl7c-' . getmypid();
mkdir($root);
$ctx = function ($follow) use ($root) {
    return ['root' => $root, 'patterns' => WPL7_Connect_Manifest::patterns([]), 'follow' => $follow];
};
file_put_contents("$root/f.txt", 'file');
touch("$root/f.txt", 1700000000);
clearstatcache();
$file = ['path' => 'f.txt', 'flags' => 0];
same(WPL7_Connect_Manifest::changed_at($file, $ctx('none')), max(1700000000, filectime("$root/f.txt")), 'changed_at: the later of mtime and ctime');
same(WPL7_Connect_Manifest::changed_at($file, $ctx('none')) > 1700000000, true, 'changed_at: a time set back still shows the change');
// A link the listing followed: its target's times, which a change to the target moves.
file_put_contents("$root/t.txt", 'target');
symlink('t.txt', "$root/l.txt");
touch("$root/t.txt", time() + 100000);
clearstatcache();
$link = ['path' => 'l.txt', 'flags' => WPL7_Connect_Manifest::FLAG_LINK];
same(WPL7_Connect_Manifest::changed_at($link, $ctx('inside')), filemtime("$root/t.txt"), "changed_at: a followed link's target");
same(WPL7_Connect_Manifest::changed_at($link, $ctx('none')), null, 'changed_at: a link, without links followed');
unlink("$root/f.txt");
same(WPL7_Connect_Manifest::changed_at($file, $ctx('none')), null, 'changed_at: a file that is gone');
unlink("$root/l.txt");
unlink("$root/t.txt");
rmdir($root);

// -- SQL, the same as WPL7 Migrate's ----------------------------------------------------------

$escape = function ($s) {
    return strtr($s, ["\\" => "\\\\", "\0" => "\\0", "\n" => "\\n", "\r" => "\\r", "'" => "\\'", '"' => '\\"', "\x1a" => "\\Z"]);
};
foreach ($sqlVectors['literals'] as $i => $v) {
    $value = array_key_exists('hex', $v) ? hex2bin($v['hex']) : $v['value'];
    same(WPL7_Connect_Sql::literal($v['kind'], $value, $escape), $v['sql'], "literal #$i ({$v['kind']})");
    same(WPL7_Connect_Sql::literal($v['kind'], $value, ['WPL7_Connect_Sql', 'escape']), $v['sql'], "literal #$i ({$v['kind']}), own escaping");
}
$bytes = '';
$expected = '';
for ($b = 0; $b < 256; $b++) {
    $bytes .= chr($b);
    $special = [0 => '\0', 10 => '\n', 13 => '\r', 26 => '\Z', 34 => '\"', 39 => "\\'", 92 => '\\\\'];
    $expected .= isset($special[$b]) ? $special[$b] : chr($b);
}
same(WPL7_Connect_Sql::escape($bytes), $expected, 'own escaping: a backslash before exactly the seven bytes, every other byte as it is');
foreach ($sqlVectors['cursors'] as $i => $v) {
    if (isset($v['offset'])) {
        same(WPL7_Connect_Sql::offset_cursor($v['offset']), $v['cursor'], "cursor #$i: encode an offset");
        same(WPL7_Connect_Sql::decode_cursor($v['cursor']), ['mode' => 'o', 'offset' => $v['offset']], "cursor #$i: decode an offset");
        continue;
    }
    $values = array_map('hex2bin', $v['valuesHex']);
    same(WPL7_Connect_Sql::encode_cursor($values), $v['cursor'], "cursor #$i: encode");
    same(WPL7_Connect_Sql::decode_cursor($v['cursor']), ['mode' => 'k', 'values' => $values], "cursor #$i: decode");
}
same(WPL7_Connect_Sql::decode_cursor(''), ['mode' => 'start'], 'cursor: empty is the first page');
foreach ($sqlVectors['badCursors'] as $cursor) {
    same(WPL7_Connect_Sql::decode_cursor($cursor), null, "cursor refused: $cursor");
}
same(WPL7_Connect_Sql::keyset_where([['id', 'numeric']], ['41'], $escape), '(`id` > 41)', 'keyset: one column');
same(
    WPL7_Connect_Sql::keyset_where([['a', 'numeric'], ['b', 'string'], ['c', 'binary']], ['7', "it's", "\x00\xff"], $escape),
    "(`a` > 7) OR (`a` = 7 AND `b` > 'it\\'s') OR (`a` = 7 AND `b` = 'it\\'s' AND `c` > X'00ff')",
    'keyset: three columns'
);
same(WPL7_Connect_Sql::insert_head('wp_t', ['id', 'we`ird']), 'INSERT INTO `wp_t` (`id`,`we``ird`) VALUES ', 'INSERT head');
same(WPL7_Connect_Sql::select_expr('flags', 'bit(5)'), '(`flags` + 0)', 'BIT is read as a number');
foreach ([
    ['bigint(20) unsigned', 'numeric', false, true],
    ['double', 'numeric', false, false],
    ['varchar(191)', 'string', false, true],
    ['longtext', 'string', true, false],
    ["enum('a','b')", 'string', false, false],
    ['varbinary(255)', 'binary', false, true],
    ['bit(1)', 'numeric', false, false],
    ['point', 'binary', true, false],
] as $case) {
    same([WPL7_Connect_Sql::classify($case[0]), WPL7_Connect_Sql::is_big($case[0]), WPL7_Connect_Sql::keyable($case[0])],
        [$case[1], $case[2], $case[3]], "column type {$case[0]}");
}
$col = function ($type, $nullable = false, $generated = false) {
    return ['type' => $type, 'nullable' => $nullable, 'generated' => $generated];
};
$columns = ['id' => $col('bigint(20) unsigned'), 'slug' => $col('varchar(100)'), 'n' => $col('int(11)', true),
    'f' => $col('double'), 'g' => $col('int(11)', false, true), 'a' => $col('int(11)'), 'b' => $col('int(11)')];
foreach ([
    'the primary key' => [[['name' => 'slug_u', 'unique' => true, 'columns' => ['slug']], ['name' => 'PRIMARY', 'unique' => true, 'columns' => ['id']]], ['id']],
    'no unique key over a NULL column' => [[['name' => 'n_u', 'unique' => true, 'columns' => ['n']]], null],
    'not a float primary key' => [[['name' => 'PRIMARY', 'unique' => true, 'columns' => ['f']], ['name' => 'slug_u', 'unique' => true, 'columns' => ['slug']]], ['slug']],
    'not a generated column' => [[['name' => 'PRIMARY', 'unique' => true, 'columns' => ['g']]], null],
    'the unique key with the fewest columns' => [[['name' => 'ab', 'unique' => true, 'columns' => ['a', 'b']], ['name' => 'zz', 'unique' => true, 'columns' => ['b']]], ['b']],
] as $what => $case) {
    same(WPL7_Connect_Sql::choose_key($columns, $case[0]), $case[1], "key: $what");
}
foreach ($sqlVectors['createTable'] as $v) {
    $n = WPL7_Connect_Sql::normalize_create($v['raw']);
    same($n['sql'], $v['sql'], "CREATE TABLE, {$v['name']}: the line");
    same($n['warning'], $v['warning'], "CREATE TABLE, {$v['name']}: the warning");
}
foreach ($sqlVectors['utf8'] as $v) {
    $bytes = hex2bin($v['hex']);
    same(WPL7_Connect_Plugin::is_utf8($bytes), $v['valid'], "UTF-8 {$v['hex']}: valid");
    same(WPL7_Connect_Plugin::utf8_display($bytes), $v['display'], "UTF-8 {$v['hex']}: display");
}

// -- Limits -----------------------------------------------------------------------------------

$mib = 1048576;
foreach ([
    [30, 256 * $mib, ['max_ms' => 10000, 'max_bytes' => 8 * $mib, 'max_row_bytes' => 15 * $mib]],
    [0, -1, ['max_ms' => 10000, 'max_bytes' => 8 * $mib, 'max_row_bytes' => 15 * $mib]],
    [10, 64 * $mib, ['max_ms' => 5000, 'max_bytes' => 5592405, 'max_row_bytes' => 8 * $mib]],
    [30, 2 * $mib, ['max_ms' => 10000, 'max_bytes' => 262144, 'max_row_bytes' => $mib]],
] as $case) {
    same(WPL7_Connect_Server::limits_for($case[0], $case[1]), $case[2], "limits for max_execution_time {$case[0]}, memory_limit {$case[1]}");
}

// -- Registered commands ----------------------------------------------------------------------

foreach ($vectors['globalFlags'] as $v) {
    $got = WPL7_Connect_Commands::global_flags($v['args']);
    $what = 'global flags: ' . implode(' ', $v['args']);
    if (isset($v['error'])) {
        same($got, ['error' => $v['error']], $what);
    } else {
        same($got, $v['out'], $what);
    }
}
foreach ($vectors['commandNames']['valid'] as $name) {
    same(WPL7_Connect_Commands::valid_name($name), true, "command name: $name");
}
foreach ($vectors['commandNames']['invalid'] as $name) {
    same(WPL7_Connect_Commands::valid_name($name), false, 'command name refused: ' . json_encode($name));
}
same(WPL7_Connect_Commands::valid_name(5), false, 'command name refused: a number');
same(
    WPL7_Connect_Commands::overview(['godmode' => 'Drive WP Godmode.', 'hello' => 'Says hello', 'x' => '']),
    "usage: wp <command> [<args>...]\n\nCommands registered with WPL7 Connect:\n\n  godmode  Drive WP Godmode.\n  hello    Says hello\n  x\n",
    'help without words: a usage line and each command with its summary'
);
same(WPL7_Connect_Commands::overview([]), "usage: wp <command> [<args>...]\n\nNo commands are registered with WPL7 Connect.\n", 'help without words, none registered');
foreach (['commands', 'help', 'run', 'rest'] as $action) {
    same(WPL7_Connect_Server::answers_after_load($action), true, "query transport: $action is answered on wp_loaded");
}
foreach (['ping', 'info', 'snapshot', 'update', 'op', 'rollback', 'component', 'login', 'disconnect', 'RUN', 'run ', '', null, ['run']] as $action) {
    same(WPL7_Connect_Server::answers_after_load($action), false, 'query transport: ' . json_encode($action) . ' is answered on init');
}

// -- Login links ------------------------------------------------------------------------------

same(WPL7_Connect_Login::TOKEN_RE, '/' . $vectors['loginTokens']['pattern'] . '/D', 'login: the token pattern is the vectors\'');
foreach ($vectors['loginTokens']['valid'] as $token) {
    same(WPL7_Connect_Login::token_parts($token), explode('.', $token), "login token: $token");
}
foreach ($vectors['loginTokens']['invalid'] as $token) {
    same(WPL7_Connect_Login::token_parts($token), null, "login token refused: $token");
}
same(WPL7_Connect_Login::token_parts(str_repeat('0', 24) . '.' . str_repeat('A', 43) . "\n"), null, 'login token refused: a line break after it');

// -- Inventory --------------------------------------------------------------------------------

same(WPL7_Connect_Inventory::plugin_rows($vectors['inventory']['plugins']['input']), $vectors['inventory']['plugins']['rows'], 'inventory: plugin rows');
same(WPL7_Connect_Inventory::theme_rows($vectors['inventory']['themes']['input']), $vectors['inventory']['themes']['rows'], 'inventory: theme rows');
foreach ($vectors['inventory']['core'] as $v) {
    same(WPL7_Connect_Inventory::core_update($v['version'], $v['offers']), $v['update'], "inventory: core {$v['version']} offered " . implode(', ', $v['offers']));
}
same(WPL7_Connect_Inventory::core_update('7.1', ['7.1.0']), null, 'inventory: core 7.1 and 7.1.0 are one version');
same(WPL7_Connect_Inventory::core_update('7.2-src', ['7.2.1']), ['version' => '7.2.1', 'type' => 'minor'], 'inventory: a checkout\'s -src');
same(
    WPL7_Connect_Inventory::plugin_names(['a/a.php', 'a.php', 'b/main.php', 'c.php', 'my.plugin/x.php']),
    ['a/a.php' => 'a/a', 'a.php' => 'a', 'b/main.php' => 'b', 'c.php' => 'c', 'my.plugin/x.php' => 'my.plugin'],
    'inventory: names, a shared one made unique'
);

// -- Self-update and catalog links ------------------------------------------------------------

$panel = 'https://panel.example.com';
foreach ([
    'https://panel.example.com/api/connect/package?v=1.2.4&e=1759850400&s=abc' => true,
    'https://panel.example.com/api/connect/package?' => false,
    'https://panel.example.com.example.net/api/connect/package?v=1' => false,
    'https://panel.example.com:8443/api/connect/package?v=1' => false,
    'http://panel.example.com/api/connect/package?v=1' => false,
    'https://panel.example.com/api/connect/packages?v=1' => false,
    'https://panel.example.com/api/connect/package?v=1 x' => false,
    "https://panel.example.com/api/connect/package?v=1\n" => false,
    'https://203.0.113.9/https://panel.example.com/api/connect/package?v=1' => false,
] as $url => $ok) {
    same(WPL7_Connect_Selfupdate::package_allowed((string) $url, $panel), $ok, 'self-update package: ' . json_encode((string) $url));
}
same(WPL7_Connect_Selfupdate::package_allowed('https://panel.example.com/api/connect/package?v=1', ''), false, 'self-update package: no panel, no offer');
same(WPL7_Connect_Plugin::panel_link('https://panel.example.com/sub/api/connect/catalog/7?site=1', '/api/connect/catalog/', 'https://panel.example.com/sub'), true,
    'catalog link: under the panel\'s path');
same(WPL7_Connect_Plugin::panel_link('https://panel.example.com/api/connect/catalog/7', '/api/connect/catalog/', 'https://panel.example.com/sub'), false,
    'catalog link: not beside it');

// -- The activity log -------------------------------------------------------------------------

$done = function ($ok, $from, $to) {
    return ['op' => 'aaaaaaaaaaaaaaaa', 'state' => 'done', 'result' => ['ok' => $ok, 'from' => $from, 'to' => $to, 'rollback' => true]];
};
foreach ([
    'a plugin update' => [['update', ['op' => 'aaaaaaaaaaaaaaaa', 'kind' => 'plugin', 'slug' => 'akismet'], $done(true, '5.7.2', '5.8'), true], 'Updated plugin akismet 5.7.2 → 5.8'],
    'a failed plugin update' => [['update', ['op' => 'aaaaaaaaaaaaaaaa', 'kind' => 'plugin', 'slug' => 'akismet'], $done(false, '5.7.2', '5.7.2'), false], 'Could not update plugin akismet'],
    'a core update that goes on' => [['update', ['op' => 'aaaaaaaaaaaaaaaa', 'kind' => 'core', 'version' => '7.1.3'], ['op' => 'aaaaaaaaaaaaaaaa', 'state' => 'running'], true], 'Updating WordPress to 7.1.3'],
    'a core update done' => [['update', ['kind' => 'core', 'version' => '7.1.3'], $done(true, '7.1.2', '7.1.3'), true], 'Updated WordPress 7.1.2 → 7.1.3'],
    'a REST request, without its query or body' => [['rest', ['method' => 'GET', 'route' => '/wp/v2/posts', 'query' => 'search=secret', 'body' => ['a' => 'secret']], ['status' => 200], true], 'REST GET /wp/v2/posts'],
    'a command, without its values or stdin' => [['run', ['args' => ['godmode', 'chat', 'send', '--new', '--message=-'], 'stdin' => 'secret'], ['exit_code' => 0], true], 'Command: godmode chat send'],
    'a command\'s free text stays out' => [['run', ['args' => ['hello', 'My Secret Words']], ['exit_code' => 0], true], 'Command: hello'],
    'help' => [['help', ['words' => ['godmode', 'chat']], ['text' => ''], true], 'Help: godmode chat'],
    'a backup' => [['snapshot', ['op' => 'start'], [], true], 'Backup started'],
    'a component' => [['component', ['kind' => 'plugin', 'slug' => 'hello', 'action' => 'deactivate'], ['ok' => true], true], 'Deactivated plugin hello'],
    'a refused component' => [['component', ['kind' => 'plugin', 'slug' => 'wpl7-connect', 'action' => 'delete'], ['ok' => false], false], 'Could not delete plugin wpl7-connect'],
    'a rollback' => [['rollback', ['op' => 'a', 'items' => [['kind' => 'plugin', 'slug' => 'akismet'], ['kind' => 'theme', 'slug' => 'x']]], [], true], 'Rolled back plugin akismet, theme x'],
    'a login link' => [['login', [], ['url' => 'https://example.com/?wpl7-connect-login=x', 'user' => 'admin'], true], 'Login link for admin'],
    'a name with a line break' => [['component', ['kind' => 'plugin', 'slug' => "a\nb", 'action' => 'activate'], ['ok' => true], true], 'Activated plugin a b'],
] as $what => $case) {
    same(call_user_func_array(['WPL7_Connect_Server', 'summary'], $case[0]), $case[1], "log: $what");
}
foreach (['ping', 'op', 'files', 'range', 'bundle', 'tables', 'sql'] as $action) {
    same(WPL7_Connect_Server::summary($action, [], [], true), null, "log: no row for $action");
}
same(WPL7_Connect_Server::summary('snapshot', ['op' => 'continue'], [], true), null, 'log: no row for snapshot continue');
$long = WPL7_Connect_Server::summary('rollback', ['op' => 'a', 'items' => array_fill(0, 40, ['kind' => 'plugin', 'slug' => str_repeat('é', 60)])], [], true);
same(is_string($long) && preg_match('//u', $long) === 1 && preg_match_all('/./su', $long) <= 255, true, 'log: at most 255 characters, cut on a character');
same(count(array_diff(WPL7_Connect_Server::ACTIONS, WPL7_Connect_Server::UNLOGGED, ['snapshot'])), 22, 'log: every other action writes a row');

// The panel's changes to files and the database: by the path or the count, never the content or the SQL.
foreach ([
    'a file written' => [['fs_upload', ['path' => 'wp-content/x.php', 'data' => 'PD9waHA='], ['received' => 5, 'written' => ['sha256' => 'a']], true], 'Wrote wp-content/x.php'],
    'a refused write' => [['fs_upload', ['path' => 'wp-config.php'], ['error' => ['code' => 'file']], false], 'Could not write wp-config.php'],
    'a folder made' => [['fs_mkdir', ['op' => 'a', 'path' => 'wp-content/new'], ['entry' => []], true], 'Created folder wp-content/new'],
    'a move' => [['fs_move', ['from' => 'a.txt', 'to' => 'b.txt'], ['entry' => []], true], 'Moved a.txt to b.txt'],
    'a delete, done' => [['fs_delete', ['paths' => ['a', 'b', 'c']], ['done' => true], true], 'Deleted a and 2 more'],
    'permissions' => [['fs_chmod', ['path' => '', 'mode' => '755'], ['entry' => []], true], 'Changed the permissions of / to 755'],
    'an extraction, done' => [['fs_extract', ['path' => 'a.zip'], ['next' => null], true], 'Extracted a.zip'],
    'an archive' => [['fs_compress', ['to' => 'w/a.zip'], ['files' => 1], true], 'Compressed into w/a.zip'],
    'SQL that changes' => [['db_query', ['op' => 'a', 'statements' => ['SELECT 1', "UPDATE t SET p = 'secret'"]], ['results' => []], true], 'Ran SQL: 2 statements'],
] as $what => $case) {
    same(call_user_func_array(['WPL7_Connect_Server', 'summary'], $case[0]), $case[1], "log: $what");
}
foreach ([
    'an upload piece' => ['fs_upload', ['path' => 'a'], ['received' => 5, 'written' => null], true],
    'a delete going on' => ['fs_delete', ['paths' => ['a']], ['done' => false], true],
    'an extraction going on' => ['fs_extract', ['path' => 'a.zip'], ['next' => 40], true],
    'SQL that only reads' => ['db_query', ['statements' => ['SELECT 1']], ['results' => []], true],
] as $what => $case) {
    same(call_user_func_array(['WPL7_Connect_Server', 'summary'], $case), null, "log: no row for $what");
}

// Paths the panel names, and what a walk carries between requests.
foreach (['' => true, 'wp-content' => true, 'wp-content/a b.txt' => true, 'a\\b' => true, '/etc' => false, 'a/' => false, 'a//b' => false,
    'a/./b' => false, '..' => false, 'a/../b' => false, "a\0b" => false, str_repeat('n', 256) => false] as $rel => $ok) {
    same(WPL7_Connect_Files::rel_ok((string) $rel), $ok, 'files: path ' . json_encode((string) $rel));
}
same(WPL7_Connect_Files::rel_ok(str_repeat('a/', 2048) . 'b'), false, 'files: a path over 4096 bytes');
same(WPL7_Connect_Files::rel_ok(7), false, 'files: a path that is not text');
same([WPL7_Connect_Files::parent_of('a/b/c'), WPL7_Connect_Files::name_of('a/b/c'), WPL7_Connect_Files::parent_of('c')], ['a/b', 'c', ''], 'files: parent and name');
same([WPL7_Connect_Files::mode_text(0100644), WPL7_Connect_Files::mode_text(042775), WPL7_Connect_Files::mode_text(0100000)], ['644', '2775', '000'], 'files: modes');
same([WPL7_Connect_Files::reserved('.wpl7-upload-x.part'), WPL7_Connect_Files::reserved('wpl7-x')], [true, false], 'files: reserved names');
$cursor = WPL7_Connect_Files::encode_cursor([['wp-content', 3], ['wp-content/uploads', 0]]);
same(WPL7_Connect_Files::decode_cursor($cursor, 'wp-content'), [['wp-content', 3], ['wp-content/uploads', 0]], 'files: a cursor comes back as it went');
same(WPL7_Connect_Files::decode_cursor($cursor, 'wp-includes'), null, 'files: a cursor of another folder is refused');
same(WPL7_Connect_Files::decode_cursor(json_encode([[base64_encode('wp-content'), 1], [base64_encode('wp-admin/x'), 0]]), 'wp-content'), null, 'files: a cursor whose folders are not nested is refused');
same(WPL7_Connect_Files::decode_cursor(json_encode([[base64_encode('wp-content/..'), 1]]), 'wp-content/..'), null, 'files: a cursor with .. is refused');
same(WPL7_Connect_Files::decode_cursor(json_encode([[base64_encode(''), -1]]), ''), null, 'files: a cursor with a negative place is refused');
same(WPL7_Connect_Files::decode_resume($cursor), null, 'files: a walk cursor goes on in no file');
$cut = WPL7_Connect_Files::encode_cursor([['wp-content', 3]], ['wp-content/big.log', 81920, 2048, 3]);
same(WPL7_Connect_Files::decode_cursor($cut, 'wp-content'), [['wp-content', 3]], 'files: a search cut inside a file keeps its folders');
same(WPL7_Connect_Files::decode_resume($cut), ['wp-content/big.log', 81920, 2048, 3], 'files: and where to go on in the file');
same(WPL7_Connect_Files::decode_resume(json_encode(['s' => [], 'r' => [base64_encode('../x'), 0, 0, 0]])), null, 'files: a resume with .. is refused');
same(WPL7_Connect_Files::decode_resume(json_encode(['s' => [], 'r' => [base64_encode('a'), -1, 0, 0]])), null, 'files: a resume before the start is refused');
same(WPL7_Connect_Server::summary('db_kill', ['op' => 'a'], ['killed' => true], true), 'Stopped a running SQL statement', 'log: a statement stopped');
same(WPL7_Connect_Server::summary('db_kill', ['op' => 'a'], ['killed' => false], true), null, 'log: nothing stopped, no row');
same(WPL7_Connect_Files::search_regex('a~b', true, false), '~a\\~b~i', 'files: a pattern keeps its tildes');
same(WPL7_Connect_Files::search_regex('x', false, true), null, 'files: plain text is no pattern');
$line = str_repeat('a', 2000) . 'NEEDLE' . str_repeat('b', 2000);
$snip = WPL7_Connect_Files::snippet($line, 2000);
same(strlen($snip) < 1100 && strpos($snip, 'NEEDLE') !== false && strpos($snip, '…') === 0, true, 'files: a long line is cut around its match');
same(WPL7_Connect_Files::included('style.css', ['*.php', '*.css']), true, 'files: include globs pick by name');
same(WPL7_Connect_Files::included('style.css', ['*.php']), false, 'files: and leave out the rest');

// A new file never replaces one: with a hard link, and where link() is disabled (PHP 8 cannot call
// it at all then), by an empty file made exclusively and replaced by the rename. A move goes the
// same way, a link as itself, and a folder by claiming the name with mkdir.
$private = function ($class, $method) {
    $m = new ReflectionMethod($class, $method);
    $m->setAccessible(true);
    return function () use ($m) {
        $args = func_get_args();
        return $m->invokeArgs(null, $args);
    };
};
$scratch = sys_get_temp_dir() . '/wpl7-connect-run-' . bin2hex(random_bytes(6));
mkdir($scratch, 0700);
file_put_contents("$scratch/tmp1", 'new');
same([WPL7_Connect_Files::publish_new("$scratch/tmp1", "$scratch/a.txt"), file_get_contents("$scratch/a.txt"), file_exists("$scratch/tmp1")], [true, 'new', false], 'files: a new file takes a free name');
file_put_contents("$scratch/tmp2", 'other');
same([WPL7_Connect_Files::publish_new("$scratch/tmp2", "$scratch/a.txt"), file_get_contents("$scratch/a.txt"), file_exists("$scratch/tmp2")], ['exists', 'new', true], 'files: and never one that is taken');
symlink('a.txt', "$scratch/ln");
same([WPL7_Connect_Files::publish_new("$scratch/ln", "$scratch/moved-ln"), readlink("$scratch/moved-ln"), is_link("$scratch/ln")], [true, 'a.txt', false], 'files: a link moves as itself');
mkdir("$scratch/fold/in", 0755, true);
same([WPL7_Connect_Files::publish_dir("$scratch/fold", "$scratch/fold2"), is_dir("$scratch/fold2/in"), file_exists("$scratch/fold")], [true, true, false], 'files: a folder takes a free name');
mkdir("$scratch/fold3");
mkdir("$scratch/taken");
same([WPL7_Connect_Files::publish_dir("$scratch/fold3", "$scratch/taken"), is_dir("$scratch/fold3")], ['exists', true], 'files: and never one that is taken, an empty folder too');
file_put_contents("$scratch/secret", 's');
chmod("$scratch/secret", 0600);
same([WPL7_Connect_Files::mode_for("$scratch/secret"), WPL7_Connect_Files::mode_for("$scratch/none"), WPL7_Connect_Files::mode_for("$scratch/moved-ln")], [0600, 0644, 0644], 'files: a file put in place keeps the permissions of the one it replaces');
symlink('nowhere', "$scratch/ln2");
$child = '$s = $argv[1]; define("ABSPATH", $s . "/"); foreach (["plugin", "info", "files"] as $n) { require $argv[2] . "class-wpl7-connect-" . $n . ".php"; }'
    . ' file_put_contents("$s/t3", "x"); file_put_contents("$s/t4", "y"); file_put_contents("$s/held.txt", "kept"); $r = WPL7_Connect_Files::record("$s/ln2", "ln2");'
    . ' echo json_encode([function_exists("link"), function_exists("readlink"), WPL7_Connect_Files::publish_new("$s/t3", "$s/b.txt"), file_get_contents("$s/b.txt"),'
    . ' WPL7_Connect_Files::publish_new("$s/t4", "$s/held.txt"), file_get_contents("$s/held.txt"), $r["t"], $r["l"]]);';
$out = shell_exec(escapeshellarg(PHP_BINARY) . ' -d disable_functions=link,readlink -r ' . escapeshellarg($child) . ' ' . escapeshellarg($scratch) . ' ' . escapeshellarg($includes) . ' 2>&1');
same(json_decode((string) $out, true), [false, false, true, 'x', 'exists', 'kept', 'l', ''], 'files: without link() and readlink(), a new file takes only a free name, and a link is listed without its target');

// A copy takes each name as it makes it, its folders 0700 until it is whole; one that fails takes
// away what it made, and only that, a read-only folder of the source's too.
$copy_method = new ReflectionMethod('WPL7_Connect_Files', 'copy_tree');
$copy_method->setAccessible(true);
$copy_tree = function ($src, $dst, &$made, &$dirs, $deadline = null) use ($copy_method) {
    return $copy_method->invokeArgs(null, [$src, $dst, $deadline === null ? microtime(true) + 30 : $deadline, &$made, &$dirs]);
};
$unmake = $private('WPL7_Connect_Files', 'unmake');
$mode = function ($abs) {
    clearstatcache();
    return fileperms($abs) & 0777;
};
mkdir("$scratch/src/sub", 0755, true);
file_put_contents("$scratch/src/one.txt", '1');
file_put_contents("$scratch/src/sub/two.txt", '22');
chmod("$scratch/src/sub", 0555);
$made = [];
$dirs = [];
same([$copy_tree("$scratch/src", "$scratch/dst", $made, $dirs), count($made), file_get_contents("$scratch/dst/sub/two.txt"), $mode("$scratch/dst/sub"), $dirs[1][1]], [true, 4, '22', 0700, 0555], 'files: a folder copies whole, its folders 0700 until it is done');
chmod("$scratch/src/sub", 0755);
mkdir("$scratch/theirs");
file_put_contents("$scratch/theirs/keep.txt", 'theirs');
$made = [];
$dirs = [];
$got = $copy_tree("$scratch/src", "$scratch/theirs", $made, $dirs);
$unmake($made);
same([$got, $made, file_get_contents("$scratch/theirs/keep.txt")], ['exists', [], 'theirs'], 'files: a name taken meanwhile is left as it is');
mkdir("$scratch/mine");
file_put_contents("$scratch/mine/a.txt", 'a');
file_put_contents("$scratch/mine/late.txt", 'someone else');
$unmake([["$scratch/mine", 'd'], ["$scratch/mine/a.txt", 'f']]);
same([file_exists("$scratch/mine/a.txt"), file_get_contents("$scratch/mine/late.txt")], [false, 'someone else'], 'files: and what others put in a folder it made stays');
if (function_exists('posix_geteuid') && posix_geteuid() !== 0) {
    mkdir("$scratch/src2/locked", 0755, true);
    file_put_contents("$scratch/src2/first.txt", 'f');
    chmod("$scratch/src2/locked", 0);
    $made = [];
    $dirs = [];
    $got = $copy_tree("$scratch/src2", "$scratch/dst2", $made, $dirs);
    $unmake($made);
    chmod("$scratch/src2/locked", 0755);
    same([$got, file_exists("$scratch/dst2")], ['denied', false], 'files: a copy that cannot read a folder takes away what it made');
    mkdir("$scratch/src3/a-ro", 0755, true);
    file_put_contents("$scratch/src3/a-ro/f.txt", 'f');
    chmod("$scratch/src3/a-ro", 0555);
    file_put_contents("$scratch/src3/b.txt", 'b');
    chmod("$scratch/src3/b.txt", 0);
    $made = [];
    $dirs = [];
    $got = $copy_tree("$scratch/src3", "$scratch/dst3", $made, $dirs);
    $unmake($made);
    chmod("$scratch/src3/a-ro", 0755);
    chmod("$scratch/src3/b.txt", 0644);
    same([$got, file_exists("$scratch/dst3")], ['denied', false], 'files: and so does one with a read-only folder copied before the file it cannot read');
}
$made = [];
$dirs = [];
same([$copy_tree("$scratch/src", "$scratch/dst4", $made, $dirs, microtime(true) - 1), $made], ['time', []], 'files: a copy past its time makes nothing more');
file_put_contents("$scratch/big.bin", str_repeat('x', 3 * 1048576));
$copy_bytes = $private('WPL7_Connect_Files', 'copy_bytes');
$in = fopen("$scratch/big.bin", 'rb');
$out = fopen("$scratch/big-copy.bin", 'xb');
$late = $copy_bytes($in, $out, microtime(true) - 1);
$whole = $copy_bytes($in, $out, microtime(true) + 30);
fclose($in);
fclose($out);
same([$late, $whole], ['time', 3 * 1048576], 'files: a large file is copied a megabyte at a time, its time checked between');
// A copy leaves the panel's temporary entries out, as walks and compress do.
mkdir("$scratch/src5");
file_put_contents("$scratch/src5/keep.txt", 'k');
file_put_contents("$scratch/src5/.wpl7-upload-abcdefghijklmnop.part", 'p');
$made = [];
$dirs = [];
same([$copy_tree("$scratch/src5", "$scratch/dst5", $made, $dirs), array_values(array_diff(scandir("$scratch/dst5"), ['.', '..']))], [true, ['keep.txt']], 'files: a copy leaves temporary entries out');
// An archive's entries under a temporary name, in any folder of the path, are skipped: a later
// change would take such a folder for one of its own. Where PHP has its zip extension.
if (class_exists('ZipArchive')) {
    $zip = new ZipArchive();
    $zip->open("$scratch/r.zip", ZipArchive::CREATE);
    $zip->addFromString('ok.txt', 'ok');
    $zip->addFromString('.wpl7-copy.abcdef/evil.php', 'x');
    $zip->addFromString('a/.wpl7-upload-abcdefghijklmnop.part/b.txt', 'x');
    $zip->close();
    $zip = new ZipArchive();
    $zip->open("$scratch/r.zip");
    $plan = WPL7_Connect_Zip::plan($zip);
    $zip->close();
    same([array_map(function ($i) { return $i[1]; }, $plan['plan']), $plan['skipped']], [['ok.txt'], 2], 'zip: entries under a temporary name anywhere in their path are skipped');
}
// In a PHP that cannot chmod: a file is never replaced by one more open than it was, and a walk
// of a folder PHP cannot list is refused rather than empty.
mkdir("$scratch/site/open", 0755, true);
mkdir("$scratch/site/locked/inner", 0755, true);
file_put_contents("$scratch/site/open/a.txt", 'a');
// Their modes said, not left to the caller's umask.
chmod("$scratch/site/open", 0755);
chmod("$scratch/site/open/a.txt", 0644);
file_put_contents("$scratch/site/secret", 's');
chmod("$scratch/site/secret", 0600);
chmod("$scratch/site/locked", 0);
mkdir("$scratch/site/zx", 0755);
chmod("$scratch/site/zx", 0755);
$child_file = sys_get_temp_dir() . '/wpl7-connect-child-' . bin2hex(random_bytes(6)) . '.php';
file_put_contents($child_file, '<?php
// What PHP gives a new file is what these checks are about: the usual umask, whatever the caller has.
umask(022);
define("ABSPATH", $argv[1] . "/");
define("WPL7_CONNECT_VERSION", "0.0.0-dev");
define("WPL7_CONNECT_FILE", $argv[1] . "/plugin/wpl7-connect.php");
define("WPMU_PLUGIN_DIR", $argv[1] . "/mu-plugins");
function untrailingslashit($v) { return rtrim($v, "/\\\\"); }
function get_transient($k) { return false; }
function set_transient($k, $v, $t) { return true; }
foreach (["plugin", "server", "manifest", "info", "ops", "loader", "files", "zip"] as $n) { require $argv[2] . "class-wpl7-connect-" . $n . ".php"; }
$out = [function_exists("chmod")];
try { WPL7_Connect_Files::walk_action(["path" => "locked"], microtime(true) + 5); $out[] = "walked"; } catch (WPL7_Connect_Error $e) { $out[] = $e->fields["reason"]; }
$w = WPL7_Connect_Files::walk_action(["path" => "open"], microtime(true) + 5);
$out[] = count($w["entries"]);
file_put_contents($argv[1] . "/tmp", "x");
$out[] = WPL7_Connect_Files::take_mode($argv[1] . "/tmp", $argv[1] . "/secret");
$out[] = WPL7_Connect_Files::take_mode($argv[1] . "/tmp", $argv[1] . "/new.txt");
$out[] = WPL7_Connect_Files::new_file_mode($argv[1]) === (fileperms($argv[1] . "/tmp") & 0777);
$ct = new ReflectionMethod("WPL7_Connect_Files", "copy_tree");
$ct->setAccessible(true);
$um = new ReflectionMethod("WPL7_Connect_Files", "unmake");
$um->setAccessible(true);
$made = [];
$dirs = [];
$out[] = $ct->invokeArgs(null, [$argv[1] . "/secret", $argv[1] . "/secret-copy", microtime(true) + 5, &$made, &$dirs]);
$um->invoke(null, $made);
$out[] = file_exists($argv[1] . "/secret-copy");
$made = [];
$dirs = [];
$out[] = $ct->invokeArgs(null, [$argv[1] . "/open", $argv[1] . "/open-copy", microtime(true) + 5, &$made, &$dirs]);
clearstatcache();
$out[] = (fileperms($argv[1] . "/open-copy") & 0777) === (fileperms($argv[1] . "/open") & 0777);
// An upload over the 0600 file: nothing written to a part PHP makes more open. A new file goes as ever.
$up = new ReflectionMethod("WPL7_Connect_Files", "upload");
$up->setAccessible(true);
try { $up->invoke(null, ["id" => str_repeat("a", 16), "path" => "secret", "offset" => 0, "size" => 2, "data" => base64_encode("ab"), "mode" => "replace"]); $out[] = "written"; } catch (WPL7_Connect_Error $e) { $out[] = $e->fields["reason"]; }
$out[] = [file_exists($argv[1] . "/.wpl7-upload-" . str_repeat("a", 16) . ".part"), file_get_contents($argv[1] . "/secret")];
$done = $up->invoke(null, ["id" => str_repeat("b", 16), "path" => "new2.txt", "offset" => 0, "size" => 2, "data" => base64_encode("ok"), "mode" => "create"]);
$out[] = [$done["received"], file_get_contents($argv[1] . "/new2.txt")];
// An extraction where PHP makes new files more open than they are to be (umask 000): nothing written.
if (class_exists("ZipArchive")) {
    umask(0);
    $z = new ZipArchive();
    $z->open($argv[1] . "/z.zip", ZipArchive::CREATE);
    $z->addFromString("n.txt", "n");
    $z->close();
    try { WPL7_Connect_Zip::extract(["path" => "z.zip", "to" => "zx"], microtime(true) + 5); $out[] = "extracted"; } catch (WPL7_Connect_Error $e) { $out[] = $e->fields["reason"]; }
    $out[] = array_values(array_diff(scandir($argv[1] . "/zx"), [".", ".."]));
} else {
    $out[] = "mode";
    $out[] = [];
}
echo json_encode($out);
');
$out = shell_exec(escapeshellarg(PHP_BINARY) . ' -d disable_functions=chmod ' . escapeshellarg($child_file) . ' ' . escapeshellarg("$scratch/site") . ' ' . escapeshellarg($includes) . ' 2>&1');
@unlink($child_file);
chmod("$scratch/site/locked", 0755);
$root_runs = function_exists('posix_geteuid') && posix_geteuid() === 0;
same(json_decode((string) $out, true), [false, $root_runs ? 'walked' : 'denied', 1, false, true, true, 'mode', false, true, true, 'mode', [false, 's'], [2, 'ok'], 'mode', []], 'files: without chmod(), no file comes out more open than the one it replaces or copies, nor is its new content written where more can read it (an upload, an extraction); a folder PHP cannot list is not walked as an empty one');
// Sweeps take only the names the plugin makes, a day old: nothing that merely starts like one.
mkdir("$scratch/sw/.wpl7-copy.0123456789ab", 0755, true);
mkdir("$scratch/sw/.wpl7-copy.notes");
file_put_contents("$scratch/sw/.wpl7-copy.notes/keep.txt", 'k');
file_put_contents("$scratch/sw/.wpl7-upload-abcdefghijklmnop.part", 'p');
file_put_contents("$scratch/sw/.wpl7-upload-notes.part", 'n');
foreach (['.wpl7-copy.0123456789ab', '.wpl7-copy.notes', '.wpl7-upload-abcdefghijklmnop.part', '.wpl7-upload-notes.part'] as $n) {
    touch("$scratch/sw/$n", time() - 2 * 86400);
}
$GLOBALS['wpdb'] = (object) ['prefix' => 'wp_'];
$private('WPL7_Connect_Files', 'sweep_copies')("$scratch/sw", microtime(true) + 5);
$private('WPL7_Connect_Files', 'sweep_parts')("$scratch/sw");
unset($GLOBALS['wpdb']);
same(array_values(array_diff(scandir("$scratch/sw"), ['.', '..'])), ['.wpl7-copy.notes', '.wpl7-upload-notes.part'], 'files: sweeps take only the names the plugin makes');
shell_exec('rm -rf ' . escapeshellarg($scratch));

// An archive's own names must fit together before anything is extracted; an archive holds no more
// entries, folders counted, than an extraction takes.
same(WPL7_Connect_Zip::clashes([[0, 'one', false, 1], [1, 'one/two', false, 1]]), ['one (a file, and a folder of other entries)'], 'zip: a file another entry needs as its folder');
same(WPL7_Connect_Zip::clashes([[0, 'x/y', false, 1], [1, 'x/y', true, 0]]), ['x/y (a file, and a folder of other entries)'], 'zip: a file that is also a folder entry');
same(WPL7_Connect_Zip::clashes([[0, 'a/b', false, 1], [1, 'a/b', false, 1]]), ['a/b (twice in the archive)'], 'zip: a file named twice');
same(WPL7_Connect_Zip::clashes([[0, 'a', true, 0], [1, 'a', true, 0], [2, 'a/b', false, 1], [3, 'c', false, 1], [4, '7', false, 1]]), [], 'zip: folders may repeat, and names that fit pass');
$one_more = $private('WPL7_Connect_Zip', 'one_more');
$room = function ($stats) use ($one_more) {
    try {
        $one_more($stats);
        return 'room';
    } catch (WPL7_Connect_Error $e) {
        return $e->fields['reason'];
    }
};
same([$room(['files' => 99998, 'folders' => 1]), $room(['files' => 99999, 'folders' => 1]), $room(['files' => 0, 'folders' => 100000])], ['room', 'too_large', 'too_large'], 'zip: compress counts folders toward the entries an extraction takes');

// Rows within the answer's bytes, as their JSON measures: a first row cut until it fits, or none.
$fit = $private('WPL7_Connect_Db', 'fit');
$wide = [str_repeat("\x01", 300000), str_repeat('é', 100000), 'short'];
$fitted = $fit($wide, [false, false, false], 0, 262144, true);
same(is_array($fitted) && $fitted[1] <= 262144 && strlen(json_encode($fitted[0], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)) + 1 === $fitted[1], true, 'db: a wide first row is cut to fit the answer, as its JSON measures');
same(is_array($fitted) ? $fitted[0][2] : null, 'short', 'db: its short values whole');
same($fit($wide, [false, false, false], 0, 262144, false), null, 'db: a later row that does not fit ends the result');
same($fit(['a', 'b'], [false, false], 0, 0, true), null, 'db: no room left, no first row either');
same($fit(['a', 'b'], [false, false], 0, 40, true), [['a', 'b'], 10], 'db: a row that fits comes whole');
same($fit([str_repeat('x', 5000)], [true], 0, 1000, true)[0][0]['n'], 5000, 'db: a cut value says its whole length');

// Statements that could reach the database server's files, refused where the user holds FILE.
foreach ([
    "SELECT * FROM wp_users INTO OUTFILE '/var/www/html/x.php'" => true,
    "SELECT 1 INTO/**/dumpfile '/tmp/x'" => true,
    "SELECT LOAD_FILE('/etc/passwd')" => true,
    "/*!50000 SELECT 1 INTO OUTFILE '/tmp/x' */" => true,
    "LOAD DATA INFILE '/etc/passwd' INTO TABLE t" => true,
    "  /* first */ -- and\n  load xml infile 'x' into table t" => true,
    "PREPARE s FROM @q" => true,
    "EXECUTE IMMEDIATE CONCAT('SELECT LOAD', '_FILE(1)')" => true,
    "SELECT option_value FROM wp_options WHERE option_name = 'data_load'" => false,
    "UPDATE wp_posts SET post_content = 'We load the data' WHERE ID = 1" => false,
    "SELECT 1 INTO @x" => false,
    "SELECT '<?php' INTO/*!50000OUTFILE*/'/var/www/x.php'" => true,
    "SELECT /*!50000LOAD_FILE*/('/etc/passwd')" => true,
    "/*!LOAD DATA INFILE '/etc/passwd' INTO TABLE t */" => true,
    "/*M!100000PREPARE*/ s FROM @q" => true,
    "SELECT 1 /*!40101 , 2 */" => true,
] as $sql => $touches) {
    same(WPL7_Connect_Db::touches_files(str_replace('\\n', "\n", $sql)), $touches, 'db: files reached by ' . json_encode($sql));
}

// -- Small helpers ----------------------------------------------------------------------------

same(WPL7_Connect_Plugin::cut('abcdef', 3), 'abc', 'cut: characters');
same(WPL7_Connect_Plugin::cut('ééé', 2), 'éé', 'cut: on a character');
same(WPL7_Connect_Plugin::cut_bytes('aé', 2), 'a', 'cut by bytes: never inside a character');
same(WPL7_Connect_Plugin::cut_bytes("a\xff", 10), "a\xEF\xBF\xBD", 'cut by bytes: valid UTF-8');
same(WPL7_Connect_Updates::inside('/srv/www/wp-content/wpl7-rollback/x', '/srv/www/wp-content/wpl7-rollback'), true, 'inside: below');
same(WPL7_Connect_Updates::inside('/srv/www/wp-content/wpl7-rollbackx', '/srv/www/wp-content/wpl7-rollback'), false, 'inside: a sibling with the same start');
same(WPL7_Connect_Updates::inside('/srv/www/wp-content/wpl7-rollback/../plugins', '/srv/www/wp-content/wpl7-rollback'), false, 'inside: not through ..');
same(WPL7_Connect_Info::server_label('5.5.5-10.4.32-MariaDB'), 'MariaDB 10.4.32', 'server label');
same(WPL7_Connect_Inventory::normal_version('7.1'), '7.1.0', 'versions: 7.1 is 7.1.0');

foreach ([
    'https://panel.example.com/' => 'https://panel.example.com',
    'https://Panel.Example.COM/sub/' => 'https://panel.example.com/sub',
    'ftp://panel.example.com' => null,
    'https://user:pass@panel.example.com' => null,
    'https://panel.example.com/?a=1' => null,
    'panel.example.com' => null,
] as $url => $want) {
    same(WPL7_Connect_Plugin::panel_url($url), $want, "panel address: $url");
}
foreach (['127.0.0.1' => true, '10.1.2.3' => true, '172.16.0.1' => true, '172.32.0.1' => false, '192.168.65.254' => true,
    '203.0.113.5' => false, '::1' => true, 'fd00::1' => true, 'fe80::1' => false, '::ffff:127.0.0.1' => true, '::ffff:8.8.8.8' => false] as $ip => $local) {
    same(WPL7_Connect_Plugin::local_ip((string) $ip), $local, "loopback or private: $ip");
}
$resolve = function ($host) {
    $names = ['host.docker.internal' => ['192.168.65.254'], 'mixed.example' => ['10.0.0.5', '203.0.113.7']];
    return isset($names[$host]) ? $names[$host] : [];
};
foreach ([
    'https://panel.example.com' => true,
    'http://panel.example.com' => false,
    'http://host.docker.internal:18080' => true,
    'http://mixed.example' => false,
    'http://localhost:3000' => true,
    'http://[::1]:8080' => true,
    'http://198.51.100.10' => false,
] as $url => $allowed) {
    same(WPL7_Connect_Plugin::panel_allowed($url, $resolve), $allowed, "the token may go to $url");
}
same(preg_match(WPL7_Connect_Plugin::CODE_RE, str_repeat('a', 43) . '.' . $vectors['keyPair']['publicKey']), 1, 'a connection code is the token and the key');
same(preg_match(WPL7_Connect_Plugin::CODE_RE, str_repeat('a', 43) . $vectors['keyPair']['publicKey']), 0, 'a connection code has its dot');

// -- The result -------------------------------------------------------------------------------

foreach ($failures as $failure) {
    echo "FAIL $failure\n";
}
printf("%d checks, %d failed (PHP %s, sodium %s)\n", $checks, count($failures), PHP_VERSION,
    extension_loaded('sodium') ? 'native' : 'sodium_compat');
exit($failures ? 1 : 0);
