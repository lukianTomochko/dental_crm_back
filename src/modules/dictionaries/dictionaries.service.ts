import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';
import {
  DictionaryConfig,
  DICTIONARIES,
  isFkViolation,
} from './dictionaries.registry';

/**
 * Generic CRUD service driven by `DICTIONARIES` registry.
 *
 * The single `getModel()` helper returns the typed Prisma delegate by
 * name — Prisma exposes them as camelCased properties on the client
 * (e.g. `prisma.paymentMethods`). We cast through `any` because there
 * is no public way to ask Prisma for "the delegate whose name is X" at
 * compile time; the registry guarantees the names exist at boot.
 *
 * Procedures get a dedicated section in this same service because
 * (a) `ProcedureDuration` is `@db.Time`, requiring conversion to/from
 * minutes, (b) `ProcedurePrice` is `Decimal`, so we coerce both ways,
 * and (c) the FE consumes a *grouped* shape (by category) for the
 * accordion view rather than a flat list.
 */
@Injectable()
export class DictionariesService {
  constructor(private prisma: PrismaService) {}

  // ===================================================================
  // Internals
  // ===================================================================
  private resolveConfig(apiKey: string): DictionaryConfig {
    const cfg = DICTIONARIES[apiKey];
    if (!cfg) {
      throw new NotFoundException(`Невідомий довідник: ${apiKey}`);
    }
    return cfg;
  }

  /**
   * Refuse mutations against read-only dictionaries (e.g. `clinics`,
   * exposed only as an FK source). Returns HTTP 405 Method Not Allowed
   * so any FE that accidentally targets the wrong endpoint gets a
   * precise signal instead of a bland 404. The dedicated controller
   * for the entity is the only sanctioned write path.
   */
  private assertWritable(cfg: DictionaryConfig): void {
    if (cfg.readOnly) {
      throw new HttpException(
        `Довідник «${cfg.title}» доступний лише для читання через цей шлях. Використайте відповідний модуль системи.`,
        HttpStatus.METHOD_NOT_ALLOWED,
      );
    }
  }

  private getModel(modelName: string): any {
    const m = (this.prisma as any)[modelName];
    if (!m) {
      // Programmer error — registry refers to a delegate that doesn't
      // exist on the Prisma client. Surface loudly so we catch it in
      // tests instead of swallowing it as a generic 500.
      throw new Error(`Prisma delegate not found: ${modelName}`);
    }
    return m;
  }

  /**
   * Build the `data` object for create/update.
   * - `string`: trimmed, empty becomes null (when not required).
   * - `number`: coerced via Number(); empty/null/'' → null when allowed.
   * - `fk`:     coerced to integer; required FKs reject null.
   * Throws `BadRequestException` with a user-friendly Ukrainian message
   * if any required field is missing or violates `maxLen`.
   */
  private buildData(cfg: DictionaryConfig, payload: any, isCreate: boolean) {
    const data: Record<string, any> = {};
    for (const [apiField, meta] of Object.entries(cfg.fields)) {
      const raw = payload?.[apiField];
      const isPresent = raw !== undefined; // partial updates skip absent
      if (!isCreate && !isPresent) continue;

      let value: any;
      if (meta.type === 'string') {
        const s = raw == null ? '' : String(raw).trim();
        value = s.length === 0 ? null : s;
        if (meta.required && !value) {
          throw new BadRequestException(`Поле «${meta.label}» обовʼязкове`);
        }
        if (value && meta.maxLen && value.length > meta.maxLen) {
          throw new BadRequestException(
            `«${meta.label}» має містити не більше ${meta.maxLen} символів`,
          );
        }
      } else if (meta.type === 'number') {
        if (raw === '' || raw == null) {
          value = null;
        } else {
          const n = Number(raw);
          if (!Number.isFinite(n)) {
            throw new BadRequestException(`Невалідне значення для «${meta.label}»`);
          }
          value = n;
        }
        if (meta.required && value == null) {
          throw new BadRequestException(`Поле «${meta.label}» обовʼязкове`);
        }
      } else {
        // fk
        if (raw === '' || raw == null) {
          value = null;
        } else {
          const n = Number(raw);
          if (!Number.isFinite(n) || n <= 0) {
            throw new BadRequestException(`Невалідне посилання у «${meta.label}»`);
          }
          value = n;
        }
        if (meta.required && value == null) {
          throw new BadRequestException(`Поле «${meta.label}» обовʼязкове`);
        }
      }
      data[meta.column] = value;
    }
    // Stamp UpdateDatetime on every write so the audit columns stay fresh.
    data['UpdateDatetime'] = new Date();
    return data;
  }

