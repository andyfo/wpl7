import { describe, expect, it } from 'vitest';
import type { DockerPort, RunResult } from '../../src/services/docker.js';
import { WpService, wpCliFailure } from '../../src/services/wp.js';

// WP-CLI's own words in these cases, as WP-CLI 2.12 on PHP 8.4 printed them for stand-in plugins.
const REDIRECTED: RunResult = {
  stdout: "Unpacking the package...\nInstalling the plugin...\nPlugin installed successfully.\nActivating 'welcome-redirect'...\n",
  stderr:
    'Warning: Some code is trying to do a URL redirect. Backtrace:\n' +
    "#0 /var/www/html/wp-includes/class-wp-hook.php(355): WP_CLI\\Utils\\wp_redirect_handler('http://example....')\n" +
    "#1 /var/www/html/wp-includes/plugin.php(206): WP_Hook->apply_filters('http://example....', Array)\n",
  exitCode: 1,
};
const FATAL: RunResult = {
  stdout: "Plugin installed successfully.\nActivating 'welcome-redirect'...\n",
  stderr:
    '[01-Jan-2026 12:00:00 UTC] PHP Fatal error:  Uncaught RuntimeException: setup failed in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:6\n' +
    'Stack trace:\n' +
    "#0 /var/www/html/wp-includes/class-wp-hook.php(353): {closure}(false)\n" +
    '#1 {main}\n' +
    '  thrown in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php on line 6\n',
  exitCode: 255,
};
// WP-CLI 3.0.1 on PHP 8.4, the same redirect: turned down, a warning with the backtrace on its line,
// exit status 0, and no Success line.
const REDIRECTED_WP_CLI_3: RunResult = {
  stdout: "Unpacking the package...\nInstalling the plugin...\nPlugin installed successfully.\nActivating 'welcome-redirect'...\n",
  stderr:
    "Warning: Some code is trying to do a URL redirect. Backtrace: #0 /var/www/html/wp-includes/class-wp-hook.php(355): WP_CLI\\Runner->{closure:WP_CLI\\Runner::setup_bootstrap_hooks():2609}('http://example....')\n" +
    "#1 /var/www/html/wp-includes/plugin.php(206): WP_Hook->apply_filters('http://example....', Array)\n",
  exitCode: 0,
};
// WP-CLI 3.0.1 on PHP 8.4, the same crash: WordPress's handler, and no line of PHP's own.
const FATAL_WP_CLI_3: RunResult = {
  stdout: "Unpacking the package...\nInstalling the plugin...\nPlugin installed successfully.\nActivating 'welcome-redirect'...\n",
  stderr:
    'Error: There has been a critical error on this website.\n' +
    '\n' +
    'Uncaught Error: Call to undefined function welcome_redirect_setup() in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:6\n' +
    'Stack trace:\n' +
    "#0 /var/www/html/wp-includes/class-wp-hook.php(353): {closure:/var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:5}(false)\n" +
    '#1 {main}\n' +
    '  thrown\n' +
    '\n' +
    'This error may have been caused by the plugin welcome-redirect.\n' +
    'To skip this plugin, run the command again with:\n' +
    '  --skip-plugins=welcome-redirect\n',
  exitCode: 255,
};
const NOT_FOUND: RunResult = {
  stdout: '',
  stderr: "Warning: welcome-redirect: Plugin not found.\nWarning: The 'welcome-redirect' plugin could not be found.\nError: No plugins installed.\n",
  exitCode: 1,
};
const ok = (stdout = ''): RunResult => ({ stdout, stderr: '', exitCode: 0 });
const listing = (status: string | null): RunResult =>
  ok(JSON.stringify([{ name: 'other', status: 'active' }, ...(status ? [{ name: 'welcome-redirect', status }] : [])]));

/** WpService over a Docker that answers each exec with the next of `answers`, and records the command. */
function wpWith(...answers: RunResult[]) {
  const commands: string[] = [];
  const docker = {
    exec: async (_name: string, cmd: string[]) => {
      commands.push(cmd.join(' '));
      const answer = answers.shift();
      if (!answer) throw new Error(`no answer scripted for ${cmd.join(' ')}`);
      return answer;
    },
  } as unknown as DockerPort;
  return { wp: new WpService(docker), commands };
}

const STATE_CHECK = 'wp plugin list --format=json --fields=name,status --skip-update-check --skip-plugins --skip-themes';

