import { Command } from 'nestjs-command';
import { Injectable, Logger } from '@nestjs/common';
import { DemoSeeder } from '@postmill-ai/nestjs-libraries/database/seeds/demo-seeder';
import { RbacSeeder } from '@postmill-ai/nestjs-libraries/database/seeds/rbac-seeder';

@Injectable()
export class SeedDemo {
  private readonly _logger = new Logger(SeedDemo.name);

  constructor(
    private _rbacSeeder: RbacSeeder,
    private _demoSeeder: DemoSeeder,
  ) {}

  @Command({
    command: 'seed:demo',
    describe:
      'Populate the dev org with demo data (channels, posts, campaigns, media). Dev-only, idempotent. Pass --reset to wipe existing demo fixtures and reseed.',
  })
  async run() {
    // Kept dependency-light: read the flag off argv rather than wiring a
    // nestjs-command builder (the seeder also honours DEV_SEED_DEMO_RESET).
    const reset = process.argv.includes('--reset');
    // The demo cast memberships reference the system roles, so the idempotent
    // RBAC seed must land first — the same ordering constraint the seed-on-init
    // path enforces. On a fresh database without it, demo memberships are
    // written with roleId: null and the next boot's role reconciliation demotes
    // the editor/viewer personas to members.
    await this._rbacSeeder.seed();
    await this._demoSeeder.seed({ reset });
    this._logger.log('seed:demo finished.');
    return true;
  }
}
