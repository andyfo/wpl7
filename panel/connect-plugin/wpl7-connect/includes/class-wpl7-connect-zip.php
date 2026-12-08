<?php
defined('ABSPATH') || exit;

/**
 * Zip archives on the site, with PHP's zip extension (docs/internal/connect-protocol.md, Files).
 *
 * `fs_extract`: a .zip extracted into a folder, by the rules of the panel's own extraction for a
 * site it hosts (panel/src/services/siteFilesZip.ts):
 *
 * - every entry is checked before anything is written, and the archive is refused whole when one
 *   would land outside the folder (`../`, an absolute path, a drive letter, backslashes that become
 *   either), or in WPL7 Connect's own files, or when its own names do not fit together (a file
 *   that is also another entry's folder, a file twice);
 * - symlink entries and the panel's temporary names are skipped;
 * - nothing is written through a link already on disk, and nothing existing is replaced unless
 *   `overwrite`; the declared sizes must fit in the free space, and an entry that inflates past its
 *   declared size stops the extraction;
 * - each file is written to a temporary name and renamed into place; a file it replaces keeps its
 *   permissions.
 *
 * A request extracts until its time is up and answers with `next`, the entry to go on from; the
 * panel sends it back with the archive's size and mtime, and a changed archive is refused.
 *
 * `fs_compress`: entries of one folder into a .zip beside them, in one request that runs as long
 * as the host lets PHP run. Links are never followed and the panel's temporary files are left out;
 * the archive is written to a temporary name and put in place at the end, a new one by a hard link
 * so a file that appeared meanwhile is not replaced. It holds at most MAX_ENTRIES entries, folders
 * counted, as an extraction counts them.
 */
final class WPL7_Connect_Zip
{
    const MAX_ENTRIES = 100000;

    /** The entries to extract, in archive order, and what is wrong with the rest. */
    public static function plan($zip)
    {
        $count = $zip->numFiles;
        if ($count > self::MAX_ENTRIES) {
            WPL7_Connect_Files::failure('too_large', ['message' => 'The archive has more than ' . self::MAX_ENTRIES . ' entries']);
        }
        $plan = [];
        $unsafe = [];
        $skipped = 0;
        $total = 0;
        for ($i = 0; $i < $count; $i++) {
            $st = $zip->statIndex($i);
            if ($st === false) {
                WPL7_Connect_Files::failure('bad_archive', ['message' => 'The archive index is damaged']);
            }
            $raw = (string) $st['name'];
            $name = str_replace('\\', '/', $raw);
            $opsys = 0;
            $attr = 0;
            $zip->getExternalAttributesIndex($i, $opsys, $attr);
            if ($opsys === ZipArchive::OPSYS_UNIX && (($attr >> 16) & 0170000) === 0120000) {
                $skipped++;
                continue;
            }
            $dir = substr($name, -1) === '/';
            $rel = trim($name, '/');
            if ($rel === '') {
                continue;
            }
            $bad = strpos($rel, "\0") !== false || $name[0] === '/' || preg_match('/^[A-Za-z]:/', $rel) === 1;
            foreach (explode('/', $rel) as $seg) {
                if ($seg === '' || $seg === '.' || $seg === '..' || strlen($seg) > WPL7_Connect_Files::MAX_NAME) {
                    $bad = true;
                }
            }
            if ($bad || strlen($rel) > WPL7_Connect_Files::MAX_REL) {
                $unsafe[] = WPL7_Connect_Plugin::cut($raw, 200);
                continue;
            }
            // The panel's temporary names, in any folder of the path too: a later change would take
            // such a folder for one of its own, and sweep it away.
            $reserved = false;
            foreach (explode('/', $rel) as $seg) {
                $reserved = $reserved || WPL7_Connect_Files::reserved($seg);
            }
            if ($reserved) {
                $skipped++;
                continue;
            }
            $plan[] = [$i, $rel, $dir, (int) $st['size']];
            if (!$dir) {
                $total += (int) $st['size'];
            }
        }
        return ['plan' => $plan, 'unsafe' => $unsafe, 'skipped' => $skipped, 'total' => $total];
    }

