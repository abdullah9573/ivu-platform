import { Module, type DynamicModule } from '@nestjs/common';
import { FilesController } from './files/api/files.controller.js';
import {
  FILE_APPLICANT_CLIENT_IDS,
  FILE_OBJECT_STORAGE,
  FILE_SENSITIVE_UPLOADS,
} from './files/api/files-tokens.js';
import { SelfFilesController } from './files/api/self-files.controller.js';
import type { ObjectStorage } from './storage/domain/object-storage.js';

/** Options of the files module. */
export interface FilesModuleOptions {
  /** Where file objects live: S3 (or the local emulator) in the app. */
  readonly storage: ObjectStorage;
  /**
   * The client IDs applicants sign in through (AUTH_REGISTRATION_CLIENT_IDS):
   * only they may use the self upload routes (milestone Decisions 13).
   */
  readonly applicantClientIds: readonly string[];
  /**
   * Whether sensitive uploads (an applicant's identity document, task 24)
   * are taken: never in production until the upload policy names the
   * sensitive class's KMS key (TODO(M1-14)). Defaults to false (fail closed).
   */
  readonly sensitiveUploads?: boolean;
}

/**
 * The files module (Milestone 1 task 6): uploads through presigned S3
 * POSTs, checked downloads, over `core.files`; since task 19 also a
 * person's own uploads of a self purpose (`/v1/me/files`). It uses the API's database
 * clients from DatabaseModule (global).
 */
@Module({})
export class FilesModule {
  static forRoot(options: FilesModuleOptions): DynamicModule {
    return {
      module: FilesModule,
      controllers: [FilesController, SelfFilesController],
      providers: [
        { provide: FILE_OBJECT_STORAGE, useValue: options.storage },
        { provide: FILE_APPLICANT_CLIENT_IDS, useValue: options.applicantClientIds },
        { provide: FILE_SENSITIVE_UPLOADS, useValue: options.sensitiveUploads === true },
      ],
    };
  }
}
