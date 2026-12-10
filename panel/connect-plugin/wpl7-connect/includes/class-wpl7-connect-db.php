<?php
defined('ABSPATH') || exit;

/**
 * The site's database, for the panel's database browser (docs/internal/connect-protocol.md,
 * Database): what it is (`db_info`), and statements run in order on one connection (`db_query`).
 *
 * The panel builds the statements - the same SQL it sends to a database it hosts - with its values
 * escaped as mysqli_real_escape_string escapes them on a utf8mb4 connection. So every batch runs on
 * a connection of its own, opened with WordPress's settings from wp-config.php: utf8mb4, and
 * NO_BACKSLASH_ESCAPES taken out of its sql_mode, without which that escaping would not hold.
 * WordPress's own connection is never used: a statement's `USE` or `SET` must not follow WordPress
 * through the rest of the request. LOAD DATA LOCAL is off: nothing a statement says reads this
 * server's files.
 *
 * A statement may run for `time_s` (MariaDB's max_statement_time; MySQL's max_execution_time,
 * which bounds SELECT only: the panel stops the rest with `db_kill`). The limit is set once, before
 * the batch, so each statement sees what the one before it left (ROW_COUNT(), SHOW WARNINGS).
 * Rows are read one at a time and cut at `max_rows`, and at `max_bytes` for the answer, checked
 * before a row is added; a value longer than `max_cell` comes cut, with its length. A result cut
 * short is stopped on the server (KILL QUERY, from a second connection), and the batch ends there.
 *
 * Where the site's database user holds the FILE privilege, SQL could read and write the database
 * server's own files (INTO OUTFILE, LOAD_FILE(), LOAD DATA) - past the WordPress folder the Files
 * actions keep to, and past DISALLOW_FILE_MODS. On such a site a statement that could do that, or
 * build one at run time (PREPARE, EXECUTE), is refused before it runs.
 */
final class WPL7_Connect_Db
{
    const MAX_STATEMENTS = 1000;
    const MAX_ROWS = 5000;
    const MAX_TIME = 900;
    const MAX_ANSWER = 16777216;
    /** Column types whose values are bytes when their character set is binary (63). */
    const STRINGS = [15, 16, 249, 250, 251, 252, 253, 254, 255];

    /**
     * Whether a statement could reach the database server's files, or run one that does: read
     * conservatively, on the text as it is, comments and strings included. A comment the server
     * runs as code (one opening with slash, star and !, or MariaDB's slash, star, M and !) could
     * hide any of it, so it counts whole; the words count anywhere, even inside another word: the
     * version number such a comment starts with leaves no word boundary before one. LOAD DATA and
     * LOAD XML are statements of their own, which no routine may hold.
     */
    public static function touches_files($sql)
    {
        if (preg_match('~/\*M?!~', $sql) || preg_match('/OUTFILE|DUMPFILE|LOAD_FILE|PREPARE|EXECUTE/i', $sql)) {
            return true;
        }
        $head = preg_replace('~^(?:\s+|/\*.*?\*/|(?:--|#)[^\n]*(?:\n|$))*~s', '', $sql);
        return preg_match('/^LOAD\b/i', (string) $head) === 1;
    }

    /** Whether the connection's user holds the FILE privilege: as information_schema shows it its own. */
    private static function file_privilege($link)
    {
        $res = @mysqli_query($link, "SELECT COUNT(*) FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE = 'FILE'");
        $row = $res instanceof mysqli_result ? mysqli_fetch_row($res) : null;
        if ($res instanceof mysqli_result) {
            mysqli_free_result($res);
        }
        // Not known is as good as held: the refusal costs a statement, the other way a file.
        return !is_array($row) || (int) $row[0] > 0;
    }

