<?php
defined('ABSPATH') || exit;

/**
 * The site's files, for the panel's Files tab and its API (docs/internal/connect-protocol.md, Files):
 * list, read, search and walk them; upload, save, create, move, copy, delete and chmod them. The
 * pure parts (paths, records, cursors, search patterns) are static methods tests/run.php calls
 * without WordPress.
 *
 * What it can do is what this site's own PHP can: it runs as the site's PHP user, with that user's
 * permissions. The folder it works in is WordPress's (ABSPATH), as backups are: every path is
 * relative to it, has no `.` or `..` part, and is resolved before it is used. A link is followed only
 * where it leads inside that folder, so the panel stays on this site and off the other sites an
 * account may hold beside it. That is the panel's own intent, not a wall against this site's PHP,
 * which can do all of this anyway; PHP cannot open a file relative to a folder it checked, so a
 * process that swaps a folder for a link between the check and the write gets nothing it could not
 * do itself.
 *
 * Changes are refused where WordPress forbids file changes (DISALLOW_FILE_MODS), and never touch
 * WPL7 Connect's own files. A file is written beside its target and renamed into place, so a
 * visitor never runs half of one, and PHP's opcode cache is told about every PHP file changed.
 */
final class WPL7_Connect_Files
{
    const LIST_MAX = 10000;
    const WALK_MAX = 5000;
    const WALK_DEFAULT = 1000;
    const BUNDLE_MAX = 500;
    /** Files `fs_bundle` sends whole; larger ones go through `fs_read`. */
    const BUNDLE_FILE_MAX = 1048576;
    const DELETE_MAX = 200;
    const MAX_DEPTH = 48;
    const MAX_REL = 4096;
    const MAX_NAME = 255;
    const UPLOAD_MAX = 2147483648;
    /** PHP files larger than this are not syntax-checked: the tokenizer would need too much memory. */
    const LINT_MAX = 2097152;
    const SEARCH_MAX = 1000;
    /** Files larger than this are left out of a content search. */
    const SEARCH_FILE_MAX = 33554432;
    const SEARCH_PER_FILE = 20;
    /** Bytes of a matching line sent: the part around the match. */
    const SEARCH_LINE = 1000;
    const SEARCH_INCLUDES = 20;
    /** An upload left unfinished this long is swept away by the next upload into its folder. */
    const PART_AGE = 86400;
    /** The panel's own temporary files start with this; nobody makes one through the panel. */
    const RESERVED = '.wpl7-';
    const UPLOAD_ID_RE = '/^[A-Za-z0-9_-]{16,64}$/D';
    const MODE_RE = '/^[0-7]{3,4}$/D';
    /** How long a copy may take where the host lets PHP run that long. */
    const COPY_SECONDS = 25;
    /** How long one delete request works where the host lets PHP run that long; the panel asks again. */
    const DELETE_SECONDS = 25;

    /** Set when an upload's last piece is answered from what was kept: the panel heard nothing the first time. */
    private static $replayed = false;

    /** The actions that change files: each takes the files lock, and all but two an `op`. */
    const CHANGES = ['fs_upload', 'fs_abort', 'fs_mkdir', 'fs_move', 'fs_copy', 'fs_delete', 'fs_chmod', 'fs_extract', 'fs_compress'];

    // -- Pure helpers (tests/run.php) --------------------------------------------------------

    /**
     * A path as the panel names an entry: relative to the site's folder, `/`-separated, '' for the
     * folder itself, no empty, `.` or `..` part, no NUL, at most 4096 bytes and 255 a name.
     */
    public static function rel_ok($rel)
    {
        if (!is_string($rel)) {
            return false;
        }
        if ($rel === '') {
            return true;
        }
        if (strlen($rel) > self::MAX_REL || strpos($rel, "\0") !== false) {
            return false;
        }
        foreach (explode('/', $rel) as $segment) {
            if ($segment === '' || $segment === '.' || $segment === '..' || strlen($segment) > self::MAX_NAME) {
                return false;
            }
        }
        return true;
    }

    /** The folder an entry is in: '' at the top. */
    public static function parent_of($rel)
    {
        $pos = strrpos($rel, '/');
        return $pos === false ? '' : substr($rel, 0, $pos);
    }

    /** An entry's own name. basename() depends on the locale and can cut multibyte names; this does not. */
    public static function name_of($rel)
    {
        $pos = strrpos($rel, '/');
        return $pos === false ? $rel : substr($rel, $pos + 1);
    }

    public static function join($dir, $name)
    {
        return $dir === '' ? $name : $dir . '/' . $name;
    }

    /** Whether $rel is $ancestor or below it ('' is the ancestor of everything). */
    public static function same_or_inside($rel, $ancestor)
    {
        return $ancestor === '' || $rel === $ancestor || strpos($rel, $ancestor . '/') === 0;
    }

    /** A name only the panel's own temporary files have. */
    public static function reserved($name)
    {
        return strncmp($name, self::RESERVED, strlen(self::RESERVED)) === 0;
    }

    /** Permission bits as octal digits, as `stat -c %a` prints them: "644", "2775". */
    public static function mode_text($mode)
    {
        return str_pad(sprintf('%o', ((int) $mode) & 07777), 3, '0', STR_PAD_LEFT);
    }

    /** f, d, l, or o (anything else), from a stat mode. */
    public static function type_of($mode)
    {
        switch (((int) $mode) & 0170000) {
            case 0100000:
                return 'f';
            case 0040000:
                return 'd';
            case 0120000:
                return 'l';
        }
        return 'o';
    }

    /**
     * A walk's place, as the panel carries it between requests: the folders being walked, outer
     * first, each with the next name to look at. The folders' paths travel in base64, because a
     * name need not be UTF-8. Null when it is not one, or not below $base.
     */
    public static function decode_cursor($cursor, $base)
    {
        if (!is_string($cursor) || strlen($cursor) > 400000) {
            return null;
        }
        $frames = json_decode($cursor, true);
        // A search cut short inside a file carries where to go on in it beside the folders (`r`).
        if (is_array($frames) && isset($frames['s'])) {
            $frames = $frames['s'];
        }
        if (!is_array($frames) || $frames === [] || count($frames) > self::MAX_DEPTH + 1 || array_values($frames) !== $frames) {
            return null;
        }
        $out = [];
        foreach ($frames as $i => $frame) {
            if (!is_array($frame) || count($frame) !== 2 || !is_string($frame[0]) || !is_int($frame[1]) || $frame[1] < 0) {
                return null;
            }
            $dir = base64_decode($frame[0], true);
            if (!is_string($dir) || !self::rel_ok($dir) || !self::same_or_inside($dir, $base)) {
                return null;
            }
            // Each folder is inside the one before it, the first is the walk's own.
            if (($i === 0 && $dir !== $base) || ($i > 0 && self::parent_of($dir) !== $out[$i - 1][0])) {
                return null;
            }
            $out[] = [$dir, $frame[1]];
        }
        return $out;
    }

    public static function encode_cursor($stack, $resume = null)
    {
        $frames = [];
        foreach ($stack as $frame) {
            $frames[] = [base64_encode($frame[0]), (int) $frame[1]];
        }
        if ($resume === null) {
            return json_encode($frames);
        }
        return json_encode(['s' => $frames, 'r' => [base64_encode($resume[0]), (int) $resume[1], (int) $resume[2], (int) $resume[3]]]);
    }

    /**
     * Where a search goes on inside a file it was cut short in: [path, byte offset, line, matches
     * so far in it], or null.
     */
    public static function decode_resume($cursor)
    {
        $data = is_string($cursor) ? json_decode($cursor, true) : null;
        $r = is_array($data) && isset($data['r']) ? $data['r'] : null;
        if (!is_array($r) || count($r) !== 4 || !is_string($r[0]) || !is_int($r[1]) || !is_int($r[2]) || !is_int($r[3])
            || $r[1] < 0 || $r[2] < 0 || $r[3] < 0 || $r[3] >= self::SEARCH_PER_FILE) {
            return null;
        }
        $rel = base64_decode($r[0], true);
        return is_string($rel) && self::rel_ok($rel) && $rel !== '' ? [$rel, $r[1], $r[2], $r[3]] : null;
    }

    /**
     * The PCRE a content search runs for $q: a regular expression as typed, or plain text, matched
     * on bytes, without regard to ASCII case unless $case. Null when $q is plain text (strpos does it).
     */
    public static function search_regex($q, $regex, $case)
    {
        if (!$regex) {
            return null;
        }
        return '~' . str_replace('~', '\\~', $q) . '~' . ($case ? '' : 'i');
    }

