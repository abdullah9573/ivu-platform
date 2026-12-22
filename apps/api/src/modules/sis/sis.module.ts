import { Module, type DynamicModule } from '@nestjs/common';
import { AcademicStructureController } from './academic-structure/api/academic-structure.controller.js';

/**
 * The sis module (data model 2.7): since Milestone 1 task 22, the academic
 * structure (calendars, sessions, key dates, intakes, course offerings and
 * sections). It uses the API's database clients from DatabaseModule (global).
 */
@Module({})
export class SisModule {
  static forRoot(): DynamicModule {
    return { module: SisModule, controllers: [AcademicStructureController] };
  }
}
