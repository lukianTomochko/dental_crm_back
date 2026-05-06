import { Prisma } from '@prisma/client';

// =====================================================================
// DICTIONARIES REGISTRY
// =====================================================================
// Single source of truth describing every dictionary the
// `DictionariesController` exposes. Each entry is enough metadata for
// the generic CRUD service to build a Prisma query without per-entity
// code.
//
//  - `model`     : Prisma delegate name (e.g. "paymentMethods" maps to
//                  `prisma.paymentMethods`). Keep camelCased — Prisma
//                  delegates are camelCased even though the table /
//                  model name is PascalCased in the schema.
//  - `pkField`   : primary-key column on the table.
//  - `apiKey`    : URL slug (`/dictionaries/<apiKey>`).
//  - `fields`    : ordered map of API field name → column metadata.
//                  `type: 'fk'` enables a reference dropdown; the FE
//                  reads `refApiKey` to know which dictionary to load
//                  for the dropdown options.
//  - `fkGuards`  : the relations that must be EMPTY for a delete to
//                  succeed. The service runs a `count()` on each
//                  before issuing `delete()` so the user gets a clean
//                  Ukrainian message instead of a raw Prisma P2003.
//                  As defence-in-depth we also catch P2003 in case a
//                  guard was forgotten.
//  - `include`   : optional Prisma include for GET (denormalises FK
//                  display labels like "Country name" on Cities).
//  - `toDto`     : flattens the include payload into a plain object
//                  the FE table can render without extra mapping.
// =====================================================================

export type DictionaryFieldType = 'string' | 'number' | 'fk';

export interface DictionaryField {
  /** Column name on the underlying SQL table. */
  column: string;
  /** Renderer/parser hint for both the API and the FE. */
  type: DictionaryFieldType;
  /** Human label (Ukrainian) used by the FE column header. */
  label: string;
  /** Required on create/update. Empty/whitespace counts as missing. */
  required?: boolean;
  /** Hard limit matching `@db.NVarChar(N)` / `VARCHAR(N)` in Prisma. */
  maxLen?: number;
  /** When `type === 'fk'`: the dictionary slug whose rows populate the
   *  dropdown options. */
  refApiKey?: string;
}

export interface DictionaryFkGuard {
  /** Prisma delegate name for the dependent table. */
  model: string;
  /** Foreign-key column on the dependent table that points back here. */
  foreignKey: string;
  /** Friendly name (Ukrainian) used in the "in use by …" error. */
  label: string;
}

export interface DictionaryConfig {
  apiKey: string;
  /** Display title for the FE header. */
  title: string;
  model: string;
  pkField: string;
  fields: Record<string, DictionaryField>;
  fkGuards: DictionaryFkGuard[];
  /** Static Prisma include applied to every read. */
  include?: any;
  /** Default ordering for list/get-all. */
  orderBy?: any;
  /** Optional row → DTO mapper. Defaults to identity. */
  toDto?: (row: any) => any;
  /**
   * When true, this dictionary is exposed READ-ONLY through the
   * generic CRUD controller. Used for entities (e.g. `clinics`) that
   * have a dedicated controller with richer validation; the registry
   * entry exists only so other dictionaries can use it as an FK
   * dropdown source. Any attempt to POST/PUT/DELETE will return 405.
   */
  readOnly?: boolean;
  /**
   * Natural key for CSV upsert. List of API field names whose combined
   * value uniquely identifies a row from the user's perspective.
   *  - Single-field examples: `['name']` for `paymentMethods`.
   *  - Composite examples: `['name', 'countryId']` for `cities` so
   *    "Київ, Україна" and a hypothetical "Київ, Польща" don't
   *    collide.
   * Comparisons are case-insensitive on string fields and exact on FK
   * ids. Required because the import path needs SOMETHING to match on
   * — if you forget it, importing the same CSV twice would create
   * duplicates again.
   */
  naturalKey: string[];
}