    /**
     * The part of a long line around a match at byte $at, as displayable UTF-8: at most
     * SEARCH_LINE bytes, with … where it was cut.
     */
    public static function snippet($line, $at)
    {
        if (strlen($line) <= self::SEARCH_LINE) {
            return WPL7_Connect_Plugin::utf8_display($line);
        }
        $start = max(0, (int) $at - 300);
        $part = substr($line, $start, self::SEARCH_LINE);
        return ($start > 0 ? '…' : '') . WPL7_Connect_Plugin::utf8_display($part) . ($start + self::SEARCH_LINE < strlen($line) ? '…' : '');
    }

    /** Whether a name matches one of the `include` globs, as grep's --include matches a file's name. */
    public static function included($name, $globs)
    {
        if (!$globs) {
            return true;
        }
        foreach ($globs as $glob) {
            if (fnmatch($glob, $name)) {
                return true;
            }
        }
        return false;
    }

    // -- The site's folder -------------------------------------------------------------------

    private static function root()
    {
        return WPL7_Connect_Manifest::root();
    }

    private static function abs_of($rel)
    {
        return $rel === '' ? self::root() : self::root() . '/' . $rel;
    }

    /** A failure the panel words for its user, as an HTTP 409: `reason`, and the path it is about. */
    private static function fail($reason, $fields = [])
    {
        throw new WPL7_Connect_Error(409, 'file', array_merge(['reason' => $reason], $fields));
    }

    /**
     * The real path of the folder at $rel, which must be inside the site. A link on the way is
     * followed where it stays inside.
     */
    private static function folder($rel)
    {
        $abs = self::abs_of($rel);
        clearstatcache(true);
        $real = @realpath($abs);
        if ($real === false) {
            self::fail(@lstat($abs) !== false ? 'denied' : 'not_found', ['path' => $rel]);
        }
        if (WPL7_Connect_Manifest::relative($real, self::root()) === null) {
            self::fail('outside', ['path' => $rel]);
        }
        if (!is_dir($real)) {
            self::fail('wrong_type', ['path' => $rel]);
        }
        return $real;
    }

    /**
     * An entry: the folder it is in (resolved, inside the site), its own name, and what is at its
     * place now, never following a link there (`st` is lstat's answer, or false when nothing is).
     */
    private static function entry_at($rel)
    {
        if ($rel === '') {
            $root = self::root();
            return ['rel' => '', 'name' => '', 'parent' => null, 'abs' => $root, 'st' => @lstat($root)];
        }
        $parent = self::folder(self::parent_of($rel));
        $name = self::name_of($rel);
        $abs = $parent . '/' . $name;
        clearstatcache(true, $abs);
        return ['rel' => $rel, 'name' => $name, 'parent' => $parent, 'abs' => $abs, 'st' => @lstat($abs)];
    }

    /** Where reading an entry leads: its own path, or a link's target where that is inside the site. */
    private static function through($e)
    {
        if ($e['st'] === false) {
            self::fail('not_found', ['path' => $e['rel']]);
        }
        if (self::type_of($e['st']['mode']) !== 'l') {
            return $e['abs'];
        }
        $real = @realpath($e['abs']);
        if ($real === false) {
            self::fail('not_found', ['path' => $e['rel']]);
        }
        if (WPL7_Connect_Manifest::relative($real, self::root()) === null) {
            self::fail('outside', ['path' => $e['rel']]);
        }
        return $real;
    }

    /** One entry as the panel lists it, or null when nothing is at $abs. */
    public static function record($abs, $name, $st = null)
    {
        if ($st === null) {
            clearstatcache(true, $abs);
            $st = @lstat($abs);
        }
        if ($st === false) {
            return null;
        }
        $type = self::type_of($st['mode']);
        $rec = [
            'name' => WPL7_Connect_Plugin::utf8_display($name),
            't' => $type,
            's' => (int) $st['size'],
            'm' => (int) $st['mtime'],
            'md' => self::mode_text($st['mode']),
            'u' => (int) $st['uid'],
            'g' => (int) $st['gid'],
            'r' => @is_readable($abs),
            'w' => self::writes_allowed() && @is_writable($abs),
        ];
        if (!WPL7_Connect_Plugin::is_utf8($name)) {
            $rec['nb'] = base64_encode($name);
        }
        if ($type === 'l') {
            $target = self::link_target($abs);
            $rec['l'] = WPL7_Connect_Plugin::utf8_display($target === null ? '' : $target);
            $to = @stat($abs);
            $rec['lt'] = $to === false ? null : self::type_of($to['mode']);
        }
        return $rec;
    }

    /** Whether WordPress lets files change here at all (DISALLOW_FILE_MODS): what `w` says goes with it. */
    private static function writes_allowed()
    {
        static $allowed = null;
        if ($allowed === null) {
            $allowed = WPL7_Connect_Info::file_mods();
        }
        return $allowed;
    }

    /**
     * Where a link points, as readlink() says; null when it cannot be read, or where the host
     * disabled readlink(), which PHP 8 cannot even call: a link is then listed without its target.
     */
    private static function link_target($abs)
    {
        if (!function_exists('readlink')) {
            return null;
        }
        $target = @readlink($abs);
        return is_string($target) ? $target : null;
    }

    /** chmod(), where the host lets PHP call it: false when it did not change the mode. */
    public static function set_mode($abs, $mode)
    {
        return function_exists('chmod') && @chmod($abs, $mode);
    }

    /** A file's modification time, where the host lets PHP set it. */
    private static function set_mtime($abs, $mtime)
    {
        return function_exists('touch') && @touch($abs, $mtime);
    }

    /** The permissions a file put at $abs gets: those of the regular file it replaces, 0644 for a new one. */
    public static function mode_for($abs)
    {
        clearstatcache(true, $abs);
        $old = @lstat($abs);
        return $old !== false && self::type_of($old['mode']) === 'f' ? ($old['mode'] & 0777) : 0644;
    }

    /**
     * Gives the finished temporary file $tmp the permissions it is to have at $target (mode_for).
     * False when it cannot, and would come out more open than the regular file it replaces: a host
     * may disable chmod(), and a 0600 file must never become readable by all. A new file keeps what
     * PHP gave it.
     */
    public static function take_mode($tmp, $target)
    {
        $want = self::mode_for($target);
        if (self::set_mode($tmp, $want)) {
            return true;
        }
        $old = @lstat($target);
        if ($old === false || self::type_of($old['mode']) !== 'f') {
            return true;
        }
        return self::not_more_open($tmp, $want);
    }

    /** Whether the entry at $abs grants no permission that $mode does not. */
    public static function not_more_open($abs, $mode)
    {
        clearstatcache(true, $abs);
        $now = @fileperms($abs);
        return $now !== false && (($now & 0777) & ~$mode) === 0;
    }

    /** The permissions PHP gives a new file in $dir, where chmod() cannot change them; null when none can be made. */
    public static function new_file_mode($dir)
    {
        $probe = $dir . '/' . self::RESERVED . 'x.' . bin2hex(random_bytes(6));
        $fh = @fopen($probe, 'xb');
        if ($fh === false) {
            return null;
        }
        fclose($fh);
        clearstatcache(true, $probe);
        $mode = @fileperms($probe);
        @unlink($probe);
        return $mode === false ? null : ($mode & 0777);
    }

    /**
     * How old a temporary entry of a change made in one request (a copy, an archive) must be before
     * it is swept away: any age while this request holds the files lock, as no change of the
     * panel's can be writing one then; a day otherwise.
     */
    public static function stale_after()
    {
        return WPL7_Connect_Ops::holds(WPL7_Connect_Ops::files_lock()) ? 0 : self::PART_AGE;
    }

    /** Names in a folder, in byte order, without `.` and `..`; none when it cannot be read. */
    private static function names($real)
    {
        $names = @scandir($real, SCANDIR_SORT_NONE);
        if (!is_array($names)) {
            return null;
        }
        $names = array_values(array_filter($names, function ($n) {
            return $n !== '.' && $n !== '..';
        }));
        sort($names, SORT_STRING);
        return $names;
    }

    /**
     * WPL7 Connect's own files: its folder and the must-use loader, as real paths. A change that
     * would alter them is refused: they are what connects this site to the panel, and the panel
     * updates them itself.
     */
    private static function own_paths()
    {
        $paths = [];
        $dir = @realpath(dirname(WPL7_CONNECT_FILE));
        if ($dir !== false) {
            $paths[] = $dir;
        }
        $loader = @realpath(WPL7_Connect_Loader::path());
        if ($loader !== false) {
            $paths[] = $loader;
        }
        return $paths;
    }

    /**
     * Refuses a change at $abs (as it is reached: a real folder and a name) that would touch WPL7
     * Connect's own files. $whole: the change takes everything below $abs too (a delete, a move,
     * something replaced), so a folder WPL7 Connect is in counts as well.
     */
    private static function guard($abs, $rel, $whole)
    {
        foreach (self::own_paths() as $own) {
            if ($abs === $own || strpos($abs, $own . '/') === 0 || ($whole && strpos($own, $abs . '/') === 0)) {
                self::fail('protected', ['path' => $rel]);
            }
        }
    }

