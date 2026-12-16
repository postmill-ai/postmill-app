import { Global, Module } from '@nestjs/common';
import { CustomFileValidationPipe } from '@postmill-ai/nestjs-libraries/upload/custom.upload.validation';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StorageRepository } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.repository';
import { StorageCleanupRepository } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage-cleanup.repository';
import { StorageCleanupService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage-cleanup.service';

@Global()
@Module({
  providers: [
    CustomFileValidationPipe,
    StorageService,
    StorageRepository,
    StorageCleanupRepository,
    StorageCleanupService,
  ],
  exports: [
    CustomFileValidationPipe,
    StorageService,
    StorageRepository,
    StorageCleanupRepository,
    StorageCleanupService,
  ],
})
export class UploadModule {}
