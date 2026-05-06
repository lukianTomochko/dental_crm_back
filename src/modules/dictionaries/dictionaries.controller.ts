import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { DictionariesService } from './dictionaries.service';
import { DICTIONARIES } from './dictionaries.registry';
import { RolesGuard } from '../../core/auth/roles.guard';
import { Roles } from '../../core/auth/roles.decorator';

/**
 * Single controller serving every dictionary listed in
 * `dictionaries.registry.ts`. The `:entity` slug is validated against
 * the registry inside the service (404 if unknown).
 *
 * Routes that DO NOT use the generic flow:
 *   - `GET    /dictionaries/procedures-grouped`  → category-grouped Accordion data
 *   - `POST   /dictionaries/procedures`          → time/decimal-aware create
 *   - `PUT    /dictionaries/procedures/:id`      → time/decimal-aware update
 *   - `DELETE /dictionaries/procedures/:id`      → DoctorProcedures FK guard
 *
 * Putting the literal `procedures*` paths BEFORE the dynamic
 * `:entity` routes is critical — otherwise `:entity` would swallow
 * "procedures-grouped" as if it were a dictionary slug.
 */
@Controller('dictionaries')
@UseGuards(RolesGuard)
// Every endpoint on this controller is admin-only. The Firestore
// role lookup adds one read per request — acceptable for an admin
// surface that's only hit when the user navigates the dictionaries
// page or the import/export flow.
@Roles('Admin', 'System')
export class DictionariesController {
  constructor(private readonly service: DictionariesService) {}

  // ---------- Discovery: lets the FE build the sidebar dynamically. ----------
  @Get()
  async listDictionaries() {
    return Object.values(DICTIONARIES).map((cfg) => ({
      apiKey: cfg.apiKey,
      title: cfg.title,
      fields: Object.entries(cfg.fields).map(([k, f]) => ({
        key: k,
        label: f.label,
        type: f.type,
        required: !!f.required,
        maxLen: f.maxLen,
        refApiKey: f.refApiKey,
      })),
    }));
  }

  // ---------- Procedures: special endpoints (declared FIRST). ----------
  @Get('procedures-grouped')
  async proceduresGrouped() {
    return this.service.listProceduresGrouped();
  }

  @Post('procedures')
  async createProcedure(@Body() body: any) {
    return this.service.createProcedure(body || {});
  }

  @Put('procedures/:id')
  async updateProcedure(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.updateProcedure(id, body || {});
  }

  @Delete('procedures/:id')
  async removeProcedure(@Param('id', ParseIntPipe) id: number) {
    return this.service.removeProcedure(id);
  }

  // ---------- CSV export / bulk import. ----------
  // Declared BEFORE the catch-all `:entity` GET so the literal
  // segment `export.csv` / `import` is matched first; otherwise the
  // generic handler would treat them as dictionary slugs and 404.
  //
  // Export streams `text/csv` directly via `@Res()` because RTK Query
  // handles binary text fine but JSON-wrapping a CSV would defeat
  // browser-native "save as" behaviour.
  @Get(':entity/export.csv')
  async exportCsv(
    @Param('entity') entity: string,
    @Res() res: Response,
  ) {
    const { filename, csv } = await this.service.exportCsv(entity);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"`,
    );
    res.send(csv);
  }

  @Post(':entity/import')
  async importCsv(
    @Param('entity') entity: string,
    @Body() body: { rows?: any[] },
  ) {
    return this.service.importRows(entity, body?.rows || []);
  }

  // ---------- Generic registry-driven CRUD. ----------
  @Get(':entity')
  async list(@Param('entity') entity: string) {
    return this.service.list(entity);
  }

  @Post(':entity')
  async create(@Param('entity') entity: string, @Body() body: any) {
    return this.service.create(entity, body || {});
  }

  @Put(':entity/:id')
  async update(
    @Param('entity') entity: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.update(entity, id, body || {});
  }

  @Delete(':entity/:id')
  async remove(
    @Param('entity') entity: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.remove(entity, id);
  }
}