    /** Tells PHP's opcode cache a PHP file changed or went, as an update does (WPL7_Connect_Updates). */
    public static function forget_compiled($abs)
    {
        if (!function_exists('opcache_invalidate') || strtolower(substr($abs, -4)) !== '.php') {
            return;
        }
        $restrict = (string) ini_get('opcache.restrict_api');
        if ($restrict !== '' && strpos(__FILE__, $restrict) !== 0) {
            return;
        }
        @opcache_invalidate($abs, true);
    }

    /** As long as the host lets this request run, up to $seconds from now; else the request's own deadline. */
    private static function work_deadline($deadline, $seconds)
    {
        if (WPL7_Connect_Server::long_request($seconds + 30)) {
            return max($deadline, microtime(true) + $seconds);
        }
        return $deadline;
    }

    // -- Parameters --------------------------------------------------------------------------

    private static function rel_param($params, $key, $root_ok)
    {
        $rel = isset($params[$key]) ? $params[$key] : null;
        if (!self::rel_ok($rel) || ($rel === '' && !$root_ok)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
        }
        return $rel;
    }

    private static function int_param($params, $key, $min, $max, $default)
    {
        if (!array_key_exists($key, $params)) {
            if ($default === null) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
            }
            return $default;
        }
        $v = $params[$key];
        if (!is_int($v) || $v < $min || $v > $max) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
        }
        return $v;
    }

    private static function bool_param($params, $key, $default)
    {
        if (!array_key_exists($key, $params)) {
            return $default;
        }
        if (!is_bool($params[$key])) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
        }
        return $params[$key];
    }

    /** A new name the panel gives (a file, a folder, a move's target): not one of its own temporary ones. */
    private static function new_name_ok($rel, $key)
    {
        if (self::reserved(self::name_of($rel))) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
        }
    }

    // -- Reading -----------------------------------------------------------------------------

    /** `fs_list`: { path, limit? }. */
    public static function list_action($params)
    {
        $rel = self::rel_param($params, 'path', true);
        $limit = self::int_param($params, 'limit', 1, self::LIST_MAX, self::LIST_MAX);
        $dir = self::folder($rel);
        if (!@is_readable($dir) || !@is_executable($dir)) {
            self::fail('denied', ['path' => $rel]);
        }
        $names = self::names($dir);
        if ($names === null) {
            self::fail('denied', ['path' => $rel]);
        }
        $entries = [];
        $truncated = false;
        foreach ($names as $name) {
            if (count($entries) >= $limit) {
                $truncated = true;
                break;
            }
            $rec = self::record($dir . '/' . $name, $name);
            if ($rec !== null) {
                $entries[] = $rec;
            }
        }
        $out = ['path' => $rel, 'writable' => self::writes_allowed() && @is_writable($dir), 'entries' => $entries, 'truncated' => $truncated];
        if (!self::writes_allowed()) {
            $out['file_mods'] = false;
        }
        return $out;
    }

    /** `fs_stat`: { path }. The entry itself; a link is described, not followed. */
    public static function stat_action($params)
    {
        $rel = self::rel_param($params, 'path', true);
        $e = self::entry_at($rel);
        $rec = $e['st'] === false ? null : self::record($e['abs'], $e['name'], $e['st']);
        if ($rec === null) {
            self::fail('not_found', ['path' => $rel]);
        }
        return ['entry' => $rec];
    }

    /**
     * A regular file opened for reading, checked as `range` checks a snapshot's: the file the path
     * leads to (through a link inside the site), opened, and the very file the check found.
     */
    private static function open_file($rel)
    {
        for ($try = 0; $try < 2; $try++) {
            $e = self::entry_at($rel);
            $real = self::through($e);
            $st = @stat($real);
            if ($st === false) {
                self::fail('not_found', ['path' => $rel]);
            }
            if (self::type_of($st['mode']) !== 'f') {
                self::fail('wrong_type', ['path' => $rel]);
            }
            $fh = @fopen($real, 'rb');
            if ($fh === false) {
                self::fail('denied', ['path' => $rel]);
            }
            $fst = @fstat($fh);
            clearstatcache(true);
            $again = @realpath($e['abs']);
            if ($fst !== false && $again === $real && (int) $fst['dev'] === (int) $st['dev'] && (int) $fst['ino'] === (int) $st['ino']) {
                return ['fh' => $fh, 'st' => $fst, 'real' => $real];
            }
            fclose($fh);
        }
        self::fail('changed', ['path' => $rel]);
        return null;
    }

    /** After a read: the file is still the one at its path, the same size and mtime. */
    private static function still($open)
    {
        clearstatcache(true);
        $now = @fstat($open['fh']);
        $path = @stat($open['real']);
        return $now !== false && $path !== false && (int) $path['dev'] === (int) $open['st']['dev']
            && (int) $path['ino'] === (int) $open['st']['ino'] && (int) $now['size'] === (int) $open['st']['size']
            && (int) $now['mtime'] === (int) $open['st']['mtime'];
    }

    private static function read_from($fh, $offset, $length)
    {
        if ($length <= 0) {
            return '';
        }
        if ($offset > 0 && fseek($fh, $offset) !== 0) {
            return '';
        }
        $data = '';
        while (strlen($data) < $length && !feof($fh)) {
            $chunk = fread($fh, min(1048576, $length - strlen($data)));
            if ($chunk === false || $chunk === '') {
                break;
            }
            $data .= $chunk;
        }
        return $data;
    }

    /**
     * `fs_read`: { path, offset?, length, encoding? }: part of one file, as `range` answers. A file
     * that changes while it is read is a 409 `changed`; the panel reads it again.
     */
    public static function read_action($params, $limits)
    {
        $rel = self::rel_param($params, 'path', false);
        $offset = self::int_param($params, 'offset', 0, PHP_INT_MAX, 0);
        $length = self::int_param($params, 'length', 1, PHP_INT_MAX, null);
        $encoding = isset($params['encoding']) ? $params['encoding'] : 'raw';
        if ($length > $limits['max_bytes']) {
            throw new WPL7_Connect_Error(413, 'too_large', ['detail' => 'length', 'max_bytes' => $limits['max_bytes']]);
        }
        if (!in_array($encoding, ['raw', 'base64', 'gzip'], true) || ($encoding === 'gzip' && !function_exists('gzencode'))) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'encoding']);
        }
        $open = self::open_file($rel);
        try {
            $size = (int) $open['st']['size'];
            $mtime = (int) $open['st']['mtime'];
            $data = self::read_from($open['fh'], $offset, min($length, max(0, $size - $offset)));
            $range_sha = hash('sha256', $data);
            $file_sha = null;
            if ($size <= WPL7_Connect_Manifest::HASH_MAX) {
                if ($offset === 0 && strlen($data) === $size) {
                    $file_sha = $range_sha;
                } elseif (rewind($open['fh'])) {
                    $hash = hash_init('sha256');
                    hash_update_stream($hash, $open['fh']);
                    $file_sha = hash_final($hash);
                }
            }
            $same = self::still($open);
        } finally {
            fclose($open['fh']);
        }
        if (!$same) {
            self::fail('changed', ['path' => $rel]);
        }
        // The inode too: a file replaced by one of the same size within the same second is another file.
        $ino = (int) $open['st']['ino'];
        $headers = ['X-WPL7-Size' => $size, 'X-WPL7-Mtime' => $mtime, 'X-WPL7-Ino' => $ino, 'X-WPL7-Range-Sha256' => $range_sha];
        if (is_string($file_sha)) {
            $headers['X-WPL7-Sha256'] = $file_sha;
        }
        if ($encoding === 'raw') {
            return WPL7_Connect_Server::raw($data, $headers);
        }
        $out = ['data' => base64_encode($encoding === 'gzip' ? gzencode($data, 6) : $data), 'size' => $size, 'mtime' => $mtime, 'ino' => $ino, 'sha256' => $range_sha];
        if (is_string($file_sha)) {
            $out['file_sha256'] = $file_sha;
        }
        return WPL7_Connect_Server::json(200, $out, $headers);
    }

    /**
     * `fs_bundle`: { paths, max_bytes?, encoding? }: several small files whole, as `bundle` sends a
     * snapshot's. A file larger than 1 MiB is refused per entry (`too_large`), and goes through
     * `fs_read`. Stops before max_bytes, and when the time is up, after the first.
     */
    public static function bundle_action($params, $limits, $deadline)
    {
        $paths = isset($params['paths']) ? $params['paths'] : null;
        if (!is_array($paths) || $paths === [] || count($paths) > self::BUNDLE_MAX || array_values($paths) !== $paths) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'paths']);
        }
        foreach ($paths as $rel) {
            if (!self::rel_ok($rel) || $rel === '') {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'paths']);
            }
        }
        $max = self::int_param($params, 'max_bytes', 1, $limits['max_bytes'], $limits['max_bytes']);
        $encoding = isset($params['encoding']) ? $params['encoding'] : 'base64';
        if (!in_array($encoding, ['base64', 'gzip'], true) || ($encoding === 'gzip' && !function_exists('gzencode'))) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'encoding']);
        }
        $files = [];
        $read = 0;
        $next = null;
        foreach ($paths as $i => $rel) {
            if ($i > 0 && microtime(true) >= $deadline) {
                $next = $i;
                break;
            }
            try {
                $open = self::open_file($rel);
            } catch (WPL7_Connect_Error $e) {
                $reason = isset($e->fields['reason']) ? $e->fields['reason'] : 'unreadable';
                $files[] = ['path' => $rel, 'error' => $reason === 'not_found' || $reason === 'changed' ? 'missing' : ($reason === 'wrong_type' ? 'not_a_file' : ($reason === 'outside' ? 'outside' : 'unreadable'))];
                continue;
            }
            try {
                $size = (int) $open['st']['size'];
                if ($size > self::BUNDLE_FILE_MAX || $size > $limits['max_bytes']) {
                    $files[] = ['path' => $rel, 'error' => 'too_large', 'size' => $size];
                    continue;
                }
                if ($i > 0 && $read + $size > $max) {
                    $next = $i;
                    break;
                }
                // One byte more than the cap: a file that grew past it is never sent cut short as if whole.
                $data = self::read_from($open['fh'], 0, min(self::BUNDLE_FILE_MAX, $limits['max_bytes']) + 1);
                if (strlen($data) > self::BUNDLE_FILE_MAX) {
                    $files[] = ['path' => $rel, 'error' => 'too_large', 'size' => strlen($data)];
                    continue;
                }
                $fst = @fstat($open['fh']);
                $read += strlen($data);
                $files[] = [
                    'path' => $rel,
                    'size' => strlen($data),
                    'mtime' => $fst !== false ? (int) $fst['mtime'] : (int) $open['st']['mtime'],
                    'mode' => self::mode_text($open['st']['mode']),
                    'sha256' => hash('sha256', $data),
                    'data' => base64_encode($encoding === 'gzip' ? gzencode($data, 6) : $data),
                ];
            } finally {
                fclose($open['fh']);
            }
        }
        return ['files' => $files, 'next' => $next];
    }

    /**
     * One step of a walk: the next entry below the folders on $w['stack'], depth first, names in
     * byte order, links below the walk's own folder not followed, the panel's temporary files left
     * out. Null when the walk is done. Paths are the panel's (below the site's folder); `real` is
     * where the walk's folder really is, which a link to it inside the site may have led to.
     */
    private static function walk_step(&$w)
    {
        while ($w['stack']) {
            $top = count($w['stack']) - 1;
            $dir = $w['stack'][$top][0];
            $i = $w['stack'][$top][1];
            if (!array_key_exists($dir, $w['lists'])) {
                // A folder walked in a later request than it was found in must still be where it
                // was: its real path its own, so a folder swapped for a link is not walked.
                $abs = self::walk_abs($w, $dir);
                clearstatcache(true);
                $w['lists'][$dir] = @realpath($abs) === $abs ? self::names($abs) : null;
            }
            $names = $w['lists'][$dir];
            if ($names === null || $i >= count($names)) {
                array_pop($w['stack']);
                continue;
            }
            $w['stack'][$top][1] = $i + 1;
            $name = $names[$i];
            if (self::reserved($name)) {
                continue;
            }
            $rel = self::join($dir, $name);
            $abs = self::walk_abs($w, $dir) . '/' . $name;
            $st = @lstat($abs);
            if ($st === false) {
                continue;
            }
            if (self::type_of($st['mode']) === 'd' && count($w['stack']) <= self::MAX_DEPTH) {
                $w['stack'][] = [$rel, 0];
            }
            return [$rel, $name, $abs, $st];
        }
        return null;
    }

    /** Where a folder of the walk really is. */
    private static function walk_abs($w, $dir)
    {
        return $dir === $w['base'] ? $w['real'] : $w['real'] . '/' . substr($dir, $w['base'] === '' ? 0 : strlen($w['base']) + 1);
    }

    /** The walk to go on with: from a cursor the panel sent back, or from the top of $base. */
    private static function walk_start($params, $base)
    {
        $w = ['base' => $base, 'real' => self::folder($base), 'lists' => [], 'stack' => [[$base, 0]]];
        if (isset($params['cursor']) && $params['cursor'] !== null) {
            $w['stack'] = self::decode_cursor($params['cursor'], $base);
            if ($w['stack'] === null) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'cursor']);
            }
            return $w;
        }
        // A folder PHP cannot list would walk as an empty one: a download or a search of it would
        // look complete. Refused, as its listing is.
        $names = @is_readable($w['real']) && @is_executable($w['real']) ? self::names($w['real']) : null;
        if ($names === null) {
            self::fail('denied', ['path' => $base]);
        }
        $w['lists'][$base] = $names;
        return $w;
    }

    /**
     * `fs_walk`: { path, cursor?, limit? }: everything below a folder, for a download of it. `p` is
     * the path below the folder (`pb` its bytes in base64 when not UTF-8); `next` the cursor to go
     * on with, or null.
     */
    public static function walk_action($params, $deadline)
    {
        $base = self::rel_param($params, 'path', true);
        $limit = self::int_param($params, 'limit', 1, self::WALK_MAX, self::WALK_DEFAULT);
        $w = self::walk_start($params, $base);
        $entries = [];
        $cut = $base === '' ? 0 : strlen($base) + 1;
        while (($item = self::walk_step($w)) !== null) {
            list($rel, $name, $abs, $st) = $item;
            $rec = self::record($abs, $name, $st);
            $p = substr($rel, $cut);
            $rec['p'] = WPL7_Connect_Plugin::utf8_display($p);
            if (!WPL7_Connect_Plugin::is_utf8($p)) {
                $rec['pb'] = base64_encode($p);
            }
            unset($rec['name'], $rec['nb']);
            $entries[] = $rec;
            if (count($entries) >= $limit || microtime(true) >= $deadline) {
                break;
            }
        }
        return ['entries' => $entries, 'next' => $w['stack'] ? self::encode_cursor($w['stack']) : null];
    }

    /**
     * `fs_search`: { path, q, mode: "name" | "content", case?, regex?, include?, cursor?, max? }.
     * Names: entries whose name holds q. Contents: lines of regular files that hold q, or match it
     * as a regular expression (PCRE, on bytes), at most 20 a file; binary files (a NUL early on) and
     * files over 32 MiB are left out, and `include` globs pick files by name, as grep's --include
     * does. Links are not followed. Answers with `next` while there is more to search; `truncated`
     * when more than `max` matched.
     */
    public static function search_action($params, $deadline)
    {
        $base = self::rel_param($params, 'path', true);
        $q = isset($params['q']) ? $params['q'] : null;
        if (!is_string($q) || $q === '' || strlen($q) > 1000 || strpos($q, "\0") !== false) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'q']);
        }
        $mode = isset($params['mode']) ? $params['mode'] : 'name';
        if ($mode !== 'name' && $mode !== 'content') {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'mode']);
        }
        $case = self::bool_param($params, 'case', false);
        $regex = self::bool_param($params, 'regex', false);
        $include = isset($params['include']) ? $params['include'] : [];
        if (!is_array($include) || count($include) > self::SEARCH_INCLUDES) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'include']);
        }
        foreach ($include as $glob) {
            if (!is_string($glob) || $glob === '' || strlen($glob) > 255 || strpos($glob, '/') !== false || strpos($glob, "\0") !== false) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'include']);
            }
        }
        $max = self::int_param($params, 'max', 1, self::SEARCH_MAX, self::SEARCH_MAX);
        $re = $mode === 'content' ? self::search_regex($q, $regex, $case) : null;
        if ($re !== null && @preg_match($re, '') === false) {
            $why = function_exists('preg_last_error_msg') ? preg_last_error_msg() : 'not a valid pattern';
            $warning = error_get_last();
            self::fail('bad_pattern', ['message' => WPL7_Connect_Plugin::cut(is_array($warning) && isset($warning['message']) ? preg_replace('/^preg_match\(\): /', '', $warning['message']) : $why, 300)]);
        }
        $w = self::walk_start($params, $base);
        $resume = isset($params['cursor']) ? self::decode_resume($params['cursor']) : null;
        $cut = null;
        $matches = [];
        while (count($matches) <= $max && ($item = self::walk_step($w)) !== null) {
            list($rel, $name, $abs, $st) = $item;
            if (!WPL7_Connect_Plugin::is_utf8($rel)) {
                // The panel cannot name it back.
            } elseif ($mode === 'name') {
                if (($case ? strpos($name, $q) : stripos($name, $q)) !== false) {
                    $matches[] = ['p' => $rel, 't' => self::type_of($st['mode'])];
                }
            } elseif (self::type_of($st['mode']) === 'f' && (int) $st['size'] <= self::SEARCH_FILE_MAX && self::included($name, $include)) {
                $from = $resume !== null && $resume[0] === $rel ? $resume : null;
                $resume = null;
                $left = self::scan($abs, $rel, $q, $re, $case, $matches, $max + 1, $deadline, $from);
                if ($left !== null) {
                    // The time ran out inside this file: the next request comes back to it, there.
                    $w['stack'][count($w['stack']) - 1][1]--;
                    $cut = [$rel, $left[0], $left[1], $left[2]];
                    break;
                }
            }
            if (microtime(true) >= $deadline) {
                break;
            }
        }
        $truncated = count($matches) > $max;
        return [
            'matches' => array_slice($matches, 0, $max),
            'truncated' => $truncated,
            'next' => !$truncated && $w['stack'] ? self::encode_cursor($w['stack'], $cut) : null,
        ];
    }

    /**
     * Matching lines of one file, into $matches, until it holds $cap: from the start, or from
     * $from ([path, offset, line, matches so far]) where a request before ran out of time. Null when
     * the file is done; [offset, line, matches] when this request's time ran out in it.
     */
    private static function scan($abs, $rel, $q, $re, $case, &$matches, $cap, $deadline, $from = null)
    {
        $fh = @fopen($abs, 'rb');
        if ($fh === false) {
            return null;
        }
        try {
            $head = (string) fread($fh, 8192);
            if (strpos($head, "\0") !== false || !rewind($fh)) {
                return null;
            }
            $line_no = 0;
            $hits = 0;
            if ($from !== null && fseek($fh, $from[1]) === 0) {
                $line_no = $from[2];
                $hits = $from[3];
            }
            while (($line = fgets($fh)) !== false) {
                $line_no++;
                if (substr($line, -1) === "\n") {
                    $line = substr($line, 0, -1);
                }
                if ($re !== null) {
                    $at = @preg_match($re, $line, $m, PREG_OFFSET_CAPTURE) === 1 ? $m[0][1] : false;
                } else {
                    $at = $case ? strpos($line, $q) : stripos($line, $q);
                }
                if ($at !== false) {
                    $matches[] = ['p' => $rel, 'n' => $line_no, 'x' => self::snippet($line, $at)];
                    if (++$hits >= self::SEARCH_PER_FILE || count($matches) >= $cap) {
                        return null;
                    }
                }
                if (($line_no & 1023) === 0 && microtime(true) >= $deadline) {
                    $offset = ftell($fh);
                    return feof($fh) || $offset === false ? null : [(int) $offset, $line_no, $hits];
                }
            }
            return null;
        } finally {
            fclose($fh);
        }
    }

    // -- Changes -----------------------------------------------------------------------------

    /**
     * Every action that changes files: refused where WordPress may not change them, run one at a
     * time on the site, and once per `op` (WPL7_Connect_Ops). An upload's pieces have their own
     * way of being sent again (their offsets), and an abort takes away only the panel's own
     * temporary file.
     */
    public static function change($action, $params, $deadline)
    {
        if ($action !== 'fs_abort' && !WPL7_Connect_Info::file_mods()) {
            self::fail('file_mods');
        }
        $op = $action === 'fs_upload' || $action === 'fs_abort' ? null : WPL7_Connect_Ops::param($params);
        return WPL7_Connect_Ops::run($op, WPL7_Connect_Ops::files_lock(), $deadline, function () use ($action, $params, $deadline) {
            switch ($action) {
                case 'fs_upload':
                    $answer = self::upload($params);
                    return WPL7_Connect_Server::json(200, $answer, self::$replayed ? ['X-WPL7-Replayed' => '1'] : []);
                case 'fs_abort':
                    return WPL7_Connect_Server::json(200, self::abort($params));
                case 'fs_mkdir':
                    return WPL7_Connect_Server::json(200, self::mkdir_action($params));
                case 'fs_move':
                    return WPL7_Connect_Server::json(200, self::move_action($params));
                case 'fs_copy':
                    return WPL7_Connect_Server::json(200, self::copy_action($params, $deadline));
                case 'fs_delete':
                    return WPL7_Connect_Server::json(200, self::delete_action($params, $deadline));
                case 'fs_chmod':
                    return WPL7_Connect_Server::json(200, self::chmod_action($params));
                case 'fs_extract':
                    return WPL7_Connect_Server::json(200, WPL7_Connect_Zip::extract($params, $deadline));
                case 'fs_compress':
                    return WPL7_Connect_Server::json(200, WPL7_Connect_Zip::compress($params));
            }
            throw new WPL7_Connect_Error(404, 'not_found', ['detail' => 'action']);
        });
    }

    /** Free bytes where $dir is, or null when PHP may not ask. */
    private static function free_bytes($dir)
    {
        if (!function_exists('disk_free_space')) {
            return null;
        }
        $free = @disk_free_space($dir);
        return is_float($free) || is_int($free) ? (float) $free : null;
    }

    /** Refuses $bytes more where they would leave less than $min_free free. */
    public static function need_space($dir, $bytes, $min_free, $rel)
    {
        $free = self::free_bytes($dir);
        if ($free !== null && $free - $bytes < $min_free) {
            self::fail('no_space', ['path' => $rel, 'free' => (int) $free, 'needed' => (int) $bytes]);
        }
    }

    /**
     * The checks a write makes of its target, before anything is written and again right before
     * the rename: `create` needs no entry there, `replace` a regular file (exactly the version
     * `want` hashes to, when given), `any` nothing or a regular file.
     */
    private static function precondition($target, $rel, $mode, $want)
    {
        clearstatcache(true, $target);
        $st = @lstat($target);
        if ($st === false) {
            if ($mode === 'replace') {
                self::fail('changed', ['path' => $rel, 'missing' => true]);
            }
            return;
        }
        if (self::type_of($st['mode']) !== 'f') {
            self::fail('wrong_type', ['path' => $rel]);
        }
        if ($mode === 'create') {
            self::fail('exists', ['path' => $rel]);
        }
        if ($want !== null) {
            $have = @hash_file('sha256', $target);
            if ($have === false) {
                self::fail('denied', ['path' => $rel]);
            }
            if (!hash_equals($want, $have)) {
                self::fail('changed', ['path' => $rel]);
            }
        }
    }

    /**
     * Where a write lands: the entry itself, or what a link there leads to, where that is inside
     * the site, as an editor writes through a link. Its folder must exist.
     */
    private static function write_target($rel)
    {
        $e = self::entry_at($rel);
        if ($e['st'] !== false && self::type_of($e['st']['mode']) === 'l') {
            $real = @realpath($e['abs']);
            if ($real === false) {
                // A dangling link: the write makes what it names, in a folder that must exist.
                self::fail('not_found', ['path' => $rel, 'link' => true]);
            }
            if (WPL7_Connect_Manifest::relative($real, self::root()) === null) {
                self::fail('outside', ['path' => $rel]);
            }
            return ['abs' => $real, 'dir' => dirname($real), 'rel' => $rel];
        }
        return ['abs' => $e['abs'], 'dir' => $e['parent'], 'rel' => $rel];
    }

    /**
     * Whether PHP can parse the file, by this site's own PHP: null when it does, else the parser's
     * message and line. Files over LINT_MAX are not checked (null), nor where PHP has no tokenizer.
     */
    public static function lint($file)
    {
        if (!function_exists('token_get_all') || !defined('TOKEN_PARSE') || @filesize($file) > self::LINT_MAX) {
            return null;
        }
        $code = @file_get_contents($file);
        if (!is_string($code)) {
            return null;
        }
        try {
            token_get_all($code, TOKEN_PARSE);
        } catch (ParseError $e) {
            return ['message' => WPL7_Connect_Plugin::cut($e->getMessage(), 500), 'line' => (int) $e->getLine()];
        } catch (Throwable $e) {
            return null;
        }
        return null;
    }

    /**
     * `fs_upload`: one piece of a file, and the piece that completes it puts the file in place.
     *
     * { id, path, offset, size, data, mode?, if_sha256?, sha256?, lint?, min_free? }. The pieces are
     * appended, in order, to `.wpl7-upload-<id>.part` beside the target; offset 0 starts it afresh,
     * any other must equal what it holds (else 409 `offset` with `received`, to go on from). When it
     * holds `size` bytes it is checked - the whole file's `sha256` when given, PHP's parser for a
     * `.php` file with `lint` - and renamed into place, as `mode` allows: `create` (nothing there),
     * `replace` (a file there, the version `if_sha256` names when given) or `any`. The answer to the
     * last piece is kept ten minutes, so the same piece again gets it again.
     */
    private static function upload($params)
    {
        $id = isset($params['id']) ? $params['id'] : null;
        if (!is_string($id) || !preg_match(self::UPLOAD_ID_RE, $id)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'id']);
        }
        $rel = self::rel_param($params, 'path', false);
        $size = self::int_param($params, 'size', 0, min(PHP_INT_MAX, self::UPLOAD_MAX), null);
        $offset = self::int_param($params, 'offset', 0, $size, null);
        $data = isset($params['data']) && is_string($params['data']) ? base64_decode($params['data'], true) : false;
        if ($data === false || $offset + strlen($data) > $size || (strlen($data) === 0 && $offset !== $size)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'data']);
        }
        $mode = isset($params['mode']) ? $params['mode'] : 'create';
        if (!in_array($mode, ['create', 'replace', 'any'], true)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'mode']);
        }
        $want = self::sha_param($params, 'if_sha256');
        $sha = self::sha_param($params, 'sha256');
        $lint = isset($params['lint']) && $params['lint'] === 'php' && preg_match('/\.php$/i', $rel) === 1;
        $min_free = self::int_param($params, 'min_free', 0, PHP_INT_MAX, 0);

        // The last piece again, its answer lost on the way: what it was answered.
        $kept = get_transient('wpl7_connect_up_' . $id);
        if (is_array($kept) && isset($kept['path'], $kept['size'], $kept['offset'], $kept['sha'], $kept['answer'])
            && $kept['path'] === $rel && $kept['size'] === $size && $kept['offset'] === $offset && $kept['sha'] === hash('sha256', $data)) {
            self::$replayed = true;
            return $kept['answer'];
        }

        self::new_name_ok($rel, 'path');
        $t = self::write_target($rel);
        self::guard($t['abs'], $rel, false);
        $part = $t['dir'] . '/' . self::RESERVED . 'upload-' . $id . '.part';
        if ($offset === 0) {
            self::precondition($t['abs'], $rel, $mode, $want);
            if (!@is_writable($t['dir'])) {
                self::fail('denied', ['path' => self::parent_of($rel)]);
            }
            // First: old parts, and this upload's own from an earlier start, may hold the space it needs.
            self::sweep_parts($t['dir']);
            @unlink($part);
            self::need_space($t['dir'], $size, $min_free, $rel);
            $fh = @fopen($part, 'wb');
        } else {
            clearstatcache(true, $part);
            $st = @lstat($part);
            if ($st === false || self::type_of($st['mode']) !== 'f') {
                self::fail('upload_gone', ['path' => $rel]);
            }
            if ((int) $st['size'] !== $offset) {
                self::fail('offset', ['path' => $rel, 'received' => (int) $st['size']]);
            }
            $fh = @fopen($part, 'ab');
        }
        if ($fh === false) {
            self::fail('denied', ['path' => self::parent_of($rel)]);
        }
        // What arrives may be a private file's new content: the part is its owner's alone until it is
        // put in place (put_in_place gives it its permissions then). Where chmod() is disabled, nothing
        // is written to a part PHP made more open than the file it becomes.
        if (!self::set_mode($part, 0600) && !self::not_more_open($part, self::mode_for($t['abs']))) {
            fclose($fh);
            @unlink($part);
            self::fail('mode', ['path' => $rel]);
        }
        $written = strlen($data) === 0 ? 0 : @fwrite($fh, $data);
        $flushed = fflush($fh);
        fclose($fh);
        clearstatcache(true, $part);
        if ($written !== strlen($data) || !$flushed || @filesize($part) !== $offset + strlen($data)) {
            self::truncate($part, $offset);
            self::fail(self::free_bytes($t['dir']) === 0.0 ? 'no_space' : 'short', ['path' => $rel]);
        }
        $received = $offset + strlen($data);
        if ($received < $size) {
            return ['received' => $received, 'written' => null];
        }

        // Whole: checked, then put in place.
        $got = @hash_file('sha256', $part);
        if (!is_string($got) || ($sha !== null && !hash_equals($sha, $got))) {
            @unlink($part);
            self::fail('digest', ['path' => $rel]);
        }
        if ($lint) {
            $problem = self::lint($part);
            if ($problem !== null) {
                @unlink($part);
                self::fail('syntax', ['path' => $rel] + $problem);
            }
        }
        $t = self::write_target($rel);
        self::guard($t['abs'], $rel, false);
        try {
            self::precondition($t['abs'], $rel, $mode, $want);
        } catch (WPL7_Connect_Error $e) {
            @unlink($part);
            throw $e;
        }
        self::put_in_place($part, $t['abs'], $rel, $mode !== 'create');
        // The file written, named after the path asked for, which may be a link it was written through.
        $answer = ['received' => $received, 'written' => ['entry' => self::record($t['abs'], self::name_of($rel)), 'sha256' => $got]];
        set_transient('wpl7_connect_up_' . $id, ['path' => $rel, 'size' => $size, 'offset' => $offset, 'sha' => hash('sha256', $data), 'answer' => $answer], 600);
        return $answer;
    }

    private static function sha_param($params, $key)
    {
        if (!isset($params[$key])) {
            return null;
        }
        if (!is_string($params[$key]) || !preg_match('/^[0-9a-f]{64}$/D', $params[$key])) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => $key]);
        }
        return $params[$key];
    }

    /** Cuts a part back to what it held before a piece that did not land whole. */
    private static function truncate($part, $size)
    {
        $fh = @fopen($part, 'r+b');
        if ($fh !== false) {
            @ftruncate($fh, $size);
            fclose($fh);
        }
    }

    /** Uploads abandoned for a day in this folder. */
    private static function sweep_parts($dir)
    {
        foreach ((array) self::names($dir) as $name) {
            if (preg_match('/^\.wpl7-upload-[A-Za-z0-9_-]{16,64}\.part$/D', $name) !== 1) {
                continue;
            }
            $st = @lstat($dir . '/' . $name);
            if ($st !== false && self::type_of($st['mode']) === 'f' && (int) $st['mtime'] < time() - self::PART_AGE) {
                @unlink($dir . '/' . $name);
            }
        }
    }

    /**
     * A finished temporary file into its place, with the permissions of the file it replaces
     * (0644 for a new one). Replacing is one rename; a new file never replaces one (publish_new).
     */
    private static function put_in_place($tmp, $target, $rel, $replace)
    {
        if (!self::take_mode($tmp, $target)) {
            @unlink($tmp);
            self::fail('mode', ['path' => $rel]);
        }
        if ($replace) {
            if (!@rename($tmp, $target)) {
                @unlink($tmp);
                self::fail('denied', ['path' => $rel]);
            }
        } else {
            $put = self::publish_new($tmp, $target);
            if ($put !== true) {
                @unlink($tmp);
                self::fail($put, ['path' => $rel]);
            }
        }
        clearstatcache(true, $target);
        self::forget_compiled($target);
    }

    /**
     * Puts the file or link at $from at $to only while no entry holds that name: true, or `exists`
     * (an entry there now, whenever it came) or `denied`; on failure $from stays where it was. A
     * hard link takes the name or fails, never replacing what appeared, and $from then goes.
     * Without one - for a link, which link() may follow; a file system that has none, or another
     * one; link() disabled, which PHP 8 cannot even call - the name is taken by creating an empty
     * file exclusively, and the rename then replaces that file of this request's own.
     */
    public static function publish_new($from, $to)
    {
        if (function_exists('link') && !is_link($from)) {
            if (@link($from, $to)) {
                if (@unlink($from)) {
                    return true;
                }
                @unlink($to);
                return 'denied';
            }
            clearstatcache(true, $to);
            if (@lstat($to) !== false) {
                return 'exists';
            }
        }
        $claim = @fopen($to, 'xb');
        if ($claim === false) {
            return self::taken($to);
        }
        fclose($claim);
        if (!@rename($from, $to)) {
            @unlink($to);
            return 'denied';
        }
        return true;
    }

    /**
     * Puts the folder $from at $to only while no entry holds that name: true, `exists` or `denied`;
     * on failure $from stays. mkdir() claims the name, failing when it is taken, and the rename then
     * replaces that empty folder of this request's own, as POSIX lets a folder replace an empty one.
     * Where a system does not, the claim goes first and the rename takes the free name.
     */
    public static function publish_dir($from, $to)
    {
        if (!@mkdir($to, 0700)) {
            return self::taken($to);
        }
        if (@rename($from, $to)) {
            return true;
        }
        if (@rmdir($to) && @rename($from, $to)) {
            return true;
        }
        return self::taken($to);
    }

    /**
     * Copies a request did not live to finish - the host stopped it before it could take them away:
     * this folder's entries named exactly as copy_action() names its temporary entry
     * (`.wpl7-copy.` and 12 hex digits), as old as stale_after() says. Nothing else is touched.
     */
    private static function sweep_copies($dir, $deadline)
    {
        $age = self::stale_after();
        foreach ((array) self::names($dir) as $name) {
            if (preg_match('/^\.wpl7-copy\.[0-9a-f]{12}$/D', $name) !== 1) {
                continue;
            }
            $st = @lstat($dir . '/' . $name);
            if ($st !== false && ($age === 0 || (int) $st['mtime'] < time() - $age)) {
                self::unlink_tree($dir . '/' . $name, $deadline);
            }
        }
    }

    /** `fs_abort`: { id, path }: what arrived of an upload, taken away. */
    private static function abort($params)
    {
        $id = isset($params['id']) ? $params['id'] : null;
        if (!is_string($id) || !preg_match(self::UPLOAD_ID_RE, $id)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'id']);
        }
        $rel = self::rel_param($params, 'path', false);
        try {
            $t = self::write_target($rel);
        } catch (WPL7_Connect_Error $e) {
            return ['ok' => true];
        }
        $part = $t['dir'] . '/' . self::RESERVED . 'upload-' . $id . '.part';
        clearstatcache(true, $part);
        $st = @lstat($part);
        if ($st !== false && self::type_of($st['mode']) === 'f') {
            @unlink($part);
        }
        return ['ok' => true];
    }

    /** `fs_mkdir`: { op, path }. */
    private static function mkdir_action($params)
    {
        $rel = self::rel_param($params, 'path', false);
        self::new_name_ok($rel, 'path');
        $e = self::entry_at($rel);
        if ($e['st'] !== false) {
            self::fail('exists', ['path' => $rel]);
        }
        self::guard($e['abs'], $rel, false);
        if (!@is_writable($e['parent'])) {
            self::fail('denied', ['path' => self::parent_of($rel)]);
        }
        if (!@mkdir($e['abs'], 0755)) {
            clearstatcache(true, $e['abs']);
            self::fail(@lstat($e['abs']) !== false ? 'exists' : 'denied', ['path' => $rel]);
        }
        return ['entry' => self::record($e['abs'], $e['name'])];
    }

    /**
     * `fs_move`: { op, from, to, overwrite? }: a rename, within or across folders. A folder is never
     * replaced, and never moved into itself. Without something at `to` to replace, nothing that
     * appears there meanwhile is replaced either (publish_new, publish_dir).
     */
    private static function move_action($params)
    {
        $from = self::rel_param($params, 'from', false);
        $to = self::rel_param($params, 'to', false);
        $overwrite = self::bool_param($params, 'overwrite', false);
        self::new_name_ok($to, 'to');
        if ($from === $to) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'to']);
        }
        $s = self::entry_at($from);
        if ($s['st'] === false) {
            self::fail('not_found', ['path' => $from]);
        }
        $t = self::entry_at($to);
        $dir = self::type_of($s['st']['mode']) === 'd';
        if ($dir && ($t['abs'] === $s['abs'] || strpos($t['abs'], $s['abs'] . '/') === 0)) {
            self::fail('into_itself', ['path' => $to]);
        }
        self::guard($s['abs'], $from, true);
        self::guard($t['abs'], $to, $t['st'] !== false);
        if (!@is_writable($s['parent']) || !@is_writable($t['parent'])) {
            self::fail('denied', ['path' => !@is_writable($s['parent']) ? self::parent_of($from) : self::parent_of($to)]);
        }
        if ($t['st'] !== false) {
            if (!$overwrite) {
                self::fail('exists', ['path' => $to]);
            }
            if (self::type_of($t['st']['mode']) === 'd' || $dir) {
                self::fail('wrong_type', ['path' => $to]);
            }
            // What is there is meant to go: one rename.
            $moved = @rename($s['abs'], $t['abs']) ? true : 'denied';
        } else {
            $moved = $dir ? self::publish_dir($s['abs'], $t['abs']) : self::publish_new($s['abs'], $t['abs']);
        }
        if ($moved !== true) {
            self::fail($moved, ['path' => $moved === 'exists' ? $to : $from]);
        }
        self::forget_compiled($s['abs']);
        self::forget_compiled($t['abs']);
        return ['entry' => self::record($t['abs'], $t['name'])];
    }

    /**
     * `fs_copy`: { op, from, to, min_free? }: a file or a folder, never over an existing entry. Links
     * are copied as links, never followed. A file or a folder is copied under a temporary name
     * beside `to` (`.wpl7-copy.*`, which walks skip), and takes `to` only once whole, and only while
     * nothing holds it (publish_new, publish_dir). The copy's folders keep 0700 until then, and get
     * their own permissions and times last: a read-only one in the source can stop neither the copy
     * nor its clean-up. A copy that fails, or does not fit in the time the request has - a file is
     * copied a megabyte at a time, the time checked before each - takes away what it made, and only
     * that. One the host stopped outright leaves its temporary entry, which the next copy into that
     * folder sweeps away once it is a day old.
     */
    private static function copy_action($params, $deadline)
    {
        $from = self::rel_param($params, 'from', false);
        $to = self::rel_param($params, 'to', false);
        $min_free = self::int_param($params, 'min_free', 0, PHP_INT_MAX, 0);
        self::new_name_ok($to, 'to');
        $s = self::entry_at($from);
        if ($s['st'] === false) {
            self::fail('not_found', ['path' => $from]);
        }
        $type = self::type_of($s['st']['mode']);
        if (!in_array($type, ['f', 'd', 'l'], true)) {
            self::fail('wrong_type', ['path' => $from]);
        }
        $t = self::entry_at($to);
        if ($t['st'] !== false) {
            self::fail('exists', ['path' => $to]);
        }
        if ($t['abs'] === $s['abs'] || strpos($t['abs'], $s['abs'] . '/') === 0) {
            self::fail('into_itself', ['path' => $to]);
        }
        self::guard($t['abs'], $to, false);
        if (!@is_writable($t['parent'])) {
            self::fail('denied', ['path' => self::parent_of($to)]);
        }
        if ($type === 'l') {
            // One entry, made in one call: never half made.
            $target = self::link_target($s['abs']);
            if ($target === null || !function_exists('symlink')) {
                self::fail('denied', ['path' => $from]);
            }
            if (!@symlink($target, $t['abs'])) {
                self::fail(self::taken($t['abs']), ['path' => $to]);
            }
            return ['entry' => self::record($t['abs'], $t['name'])];
        }
        $deadline = self::work_deadline($deadline, self::COPY_SECONDS);
        // First: a copy that was stopped half-way may hold the space this one needs.
        self::sweep_copies($t['parent'], min($deadline, microtime(true) + 5));
        $need = self::tree_bytes($s['abs'], $deadline);
        if ($need === null) {
            self::fail('too_large', ['path' => $from]);
        }
        self::need_space($t['parent'], $need, $min_free, $to);
        $tmp = $t['parent'] . '/' . self::RESERVED . 'copy.' . bin2hex(random_bytes(6));
        $made = [];
        $dirs = [];
        $ok = self::copy_tree($s['abs'], $tmp, $deadline, $made, $dirs);
        if ($ok === true && $made === []) {
            // Gone since it was looked at.
            self::fail('not_found', ['path' => $from]);
        }
        if ($ok === true) {
            $ok = $type === 'd' ? self::publish_dir($tmp, $t['abs']) : self::publish_new($tmp, $t['abs']);
        }
        if ($ok !== true) {
            self::unmake($made);
            if ($ok === 'exists') {
                self::fail('exists', ['path' => $to]);
            }
            if ($ok === 'mode') {
                self::fail('mode', ['path' => $from]);
            }
            self::fail($ok === 'time' ? 'too_large' : 'denied', ['path' => $ok === 'time' ? $from : $to]);
        }
        // The deepest first, so no folder's time moves after it is set.
        foreach (array_reverse($dirs) as $d) {
            $abs = $t['abs'] . substr($d[0], strlen($tmp));
            self::set_mode($abs, $d[1]);
            self::set_mtime($abs, $d[2]);
        }
        return ['entry' => self::record($t['abs'], $t['name'])];
    }

    /** The bytes of the regular files below $abs, links not followed; null when it takes past $deadline. */
    private static function tree_bytes($abs, $deadline)
    {
        $st = @lstat($abs);
        if ($st === false) {
            return 0;
        }
        if (self::type_of($st['mode']) !== 'd') {
            return self::type_of($st['mode']) === 'f' ? (int) $st['size'] : 0;
        }
        $total = 0;
        $names = self::names($abs);
        foreach ((array) $names as $name) {
            if (microtime(true) >= $deadline) {
                return null;
            }
            $n = self::tree_bytes($abs . '/' . $name, $deadline);
            if ($n === null) {
                return null;
            }
            $total += $n;
        }
        return $total;
    }

    /**
     * Copies $src to $dst, links as links, files with their permissions and times: true, 'time',
     * 'exists' (a name taken meanwhile), 'mode' (a file that would come out more open than its
     * original: chmod() disabled) or 'denied'. Each entry it makes goes into $made, in order; each
     * folder, made 0700, into $dirs with the permissions and time it is to get (copy_action). Where
     * chmod() is disabled a folder is made with its original's permissions and the owner's own, as
     * nothing can set them later.
     */
    private static function copy_tree($src, $dst, $deadline, &$made, &$dirs)
    {
        if (microtime(true) >= $deadline) {
            return 'time';
        }
        $st = @lstat($src);
        if ($st === false) {
            return true;
        }
        $type = self::type_of($st['mode']);
        if ($type === 'l') {
            $target = self::link_target($src);
            if ($target === null || !function_exists('symlink')) {
                return 'denied';
            }
            if (!@symlink($target, $dst)) {
                return self::taken($dst);
            }
            $made[] = [$dst, 'l'];
            return true;
        }
        if ($type === 'd') {
            $names = self::names($src);
            // A folder that cannot be read would come out empty: no copy, then.
            if ($names === null) {
                return 'denied';
            }
            if (!@mkdir($dst, function_exists('chmod') ? 0700 : (($st['mode'] & 0777) | 0700))) {
                return self::taken($dst);
            }
            $made[] = [$dst, 'd'];
            $dirs[] = [$dst, $st['mode'] & 0777, (int) $st['mtime']];
            foreach ($names as $name) {
                // The panel's temporary entries (an upload, a copy under way) are not copied.
                if (self::reserved($name)) {
                    continue;
                }
                $ok = self::copy_tree($src . '/' . $name, $dst . '/' . $name, $deadline, $made, $dirs);
                if ($ok !== true) {
                    return $ok;
                }
            }
            return true;
        }
        if ($type !== 'f') {
            return true;
        }
        $in = @fopen($src, 'rb');
        if ($in === false) {
            return 'denied';
        }
        $out = @fopen($dst, 'xb');
        if ($out === false) {
            fclose($in);
            return self::taken($dst);
        }
        $made[] = [$dst, 'f'];
        // A copy of a private file is never readable by more than the original, not even while it is
        // written, nor where a stopped request leaves it: its owner's alone until it is whole. Where
        // chmod() is disabled, one that PHP makes more open than the original gets nothing written.
        $want = $st['mode'] & 0777;
        if (!self::set_mode($dst, $want & 0700) && !self::not_more_open($dst, $want)) {
            fclose($in);
            fclose($out);
            return 'mode';
        }
        $size = fstat($in);
        $copied = self::copy_bytes($in, $out, $deadline);
        fclose($in);
        $closed = fclose($out);
        if (!is_int($copied)) {
            return $copied;
        }
        // Less than the file held: the disk filled up, or the file was cut short meanwhile.
        if (!$closed || (is_array($size) && $copied < (int) $size['size'])) {
            return 'denied';
        }
        self::set_mode($dst, $want);
        self::set_mtime($dst, (int) $st['mtime']);
        return true;
    }

    /**
     * $in to $out a megabyte at a time, the deadline checked before each: the bytes copied, 'time',
     * or 'denied' when a read or a write failed (a full disk).
     */
    private static function copy_bytes($in, $out, $deadline)
    {
        $copied = 0;
        while (!feof($in)) {
            if (microtime(true) >= $deadline) {
                return 'time';
            }
            $buf = fread($in, 1048576);
            if ($buf === false) {
                return 'denied';
            }
            if ($buf === '') {
                break;
            }
            if (fwrite($out, $buf) !== strlen($buf)) {
                return 'denied';
            }
            $copied += strlen($buf);
        }
        return $copied;
    }

    /** Why an entry could not be made at $abs: something holds the name now, or the folder refused. */
    private static function taken($abs)
    {
        clearstatcache(true, $abs);
        return @lstat($abs) !== false ? 'exists' : 'denied';
    }

    /** Takes away what a copy made, last first: its folders are its own, and 0700 until it is whole. */
    private static function unmake($made)
    {
        foreach (array_reverse($made) as $entry) {
            if ($entry[1] === 'd') {
                @rmdir($entry[0]);
            } else {
                @unlink($entry[0]);
            }
        }
    }

    /** Removes $abs and everything below it, links as links. False when the time ran out first. */
    private static function unlink_tree($abs, $deadline = null)
    {
        $st = @lstat($abs);
        if ($st === false) {
            return true;
        }
        if (self::type_of($st['mode']) === 'd') {
            foreach ((array) self::names($abs) as $name) {
                if ($deadline !== null && microtime(true) >= $deadline) {
                    return false;
                }
                if (!self::unlink_tree($abs . '/' . $name, $deadline)) {
                    return false;
                }
            }
            @rmdir($abs);
            return true;
        }
        @unlink($abs);
        self::forget_compiled($abs);
        return true;
    }

    /**
     * `fs_delete`: { op, paths, first? }. The first request checks every path before anything goes,
     * so a batch with one bad name deletes nothing; it then deletes until its time is up. `done`
     * false: the panel asks again with `first` false, which skips what is gone already. Deleting
     * needs the folder an entry is in writable; a link is removed, never what it points at.
     */
    private static function delete_action($params, $deadline)
    {
        $paths = isset($params['paths']) ? $params['paths'] : null;
        if (!is_array($paths) || $paths === [] || count($paths) > self::DELETE_MAX || array_values($paths) !== $paths) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'paths']);
        }
        foreach ($paths as $rel) {
            if (!self::rel_ok($rel) || $rel === '') {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'paths']);
            }
        }
        $first = self::bool_param($params, 'first', true);
        $entries = [];
        foreach ($paths as $rel) {
            try {
                $e = self::entry_at($rel);
            } catch (WPL7_Connect_Error $err) {
                if ($first) {
                    throw $err;
                }
                continue;
            }
            if ($e['st'] === false) {
                if ($first) {
                    self::fail('not_found', ['path' => $rel]);
                }
                continue;
            }
            self::guard($e['abs'], $rel, true);
            if (!@is_writable($e['parent'])) {
                self::fail('denied', ['path' => $rel]);
            }
            $entries[] = $e;
        }
        $deadline = self::work_deadline($deadline, self::DELETE_SECONDS);
        $deleted = 0;
        foreach ($entries as $e) {
            if (!self::unlink_tree($e['abs'], $deadline)) {
                return ['done' => false, 'deleted' => $deleted];
            }
            clearstatcache(true, $e['abs']);
            if (@lstat($e['abs']) !== false) {
                self::fail('denied', ['path' => $e['rel']]);
            }
            $deleted++;
        }
        return ['done' => true, 'deleted' => $deleted];
    }

    /** `fs_chmod`: { op, path, mode }. A link is refused: chmod would change what it points at. */
    private static function chmod_action($params)
    {
        $rel = self::rel_param($params, 'path', true);
        $mode = isset($params['mode']) ? $params['mode'] : null;
        if (!is_string($mode) || !preg_match(self::MODE_RE, $mode)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'mode']);
        }
        $e = self::entry_at($rel);
        if ($e['st'] === false) {
            self::fail('not_found', ['path' => $rel]);
        }
        if (self::type_of($e['st']['mode']) === 'l') {
            self::fail('wrong_type', ['path' => $rel]);
        }
        self::guard($e['abs'], $rel, false);
        if (!self::set_mode($e['abs'], octdec($mode))) {
            self::fail('denied', ['path' => $rel]);
        }
        return ['entry' => self::record($e['abs'], $e['name'])];
    }

    // -- What the archive extraction needs (WPL7_Connect_Zip) -------------------------------

    /** The real folder at $rel, inside the site. */
    public static function folder_of($rel)
    {
        return self::folder($rel);
    }

    /** The real path of a regular file at $rel (through a link inside the site), for reading. */
    public static function file_of($rel)
    {
        $e = self::entry_at($rel);
        $real = self::through($e);
        $st = @stat($real);
        if ($st === false || self::type_of($st['mode']) !== 'f') {
            self::fail('wrong_type', ['path' => $rel]);
        }
        return $real;
    }

    /** Whether a change at $abs would touch WPL7 Connect's own files. */
    public static function is_own($abs, $whole)
    {
        foreach (self::own_paths() as $own) {
            if ($abs === $own || strpos($abs, $own . '/') === 0 || ($whole && strpos($own, $abs . '/') === 0)) {
                return true;
            }
        }
        return false;
    }

    public static function failure($reason, $fields = [])
    {
        self::fail($reason, $fields);
    }
}
