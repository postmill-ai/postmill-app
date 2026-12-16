import { Module } from '@nestjs/common';
import { DeepgramService } from './deepgram.service';

// DeepgramService depends only on services exported by @Global modules — the
// DatabaseModule (org-media settings, media-job lifecycle, storage, file, registry)
// and the AiModule (the budget gate) — so no imports.
@Module({
  providers: [DeepgramService],
  exports: [DeepgramService],
})
export class DeepgramModule {}