// =====================================================================
// REGISTRY
// =====================================================================
export const DICTIONARIES: Record<string, DictionaryConfig> = {
  // -------------------------------- ЛОКАЦІЇ
  countries: {
    apiKey: 'countries',
    title: 'Країни',
    model: 'countries',
    pkField: 'CountryID',
    fields: {
      name: { column: 'CountryName', type: 'string', label: 'Назва', required: true, maxLen: 60 },
    },
    fkGuards: [
      { model: 'cities', foreignKey: 'CountryID', label: 'Міста' },
      { model: 'materialManufacturer', foreignKey: 'CountryID', label: 'Виробники' },
    ],
    orderBy: { CountryName: 'asc' },
    toDto: (r) => ({ id: r.CountryID, name: r.CountryName }),
    naturalKey: ['name'],
  },

  cities: {
    apiKey: 'cities',
    title: 'Міста',
    model: 'cities',
    pkField: 'CityID',
    fields: {
      name: { column: 'CityName', type: 'string', label: 'Назва', required: true, maxLen: 60 },
      countryId: {
        column: 'CountryID',
        type: 'fk',
        label: 'Країна',
        required: true,
        refApiKey: 'countries',
      },
    },
    fkGuards: [
      { model: 'clinics', foreignKey: 'CityID', label: 'Клініки' },
      { model: 'suppliers', foreignKey: 'CityID', label: 'Постачальники' },
    ],
    include: { Countries: { select: { CountryID: true, CountryName: true } } },
    orderBy: { CityName: 'asc' },
    toDto: (r) => ({
      id: r.CityID,
      name: r.CityName,
      countryId: r.CountryID,
      countryName: r.Countries?.CountryName || '',
    }),
    // Composite: same city name can legitimately exist in two countries.
    naturalKey: ['name', 'countryId'],
  },

  // -------------------------------- ЗАКУПІВЛІ ТА СКЛАД
  materialCategories: {
    apiKey: 'materialCategories',
    title: 'Категорії матеріалів',
    model: 'materialCategories',
    pkField: 'MaterialCategoryID',
    fields: {
      name: { column: 'MaterialCategoryName', type: 'string', label: 'Назва', required: true, maxLen: 40 },
    },
    fkGuards: [{ model: 'materials', foreignKey: 'MaterialCategoryID', label: 'Матеріали' }],
    orderBy: { MaterialCategoryName: 'asc' },
    toDto: (r) => ({ id: r.MaterialCategoryID, name: r.MaterialCategoryName }),
    naturalKey: ['name'],
  },

  materialManufacturers: {
    apiKey: 'materialManufacturers',
    title: 'Виробники',
    model: 'materialManufacturer',
    pkField: 'MaterialManufacturerID',
    fields: {
      name: { column: 'MaterialManufacturerName', type: 'string', label: 'Назва', required: true, maxLen: 50 },
      countryId: {
        column: 'CountryID',
        type: 'fk',
        label: 'Країна',
        required: true,
        refApiKey: 'countries',
      },
    },
    fkGuards: [{ model: 'materials', foreignKey: 'MaterialManufacturerID', label: 'Матеріали' }],
    include: { Countries: { select: { CountryID: true, CountryName: true } } },
    orderBy: { MaterialManufacturerName: 'asc' },
    toDto: (r) => ({
      id: r.MaterialManufacturerID,
      name: r.MaterialManufacturerName,
      countryId: r.CountryID,
      countryName: r.Countries?.CountryName || '',
    }),
    // Same brand can be registered in different countries (rare but
    // possible — e.g. local subsidiaries).
    naturalKey: ['name', 'countryId'],
  },

  suppliers: {
    apiKey: 'suppliers',
    title: 'Постачальники',
    model: 'suppliers',
    pkField: 'SupplierID',
    fields: {
      name:    { column: 'SupplierName',    type: 'string', label: 'Назва',   required: true, maxLen: 40 },
      phone:   { column: 'SupplierPhone',   type: 'string', label: 'Телефон', maxLen: 15 },
      address: { column: 'SupplierAddress', type: 'string', label: 'Адреса',  maxLen: 255 },
      cityId:  { column: 'CityID', type: 'fk', label: 'Місто', refApiKey: 'cities' },
    },
    fkGuards: [{ model: 'supplyRequests', foreignKey: 'SupplierID', label: 'Замовлення постачання' }],
    include: { Cities: { select: { CityID: true, CityName: true } } },
    orderBy: { SupplierName: 'asc' },
    toDto: (r) => ({
      id: r.SupplierID,
      name: r.SupplierName,
      phone: r.SupplierPhone || '',
      address: r.SupplierAddress || '',
      cityId: r.CityID,
      cityName: r.Cities?.CityName || '',
    }),
    naturalKey: ['name'],
  },

  materialPackagingTypes: {
    apiKey: 'materialPackagingTypes',
    title: 'Типи упаковки',
    model: 'materialPackagingType',
    pkField: 'MaterialPackagingTypeID',
    fields: {
      name: { column: 'MaterialPackagingTypeName', type: 'string', label: 'Назва', required: true, maxLen: 15 },
    },
    fkGuards: [{ model: 'materials', foreignKey: 'MaterialPackagingTypeID', label: 'Матеріали' }],
    orderBy: { MaterialPackagingTypeName: 'asc' },
    toDto: (r) => ({ id: r.MaterialPackagingTypeID, name: r.MaterialPackagingTypeName }),
    naturalKey: ['name'],
  },

  materialBaseUnits: {
    apiKey: 'materialBaseUnits',
    title: 'Одиниці виміру',
    model: 'materialBaseUnit',
    pkField: 'MaterialBaseUnitID',
    fields: {
      name: { column: 'MaterialBaseUnitName', type: 'string', label: 'Назва', required: true, maxLen: 10 },
    },
    fkGuards: [{ model: 'materials', foreignKey: 'MaterialBaseUnitID', label: 'Матеріали' }],
    orderBy: { MaterialBaseUnitName: 'asc' },
    toDto: (r) => ({ id: r.MaterialBaseUnitID, name: r.MaterialBaseUnitName }),
    naturalKey: ['name'],
  },

  // -------------------------------- УПРАВЛІННЯ КЛІНІКОЮ
  rooms: {
    apiKey: 'rooms',
    title: 'Кабінети',
    model: 'rooms',
    pkField: 'RoomID',
    fields: {
      number:   { column: 'RoomNumber', type: 'string', label: 'Номер', required: true, maxLen: 3 },
      floor:    { column: 'RoomFloor',  type: 'number', label: 'Поверх' },
      clinicId: { column: 'ClinicID',   type: 'fk',     label: 'Клініка', required: true, refApiKey: 'clinics' },
    },
    fkGuards: [{ model: 'doctors', foreignKey: 'RoomID', label: 'Лікарі' }],
    include: { Clinics: { select: { ClinicID: true, ClinicName: true } } },
    orderBy: [{ ClinicID: 'asc' }, { RoomNumber: 'asc' }],
    toDto: (r) => ({
      id: r.RoomID,
      number: r.RoomNumber || '',
      floor: r.RoomFloor,
      clinicId: r.ClinicID,
      clinicName: r.Clinics?.ClinicName || '',
    }),
    // Room number is unique only within a single clinic.
    naturalKey: ['number', 'clinicId'],
  },

  doctorSpecializations: {
    apiKey: 'doctorSpecializations',
    title: 'Спеціалізації лікарів',
    model: 'doctorSpecializations',
    pkField: 'DoctorSpecializationID',
    fields: {
      name: { column: 'DoctorSpecializationName', type: 'string', label: 'Назва', required: true, maxLen: 40 },
    },
    fkGuards: [{ model: 'doctors', foreignKey: 'DoctorSpecializationID', label: 'Лікарі' }],
    orderBy: { DoctorSpecializationName: 'asc' },
    toDto: (r) => ({ id: r.DoctorSpecializationID, name: r.DoctorSpecializationName }),
    naturalKey: ['name'],
  },

  // -------------------------------- ПРАЙС ТА ФІНАНСИ
  procedureCategories: {
    apiKey: 'procedureCategories',
    title: 'Категорії процедур',
    model: 'procedureCategories',
    pkField: 'ProcedureCategoryID',
    fields: {
      name: { column: 'ProcedureCategoryName', type: 'string', label: 'Назва', required: true, maxLen: 40 },
    },
    fkGuards: [{ model: 'procedures', foreignKey: 'ProcedureCategoryID', label: 'Процедури' }],
    orderBy: { ProcedureCategoryName: 'asc' },
    toDto: (r) => ({ id: r.ProcedureCategoryID, name: r.ProcedureCategoryName }),
    naturalKey: ['name'],
  },

  paymentMethods: {
    apiKey: 'paymentMethods',
    title: 'Способи оплати',
    model: 'paymentMethods',
    pkField: 'PaymentMethodID',
    fields: {
      name: { column: 'PaymentMethodName', type: 'string', label: 'Назва', required: true, maxLen: 15 },
    },
    fkGuards: [{ model: 'invoices', foreignKey: 'PaymentMethodID', label: 'Рахунки' }],
    orderBy: { PaymentMethodName: 'asc' },
    toDto: (r) => ({ id: r.PaymentMethodID, name: r.PaymentMethodName }),
    naturalKey: ['name'],
  },

  // -------------------------------- READ-ONLY DROPDOWN SOURCES
  // Clinics is exposed READ-ONLY here purely as the source for the
  // Rooms dictionary's Clinic dropdown. Full clinic CRUD lives in the
  // dedicated `ClinicsController`. Adding it to the registry without
  // any FK guards means DELETE is implicitly disabled at the controller
  // layer (`if (cfg.readOnly) throw 405`).
  clinics: {
    apiKey: 'clinics',
    title: 'Клініки',
    model: 'clinics',
    pkField: 'ClinicID',
    fields: {
      name: { column: 'ClinicName', type: 'string', label: 'Назва', required: true, maxLen: 60 },
    },
    fkGuards: [],
    orderBy: { ClinicName: 'asc' },
    toDto: (r) => ({ id: r.ClinicID, name: r.ClinicName }),
    readOnly: true,
    naturalKey: ['name'],
  },
};

// Bag of Prisma error codes we know how to translate. Anything that
// indicates an FK violation should bubble up as the same 400 the
// pre-flight `fkGuards` produce, so the FE only has to handle one
// shape of "in use" error.
export const FK_VIOLATION_CODES = new Set<string>([
  'P2003', // Foreign key constraint failed
  'P2014', // The change you are trying to make would violate the required relation
]);

export function isFkViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    FK_VIOLATION_CODES.has(err.code)
  );
}
