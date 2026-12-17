import { Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import { shutdownTracing } from './tracing.js';

@Injectable()
class TracingShutdown implements OnApplicationShutdown {
  // Sends spans still in the buffer before the process exits.
  async onApplicationShutdown(): Promise<void> {
    await shutdownTracing();
  }
}

@Module({ providers: [TracingShutdown] })
export class TracingModule {}
