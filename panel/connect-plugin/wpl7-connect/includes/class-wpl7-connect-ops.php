<?php
defined('ABSPATH') || exit;

/**
 * Changes the panel asks for exactly once (docs/internal/connect-protocol.md, Changes and their
 * ops). The panel's client sends a request again when it heard no answer - a gateway gave up, a
 * connection dropped - and by then the change may well have been made. So every change carries an
 * `op`, the panel's id for it, and its answer is kept for ten minutes after the change ends: the
 * same op again gets the same answer, and nothing runs twice. A change still running holds a named lock that the request
 * repeating it waits for. A change is marked started before it runs: one whose request PHP stopped
 * before it answered (its time or memory limit) leaves the mark, and the same op again is told the
 * outcome is not known rather than run a second time.
 *
 * The locks are MySQL's GET_LOCK, on WordPress's own connection: held until the request ends
 * whatever happens to PHP, and shared by every PHP worker of the site. A server that cannot lock
 * (a database drop-in that is not MySQL) leaves the change unlocked, as it was before.
 */
final class WPL7_Connect_Ops
{
    const OP_RE = '/^[a-z0-9]{16,64}$/D';
    /** How long an answer is kept for the request that repeats it, from when the change ended. */
    const KEEP = 600;
    /**
     * How long the mark of a change that is running is kept: past the longest a change may run (a
     * statement's 15 minutes) and the panel's retries after it, so a repeat never finds it gone and
     * runs the change again, and `db_kill` still finds the statement's connection.
     */
    const RUNNING = 3600;
    /** Answers larger than this are not kept whole: a repeat learns only that the change was made. */
    const KEEP_BYTES = 262144;
    const PREFIX = 'wpl7_connect_did_';
    /** The named locks this request holds. */
    private static $held = [];

    /** The `op` parameter: null when absent; a malformed one is refused. */
    public static function param($params, $required = true)
    {
        if (!array_key_exists('op', $params)) {
            if ($required) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'op']);
            }
            return null;
        }
        $op = $params['op'];
        if (!is_string($op) || !preg_match(self::OP_RE, $op)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'op']);
        }
        return $op;
    }

    /**
     * The lock every change to the site's files takes: one at a time, so a change that checks a
     * file and then replaces it sees no other change of the panel's in between. Per database,
     * table prefix and folder, because lock names are the database server's, shared by every site
     * on it.
     */
    public static function files_lock()
    {
        global $wpdb;
        return 'wpl7c_fs_' . substr(md5((defined('DB_NAME') ? DB_NAME : '') . '|' . $wpdb->prefix . '|' . ABSPATH), 0, 24);
    }

    /** The lock of one op of the database, which runs beside other ones. */
    public static function op_lock($op)
    {
        global $wpdb;
        return 'wpl7c_op_' . substr(md5((defined('DB_NAME') ? DB_NAME : '') . '|' . $wpdb->prefix . '|' . $op), 0, 24);
    }

    /**
     * Runs $work under $lock, once per op: an op answered before gets its answer again. $work
     * returns a response (WPL7_Connect_Server::json or raw). An error it throws is not kept: it
     * changed nothing, and the repeat may as well try again.
     *
     * @param string|null $op
     * @param string|null $lock
     * @param float $deadline when waiting for the lock must give up
     * @param callable $work
     */
    public static function run($op, $lock, $deadline, $work)
    {
        $locked = $lock !== null ? self::lock($lock, $deadline) : false;
        try {
            if ($op !== null) {
                $kept = get_transient(self::PREFIX . $op);
                if (is_array($kept) && isset($kept['status'])) {
                    return self::replay($kept);
                }
                if (is_array($kept) && isset($kept['running'])) {
                    return WPL7_Connect_Server::json(409, ['error' => [
                        'code' => 'op_unknown',
                        'detail' => 'The change started and its request stopped before it answered: it may or may not have been made.',
                    ]]);
                }
                set_transient(self::PREFIX . $op, ['running' => time()], self::RUNNING);
            }
            try {
                $response = call_user_func($work);
            } catch (Throwable $e) {
                // A refusal changed nothing: the same op may run again.
                if ($op !== null) {
                    delete_transient(self::PREFIX . $op);
                }
                throw $e;
            }
            if ($op !== null) {
                self::keep($op, $response);
            }
            return $response;
        } finally {
            if ($locked) {
                self::unlock($lock);
            }
        }
    }

    /** Adds to the mark of a change that is running (the database connection a statement runs on). */
    public static function note($op, $fields)
    {
        $kept = get_transient(self::PREFIX . $op);
        if (is_array($kept) && isset($kept['running'])) {
            set_transient(self::PREFIX . $op, array_merge($kept, $fields), self::RUNNING);
        }
    }

    /** The mark of a change still running, or null. */
    public static function running($op)
    {
        $kept = get_transient(self::PREFIX . $op);
        return is_array($kept) && isset($kept['running']) ? $kept : null;
    }

    /**
     * Takes a named lock, waiting at most until $deadline (and at least a second). True when held;
     * false where the server cannot lock. A lock that stays taken is a 409 `busy`, which the panel
     * waits out and asks again.
     */
    public static function lock($name, $deadline)
    {
        global $wpdb;
        $wait = max(1, min(30, (int) floor($deadline - microtime(true))));
        $got = $wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s, %d)', $name, $wait));
        if ($got === null) {
            return false;
        }
        if ((string) $got !== '1') {
            throw new WPL7_Connect_Error(409, 'busy', ['detail' => 'Another change of the panel is still running on this site.']);
        }
        self::$held[$name] = true;
        return true;
    }

    /** Whether this request holds the lock $name: while it does, no other change under it runs. */
    public static function holds($name)
    {
        return isset(self::$held[$name]);
    }

    public static function unlock($name)
    {
        unset(self::$held[$name]);
        global $wpdb;
        $wpdb->query($wpdb->prepare('SELECT RELEASE_LOCK(%s)', $name));
    }

    private static function keep($op, $response)
    {
        $body = isset($response['body']) ? (string) $response['body'] : '';
        $status = isset($response['status']) ? (int) $response['status'] : 200;
        if ($status < 200 || $status >= 300) {
            delete_transient(self::PREFIX . $op);
            return;
        }
        $kept = strlen($body) <= self::KEEP_BYTES
            ? ['status' => $status, 'headers' => isset($response['headers']) ? $response['headers'] : [], 'body' => $body]
            : ['status' => $status, 'done' => true];
        set_transient(self::PREFIX . $op, $kept, self::KEEP);
    }

    private static function replay($kept)
    {
        if (!isset($kept['body'])) {
            return WPL7_Connect_Server::json(409, ['error' => [
                'code' => 'op_done',
                'detail' => 'The change was made; its answer was too large to keep.',
            ]]);
        }
        $headers = isset($kept['headers']) && is_array($kept['headers']) ? $kept['headers'] : [];
        $headers['X-WPL7-Replayed'] = '1';
        $data = json_decode((string) $kept['body'], true);
        return ['status' => (int) $kept['status'], 'headers' => $headers, 'body' => (string) $kept['body'], 'data' => $data];
    }
}