    /** `db_info`: {}. What the database is, or why it cannot be reached (`problem`). */
    public static function info_action()
    {
        global $wpdb;
        $out = [
            'name' => defined('DB_NAME') ? WPL7_Connect_Plugin::utf8_display((string) DB_NAME) : null,
            'server' => null,
            'prefix' => WPL7_Connect_Plugin::utf8_display((string) $wpdb->prefix),
            'charset' => WPL7_Connect_Plugin::utf8_display((string) $wpdb->charset),
            'collation' => WPL7_Connect_Plugin::utf8_display((string) $wpdb->collate),
            'problem' => null,
        ];
        $mode = self::quiet();
        try {
            $link = self::connect(10);
            $out['server'] = self::server_name($link);
            mysqli_close($link);
        } catch (WPL7_Connect_Error $e) {
            $out['problem'] = isset($e->fields['message']) ? $e->fields['message'] : 'The database cannot be reached.';
        } finally {
            self::loud($mode);
        }
        return $out;
    }

    /**
     * `db_query`: { database, statements, op?, max_rows?, max_bytes?, max_cell?, time_s?,
     * lock_wait_s?, transaction? }. Each statement in turn, stopping at the first that fails. With
     * `transaction`, all of them in one, rolled back when one fails. A batch that changes something
     * carries an `op`, and runs once (WPL7_Connect_Ops). `database` is the one the panel means: a
     * batch for another one than the connection is on (wp-config.php changed since the panel
     * asked) runs nothing.
     */
    public static function query_action($params, $limits, $deadline)
    {
        $statements = isset($params['statements']) ? $params['statements'] : null;
        if (!is_array($statements) || $statements === [] || count($statements) > self::MAX_STATEMENTS || array_values($statements) !== $statements) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'statements']);
        }
        foreach ($statements as $sql) {
            if (!is_string($sql) || trim($sql) === '') {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'statements']);
            }
        }
        $database = isset($params['database']) ? $params['database'] : null;
        if (!is_string($database) || $database === '') {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'database']);
        }
        $op = WPL7_Connect_Ops::param($params, false);
        $opts = [
            'database' => $database,
            'op' => $op,
            'max_rows' => self::int($params, 'max_rows', 1, self::MAX_ROWS, 1000),
            'max_bytes' => self::int($params, 'max_bytes', 1024, self::MAX_ANSWER, $limits['max_bytes']),
            'max_cell' => self::int($params, 'max_cell', 0, self::MAX_ANSWER, 0),
            'time_s' => self::int($params, 'time_s', 1, self::MAX_TIME, 30),
            'lock_wait_s' => self::int($params, 'lock_wait_s', 1, 3600, 0),
            'transaction' => isset($params['transaction']) && $params['transaction'] === true,
        ];
        // As long as asked, where the host lets PHP run that long; else what the request has left.
        $left = (int) floor($deadline - microtime(true));
        if ($opts['time_s'] > $left && !WPL7_Connect_Server::long_request($opts['time_s'] + 30)) {
            $opts['time_s'] = max(1, $left - 1);
        }
        $run = function () use ($statements, $opts) {
            return WPL7_Connect_Server::json(200, self::run($statements, $opts));
        };
        if ($op === null) {
            return $run();
        }
        return WPL7_Connect_Ops::run($op, WPL7_Connect_Ops::op_lock($op), $deadline, $run);
    }

    private static function int($params, $key, $min, $max, $default)
    {
        if (!array_key_exists($key, $params)) {
            return $default;
        }
        $v = $params[$key];
        if (!is_int($v) || $v < $min || $v > $max) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
        }
        return $v;
    }

    /** mysqli's errors as return values while this runs: PHP 8.1 made them exceptions by default. */
    private static function quiet()
    {
        if (!class_exists('mysqli_driver')) {
            return null;
        }
        $driver = new mysqli_driver();
        $mode = $driver->report_mode;
        mysqli_report(MYSQLI_REPORT_OFF);
        return $mode;
    }

    private static function loud($mode)
    {
        if ($mode !== null) {
            mysqli_report($mode);
        }
    }

    private static function fail($message)
    {
        throw new WPL7_Connect_Error(409, 'database', ['message' => WPL7_Connect_Plugin::cut($message, 1000)]);
    }

    /** A connection of its own, as wpdb::db_connect() opens WordPress's. */
    private static function connect($timeout)
    {
        global $wpdb;
        if (!function_exists('mysqli_init')) {
            self::fail("This site's PHP has no mysqli.");
        }
        if (!isset($wpdb->dbh) || !($wpdb->dbh instanceof mysqli)) {
            self::fail("This site's database is not MySQL or MariaDB reached through mysqli: a database drop-in replaces it.");
        }
        if (!defined('DB_HOST') || !defined('DB_USER') || !defined('DB_PASSWORD') || !defined('DB_NAME')) {
            self::fail('wp-config.php does not define the database settings.');
        }
        $host = DB_HOST;
        $port = null;
        $socket = null;
        if (method_exists($wpdb, 'parse_db_host')) {
            $parsed = $wpdb->parse_db_host(DB_HOST);
            if (is_array($parsed)) {
                list($host, $port, $socket, $ipv6) = $parsed;
                if ($ipv6 && extension_loaded('mysqlnd')) {
                    $host = '[' . $host . ']';
                }
            }
        }
        $link = mysqli_init();
        if (!$link) {
            self::fail('mysqli could not start a connection.');
        }
        @mysqli_options($link, MYSQLI_OPT_CONNECT_TIMEOUT, $timeout);
        if (defined('MYSQLI_OPT_LOCAL_INFILE')) {
            @mysqli_options($link, MYSQLI_OPT_LOCAL_INFILE, 0);
        }
        // CLIENT_FOUND_ROWS: an UPDATE counts the rows it found, as the panel's own connections do, so
        // 0 means no row had the key rather than that nothing changed.
        $flags = (defined('MYSQL_CLIENT_FLAGS') ? MYSQL_CLIENT_FLAGS : 0) | (defined('MYSQLI_CLIENT_FOUND_ROWS') ? MYSQLI_CLIENT_FOUND_ROWS : 2);
        try {
            $ok = @mysqli_real_connect($link, $host, DB_USER, DB_PASSWORD, null, $port, $socket, $flags);
        } catch (Throwable $e) {
            $ok = false;
        }
        if (!$ok) {
            self::fail('Could not connect to the database: ' . (mysqli_connect_error() ?: 'no reason given'));
        }
        if (!@mysqli_set_charset($link, 'utf8mb4')) {
            mysqli_close($link);
            self::fail('The database does not speak utf8mb4.');
        }
        if (!@mysqli_select_db($link, DB_NAME)) {
            $why = mysqli_error($link);
            mysqli_close($link);
            self::fail('Could not open the database: ' . $why);
        }
        // The panel's escaping holds only while a backslash escapes.
        @mysqli_query($link, "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','))");
        $res = @mysqli_query($link, 'SELECT @@SESSION.sql_mode');
        $row = $res instanceof mysqli_result ? mysqli_fetch_row($res) : null;
        if ($res instanceof mysqli_result) {
            mysqli_free_result($res);
        }
        if (!is_array($row) || stripos((string) $row[0], 'NO_BACKSLASH_ESCAPES') !== false) {
            mysqli_close($link);
            self::fail('The database session keeps NO_BACKSLASH_ESCAPES.');
        }
        return $link;
    }

    /** The database the connection is on, as `db_info` names it. */
    private static function database_name($link)
    {
        $res = @mysqli_query($link, 'SELECT DATABASE()');
        $row = $res instanceof mysqli_result ? mysqli_fetch_row($res) : null;
        if ($res instanceof mysqli_result) {
            mysqli_free_result($res);
        }
        return is_array($row) ? WPL7_Connect_Plugin::utf8_display((string) $row[0]) : '';
    }

    /** "MariaDB 11.4.4" or "MySQL 8.0.40", from VERSION(). */
    private static function server_name($link)
    {
        $res = @mysqli_query($link, 'SELECT VERSION()');
        $row = $res instanceof mysqli_result ? mysqli_fetch_row($res) : null;
        if ($res instanceof mysqli_result) {
            mysqli_free_result($res);
        }
        $version = is_array($row) ? (string) $row[0] : '';
        $number = preg_match('/^(\d+\.\d+\.\d+)/', $version, $m) ? $m[1] : $version;
        return WPL7_Connect_Plugin::utf8_display((stripos($version, 'mariadb') !== false ? 'MariaDB ' : 'MySQL ') . $number);
    }

    /** The statement time limit, as the server takes it. Best effort on a server that has neither. */
    private static function limit_time($link, $mariadb, $seconds)
    {
        if ($mariadb) {
            @mysqli_query($link, 'SET SESSION max_statement_time = ' . (int) $seconds);
        } else {
            @mysqli_query($link, 'SET SESSION max_execution_time = ' . ((int) $seconds * 1000));
        }
    }

    private static function run($statements, $opts)
    {
        $started = microtime(true);
        $mode = self::quiet();
        $link = null;
        try {
            $link = self::connect(10);
            $on = self::database_name($link);
            if ($on !== $opts['database']) {
                self::fail('The site uses another database now (' . $on . '): reload the page.');
            }
            $mariadb = stripos(self::server_name($link), 'MariaDB') === 0;
            if ($opts['lock_wait_s'] > 0) {
                @mysqli_query($link, 'SET SESSION lock_wait_timeout = ' . (int) $opts['lock_wait_s']);
                @mysqli_query($link, 'SET SESSION innodb_lock_wait_timeout = ' . (int) $opts['lock_wait_s']);
            }
            $thread = (int) mysqli_thread_id($link);
            if ($opts['op'] !== null) {
                // What `db_kill` stops, while this runs.
                WPL7_Connect_Ops::note($opts['op'], ['thread' => $thread]);
            }
            $guard = self::file_privilege($link);
            self::limit_time($link, $mariadb, $opts['time_s']);
            $results = [];
            $state = ['bytes' => 0, 'stop' => false, 'failed' => false];
            if ($opts['transaction'] && !@mysqli_query($link, 'START TRANSACTION')) {
                $results[] = self::error($link);
                $state['failed'] = true;
            }
            foreach ($statements as $sql) {
                if ($state['failed'] || $state['stop']) {
                    break;
                }
                if ($guard && self::touches_files($sql)) {
                    $results[] = ['kind' => 'error', 'errno' => 0, 'sqlstate' => 'HY000', 'message' => "WPL7 Connect does not run this here: the site's database "
                        . "user may read and write the database server's files, and this statement could (INTO OUTFILE, LOAD_FILE, LOAD DATA, PREPARE, EXECUTE, or a /*! comment)."];
                    $state['failed'] = true;
                    break;
                }
                self::statement($link, $sql, $thread, $opts, $results, $state);
                // A statement that changed the limit for its session gets it back for the next one.
                if (preg_match('/max_(?:statement|execution)_time/i', $sql)) {
                    self::limit_time($link, $mariadb, $opts['time_s']);
                }
            }
            $kept = false;
            if ($opts['transaction']) {
                if ($state['failed'] || $state['stop']) {
                    @mysqli_query($link, 'ROLLBACK');
                    $kept = self::rollback_incomplete($link);
                } elseif (!@mysqli_query($link, 'COMMIT')) {
                    $results[] = self::error($link);
                }
            }
        } finally {
            if ($link) {
                @mysqli_close($link);
            }
            self::loud($mode);
        }
        $out = ['results' => $results, 'ms' => (int) round((microtime(true) - $started) * 1000)];
        if ($kept) {
            // A table without transactions (MyISAM, Aria, MEMORY) keeps what the statements did.
            $out['rolled_back'] = false;
        }
        return $out;
    }

    /** Whether the server said the ROLLBACK just run could not undo everything (1196: a table without transactions). */
    private static function rollback_incomplete($link)
    {
        if ((int) mysqli_warning_count($link) === 0) {
            return false;
        }
        $res = @mysqli_query($link, 'SHOW WARNINGS');
        if (!($res instanceof mysqli_result)) {
            return false;
        }
        $found = false;
        while (is_array($row = mysqli_fetch_row($res))) {
            $found = $found || (int) $row[1] === 1196;
        }
        mysqli_free_result($res);
        return $found;
    }

    /** One statement, and every result it gives (a CALL may give several). */
    private static function statement($link, $sql, $thread, $opts, &$results, &$state)
    {
        $t0 = microtime(true);
        if (!@mysqli_real_query($link, $sql)) {
            $results[] = self::error($link);
            $state['failed'] = true;
            return;
        }
        for (;;) {
            if (mysqli_field_count($link) > 0) {
                $res = @mysqli_use_result($link);
                if (!$res) {
                    $results[] = self::error($link);
                    $state['failed'] = true;
                    return;
                }
                $rows = self::rows($link, $res, $thread, $opts, $state, $t0);
                // Stopped or failed while its rows were read: the error is its result, in their
                // place. MariaDB sends a SELECT's columns before it runs, so a KILL lands here.
                $results[] = $state['failed'] ? $state['error'] : $rows;
                if ($state['stop'] || $state['failed']) {
                    return;
                }
            } else {
                $results[] = [
                    'kind' => 'ok',
                    'affected' => (int) mysqli_affected_rows($link),
                    'insert_id' => (string) mysqli_insert_id($link),
                    'info' => WPL7_Connect_Plugin::utf8_display((string) mysqli_info($link)),
                    'warnings' => (int) mysqli_warning_count($link),
                    'ms' => (int) round((microtime(true) - $t0) * 1000),
                ];
            }
            if (!mysqli_more_results($link)) {
                return;
            }
            $t0 = microtime(true);
            if (!@mysqli_next_result($link)) {
                $results[] = self::error($link);
                $state['failed'] = true;
                return;
            }
        }
    }

    /**
     * A result's rows, read one at a time: binary values (and text that is not UTF-8) as base64 in
     * `{"x": …}`; a value over `max_cell` bytes cut, with its whole length: `{"c": …, "n": …}` for
     * text, `{"x": …, "n": …}` for bytes. Cut at max_rows, or before a row would take the answer past
     * max_bytes, as its JSON measures - a result's first row has its values cut until it fits, if
     * anything of it can - and the rest is then stopped on the server, and the batch ends.
     */
    private static function rows($link, $res, $thread, $opts, &$state, $t0)
    {
        $columns = [];
        $binary = [];
        foreach ((array) mysqli_fetch_fields($res) as $i => $f) {
            $columns[] = [
                'name' => WPL7_Connect_Plugin::utf8_display((string) $f->name),
                'type' => (int) $f->type,
                'charset' => (int) $f->charsetnr,
                'flags' => (int) $f->flags,
                'length' => (int) $f->length,
            ];
            $binary[$i] = ((int) $f->charsetnr === 63 && in_array((int) $f->type, self::STRINGS, true)) || (int) $f->type === 16 || (int) $f->type === 255;
        }
        $rows = [];
        $truncated = false;
        while (true) {
            $row = mysqli_fetch_row($res);
            if (!is_array($row)) {
                break;
            }
            if (count($rows) >= $opts['max_rows']) {
                $truncated = true;
                break;
            }
            $fit = self::fit($row, $binary, $opts['max_cell'], $opts['max_bytes'] - $state['bytes'], $rows === []);
            if ($fit === null) {
                $truncated = true;
                break;
            }
            $rows[] = $fit[0];
            $state['bytes'] += $fit[1];
        }
        if ($truncated) {
            // Reading the rest would take as long as sending it: the server stops it instead.
            self::kill($thread);
            $state['stop'] = true;
        } elseif (mysqli_errno($link) !== 0) {
            // Cut off while it was being sent: its time limit, or the server going away.
            $state['failed'] = true;
            $state['error'] = self::error($link);
        }
        mysqli_free_result($res);
        return ['kind' => 'rows', 'columns' => $columns, 'rows' => $rows, 'truncated' => $truncated, 'ms' => (int) round((microtime(true) - $t0) * 1000)];
    }

    /**
     * A row's cells and the bytes they take in the answer, when they fit in $room: whole, or - a
     * result's first row, which would otherwise show nothing - with its values cut until they do.
     * Null when they do not.
     */
    private static function fit($row, $binary, $max_cell, $room, $first)
    {
        if ($room <= 0) {
            return null;
        }
        // Encoded whole only when it could fit: a value of hundreds of megabytes is not copied twice for nothing.
        if (self::least($row, $binary, $max_cell) <= $room) {
            $whole = self::cells($row, $binary, $max_cell);
            if ($whole[1] <= $room) {
                return $whole;
            }
        }
        if (!$first) {
            return null;
        }
        $n = max(1, count($row));
        // base64 takes 4/3 of what it carries, and each cell some JSON around it.
        $cap = (int) floor(($room - 24 * $n) / $n * 3 / 4);
        if ($max_cell > 0) {
            $cap = min($cap, $max_cell);
        }
        for (; $cap >= 16; $cap = (int) floor($cap / 2)) {
            $cut = self::cells($row, $binary, $cap);
            if ($cut[1] <= $room) {
                return $cut;
            }
        }
        return null;
    }

    /** The fewest bytes a row's cells can take as JSON: what self::cells() returns is never less. */
    private static function least($row, $binary, $cap)
    {
        $n = 2;
        foreach ($row as $i => $v) {
            $length = $v === null ? 4 : strlen((string) $v);
            if ($cap > 0) {
                $length = min($length, $cap);
            }
            $n += ($v !== null && $binary[$i] ? (int) ceil($length * 4 / 3) : $length) + 1;
        }
        return $n;
    }

    /** One row's cells, and the bytes of the answer they take: their JSON, and the comma after it. */
    private static function cells($row, $binary, $cap)
    {
        $cells = [];
        foreach ($row as $i => $v) {
            if ($v === null) {
                $cells[] = null;
                continue;
            }
            $v = (string) $v;
            $length = strlen($v);
            $bytes = $binary[$i] || !WPL7_Connect_Plugin::is_utf8($v);
            if ($cap > 0 && $length > $cap) {
                $part = $bytes ? substr($v, 0, $cap) : WPL7_Connect_Plugin::cut_bytes($v, $cap);
                $cells[] = $bytes ? ['x' => base64_encode($part), 'n' => $length] : ['c' => $part, 'n' => $length];
            } elseif ($bytes) {
                $cells[] = ['x' => base64_encode($v)];
            } else {
                $cells[] = $v;
            }
        }
        // As WPL7_Connect_Server::json() writes it.
        $json = json_encode($cells, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        return [$cells, $json === false ? PHP_INT_MAX : strlen($json) + 1];
    }

    private static function error($link)
    {
        return [
            'kind' => 'error',
            'errno' => (int) mysqli_errno($link),
            'sqlstate' => (string) mysqli_sqlstate($link),
            'message' => WPL7_Connect_Plugin::utf8_display((string) mysqli_error($link)),
        ];
    }

    /**
     * `db_kill`: { op }. Stops the statement the batch of that op runs now (KILL QUERY on the
     * connection the batch noted), as a user may stop its own: the panel's Cancel, and its limit on
     * a statement that MySQL's own limit does not bound. `killed` true only when the database
     * server took the KILL for a connection running a statement; false when nothing of that op runs
     * (no connection noted, an idle or closed one) or the server refused.
     */
    public static function kill_action($params)
    {
        $op = WPL7_Connect_Ops::param($params);
        $running = WPL7_Connect_Ops::running($op);
        $thread = is_array($running) && isset($running['thread']) ? (int) $running['thread'] : 0;
        if ($thread < 1) {
            return ['killed' => false];
        }
        $mode = self::quiet();
        try {
            return ['killed' => self::kill($thread, true)];
        } finally {
            self::loud($mode);
        }
    }

    /**
     * KILL QUERY for a connection of this site's, from a second one: whether the server took it.
     * With $running, only while that connection runs a statement, as information_schema's
     * PROCESSLIST shows a user its own: an idle one has nothing to stop.
     */
    private static function kill($thread, $running = false)
    {
        if ($thread < 1) {
            return false;
        }
        try {
            $link = self::connect(5);
        } catch (Throwable $e) {
            // Freeing the result then reads the rest of it: slower, and the same.
            return false;
        }
        try {
            if ($running) {
                $res = @mysqli_query($link, 'SELECT COMMAND FROM information_schema.PROCESSLIST WHERE ID = ' . (int) $thread);
                if ($res instanceof mysqli_result) {
                    $row = mysqli_fetch_row($res);
                    mysqli_free_result($res);
                    if (!is_array($row) || $row[0] === 'Sleep') {
                        return false;
                    }
                }
            }
            return @mysqli_query($link, 'KILL QUERY ' . (int) $thread) === true;
        } finally {
            @mysqli_close($link);
        }
    }
}