  /**
   * Pre-flight FK guard. We count rows in each dependent table BEFORE
   * issuing `delete()` so we can surface a clean message naming the
   * offending relation (e.g. "Спосіб оплати використовується у
   * Рахунки"). Even with this in place we still wrap the delete in a
   * try/catch for the rare race where a row gets inserted between the
   * guard check and the delete — that path collapses to the same 400.
   */
  private async assertNoDependents(
    cfg: DictionaryConfig,
    id: number,
  ): Promise<void> {
    if (cfg.fkGuards.length === 0) return;
    for (const guard of cfg.fkGuards) {
      const count = await this.getModel(guard.model).count({
        where: { [guard.foreignKey]: id },
      });
      if (count > 0) {
        throw new BadRequestException(
          `Неможливо видалити запис, який використовується у «${guard.label}». Спочатку видаліть або переназначте залежні записи.`,
        );
      }
    }
  }

  // ===================================================================
  // Generic CRUD
  // ===================================================================

  async list(apiKey: string) {
    const cfg = this.resolveConfig(apiKey);
    const rows = await this.getModel(cfg.model).findMany({
      include: cfg.include,
      orderBy: cfg.orderBy,
    });
    const mapper = cfg.toDto || ((r: any) => r);
    return { items: rows.map(mapper) };
  }

  async create(apiKey: string, payload: any) {
    const cfg = this.resolveConfig(apiKey);
    this.assertWritable(cfg);
    const data = this.buildData(cfg, payload, true);
    try {
      const row = await this.getModel(cfg.model).create({
        data,
        include: cfg.include,
      });
      return cfg.toDto ? cfg.toDto(row) : row;
    } catch (err) {
      if (isFkViolation(err)) {
        throw new BadRequestException(
          'Невалідне посилання на повʼязаний запис.',
        );
      }
      throw err;
    }
  }

  async update(apiKey: string, id: number, payload: any) {
    const cfg = this.resolveConfig(apiKey);
    this.assertWritable(cfg);
    const data = this.buildData(cfg, payload, false);
    try {
      const row = await this.getModel(cfg.model).update({
        where: { [cfg.pkField]: id },
        data,
        include: cfg.include,
      });
      return cfg.toDto ? cfg.toDto(row) : row;
    } catch (err: any) {
      if (err?.code === 'P2025') {
        throw new NotFoundException('Запис не знайдено');
      }
      if (isFkViolation(err)) {
        throw new BadRequestException(
          'Невалідне посилання на повʼязаний запис.',
        );
      }
      throw err;
    }
  }

  async remove(apiKey: string, id: number) {
    const cfg = this.resolveConfig(apiKey);
    this.assertWritable(cfg);
    await this.assertNoDependents(cfg, id);
    try {
      await this.getModel(cfg.model).delete({
        where: { [cfg.pkField]: id },
      });
      return { id, deleted: true };
    } catch (err: any) {
      if (err?.code === 'P2025') {
        throw new NotFoundException('Запис не знайдено');
      }
      // Defence in depth: even if a guard was forgotten, FK violations
      // collapse to the standard "in use" 400 the FE already handles.
      if (isFkViolation(err)) {
        throw new BadRequestException(
          'Неможливо видалити запис: він використовується іншими сутностями системи.',
        );
      }
      throw err;
    }
  }

