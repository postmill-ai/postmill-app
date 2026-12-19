import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { promises as fs } from 'fs';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { resolveInsideTmp } from './design-import.validation';

/**
 * Removes a disk-spooled upload when the request fails before its handler runs.
 *
 * `FileInterceptor` with `diskStorage` writes the upload during the interceptor
 * phase, and each route's handler unlinks it in its own `finally` — so an
 * accepted upload is covered. But Nest runs param pipes BEFORE the handler: a
 * rejected file (`DesignImportValidationPipe`) or an invalid `@Body()` (the
 * global `ValidationPipe`, which forbids undeclared fields) throws with the
 * spool file already on disk, and the handler's `finally` never executes. This
 * interceptor holds the outer observable, so it sees those pipe errors and
 * deletes the file. Deleting on success stays the handler's job.
 *
 * Deletion is confined to the OS temp dir (`resolveInsideTmp`); a path outside
 * it — or a request without a spooled file — is left untouched.
 */
@Injectable()
export class TempUploadCleanupInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) => {
        const request = context
          .switchToHttp()
          .getRequest<{ file?: { path?: string } }>();
        return from(this.removeSpooledFile(request.file?.path)).pipe(
          mergeMap(() => throwError(() => error))
        );
      })
    );
  }

  private async removeSpooledFile(filePath?: string): Promise<void> {
    if (!filePath) {
      return;
    }
    const safePath = resolveInsideTmp(filePath);
    if (!safePath) {
      return;
    }
    try {
      await fs.unlink(safePath);
    } catch {
      // Best-effort: a missing/already-removed file must not mask the error.
    }
  }
}
