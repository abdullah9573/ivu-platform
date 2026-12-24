import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import {
  PERSONAL_DATA_KEY_STORE,
  type CounterStore,
  type PersonalDataKeyStore,
} from '../../platform/index.js';
import type { ObjectStorage, ObjectWriter } from '../files/index.js';
import { AcademicStructureController } from './academic-structure/api/academic-structure.controller.js';
import { CourseRegistrationController } from './course-registration/api/course-registration.controller.js';
import {
  LETTER_FILE_STORAGE,
  LETTER_VERIFICATION_LIMITER,
  LetterVerificationController,
  OwnLettersController,
  RegistrarLettersController,
} from './letters/api/letters.controller.js';
import { LetterVerificationLimiter } from './letters/application/letter-verification.js';
import { StudentsController } from './students/api/students.controller.js';
import {
  StudentTransfersController,
  TenantTransfersController,
  TransfersController,
} from './transfers/api/transfers.controller.js';

/** What the enrolment letter routes need (Milestone 1 task 58). */
export interface SisLetterOptions {
  /** The key store: the student's name is decrypted for the approving registrar (D14). */
  readonly keyStore: PersonalDataKeyStore;
  /** The files storage: generated letters are written and served there (task 6). */
  readonly fileStorage: ObjectStorage & ObjectWriter;
  /** The shared counter of the public check's rate limit (Valkey in the app). */
  readonly counters?: CounterStore;
}

/** Options of the sis module. */
export interface SisModuleOptions {
  /** The enrolment letter routes, when the app wires their dependencies. */
  readonly letters?: SisLetterOptions;
}

/**
 * The sis module (data model 2.7): since Milestone 1 task 22, the academic
 * structure (calendars, sessions, key dates, intakes, course offerings and
 * sections); since task 28, the student's own record; since task 29, course
 * registration (enrollments, waitlists, overrides, external credit, holds);
 * since task 58, enrolment letters; since task 30, student transfers. It uses the API's database clients from DatabaseModule
 * (global).
 */
@Module({})
export class SisModule {
  static forRoot(options: SisModuleOptions = {}): DynamicModule {
    const letters = options.letters;
    const providers: Provider[] =
      letters === undefined
        ? []
        : [
            { provide: PERSONAL_DATA_KEY_STORE, useValue: letters.keyStore },
            { provide: LETTER_FILE_STORAGE, useValue: letters.fileStorage },
            {
              provide: LETTER_VERIFICATION_LIMITER,
              useValue: new LetterVerificationLimiter(
                letters.counters === undefined ? {} : { counters: letters.counters },
              ),
            },
          ];
    return {
      module: SisModule,
      controllers: [
        AcademicStructureController,
        StudentsController,
        CourseRegistrationController,
        TransfersController,
        StudentTransfersController,
        TenantTransfersController,
        ...(letters === undefined
          ? []
          : [OwnLettersController, RegistrarLettersController, LetterVerificationController]),
      ],
      providers,
    };
  }
}
