import { Module, type DynamicModule } from '@nestjs/common';
import { FilesController } from './files/api/files.controller.js';
import { FILE_OBJECT_STORAGE } from './files/api/files-tokens.js';
import type { ObjectStorage } from './storage/domain/object-storage.js';

/** Options of the files module. */
export interface FilesModuleOptions {
  /** Where file objects live: S3 (or the local emulator) in the app. */
  readonly storage: ObjectStorage;
}

/**
 * The files module (Milestone 1 task 6): uploads through presigned S3
 * POSTs, checked downloads, over `core.files`. It uses the API's database
 * clients from DatabaseModule (global).
 */
@Module({})
export class FilesModule {
  static forRoot(options: FilesModuleOptions): DynamicModule {
    return {
      module: FilesModule,
      controllers: [FilesController],
      providers: [{ provide: FILE_OBJECT_STORAGE, useValue: options.storage }],
    };
  }
}