describe('a plugin install or activation is judged by what WordPress has', () => {
  it('takes a run that succeeded at its word, without asking WordPress', async () => {
    const { wp, commands } = wpWith(ok("Plugin 'welcome-redirect' activated.\nSuccess: Installed 1 of 1 plugins."));
    expect(await wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true, 'admin')).toEqual({ outcome: 'done', error: null });
    expect(commands).toEqual(['wp plugin install welcome-redirect --activate --user=admin']);
  });

  it('is done when the plugin ended PHP after WordPress saved it active, as Breakdance does on its first activation', async () => {
    const { wp, commands } = wpWith(REDIRECTED, listing('active'));
    expect(await wp.installPlugin('wp-blog', '/srv/plugins/welcome-redirect-1a2b.zip', 'welcome-redirect', true, 'admin')).toEqual({
      outcome: 'done',
      error: null,
    });
    // Read with the plugins not loaded, and without asking every update server.
    expect(commands).toEqual(['wp plugin install /srv/plugins/welcome-redirect-1a2b.zip --activate --user=admin', STATE_CHECK]);
  });

  it('is done, with the error, when the plugin crashed after WordPress saved it active', async () => {
    const { wp } = wpWith(FATAL, listing('active'));
    expect(await wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true)).toEqual({
      outcome: 'done',
      error: 'PHP Fatal error: Uncaught RuntimeException: setup failed in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:6',
    });
  });

  it('is installed but not active when the activation did not get that far', async () => {
    const { wp } = wpWith(FATAL, listing('inactive'));
    const change = await wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true);
    expect(change.outcome).toBe('inactive');
    expect(change.error).toContain('setup failed');
  });

  it('reads WP-CLI 3\'s crash the same way', async () => {
    const change = await wpWith(FATAL_WP_CLI_3, listing('inactive')).wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true);
    expect(change).toEqual({
      outcome: 'inactive',
      error: 'PHP Fatal error: Uncaught Error: Call to undefined function welcome_redirect_setup() in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:6',
    });
  });

  it('asks WordPress when WP-CLI 3 exits 0 without its Success line, as a turned-down redirect makes it', async () => {
    const stopped = wpWith(REDIRECTED_WP_CLI_3, listing('inactive'));
    expect(await stopped.wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true, 'admin')).toEqual({
      outcome: 'inactive',
      error: 'Warning: Some code is trying to do a URL redirect.',
    });
    expect(stopped.commands).toEqual(['wp plugin install welcome-redirect --activate --user=admin', STATE_CHECK]);
    // Breakdance's case: saved as active before the redirect.
    expect(await wpWith(REDIRECTED_WP_CLI_3, listing('active')).wp.activatePlugin('wp-blog', 'welcome-redirect')).toEqual({ outcome: 'done', error: null });
  });

  it('is done when an inactive plugin is all that was asked for', async () => {
    const { wp } = wpWith(REDIRECTED, listing('inactive'));
    expect(await wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', false)).toEqual({ outcome: 'done', error: null });
  });

  it('failed when WordPress does not have the plugin, or cannot say, or the folder is not known', async () => {
    expect(await wpWith(NOT_FOUND, listing(null)).wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true)).toEqual({
      outcome: 'failed',
      error: "Warning: welcome-redirect: Plugin not found. Warning: The 'welcome-redirect' plugin could not be found. Error: No plugins installed.",
    });
    const broken = wpWith(REDIRECTED, { stdout: '', stderr: 'Error: Error establishing a database connection.', exitCode: 1 });
    expect((await broken.wp.installPlugin('wp-blog', 'welcome-redirect', 'welcome-redirect', true)).outcome).toBe('failed');
    const unknown = wpWith(REDIRECTED);
    expect((await unknown.wp.installPlugin('wp-blog', '/srv/plugins/loose-files.zip', null, true)).outcome).toBe('failed');
    expect(unknown.commands).toHaveLength(1);
  });

  it('judges an activation the same way', async () => {
    const { wp, commands } = wpWith(REDIRECTED, listing('active'));
    expect(await wp.activatePlugin('wp-blog', 'welcome-redirect', '7')).toEqual({ outcome: 'done', error: null });
    expect(commands).toEqual(['wp plugin activate welcome-redirect --user=7', STATE_CHECK]);
    expect((await wpWith(FATAL, listing('inactive')).wp.activatePlugin('wp-blog', 'welcome-redirect')).outcome).toBe('inactive');
  });
});

describe('wpCliFailure', () => {
  it("names PHP's fatal error without the log's timestamp or the stack trace", () => {
    expect(wpCliFailure(FATAL)).toBe(
      'PHP Fatal error: Uncaught RuntimeException: setup failed in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:6',
    );
  });

  it("names the error under WordPress's critical error message, as WP-CLI 3 prints a crash", () => {
    expect(wpCliFailure(FATAL_WP_CLI_3)).toBe(
      'PHP Fatal error: Uncaught Error: Call to undefined function welcome_redirect_setup() in /var/www/html/wp-content/plugins/welcome-redirect/welcome-redirect.php:6',
    );
    // A crash WP-CLI 3 also logged keeps PHP's own line.
    expect(wpCliFailure({ ...FATAL_WP_CLI_3, stderr: `${FATAL.stderr}${FATAL_WP_CLI_3.stderr}` })).toMatch(/^PHP Fatal error: Uncaught RuntimeException: setup failed/);
  });

  it("gives WP-CLI's warnings and error, without the backtrace under a warning", () => {
    expect(wpCliFailure(NOT_FOUND)).toBe(
      "Warning: welcome-redirect: Plugin not found. Warning: The 'welcome-redirect' plugin could not be found. Error: No plugins installed.",
    );
    expect(wpCliFailure(REDIRECTED)).toBe('Warning: Some code is trying to do a URL redirect.');
    expect(wpCliFailure(REDIRECTED_WP_CLI_3)).toBe('Warning: Some code is trying to do a URL redirect.');
  });

  it('falls back on the exit code, and keeps to a log line', () => {
    expect(wpCliFailure({ stdout: 'Activating ...', stderr: '', exitCode: 1 })).toBe('exit code 1');
    expect(wpCliFailure({ stdout: '', stderr: `Error: ${'x'.repeat(1000)}`, exitCode: 1 })).toHaveLength(300);
  });
});