  // ===================================================================
  // PROCEDURES — special handling
  // ===================================================================
  // The Procedures dictionary is structurally different:
  //   - `ProcedureDuration` is stored as `@db.Time` (a SQL Server time
  //     value). The API exposes / accepts it as integer minutes; we
  //     pack it into a Date positioned at 1970-01-01T00:MM:00Z so the
  //     Prisma driver writes the right TIME value back.
  //   - `ProcedurePrice` is `Decimal(6,1)` → we convert via Number()
  //     on read and let Prisma handle the precision on write.
  //   - The FE renders an Accordion grouped by ProcedureCategory, so
  //     we expose `listGrouped()` returning category buckets with a
  //     pre-computed `count`.
  // ===================================================================

  /** Convert integer minutes ↔ Date(1970-01-01T00:MM:00Z). */
  private minutesToTimeDate(min: number | null | undefined): Date | null {
    if (min == null || !Number.isFinite(Number(min))) return null;
    const total = Math.max(0, Math.round(Number(min)));
    const d = new Date(0);
    d.setUTCHours(Math.floor(total / 60), total % 60, 0, 0);
    return d;
  }

  private timeDateToMinutes(d: Date | null | undefined): number | null {
    if (!d) return null;
    const date = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(date.getTime())) return null;
    return date.getUTCHours() * 60 + date.getUTCMinutes();
  }

  private procedureToDto(p: any) {
    return {
      id: p.ProcedureID,
      name: p.ProcedureName || '',
      categoryId: p.ProcedureCategoryID,
      categoryName: p.ProcedureCategories?.ProcedureCategoryName || '',
      description: p.ProcedureDescription || '',
      durationMinutes: this.timeDateToMinutes(p.ProcedureDuration),
      price: p.ProcedurePrice == null ? null : Number(p.ProcedurePrice),
    };
  }

  /**
   * Returns ALL procedure categories with their procedures nested,
   * ready for the Accordion component on the FE. Empty categories are
   * included so the admin can still expand and add the first
   * procedure into them.
   */
  async listProceduresGrouped() {
    const cats = await this.prisma.procedureCategories.findMany({
      orderBy: { ProcedureCategoryName: 'asc' },
      include: {
        Procedures: {
          orderBy: { ProcedureName: 'asc' },
          include: {
            ProcedureCategories: { select: { ProcedureCategoryName: true } },
          },
        },
      },
    });
    return {
      groups: cats.map((c) => ({
        categoryId: c.ProcedureCategoryID,
        categoryName: c.ProcedureCategoryName || '',
        count: c.Procedures.length,
        items: c.Procedures.map((p) => this.procedureToDto(p)),
      })),
    };
  }

  private buildProcedureData(payload: any, isCreate: boolean) {
    const data: Record<string, any> = {};
    const setIfPresent = <T>(key: string, value: T) => {
      data[key] = value;
    };

    if (isCreate || payload?.name !== undefined) {
      const s = (payload?.name ?? '').toString().trim();
      if (!s) throw new BadRequestException('Назва процедури обовʼязкова');
      if (s.length > 40)
        throw new BadRequestException('Назва має містити не більше 40 символів');
      setIfPresent('ProcedureName', s);
    }

    if (isCreate || payload?.categoryId !== undefined) {
      const n = Number(payload?.categoryId);
      if (!Number.isFinite(n) || n <= 0) {
        throw new BadRequestException('Категорія процедури обовʼязкова');
      }
      setIfPresent('ProcedureCategoryID', n);
    }

    if (payload?.description !== undefined) {
      const s = (payload?.description ?? '').toString().trim();
      setIfPresent('ProcedureDescription', s.length === 0 ? null : s);
    }

    if (isCreate || payload?.durationMinutes !== undefined) {
      const min = payload?.durationMinutes;
      if (min == null || min === '') {
        if (isCreate) {
          throw new BadRequestException('Тривалість процедури обовʼязкова');
        }
        setIfPresent('ProcedureDuration', null);
      } else {
        const n = Number(min);
        if (!Number.isFinite(n) || n <= 0) {
          throw new BadRequestException('Невалідна тривалість');
        }
        setIfPresent('ProcedureDuration', this.minutesToTimeDate(n));
      }
    }

    if (isCreate || payload?.price !== undefined) {
      const p = payload?.price;
      if (p == null || p === '') {
        if (isCreate) {
          throw new BadRequestException('Базова ціна процедури обовʼязкова');
        }
        setIfPresent('ProcedurePrice', null);
      } else {
        const n = Number(p);
        if (!Number.isFinite(n) || n < 0) {
          throw new BadRequestException('Невалідна базова ціна');
        }
        setIfPresent('ProcedurePrice', n);
      }
    }

    data['UpdateDatetime'] = new Date();
    return data;
  }

  async createProcedure(payload: any) {
    const data = this.buildProcedureData(payload, true);
    try {
      const row = await this.prisma.procedures.create({
        data,
        include: {
          ProcedureCategories: { select: { ProcedureCategoryName: true } },
        },
      });
      return this.procedureToDto(row);
    } catch (err) {
      if (isFkViolation(err))
        throw new BadRequestException('Невалідна категорія процедури');
      throw err;
    }
  }

  async updateProcedure(id: number, payload: any) {
    const data = this.buildProcedureData(payload, false);
    try {
      const row = await this.prisma.procedures.update({
        where: { ProcedureID: id },
        data,
        include: {
          ProcedureCategories: { select: { ProcedureCategoryName: true } },
        },
      });
      return this.procedureToDto(row);
    } catch (err: any) {
      if (err?.code === 'P2025')
        throw new NotFoundException('Процедуру не знайдено');
      if (isFkViolation(err))
        throw new BadRequestException('Невалідна категорія процедури');
      throw err;
    }
  }

  // ===================================================================
  // CSV EXPORT
  // ===================================================================
  // Round-trippable serialisation. Export shape:
  //   - Headers are FE-facing field LABELS, not column names, so a
  //     human can read the file in Excel without consulting the schema.
  //   - FK fields export the human-readable label (e.g. country name)
  //     rather than the integer id. Import resolves labels back to ids
  //     by querying the referenced model.
  //   - Audit/derived columns (`id`, the various `*Name` denorms) are
  //     omitted because they're either regenerated on insert or are
  //     just labels for the FK ids.
  //   - A UTF-8 BOM is prepended so Excel detects the encoding.
  // ===================================================================

  /** Naïve but spec-correct RFC 4180 cell serialiser. */
  private csvCell(v: unknown): string {
    if (v == null) return '';
    const s = String(v);
    // Wrap in quotes if the cell contains a delimiter, quote, or
    // newline; double internal quotes per RFC 4180.
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  private rowsToCsv(headers: string[], rows: (string | number | null)[][]): string {
    const head = headers.map((h) => this.csvCell(h)).join(',');
    const body = rows
      .map((row) => row.map((v) => this.csvCell(v)).join(','))
      .join('\r\n');
    // BOM lets Excel recognise UTF-8 (Cyrillic display would break otherwise).
    return `\uFEFF${head}\r\n${body}`;
  }

  /** Public entry. Returns a `{ filename, csv }` payload the
   *  controller streams as `text/csv`. */
  async exportCsv(apiKey: string): Promise<{ filename: string; csv: string }> {
    if (apiKey === 'procedures') return this.exportProceduresCsv();
    const cfg = this.resolveConfig(apiKey);
    const rows = await this.getModel(cfg.model).findMany({
      include: cfg.include,
      orderBy: cfg.orderBy,
    });
    const fields = Object.entries(cfg.fields);
    const headers = fields.map(([, meta]) => meta.label);
    const mapper = cfg.toDto || ((r: any) => r);
    const csvRows = rows.map((row: any) => {
      const dto = mapper(row);
      return fields.map(([key, meta]) => {
        if (meta.type === 'fk') {
          // Prefer the denormalised `<labelKey>` from the include.
          // Convention used by every registry entry: the label key
          // matches the FK key with `Name` suffix, e.g.
          // `countryId` → `countryName`.
          const labelKey = key.replace(/Id$/, 'Name');
          return dto[labelKey] != null && dto[labelKey] !== ''
            ? dto[labelKey]
            : dto[key]; // fallback to the raw id
        }
        return dto[key];
      });
    });
    return {
      filename: `${cfg.apiKey}.csv`,
      csv: this.rowsToCsv(headers, csvRows),
    };
  }

  private async exportProceduresCsv() {
    const procs = await this.prisma.procedures.findMany({
      orderBy: [{ ProcedureCategoryID: 'asc' }, { ProcedureName: 'asc' }],
      include: {
        ProcedureCategories: { select: { ProcedureCategoryName: true } },
      },
    });
    const headers = ['Назва', 'Категорія', 'Опис', 'Тривалість (хв)', 'Базова ціна'];
    const rows = procs.map((p) => {
      const dto = this.procedureToDto(p);
      return [
        dto.name,
        dto.categoryName,
        dto.description,
        dto.durationMinutes,
        dto.price,
      ];
    });
    return { filename: 'procedures.csv', csv: this.rowsToCsv(headers, rows) };
  }

  // ===================================================================
  // BULK IMPORT
  // ===================================================================
  // The controller takes a parsed payload (FE handles the CSV → JSON
  // step using PapaParse) so this service only deals with row objects.
  //
  //   Input:  `{ rows: [ { <label-or-key>: <value>, ... }, ... ] }`
  //   Output: `{ created, failed, errors: [{ index, message }] }`
  //
  // Behaviour:
  //   - Each row is treated as a CREATE. Duplicates are NOT silently
  //     overwritten; if your DB has a unique constraint, the row will
  //     show up under `errors` with the SQL message. This matches the
  //     spec ("create new only" semantics for environment migration)
  //     and keeps the surface tiny.
  //   - For FK fields we accept *either* the integer id or the label.
  //     Labels are resolved up-front via one bulk query per FK column,
  //     not per row, so importing 10k rows still issues O(F) lookups.
  //   - Headers in the source CSV may use either the FE label
  //     ("Назва") or the API key ("name"). The label form is what
  //     `exportCsv` emits, so a round-trip works without remapping.
  // ===================================================================

  private async resolveFkLookups(cfg: DictionaryConfig) {
    const lookups: Record<string, Map<string, number>> = {};
    for (const [key, meta] of Object.entries(cfg.fields)) {
      if (meta.type !== 'fk' || !meta.refApiKey) continue;
      const refCfg = DICTIONARIES[meta.refApiKey];
      if (!refCfg) continue;
      const rows = await this.getModel(refCfg.model).findMany({
        include: refCfg.include,
      });
      const mapper = refCfg.toDto || ((r: any) => r);
      const map = new Map<string, number>();
      for (const r of rows) {
        const dto = mapper(r);
        if (dto.name) map.set(String(dto.name).toLowerCase(), Number(dto.id));
      }
      lookups[key] = map;
    }
    return lookups;
  }

  private buildHeaderIndex(cfg: DictionaryConfig): Map<string, string> {
    // header (lowercased) → canonical API key on the registry config.
    const map = new Map<string, string>();
    for (const [key, meta] of Object.entries(cfg.fields)) {
      map.set(key.toLowerCase(), key);
      map.set(meta.label.toLowerCase(), key);
    }
    return map;
  }

  /**
   * Build the Prisma `where` clause for natural-key matching.
   * String fields use `equals` with `mode: 'insensitive'` where the
   * provider supports it; SQL Server's collation is case-insensitive
   * by default so an `equals` is fine. FK fields are exact integer
   * matches. Returns null if any natural-key value is missing — in
   * that case we skip the lookup and let `create()` decide.
   */
  private buildNaturalKeyWhere(
    cfg: DictionaryConfig,
    normalised: Record<string, any>,
  ): Record<string, any> | null {
    const where: Record<string, any> = {};
    for (const apiField of cfg.naturalKey) {
      const meta = cfg.fields[apiField];
      if (!meta) return null; // misconfigured naturalKey
      const value = normalised[apiField];
      if (value == null || value === '') return null;
      where[meta.column] = meta.type === 'fk' ? Number(value) : value;
    }
    return where;
  }

  /**
   * Smart-merge import. For each row:
   *   1. Normalise headers + resolve FK labels → ids.
   *   2. Build the natural-key `where`. If a row exists → UPDATE,
   *      otherwise → CREATE.
   *   3. Per-row try/catch keeps a single bad row from aborting the
   *      whole batch. Errors are collected with their row index.
   *
   * Returns a summary the FE renders as a toast:
   *   `{ created, updated, failed, errors: [{ index, message }] }`
   */
  async importRows(apiKey: string, rows: any[]) {
    if (apiKey === 'procedures') return this.importProcedureRows(rows || []);
    const cfg = this.resolveConfig(apiKey);
    this.assertWritable(cfg);

    const headerIndex = this.buildHeaderIndex(cfg);
    const fkLookups = await this.resolveFkLookups(cfg);

    let created = 0;
    let updated = 0;
    const errors: { index: number; message: string }[] = [];

    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i] || {};
      const normalised: Record<string, any> = {};
      let rowFailed = false;

      for (const [headerRaw, value] of Object.entries(raw)) {
        const apiKeyForCol = headerIndex.get(String(headerRaw).toLowerCase());
        if (!apiKeyForCol) continue; // unknown column → ignore silently
        const meta = cfg.fields[apiKeyForCol];
        if (meta.type === 'fk' && value != null && value !== '') {
          // Numeric value → trust it; string → resolve via label lookup.
          const asNum = Number(value);
          if (Number.isFinite(asNum) && asNum > 0) {
            normalised[apiKeyForCol] = asNum;
          } else {
            const id = fkLookups[apiKeyForCol]?.get(
              String(value).toLowerCase(),
            );
            if (!id) {
              errors.push({
                index: i,
                message: `Рядок ${i + 1}: невідоме значення «${value}» для поля «${meta.label}»`,
              });
              rowFailed = true;
              break;
            }
            normalised[apiKeyForCol] = id;
          }
        } else {
          normalised[apiKeyForCol] = value;
        }
      }
      if (rowFailed) continue;

      try {
        const where = this.buildNaturalKeyWhere(cfg, normalised);
        const existing = where
          ? await this.getModel(cfg.model).findFirst({ where })
          : null;

        if (existing) {
          // UPDATE path: build with `isCreate: false` so missing optional
          // columns aren't forcibly nulled out (the existing row keeps
          // them). Required-field validation still runs.
          const data = this.buildData(cfg, normalised, false);
          await this.getModel(cfg.model).update({
            where: { [cfg.pkField]: existing[cfg.pkField] },
            data,
          });
          updated++;
        } else {
          // CREATE path — same `buildData` contract the manual create
          // route uses, so all required-field / maxLen guards apply.
          const data = this.buildData(cfg, normalised, true);
          await this.getModel(cfg.model).create({ data });
          created++;
        }
      } catch (err: any) {
        const msg =
          err?.response?.message ||
          err?.message ||
          'Не вдалося імпортувати рядок';
        errors.push({ index: i, message: `Рядок ${i + 1}: ${msg}` });
      }
    }

    return { created, updated, failed: errors.length, errors };
  }

  private async importProcedureRows(rows: any[]) {
    // Build header → canonical mapping for procedures (FE labels +
    // API keys both accepted, mirroring the generic flow).
    const headerIndex = new Map<string, string>([
      ['name', 'name'],
      ['назва', 'name'],
      ['categoryid', 'categoryId'],
      ['categoryname', 'categoryName'],
      ['категорія', 'categoryName'],
      ['description', 'description'],
      ['опис', 'description'],
      ['durationminutes', 'durationMinutes'],
      ['тривалість (хв)', 'durationMinutes'],
      ['price', 'price'],
      ['базова ціна', 'price'],
    ]);

    // Resolve category name → id once.
    const cats = await this.prisma.procedureCategories.findMany();
    const catByName = new Map<string, number>();
    for (const c of cats) {
      if (c.ProcedureCategoryName) {
        catByName.set(
          c.ProcedureCategoryName.toLowerCase(),
          c.ProcedureCategoryID,
        );
      }
    }

    let created = 0;
    let updated = 0;
    const errors: { index: number; message: string }[] = [];

    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i] || {};
      const norm: Record<string, any> = {};
      for (const [hdr, value] of Object.entries(raw)) {
        const key = headerIndex.get(String(hdr).toLowerCase());
        if (!key) continue;
        norm[key] = value;
      }
      // Resolve category by name when only `categoryName` was given.
      if (norm.categoryId == null && norm.categoryName) {
        const id = catByName.get(String(norm.categoryName).toLowerCase());
        if (!id) {
          errors.push({
            index: i,
            message: `Рядок ${i + 1}: невідома категорія «${norm.categoryName}»`,
          });
          continue;
        }
        norm.categoryId = id;
      }
      try {
        // Natural key for procedures = (name, categoryId). A procedure
        // with the same name in a different category is a different
        // entity (e.g. "Огляд" can exist in both "Терапія" and
        // "Ортопедія").
        let existing: { ProcedureID: number } | null = null;
        if (norm.name && norm.categoryId) {
          existing = await this.prisma.procedures.findFirst({
            where: {
              ProcedureName: String(norm.name),
              ProcedureCategoryID: Number(norm.categoryId),
            },
          });
        }

        if (existing) {
          const data = this.buildProcedureData(norm, false);
          await this.prisma.procedures.update({
            where: { ProcedureID: existing.ProcedureID },
            data,
          });
          updated++;
        } else {
          const data = this.buildProcedureData(norm, true);
          await this.prisma.procedures.create({ data });
          created++;
        }
      } catch (err: any) {
        const msg =
          err?.response?.message || err?.message || 'Не вдалося імпортувати рядок';
        errors.push({ index: i, message: `Рядок ${i + 1}: ${msg}` });
      }
    }

    return { created, updated, failed: errors.length, errors };
  }

  async removeProcedure(id: number) {
    // Procedures are referenced by `DoctorProcedures` (the join table
    // assigning a procedure to a doctor's offered list). We can't
    // silently null those out — they imply pricing/scheduling — so we
    // fall back to the standard "in use" 400.
    const usedByDoctors = await this.prisma.doctorProcedures.count({
      where: { ProcedureID: id },
    });
    if (usedByDoctors > 0) {
      throw new BadRequestException(
        `Неможливо видалити процедуру: вона призначена ${usedByDoctors} лікар(ів). Спочатку приберіть її з прайсу лікарів.`,
      );
    }
    try {
      await this.prisma.procedures.delete({ where: { ProcedureID: id } });
      return { id, deleted: true };
    } catch (err: any) {
      if (err?.code === 'P2025')
        throw new NotFoundException('Процедуру не знайдено');
      if (isFkViolation(err)) {
        throw new BadRequestException(
          'Неможливо видалити процедуру: вона використовується іншими сутностями системи.',
        );
      }
      throw err;
    }
  }
}
