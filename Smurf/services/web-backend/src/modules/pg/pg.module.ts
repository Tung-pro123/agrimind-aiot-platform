import { Global, Module } from '@nestjs/common';
import { PgService } from './pg.service';
import { TenantRepository } from './tenant.repository';

@Global()
@Module({
  providers: [PgService, TenantRepository],
  exports: [PgService, TenantRepository],
})
export class PgModule {}
