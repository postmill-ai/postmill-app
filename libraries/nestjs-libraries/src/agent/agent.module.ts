import { Global, Module } from '@nestjs/common';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { GeneratorPictureStorageService } from '@postmill-ai/nestjs-libraries/agent/generator-picture-storage.service';

@Global()
@Module({
  providers: [AgentGraphService, GeneratorPictureStorageService],
  get exports() {
    return this.providers;
  },
})
export class AgentModule {}
