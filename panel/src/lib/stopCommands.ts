// @docs backups/overview
import { Readable } from 'node:stream';
import type { ExecPort } from './exec.js';

/**
 * Ends the processes whose command line names the marker it reads from stdin, and every process
 * they started (a pipeline's other commands, tar's gzip), with SIGTERM; prints how many. The
 * marker is an absolute folder path ending in `/`. It comes over stdin so that no command line of
 * this script's own names it: on a server that is `sudo`, `timeout` and `sh`, which would end too.
 * PID 1, this script and its parent are never signalled.
 */
export const STOP_SCRIPT = `IFS= read -r marker
case "$marker" in /?*/?*/) ;; *) exit 2 ;; esac
self=$$
matched=' '
for file in $(grep -lF -e "$marker" /proc/[0-9]*/cmdline 2>/dev/null); do
  pid=\${file#/proc/}
  matched="$matched\${pid%/cmdline} "
done
if [ "$matched" != ' ' ]; then
  pairs=''
  for proc in /proc/[0-9]*; do
    { IFS= read -r stat < "$proc/stat"; } 2>/dev/null || continue
    rest=\${stat##*") "}
    set -f
    set -- $rest
    set +f
    pairs="$pairs \${proc#/proc/}:$2"
  done
  grew=1
  while [ "$grew" = 1 ]; do
    grew=0
    for pair in $pairs; do
      case "$matched" in *" \${pair%%:*} "*) continue ;; esac
      case "$matched" in *" \${pair#*:} "*) matched="$matched\${pair%%:*} "; grew=1 ;; esac
    done
  done
fi
count=0
for pid in $matched; do
  case "$pid" in 1|"$self"|"$PPID") continue ;; esac
  kill -TERM "$pid" 2>/dev/null && count=$((count + 1))
done
echo "$count"`;

/** How often a stop is looked for while the commands run, and how soon the ending is tried again. */
const LOOK_MS = 1000;
const AGAIN_MS = 3000;

/**
 * End the commands that name `marker` where `exec` runs them, and what they started (STOP_SCRIPT):
 * how many processes were signalled. 0 where there is no /proc to read.
 */
export async function stopCommandsNaming(exec: ExecPort, marker: string): Promise<number> {
  const res = await exec.runWithInput('sh', ['-c', STOP_SCRIPT], Readable.from([`${marker}\n`]), { timeoutMs: 60_000 });
  const count = Number(res.stdout.trim());
  return res.exitCode === 0 && Number.isFinite(count) ? count : 0;
}

/**
 * Runs `body`, whose commands all name `marker` (a folder of its own), and ends them once
 * `stopped()` says so: every few seconds until `body` has settled, so a command that was only
 * starting is not missed. What runs without a process of its own, as a dump read through Docker's
 * API, is handed `signal`, which aborts then. `body` then sees its command fail, and is to ask
 * `stopped()` before it calls that a failure. No ending is under way once this has returned: what
 * follows may remove the folder.
 */
export async function stopWhenAsked<T>(
  exec: ExecPort,
  marker: string,
  stopped: (() => boolean) | undefined,
  body: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  if (!stopped) return body(abort.signal);
  let ending: Promise<unknown> | null = null;
  let last = 0;
  const timer = setInterval(() => {
    if (ending || !stopped() || Date.now() - last < AGAIN_MS) return;
    last = Date.now();
    abort.abort();
    ending = stopCommandsNaming(exec, marker)
      .catch(() => 0)
      .finally(() => {
        ending = null;
      });
  }, LOOK_MS);
  timer.unref?.();
  try {
    return await body(abort.signal);
  } finally {
    clearInterval(timer);
    await ending;
  }
}