    /**
     * Entries of the plan whose names cannot all be extracted together, said as a user reads them: a
     * file that another entry needs as its folder ("one" and "one/two"), and a file named twice.
     * Folders may repeat. Empty when they fit.
     */
    public static function clashes($plan)
    {
        $files = [];
        $folders = [];
        $out = [];
        foreach ($plan as $item) {
            $rel = (string) $item[1];
            if ($item[2]) {
                $folders[$rel] = true;
            } elseif (isset($files[$rel])) {
                $out[] = WPL7_Connect_Plugin::utf8_display($rel) . ' (twice in the archive)';
            } else {
                $files[$rel] = true;
            }
            $parts = explode('/', $rel);
            array_pop($parts);
            $prefix = '';
            foreach ($parts as $seg) {
                $prefix = $prefix === '' ? $seg : $prefix . '/' . $seg;
                $folders[$prefix] = true;
            }
        }
        foreach (array_keys($files) as $rel) {
            if (isset($folders[$rel])) {
                $out[] = WPL7_Connect_Plugin::utf8_display((string) $rel) . ' (a file, and a folder of other entries)';
            }
        }
        return $out;
    }

    public static function extract($params, $deadline)
    {
        $path = isset($params['path']) ? $params['path'] : null;
        $to = isset($params['to']) ? $params['to'] : '';
        if (!WPL7_Connect_Files::rel_ok($path) || $path === '') {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'path']);
        }
        if (!WPL7_Connect_Files::rel_ok($to)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'to']);
        }
        $overwrite = isset($params['overwrite']) ? $params['overwrite'] : false;
        $min_free = isset($params['min_free']) ? $params['min_free'] : 0;
        $next = isset($params['next']) ? $params['next'] : null;
        $was = isset($params['archive']) ? $params['archive'] : null;
        if (!is_bool($overwrite)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'overwrite']);
        }
        if (!is_int($min_free) || $min_free < 0) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'min_free']);
        }
        if ($next !== null && (!is_int($next) || $next < 0 || !is_array($was) || !isset($was['size'], $was['mtime'])
            || !is_int($was['size']) || !is_int($was['mtime']))) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'next']);
        }
        if (!class_exists('ZipArchive')) {
            WPL7_Connect_Files::failure('no_zip');
        }
        $archive = WPL7_Connect_Files::file_of($path);
        $dest = WPL7_Connect_Files::folder_of($to);
        if (!@is_writable($dest)) {
            WPL7_Connect_Files::failure('denied', ['path' => $to]);
        }
        clearstatcache(true, $archive);
        $ast = @stat($archive);
        if ($ast === false) {
            WPL7_Connect_Files::failure('not_found', ['path' => $path]);
        }
        $id = ['size' => (int) $ast['size'], 'mtime' => (int) $ast['mtime']];
        if ($next !== null && ($was['size'] !== $id['size'] || $was['mtime'] !== $id['mtime'])) {
            WPL7_Connect_Files::failure('changed', ['path' => $path]);
        }
        $zip = new ZipArchive();
        $opened = $zip->open($archive, defined('ZipArchive::RDONLY') ? ZipArchive::RDONLY : 0);
        if ($opened !== true) {
            WPL7_Connect_Files::failure('bad_archive', ['path' => $path, 'message' => 'Not a zip archive, or a damaged one (libzip error ' . (int) $opened . ')']);
        }
        try {
            $p = self::plan($zip);
            if ($next === null) {
                self::check($p, $dest, $to, $overwrite, $min_free);
            }
            $done = ['files' => 0, 'folders' => 0, 'bytes' => 0];
            $i = $next === null ? 0 : $next;
            $planned = count($p['plan']);
            for (; $i < $planned; $i++) {
                if ($i > ($next === null ? 0 : $next) && microtime(true) >= $deadline) {
                    break;
                }
                self::entry($zip, $p['plan'][$i], $dest, $to, $overwrite, $done);
            }
        } finally {
            $zip->close();
        }
        return [
            'next' => $i < $planned ? $i : null,
            'entries' => $planned,
            'files' => $done['files'],
            'folders' => $done['folders'],
            'bytes' => $done['bytes'],
            'skipped' => $next === null ? $p['skipped'] : 0,
            'archive' => $id,
        ];
    }

    /** What the first request checks before anything is written. */
    private static function check($p, $dest, $to, $overwrite, $min_free)
    {
        if ($p['unsafe']) {
            WPL7_Connect_Files::failure('unsafe_archive', ['message' => 'The archive has entries that would land outside the folder: '
                . implode(', ', array_slice($p['unsafe'], 0, 5))]);
        }
        $clashes = self::clashes($p['plan']);
        if ($clashes) {
            WPL7_Connect_Files::failure('bad_archive', ['message' => 'The archive has entries that cannot all be extracted: '
                . implode(', ', array_slice($clashes, 0, 5))]);
        }
        // A folder entry only makes sure its folder is there: what goes into it is its files' to check.
        foreach ($p['plan'] as $item) {
            if (WPL7_Connect_Files::is_own($dest . '/' . $item[1], false)) {
                WPL7_Connect_Files::failure('protected', ['path' => WPL7_Connect_Files::join($to, $item[1])]);
            }
        }
        WPL7_Connect_Files::need_space($dest, $p['total'], $min_free, $to);
        // Where chmod() is disabled, a file replaced takes what PHP gives a new one: when that is
        // more open than a file the archive would replace, nothing is extracted.
        $open = $overwrite && !function_exists('chmod') ? WPL7_Connect_Files::new_file_mode($dest) : null;
        $more_open = [];
        $conflicts = [];
        $seen = [];
        foreach ($p['plan'] as $item) {
            list(, $rel, $dir) = $item;
            $parts = explode('/', $rel);
            $path = $dest;
            $last = count($parts) - 1;
            foreach ($parts as $k => $seg) {
                $path .= '/' . $seg;
                $shown = WPL7_Connect_Plugin::utf8_display(substr($path, strlen($dest) + 1));
                if ($k < $last) {
                    if (isset($seen[$path])) {
                        continue;
                    }
                    $seen[$path] = true;
                    if (is_link($path)) {
                        $conflicts[] = $shown . ' (a symlink)';
                        break;
                    }
                    if (file_exists($path) && !is_dir($path)) {
                        $conflicts[] = $shown . ' (a file where a folder is needed)';
                        break;
                    }
                    continue;
                }
                if (is_link($path)) {
                    $conflicts[] = $shown . ' (a symlink)';
                    break;
                }
                if (!file_exists($path)) {
                    break;
                }
                if ($dir && !is_dir($path)) {
                    $conflicts[] = $shown . ' (a file where a folder is needed)';
                } elseif (!$dir && is_dir($path)) {
                    $conflicts[] = $shown . ' (a folder where a file is needed)';
                } elseif (!$dir && !$overwrite) {
                    $conflicts[] = $shown;
                } elseif (!$dir && $open !== null && !is_link($path)) {
                    $st = @stat($path);
                    if ($st !== false && ($open & ~($st['mode'] & 0777)) !== 0) {
                        $more_open[] = $shown;
                    }
                }
            }
        }
        if ($conflicts) {
            WPL7_Connect_Files::failure('exists', ['path' => $to, 'conflicts' => array_slice($conflicts, 0, 50), 'count' => count($conflicts)]);
        }
        if ($more_open) {
            WPL7_Connect_Files::failure('mode', ['path' => $to, 'conflicts' => array_slice($more_open, 0, 50), 'count' => count($more_open)]);
        }
    }

    /**
     * One entry into place. Its folder is made as needed, and must then be exactly where it should
     * be: a link put on the way since the check would carry the write elsewhere.
     */
    private static function entry($zip, $item, $dest, $to, $overwrite, &$done)
    {
        list($i, $rel, $dir, $size) = $item;
        $target = $dest . '/' . $rel;
        $shown = WPL7_Connect_Files::join($to, $rel);
        if (WPL7_Connect_Files::is_own($target, false)) {
            WPL7_Connect_Files::failure('protected', ['path' => $shown]);
        }
        $folder = $dir ? $target : dirname($target);
        if (!is_dir($folder) && !@mkdir($folder, 0755, true)) {
            WPL7_Connect_Files::failure('denied', ['path' => $shown]);
        }
        clearstatcache(true);
        if (@realpath($folder) !== $folder) {
            WPL7_Connect_Files::failure('unsafe_archive', ['message' => 'A folder on the way to ' . WPL7_Connect_Plugin::utf8_display($rel) . ' is a link now']);
        }
        if ($dir) {
            $done['folders']++;
            return;
        }
        if (is_link($target) || is_dir($target)) {
            WPL7_Connect_Files::failure('unsafe_archive', ['message' => WPL7_Connect_Plugin::utf8_display($rel) . ' is a link or a folder on the site now']);
        }
        $in = method_exists($zip, 'getStreamIndex') ? $zip->getStreamIndex($i) : $zip->getStream($zip->getNameIndex($i));
        if (!$in) {
            WPL7_Connect_Files::failure('bad_archive', ['message' => 'Could not read ' . WPL7_Connect_Plugin::utf8_display($rel) . ' from the archive (is it encrypted?)']);
        }
        $tmp = $folder . '/' . WPL7_Connect_Files::RESERVED . 'x.' . bin2hex(random_bytes(6));
        $out = @fopen($tmp, 'xb');
        if (!$out) {
            fclose($in);
            WPL7_Connect_Files::failure('denied', ['path' => $shown]);
        }
        // The new content of a private file is its owner's alone while it is written. Where chmod() is
        // disabled, none is written to a file PHP made more open than the one it becomes.
        $want = WPL7_Connect_Files::mode_for($target);
        if (!WPL7_Connect_Files::set_mode($tmp, $want & 0700) && !WPL7_Connect_Files::not_more_open($tmp, $want)) {
            fclose($in);
            fclose($out);
            @unlink($tmp);
            WPL7_Connect_Files::failure('mode', ['path' => $shown]);
        }
        $got = 0;
        $problem = null;
        while (!feof($in)) {
            $buf = fread($in, 1048576);
            if ($buf === false) {
                $problem = ['bad_archive', 'Reading ' . WPL7_Connect_Plugin::utf8_display($rel) . ' from the archive failed'];
                break;
            }
            $got += strlen($buf);
            if ($got > $size) {
                $problem = ['bad_archive', WPL7_Connect_Plugin::utf8_display($rel) . ' inflates past the size the archive declares; refusing it'];
                break;
            }
            if (fwrite($out, $buf) !== strlen($buf)) {
                $problem = ['no_space', 'Writing ' . WPL7_Connect_Plugin::utf8_display($rel) . ' failed - is the disk full?'];
                break;
            }
        }
        fclose($in);
        fclose($out);
        if ($problem === null && $got !== $size) {
            $problem = ['bad_archive', WPL7_Connect_Plugin::utf8_display($rel) . ' is damaged in the archive'];
        }
        if ($problem !== null) {
            @unlink($tmp);
            WPL7_Connect_Files::failure($problem[0], ['message' => $problem[1]]);
        }
        // A file replaced keeps its permissions: a 0600 one stays private.
        if (!WPL7_Connect_Files::take_mode($tmp, $target)) {
            @unlink($tmp);
            WPL7_Connect_Files::failure('mode', ['path' => $shown]);
        }
        if ($overwrite) {
            if (!@rename($tmp, $target)) {
                @unlink($tmp);
                WPL7_Connect_Files::failure('denied', ['path' => $shown]);
            }
        } else {
            $claimed = self::claim($tmp, $target);
            if ($claimed !== true) {
                // Something took the name since the first request checked it: kept, as overwrite says.
                @unlink($tmp);
                WPL7_Connect_Files::failure($claimed, ['path' => $shown]);
            }
        }
        WPL7_Connect_Files::forget_compiled($target);
        $done['files']++;
        $done['bytes'] += $got;
    }

    /**
     * A new file into a name nothing holds, never over what is there (WPL7_Connect_Files::publish_new).
     * What is there already and is this very file - an extraction that ran this far before its
     * request died - counts as put in place. True, or the reason it was not: `exists`, `denied`.
     */
    private static function claim($tmp, $target)
    {
        $put = WPL7_Connect_Files::publish_new($tmp, $target);
        if ($put !== 'exists') {
            return $put;
        }
        clearstatcache(true, $target);
        $there = @lstat($target);
        if ($there !== false && WPL7_Connect_Files::type_of($there['mode']) === 'f' && (int) $there['size'] === (int) @filesize($tmp)
            && @hash_file('sha256', $target) === @hash_file('sha256', $tmp)) {
            @unlink($tmp);
            return true;
        }
        return 'exists';
    }

    /** `fs_compress`: { op, paths, to, overwrite?, min_free? }; every path in the folder `to` goes into. */
    public static function compress($params)
    {
        $paths = isset($params['paths']) ? $params['paths'] : null;
        $to = isset($params['to']) ? $params['to'] : null;
        if (!WPL7_Connect_Files::rel_ok($to) || $to === '' || WPL7_Connect_Files::reserved(WPL7_Connect_Files::name_of($to))) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'to']);
        }
        $folder = WPL7_Connect_Files::parent_of($to);
        if (!is_array($paths) || $paths === [] || count($paths) > WPL7_Connect_Files::DELETE_MAX || array_values($paths) !== $paths) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'paths']);
        }
        foreach ($paths as $rel) {
            if (!WPL7_Connect_Files::rel_ok($rel) || $rel === '' || WPL7_Connect_Files::parent_of($rel) !== $folder) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'paths']);
            }
        }
        $overwrite = isset($params['overwrite']) ? $params['overwrite'] : false;
        $min_free = isset($params['min_free']) ? $params['min_free'] : 0;
        if (!is_bool($overwrite)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'overwrite']);
        }
        if (!is_int($min_free) || $min_free < 0) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'min_free']);
        }
        if (!class_exists('ZipArchive')) {
            WPL7_Connect_Files::failure('no_zip');
        }
        $dir = WPL7_Connect_Files::folder_of($folder);
        $target = $dir . '/' . WPL7_Connect_Files::name_of($to);
        clearstatcache(true, $target);
        $old = @lstat($target);
        if ($old !== false) {
            if (!$overwrite) {
                WPL7_Connect_Files::failure('exists', ['path' => $to]);
            }
            if (WPL7_Connect_Files::type_of($old['mode']) === 'd') {
                WPL7_Connect_Files::failure('wrong_type', ['path' => $to]);
            }
        }
        if (WPL7_Connect_Files::is_own($target, false)) {
            WPL7_Connect_Files::failure('protected', ['path' => $to]);
        }
        if (!@is_writable($dir)) {
            WPL7_Connect_Files::failure('denied', ['path' => $folder]);
        }
        // Archives a request did not live to finish: named exactly as below, as old as stale_after() says.
        $age = WPL7_Connect_Files::stale_after();
        foreach ((array) @scandir($dir, SCANDIR_SORT_NONE) as $name) {
            if (!is_string($name) || preg_match('/^\.wpl7-zip\.[0-9a-f]{12}\.part$/D', $name) !== 1) {
                continue;
            }
            $st = @lstat($dir . '/' . $name);
            if ($st !== false && WPL7_Connect_Files::type_of($st['mode']) === 'f' && ($age === 0 || (int) $st['mtime'] < time() - $age)) {
                @unlink($dir . '/' . $name);
            }
        }
        WPL7_Connect_Server::long_request(0);
        $tmp = $dir . '/' . WPL7_Connect_Files::RESERVED . 'zip.' . bin2hex(random_bytes(6)) . '.part';
        $zip = new ZipArchive();
        if ($zip->open($tmp, ZipArchive::CREATE | ZipArchive::EXCL) !== true) {
            WPL7_Connect_Files::failure('denied', ['path' => $folder]);
        }
        $stats = ['files' => 0, 'folders' => 0, 'bytes' => 0, 'skipped' => 0];
        $closed = false;
        try {
            foreach ($paths as $rel) {
                $name = WPL7_Connect_Files::name_of($rel);
                clearstatcache(true, $dir . '/' . $name);
                if (@lstat($dir . '/' . $name) === false) {
                    WPL7_Connect_Files::failure('not_found', ['path' => $rel]);
                }
                self::add($zip, $dir, $name, $stats);
            }
            WPL7_Connect_Files::need_space($dir, $stats['bytes'], $min_free, $to);
            $closed = true;
            if (!$zip->close()) {
                WPL7_Connect_Files::failure('denied', ['path' => $to, 'message' => 'Writing the archive failed: ' . $zip->getStatusString()]);
            }
        } catch (Throwable $e) {
            if (!$closed) {
                // addFile() writes nothing until close(): drop what was added, or close() would
                // write the archive the free-space check just refused.
                @$zip->unchangeAll();
                @$zip->close();
            }
            @unlink($tmp);
            throw $e;
        }
        if (!WPL7_Connect_Files::take_mode($tmp, $target)) {
            @unlink($tmp);
            WPL7_Connect_Files::failure('mode', ['path' => $to]);
        }
        if ($overwrite) {
            if (!@rename($tmp, $target)) {
                @unlink($tmp);
                WPL7_Connect_Files::failure('denied', ['path' => $to]);
            }
        } else {
            $put = WPL7_Connect_Files::publish_new($tmp, $target);
            if ($put !== true) {
                @unlink($tmp);
                WPL7_Connect_Files::failure($put, ['path' => $to]);
            }
        }
        return $stats + ['entry' => WPL7_Connect_Files::record($target, WPL7_Connect_Files::name_of($to))];
    }

    /** Room for one more entry: an archive holds no more than an extraction takes, folders counted (ZipArchive::numFiles). */
    private static function one_more($stats)
    {
        if ($stats['files'] + $stats['folders'] >= self::MAX_ENTRIES) {
            WPL7_Connect_Files::failure('too_large', ['message' => 'More than ' . self::MAX_ENTRIES . ' files and folders to compress']);
        }
    }

    /** One entry and what is below it, under its name in the folder; links and the panel's temporary files left out. */
    private static function add($zip, $dir, $rel, &$stats)
    {
        $abs = $dir . '/' . $rel;
        $st = @lstat($abs);
        if ($st === false) {
            return;
        }
        $type = WPL7_Connect_Files::type_of($st['mode']);
        if ($type === 'd') {
            self::one_more($stats);
            $zip->addEmptyDir($rel);
            $stats['folders']++;
            $names = @scandir($abs, SCANDIR_SORT_NONE);
            if (!is_array($names)) {
                $stats['skipped']++;
                return;
            }
            sort($names, SORT_STRING);
            foreach ($names as $name) {
                if ($name === '.' || $name === '..' || WPL7_Connect_Files::reserved($name)) {
                    continue;
                }
                self::add($zip, $dir, $rel . '/' . $name, $stats);
            }
            return;
        }
        if ($type !== 'f' || !@is_readable($abs)) {
            $stats['skipped']++;
            return;
        }
        self::one_more($stats);
        $zip->addFile($abs, $rel);
        $stats['files']++;
        $stats['bytes'] += (int) $st['size'];
    }
}
