/**
 * Every seed, in the order they depend on each other. Each one is a file of its own, so one
 * page's data can be changed without reading the rest.
 */
import type { TestWorld } from '../../test/helpers.js';
import { seedReminders } from './reminders.js';
import { seedServers } from './servers.js';
import { presentSrvAs } from './paths.js';
import { seedSites } from './sites.js';
import { seedExternalSites } from './external.js';
import { seedInventory } from './inventory.js';
import { seedTraffic } from './traffic.js';
import { seedSearchConsole } from './searchConsole.js';
import { seedMarketing } from './marketing.js';
import { seedBackups } from './backups.js';
import { seedJobs } from './jobs.js';
import { installDemoDocker } from './docker.js';
import { seedMail } from './mail.js';
import { seedSecurity } from './security.js';
import { seedAccounts } from './accounts.js';
import { seedRecipes } from './recipes.js';
import { seedFtp } from './ftp.js';
import { seedImports } from './imports.js';
import { installDemoTerminal } from './terminal.js';
import { seedDatabases } from './databases.js';
import { seedApps } from './apps.js';
import { seedPhp } from './php.js';
import { seedGroups } from './groups.js';

export async function seedAll(world: TestWorld): Promise<void> {
  seedServers(world);
  presentSrvAs(world);
  seedSites(world);
  seedExternalSites(world);
  seedInventory(world);
  seedTraffic(world);
  seedSearchConsole(world);
  seedMarketing(world);
  seedBackups(world);
  seedJobs(world);
  installDemoDocker(world);
  seedMail(world);
  seedSecurity(world);
  seedAccounts(world);
  seedRecipes(world);
  seedFtp(world);
  seedDatabases(world);
  seedImports(world);
  installDemoTerminal(world);
  seedReminders(world);
  seedPhp(world);
  // Last: none of the seeds above is for a container app.
  seedApps(world);
  // After every site there is.
  seedGroups(world);
}
