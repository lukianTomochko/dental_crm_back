import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';
import { FirebaseService } from '../../core/firebase/firebase.service';

// Canonical week ordering used everywhere in the UI (Mon → Sun).
// The WorkDays.WeekDay column stores these exact Ukrainian strings,
// so we can match by string without an extra lookup table.
const WEEK_ORDER = [
  'Понеділок',
  'Вівторок',
  'Середа',
  'Четвер',
  "П'ятниця",
  'Субота',
  'Неділя',
];

// Reusable HH:mm formatter for SQL @db.Time columns. Prisma returns
// them as 1970-01-01T<hh>:<mm>:<ss>Z, so reading the UTC parts is the
// correct cross-timezone-safe approach.
const fmtTime = (raw: any): string | null => {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(
    d.getUTCMinutes(),
  ).padStart(2, '0')}`;
};

@Injectable()
export class ClinicsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly firebase: FirebaseService,
  ) {}

  // ------------------------------------------------------------------
  // GET /clinics
  // Grid card payload. We resolve the city name in the same query so
  // the FE can render "ClinicName (CityName)" without a second lookup.
  // ------------------------------------------------------------------
  async listClinics() {
    const clinics = await this.prisma.clinics.findMany({
      orderBy: { ClinicID: 'asc' },
      select: {
        ClinicID: true,
        ClinicName: true,
        ClinicAddress: true,
        ClinicPhone: true,
        CityID: true,
        Cities: {
          select: {
            CityID: true,
            CityName: true,
            CountryID: true,
            Countries: { select: { CountryID: true, CountryName: true } },
          },
        },
        _count: { select: { Rooms: true } },
      },
    });

    // We expose cityId / countryId so the edit modal can prefill its
    // cascading dropdowns without an extra round-trip.
    return clinics.map((c) => ({
      id: c.ClinicID,
      name: c.ClinicName || '',
      address: c.ClinicAddress || '',
      city: c.Cities?.CityName || '',
      cityId: c.Cities?.CityID ?? c.CityID ?? null,
      countryId: c.Cities?.Countries?.CountryID ?? c.Cities?.CountryID ?? null,
      country: c.Cities?.Countries?.CountryName || '',
      phone: c.ClinicPhone || '',
      roomCount: c._count?.Rooms ?? 0,
    }));
  }

  // ------------------------------------------------------------------
  // GET /clinics/locations
  // Country → its cities tree, used by the create/edit modal to power
  // the cascading "Country → City" dropdowns. Single round-trip.
  // ------------------------------------------------------------------
  async getLocations() {
    const countries = await this.prisma.countries.findMany({
      orderBy: { CountryName: 'asc' },
      select: {
        CountryID: true,
        CountryName: true,
        Cities: {
          orderBy: { CityName: 'asc' },
          select: { CityID: true, CityName: true },
        },
      },
    });
    return countries.map((co) => ({
      id: co.CountryID,
      name: co.CountryName || '',
      cities: co.Cities.map((c) => ({ id: c.CityID, name: c.CityName || '' })),
    }));
  }

  // ------------------------------------------------------------------
  // POST /clinics
  // ------------------------------------------------------------------
  async createClinic(dto: {
    name?: string;
    address?: string;
    phone?: string;
    cityId?: number | null;
  }) {
    const name = (dto?.name || '').trim();
    const address = (dto?.address || '').trim();
    const phone = (dto?.phone || '').trim();
    const cityId =
      dto?.cityId === null || dto?.cityId === undefined ? null : Number(dto.cityId);

    if (!name) throw new BadRequestException('Назва клініки обовʼязкова');
    if (!address) throw new BadRequestException('Адреса обовʼязкова');
    if (!phone) throw new BadRequestException('Телефон обовʼязковий');
    if (cityId !== null && (!Number.isFinite(cityId) || cityId <= 0)) {
      throw new BadRequestException('Невалідне місто');
    }

    if (cityId !== null) {
      const exists = await this.prisma.cities.findUnique({
        where: { CityID: cityId },
        select: { CityID: true },
      });
      if (!exists) throw new BadRequestException('Місто не знайдено');
    }

    const created = await this.prisma.clinics.create({
      data: {
        ClinicName: name,
        ClinicAddress: address,
        ClinicPhone: phone,
        CityID: cityId,
      },
      select: { ClinicID: true },
    });

    return { id: created.ClinicID };
  }

  // ------------------------------------------------------------------
  // PUT /clinics/:id
  // ------------------------------------------------------------------
  async updateClinic(
    clinicId: number,
    dto: {
      name?: string;
      address?: string;
      phone?: string;
      cityId?: number | null;
    },
  ) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    const existing = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: { ClinicID: true },
    });
    if (!existing) throw new NotFoundException('Клініку не знайдено');

    const data: any = { UpdateDatetime: new Date() };

    if (dto?.name !== undefined) {
      const name = String(dto.name).trim();
      if (!name) throw new BadRequestException('Назва клініки обовʼязкова');
      data.ClinicName = name;
    }
    if (dto?.address !== undefined) {
      const address = String(dto.address).trim();
      if (!address) throw new BadRequestException('Адреса обовʼязкова');
      data.ClinicAddress = address;
    }
    if (dto?.phone !== undefined) {
      const phone = String(dto.phone).trim();
      if (!phone) throw new BadRequestException('Телефон обовʼязковий');
      data.ClinicPhone = phone;
    }
    if (dto?.cityId !== undefined) {
      if (dto.cityId === null) {
        data.CityID = null;
      } else {
        const cityId = Number(dto.cityId);
        if (!Number.isFinite(cityId) || cityId <= 0) {
          throw new BadRequestException('Невалідне місто');
        }
        const exists = await this.prisma.cities.findUnique({
          where: { CityID: cityId },
          select: { CityID: true },
        });
        if (!exists) throw new BadRequestException('Місто не знайдено');
        data.CityID = cityId;
      }
    }

    await this.prisma.clinics.update({
      where: { ClinicID: clinicId },
      data,
    });
    return { id: clinicId };
  }

  // ------------------------------------------------------------------
  // DELETE /clinics/:id  — Conditional Hard Delete
  //
  // Architectural rule: a clinic may only be physically removed when
  // it carries NO operational footprint (no employees, no supply
  // history, no inventory). Otherwise we must keep the row to preserve
  // referential integrity for past invoices, supply requests, etc.
  //
  // Step 1: Run all guard checks in parallel and aggregate results so
  //         we can throw a single descriptive error.
  // Step 2: Inside a $transaction, cascade-delete the safe direct
  //         children (schedules, rooms, empty stock rows) and finally
  //         the clinic row itself. Wrapping in a transaction guarantees
  //         either everything is removed or nothing is.
  // ------------------------------------------------------------------
  async deleteClinic(clinicId: number) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }

    const existing = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: { ClinicID: true },
    });
    if (!existing) throw new NotFoundException('Клініку не знайдено');

    // ---- Step 1: Guards ----
    const [
      doctorCount,
      supplyRequestCount,
      nonEmptyStockCount,
    ] = await this.prisma.$transaction([
      // Employees: any Doctor sitting in any Room of this clinic.
      this.prisma.doctors.count({ where: { Rooms: { ClinicID: clinicId } } }),
      // Supply history.
      this.prisma.supplyRequests.count({ where: { ClinicID: clinicId } }),
      // Inventory: any stock row with quantity > 0.
      this.prisma.clinicMaterialStock.count({
        where: {
          ClinicID: clinicId,
          ClinicMaterialQuantityOnHand: { gt: 0 },
        },
      }),
    ]);

    if (doctorCount > 0 || supplyRequestCount > 0 || nonEmptyStockCount > 0) {
      throw new BadRequestException(
        'Неможливо видалити цю клініку: до неї привʼязані працівники, інвентар або історія постачання. Спочатку перепризначте або видаліть їх.',
      );
    }

    // ---- Step 2: Transactional cascade delete ----
    // Order matters: children first, parent last. ClinicSchedules and
    // empty ClinicMaterialStock rows are removed explicitly because
    // their FK actions are NoAction in the schema, so SQL Server would
    // otherwise refuse the parent delete.
    await this.prisma.$transaction([
      this.prisma.clinicSchedules.deleteMany({ where: { ClinicID: clinicId } }),
      this.prisma.rooms.deleteMany({ where: { ClinicID: clinicId } }),
      this.prisma.clinicMaterialStock.deleteMany({
        where: {
          ClinicID: clinicId,
          OR: [
            { ClinicMaterialQuantityOnHand: 0 },
            { ClinicMaterialQuantityOnHand: null },
          ],
        },
      }),
      this.prisma.clinics.delete({ where: { ClinicID: clinicId } }),
    ]);

    return { id: clinicId, deleted: true };
  }

  // ------------------------------------------------------------------
  // GET /clinics/:id/staff
  //
  // Returns ALL employees assigned to the clinic — Doctors,
  // Administrators, Supply Managers, etc. The single source of truth
  // for user identity is the Firestore `users` collection (matches
  // /users endpoint), so we read from there and filter by clinicId.
  //
  // For users whose role is "Doctor" we additionally enrich the row
  // with their specialization name from the SQL Doctors table — that
  // detail is what the original mockup shows under the doctor's name.
  // Other roles get the role label rendered as the subtitle on the FE.
  //
  // The endpoint also returns `availableRoles` so the FE can populate
  // the role-filter dropdown without hard-coding the list.
  // ------------------------------------------------------------------
  async getClinicStaff(
    clinicId: number,
    page = 1,
    limit = 10,
    role?: string,
  ) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    const safePage = Math.max(1, Math.floor(page));
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const roleFilter = (role || '').trim();

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: {
        ClinicID: true,
        ClinicName: true,
        Cities: { select: { CityName: true } },
      },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    // 1) Pull every user from Firestore. We can't filter server-side
    // by clinicId here because the field is sometimes stored as
    // string and sometimes as number, so we coerce + filter in memory.
    const snapshot = await this.firebase.getFirestore().collection('users').get();
    const allInClinic = snapshot.docs
      .map((doc) => {
        const d: any = doc.data() || {};
        const rawClinic = d.clinicId;
        const numClinicId =
          rawClinic === null || rawClinic === undefined || rawClinic === ''
            ? null
            : Number(rawClinic);
        return {
          uid: doc.id,
          fullName: String(d.fullName || ''),
          role: String(d.role || ''),
          phone: String(d.phone || ''),
          clinicId: Number.isFinite(numClinicId) ? (numClinicId as number) : null,
          doctorId: d.doctorId != null ? Number(d.doctorId) : null,
        };
      })
      .filter((u) => u.clinicId === clinicId);

    // Distinct roles for the dropdown — derived from the actual users
    // in this clinic so we never show a role that has 0 entries.
    const availableRoles = Array.from(
      new Set(allInClinic.map((u) => u.role).filter(Boolean)),
    ).sort((a, b) => a.localeCompare(b, 'uk'));

    // 2) Apply role filter, sort, paginate.
    const filtered = roleFilter
      ? allInClinic.filter((u) => u.role === roleFilter)
      : allInClinic;
    filtered.sort((a, b) => a.fullName.localeCompare(b.fullName, 'uk'));

    const total = filtered.length;
    const pageItems = filtered.slice((safePage - 1) * safeLimit, safePage * safeLimit);

    // 3) Enrich Doctor rows with their specialization name.
    const doctorIds = pageItems
      .filter((u) => u.role === 'Doctor' && u.doctorId)
      .map((u) => u.doctorId as number);

    let specByDoctorId = new Map<number, string>();
    if (doctorIds.length > 0) {
      const docRows = await this.prisma.doctors.findMany({
        where: { DoctorID: { in: doctorIds } },
        select: {
          DoctorID: true,
          DoctorSpecializations: { select: { DoctorSpecializationName: true } },
        },
      });
      specByDoctorId = new Map(
        docRows.map((d) => [
          d.DoctorID,
          d.DoctorSpecializations?.DoctorSpecializationName || '',
        ]),
      );
    }

    return {
      clinic: {
        id: clinic.ClinicID,
        name: clinic.ClinicName || '',
        city: clinic.Cities?.CityName || '',
      },
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        availableRoles,
      },
      items: pageItems.map((u) => ({
        id: u.uid,
        name: u.fullName,
        role: u.role,
        // Doctors get the specialization as the subtitle; other roles
        // show the role itself, which is what the mockup expects.
        specialization:
          u.role === 'Doctor' && u.doctorId
            ? specByDoctorId.get(u.doctorId) || ''
            : '',
        phone: u.phone,
      })),
    };
  }

  // ------------------------------------------------------------------
  // GET /clinics/:id/schedule
  // Always returns exactly 7 entries in Mon→Sun order; days without a
  // ClinicSchedules row come back as { isActive: false }, so the FE
  // can render the toggle list directly without any post-processing.
  // ------------------------------------------------------------------
  async getClinicSchedule(clinicId: number) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: {
        ClinicID: true,
        ClinicName: true,
        Cities: { select: { CityName: true } },
      },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    const rows = await this.prisma.clinicSchedules.findMany({
      where: { ClinicID: clinicId },
      include: {
        WorkDays: { select: { WeekDay: true } },
        WorkHours: { select: { WorkHourStartTime: true, WorkHourEndTime: true } },
      },
    });

    // Index by weekday for O(1) lookup while building the canonical
    // 7-day response.
    const byDay = new Map<string, { start: string | null; end: string | null }>();
    for (const r of rows) {
      const day = r.WorkDays?.WeekDay;
      if (!day) continue;
      byDay.set(day, {
        start: fmtTime(r.WorkHours?.WorkHourStartTime),
        end: fmtTime(r.WorkHours?.WorkHourEndTime),
      });
    }

    const days = WEEK_ORDER.map((day) => {
      const hit = byDay.get(day);
      if (hit && hit.start && hit.end) {
        return { day, isActive: true, start: hit.start, end: hit.end };
      }
      return { day, isActive: false, start: null, end: null };
    });

    return {
      clinic: {
        id: clinic.ClinicID,
        name: clinic.ClinicName || '',
        city: clinic.Cities?.CityName || '',
      },
      days,
    };
  }

  // ------------------------------------------------------------------
  // GET /clinics/:id/rooms
  // ------------------------------------------------------------------
  async getClinicRooms(clinicId: number, page = 1, limit = 10) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    const safePage = Math.max(1, Math.floor(page));
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: {
        ClinicID: true,
        ClinicName: true,
        Cities: { select: { CityName: true } },
      },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    const where = { ClinicID: clinicId } as const;

    const [total, rooms] = await this.prisma.$transaction([
      this.prisma.rooms.count({ where }),
      this.prisma.rooms.findMany({
        where,
        orderBy: [{ RoomFloor: 'asc' }, { RoomNumber: 'asc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
        select: { RoomID: true, RoomNumber: true, RoomFloor: true },
      }),
    ]);

    return {
      clinic: {
        id: clinic.ClinicID,
        name: clinic.ClinicName || '',
        city: clinic.Cities?.CityName || '',
      },
      meta: { total, page: safePage, limit: safeLimit, totalPages: Math.max(1, Math.ceil(total / safeLimit)) },
      items: rooms.map((r) => ({
        id: r.RoomID,
        name: r.RoomNumber || '',
        floor: r.RoomFloor ?? null,
      })),
    };
  }

  // ==================================================================
  //  STAFF — UNASSIGN FROM CLINIC
  //
  //  This is NOT a user delete. We only break the link between the
  //  user and *this* clinic so they no longer appear in its staff
  //  roster, schedule grids, or supply flows. The user account itself
  //  (Firebase Auth + Firestore doc) remains intact and can be
  //  reassigned to another clinic from the Users page.
  //
  //  Branching by role:
  //    • Doctor       → SQL is the source of truth (Doctors.RoomID).
  //                     Guard against future appointments first, then
  //                     null-out RoomID and wipe DoctorSchedules in a
  //                     single SQL transaction. Mirror clinicId=null
  //                     into Firestore so the Users page reflects it.
  //    • Other roles  → No SQL footprint, just patch Firestore.
  // ==================================================================
  async removeStaffFromClinic(clinicId: number, uid: string) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    const trimmedUid = (uid || '').trim();
    if (!trimmedUid) throw new BadRequestException('Невалідний uid');

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: { ClinicID: true, ClinicName: true },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    // 1) Read the Firestore user. This is the canonical role/clinic
    // mapping for non-doctor roles, and the bridge to SQL for doctors
    // (via the `doctorId` field stored on the user doc).
    const userRef = this.firebase.getFirestore().collection('users').doc(trimmedUid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) throw new NotFoundException('Користувача не знайдено');
    const u: any = userSnap.data() || {};

    const userClinicId = u.clinicId == null || u.clinicId === '' ? null : Number(u.clinicId);
    if (userClinicId !== clinicId) {
      throw new BadRequestException('Цей користувач не привʼязаний до даної клініки');
    }

    const role = String(u.role || '');
    const fullName = String(u.fullName || '');

    // ---------- Doctor branch ----------
    if (role === 'Doctor') {
      const doctorId = u.doctorId != null ? Number(u.doctorId) : null;
      if (!doctorId || !Number.isFinite(doctorId)) {
        throw new BadRequestException(
          'У користувача-лікаря відсутній doctorId — звʼяжіться з адміністратором.',
        );
      }

      // Sanity check: the doctor's room really lives in this clinic.
      const doctor = await this.prisma.doctors.findUnique({
        where: { DoctorID: doctorId },
        select: {
          DoctorID: true,
          DoctorFullName: true,
          RoomID: true,
          Rooms: { select: { ClinicID: true } },
        },
      });
      if (!doctor) throw new NotFoundException('Лікаря не знайдено в SQL');
      if (doctor.Rooms?.ClinicID && doctor.Rooms.ClinicID !== clinicId) {
        throw new BadRequestException(
          'Лікаря призначено в іншу клініку — операцію скасовано.',
        );
      }

      // GUARD: future, still-active appointments. Path:
      // ProcedureBookings → DoctorProcedures → DoctorID.
      const futureBookings = await this.prisma.procedureBookings.count({
        where: {
          ProcedureBookingStatusID: 1, // 1 = active/scheduled
          ProcedureBookingDateTime: { gt: new Date() },
          DoctorProcedures: { DoctorID: doctorId },
        },
      });
      if (futureBookings > 0) {
        throw new BadRequestException(
          `Неможливо відкріпити лікаря «${doctor.DoctorFullName || fullName}»: у нього ${futureBookings} активних майбутніх записів. Спочатку перенесіть або скасуйте їх.`,
        );
      }

      // ---- Transactional unassign ----
      // Order: wipe schedules first (FK to Doctors), then null RoomID.
      // We also delete the now-orphaned WorkHours rows so they don't
      // pile up; matches the cleanup convention from
      // appointments.service.updateDoctorSchedule.
      await this.prisma.$transaction(async (tx) => {
        const oldSchedules = await tx.doctorSchedules.findMany({
          where: { DoctorID: doctorId },
          select: { WorkHourID: true },
        });
        const oldWorkHourIds = oldSchedules
          .map((s) => s.WorkHourID)
          .filter((id): id is number => id !== null && id !== undefined);

        await tx.doctorSchedules.deleteMany({ where: { DoctorID: doctorId } });
        if (oldWorkHourIds.length > 0) {
          await tx.workHours.deleteMany({
            where: { WorkHourID: { in: oldWorkHourIds } },
          });
        }
        await tx.doctors.update({
          where: { DoctorID: doctorId },
          data: { RoomID: null, UpdateDatetime: new Date() },
        });
      });
    }

    // ---------- Sync Firestore (all roles) ----------
    // We always clear clinicId on the user doc so the Users page and
    // /clinics/:id/staff stop showing this person under this clinic.
    await userRef.update({
      clinicId: null,
      updatedAt: new Date(),
    });

    return { uid: trimmedUid, clinicId: null };
  }

  // ==================================================================
  //  ROOMS — Create / Update / Delete (clinic-scoped)
  //
  //  Architectural rule: rooms are physical resources owned by exactly
  //  one clinic. There's no "global pool" — every write is scoped to
  //  a ClinicID.
  // ==================================================================

  async createRoom(
    clinicId: number,
    dto: { number?: string; floor?: number | null },
  ) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    const number = (dto?.number || '').trim();
    const floor =
      dto?.floor === null || dto?.floor === undefined || (dto.floor as any) === ''
        ? null
        : Number(dto.floor);

    if (!number) throw new BadRequestException('Введіть номер/назву кабінету');
    if (number.length > 3) {
      // RoomNumber column is VARCHAR(3) in the schema.
      throw new BadRequestException('Номер кабінету має містити не більше 3 символів');
    }
    if (floor !== null && (!Number.isFinite(floor) || floor < 0)) {
      throw new BadRequestException('Невалідний поверх');
    }

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: { ClinicID: true },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    const created = await this.prisma.rooms.create({
      data: {
        RoomNumber: number,
        RoomFloor: floor,
        ClinicID: clinicId,
      },
      select: { RoomID: true },
    });
    return { id: created.RoomID };
  }

  async updateRoom(
    roomId: number,
    dto: { number?: string; floor?: number | null },
  ) {
    if (!Number.isFinite(roomId) || roomId <= 0) {
      throw new BadRequestException('Невалідний roomId');
    }
    const existing = await this.prisma.rooms.findUnique({
      where: { RoomID: roomId },
      select: { RoomID: true },
    });
    if (!existing) throw new NotFoundException('Кабінет не знайдено');

    const data: any = { UpdateDatetime: new Date() };
    if (dto?.number !== undefined) {
      const number = String(dto.number).trim();
      if (!number) throw new BadRequestException('Введіть номер/назву кабінету');
      if (number.length > 3) {
        throw new BadRequestException('Номер кабінету має містити не більше 3 символів');
      }
      data.RoomNumber = number;
    }
    if (dto?.floor !== undefined) {
      if (dto.floor === null || (dto.floor as any) === '') {
        data.RoomFloor = null;
      } else {
        const floor = Number(dto.floor);
        if (!Number.isFinite(floor) || floor < 0) {
          throw new BadRequestException('Невалідний поверх');
        }
        data.RoomFloor = floor;
      }
    }

    await this.prisma.rooms.update({ where: { RoomID: roomId }, data });
    return { id: roomId };
  }

  async deleteRoom(roomId: number) {
    if (!Number.isFinite(roomId) || roomId <= 0) {
      throw new BadRequestException('Невалідний roomId');
    }
    const room = await this.prisma.rooms.findUnique({
      where: { RoomID: roomId },
      select: { RoomID: true, RoomNumber: true },
    });
    if (!room) throw new NotFoundException('Кабінет не знайдено');

    // Guard: any doctor still sitting in this room blocks the delete.
    const doctorsInRoom = await this.prisma.doctors.count({
      where: { RoomID: roomId },
    });
    if (doctorsInRoom > 0) {
      throw new BadRequestException(
        `Неможливо видалити кабінет «${room.RoomNumber || roomId}»: до нього призначено ${doctorsInRoom} лікар(ів). Спочатку перепризначте або відкріпіть їх.`,
      );
    }

    await this.prisma.rooms.delete({ where: { RoomID: roomId } });
    return { id: roomId, deleted: true };
  }

  // ==================================================================
  //  GET /clinics/assignable-users
  //  Returns the pool of Firestore users that are eligible for
  //  assignment. The frontend always passes `excludeClinicId` (the
  //  clinic currently being edited) so we drop users that are
  //  already bound there. Users from *other* clinics are included
  //  and tagged with their `currentClinicId` + `currentClinicName`
  //  so the UI can warn the admin "you're transferring this person
  //  out of clinic X".
  // ==================================================================
  async listAssignableUsers(
    opts: {
      search?: string;
      role?: string;
      excludeClinicId?: number;
      idToken?: string;
    } = {},
  ) {
    const search = (opts.search || '').trim().toLowerCase();
    const role = (opts.role || '').trim();
    const excludeClinicId =
      opts.excludeClinicId && Number.isFinite(opts.excludeClinicId)
        ? Number(opts.excludeClinicId)
        : null;

    // Resolve the caller's UID so we can exclude them from the
    // dropdown. We deliberately don't *require* a token here —
    // the dropdown is read-only — but if one is provided and valid
    // we use it to suppress the caller's own row. The destructive
    // mutation (`assignUserToClinic`) does enforce the token strictly.
    let callerUid: string | null = null;
    if (opts.idToken) {
      try {
        const decoded = await this.firebase.getAuth().verifyIdToken(opts.idToken);
        callerUid = decoded.uid;
      } catch {
        callerUid = null;
      }
    }

    // Pull clinic names once so we can label "current clinic" without
    // a round-trip per user. The list is small (clinics, not users),
    // so this stays cheap.
    const clinics = await this.prisma.clinics.findMany({
      select: { ClinicID: true, ClinicName: true },
    });
    const clinicNameById = new Map<number, string>(
      clinics.map((c) => [c.ClinicID, c.ClinicName || '']),
    );

    const snap = await this.firebase.getFirestore().collection('users').get();
    const items = snap.docs
      .map((doc) => {
        const d: any = doc.data() || {};
        const rawClinic = d.clinicId;
        const clinicId =
          rawClinic === null || rawClinic === undefined || rawClinic === ''
            ? null
            : Number(rawClinic);
        const normalisedClinicId = Number.isFinite(clinicId)
          ? (clinicId as number)
          : null;
        return {
          uid: doc.id,
          fullName: String(d.fullName || ''),
          role: String(d.role || ''),
          phone: String(d.phone || ''),
          login: String(d.email || d.login || ''),
          doctorId: d.doctorId != null ? Number(d.doctorId) : null,
          currentClinicId: normalisedClinicId,
          currentClinicName:
            normalisedClinicId != null
              ? clinicNameById.get(normalisedClinicId) || ''
              : '',
        };
      })
      // Drop users already bound to *this* clinic — they're
      // displayed in the staff list above the modal anyway.
      .filter((u) =>
        excludeClinicId != null ? u.currentClinicId !== excludeClinicId : true,
      )
      // Defence-in-depth: hide the caller's own account so a self-
      // transfer attempt can't even be initiated from the UI. The
      // mutation enforces this independently with a 403.
      .filter((u) => (callerUid ? u.uid !== callerUid : true))
      .filter((u) => (role ? u.role === role : true))
      .filter((u) => {
        if (!search) return true;
        const hay = `${u.fullName} ${u.login} ${u.phone}`.toLowerCase();
        return hay.includes(search);
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName, 'uk'));

    return { items };
  }

  // ==================================================================
  //  ASSIGN / TRANSFER existing system user to a clinic.
  //
  //  Counterpart to `removeStaffFromClinic`. The admin picks an
  //  existing Firestore user — either unassigned (`clinicId == null`)
  //  or already bound to *another* clinic — and binds them to this
  //  clinic. For Doctors the call additionally binds them to a
  //  specific Room (RoomID FK on the Doctors row).
  //
  //  No-op / invalid cases:
  //    - User missing → 404.
  //    - User already in *this* clinic → 400 (caller should use the
  //      edit flow if they meant to change the room).
  //
  //  TRANSFER GUARDS (Doctors only — these are the strict relational
  //  guards the task description spells out):
  //    G1. Future scheduled bookings (`status=1`, datetime > now):
  //        the doctor is still expected at the *old* clinic, so the
  //        admin must reassign or cancel them first.
  //    G2. In-progress bookings (`status=5`): there is literally an
  //        active session right now; transferring would orphan it.
  //
  //  CLEANUP (Doctors only): the doctor's `DoctorSchedules` belong
  //  to the old clinic/room and become meaningless after transfer,
  //  so we wipe them inside the same `$transaction` that updates
  //  `RoomID`. Orphaned `WorkHours` rows are deleted too — same
  //  cleanup pattern as `removeStaffFromClinic` /
  //  `appointments.service.updateDoctorSchedule`.
  // ==================================================================
  async assignUserToClinic(
    clinicId: number,
    payload: { userId: string; roomId: number | null },
    idToken?: string,
  ) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    const userId = (payload?.userId || '').trim();
    if (!userId) throw new BadRequestException('Не вказано користувача');

    // ---- GUARD 0: self-transfer prevention. ----
    // The caller is identified by the Firebase ID token attached to
    // the request (`Authorization: Bearer …`). We verify it server
    // side and refuse if the target user is the caller themselves —
    // an admin must never be able to move their own account between
    // clinics, otherwise they could lock themselves out of the
    // current scope or escalate access without a paper trail.
    if (!idToken) {
      throw new UnauthorizedException(
        'Відсутній токен авторизації — повторіть вхід.',
      );
    }
    let callerUid: string;
    try {
      const decoded = await this.firebase.getAuth().verifyIdToken(idToken);
      callerUid = decoded.uid;
    } catch {
      throw new UnauthorizedException('Недійсний токен авторизації.');
    }
    if (callerUid === userId) {
      throw new ForbiddenException(
        'Ви не можете перевести власний обліковий запис між філіями.',
      );
    }

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: { ClinicID: true, ClinicName: true },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    // ---- Firestore user lookup (canonical role/clinic mapping) ----
    const userRef = this.firebase.getFirestore().collection('users').doc(userId);
    const userSnap = await userRef.get();
    if (!userSnap.exists) throw new NotFoundException('Користувача не знайдено');
    const u: any = userSnap.data() || {};
    const role = String(u.role || '');
    const fullName = String(u.fullName || '');

    const currentClinicId =
      u.clinicId == null || u.clinicId === '' ? null : Number(u.clinicId);
    if (currentClinicId === clinicId) {
      throw new BadRequestException(
        'Користувача вже привʼязано до цієї клініки',
      );
    }
    const isTransfer = currentClinicId != null && currentClinicId !== clinicId;

    // ---- Doctor branch: Room required + transfer guards. ----
    if (role === 'Doctor') {
      const doctorId = u.doctorId != null ? Number(u.doctorId) : null;
      if (!doctorId || !Number.isFinite(doctorId)) {
        throw new BadRequestException(
          'У користувача-лікаря відсутній doctorId — звʼяжіться з адміністратором.',
        );
      }
      const roomId = payload.roomId;
      if (!roomId || !Number.isFinite(roomId) || roomId <= 0) {
        throw new BadRequestException(
          'Для лікаря потрібно обрати кабінет цієї клініки.',
        );
      }

      // Sanity-check the room actually lives in this clinic. This
      // also implicitly validates that we're moving the doctor
      // *into* the requested clinic and not into a stranger's room.
      const room = await this.prisma.rooms.findUnique({
        where: { RoomID: roomId },
        select: { RoomID: true, ClinicID: true },
      });
      if (!room) throw new NotFoundException('Кабінет не знайдено');
      if (room.ClinicID !== clinicId) {
        throw new BadRequestException(
          'Обраний кабінет належить іншій клініці.',
        );
      }

      // Confirm the doctor row exists (defensive — Firestore may have
      // a stale `doctorId` if the SQL row was hand-deleted).
      const doctor = await this.prisma.doctors.findUnique({
        where: { DoctorID: doctorId },
        select: { DoctorID: true, DoctorFullName: true },
      });
      if (!doctor) throw new NotFoundException('Лікаря не знайдено в SQL');

      // Transfer-only: don't pay for the relational integrity checks
      // when the user was unassigned to begin with — there can't be
      // any "old clinic" bookings tied to a doctor with `RoomID = null`
      // because we wipe schedules on unassign.
      if (isTransfer) {
        // GUARD 1: future scheduled bookings.
        // Path: ProcedureBookings → DoctorProcedures → DoctorID.
        // Status 1 = scheduled/active. We only count bookings strictly
        // in the future so a session that *just* finished doesn't
        // block the transfer.
        const futureScheduled = await this.prisma.procedureBookings.count({
          where: {
            ProcedureBookingStatusID: 1,
            ProcedureBookingDateTime: { gt: new Date() },
            DoctorProcedures: { DoctorID: doctorId },
          },
        });
        if (futureScheduled > 0) {
          throw new BadRequestException(
            `Неможливо перевести лікаря «${doctor.DoctorFullName || fullName}»: у нього ${futureScheduled} активних майбутніх записів у поточній клініці. Спочатку перенесіть або скасуйте їх.`,
          );
        }

        // GUARD 2: in-progress bookings (status 5). Even one means
        // there's an active session right now — transferring would
        // orphan it.
        const inProgress = await this.prisma.procedureBookings.count({
          where: {
            ProcedureBookingStatusID: 5,
            DoctorProcedures: { DoctorID: doctorId },
          },
        });
        if (inProgress > 0) {
          throw new BadRequestException(
            `Неможливо перевести лікаря «${doctor.DoctorFullName || fullName}»: у нього є приймання, яке зараз триває.`,
          );
        }
      }

      // ---- Transactional cleanup + transfer ----
      // Order matches `removeStaffFromClinic`:
      //   1. Snapshot the current schedule's WorkHourIDs.
      //   2. Drop DoctorSchedules (FK into Doctors).
      //   3. Drop the now-orphaned WorkHours rows so they don't
      //      pile up on every transfer.
      //   4. Update Doctors.RoomID to the new room.
      // The whole thing runs in a single `$transaction` so a partial
      // failure can't leave a doctor pointing at the new room while
      // their old schedule is still on the books.
      await this.prisma.$transaction(async (tx) => {
        const oldSchedules = await tx.doctorSchedules.findMany({
          where: { DoctorID: doctorId },
          select: { WorkHourID: true },
        });
        const oldWorkHourIds = oldSchedules
          .map((s) => s.WorkHourID)
          .filter((id): id is number => id !== null && id !== undefined);

        await tx.doctorSchedules.deleteMany({ where: { DoctorID: doctorId } });
        if (oldWorkHourIds.length > 0) {
          await tx.workHours.deleteMany({
            where: { WorkHourID: { in: oldWorkHourIds } },
          });
        }

        await tx.doctors.update({
          where: { DoctorID: doctorId },
          data: { RoomID: roomId, UpdateDatetime: new Date() },
        });
      });
    }

    // ---- Sync Firestore (all roles) ----
    // Always last so a Prisma rollback above means Firestore stays
    // in sync with the SQL truth.
    await userRef.update({
      clinicId,
      updatedAt: new Date(),
    });

    return {
      uid: userId,
      clinicId,
      role,
      name: fullName,
      transferredFromClinicId: isTransfer ? currentClinicId : null,
    };
  }

  // ==================================================================
  //  CLINIC SCHEDULE — Strict time-boundary update
  //
  //  Rule: the clinic's operating window for a given day must contain
  //  ALL doctor schedules for that day at this clinic. Otherwise the
  //  doctor would be scheduled outside the clinic's open hours, which
  //  is meaningless and likely a data-entry mistake.
  //
  //  Algorithm per day:
  //    1. Find the earliest start time and the latest end time across
  //       every DoctorSchedules row whose doctor's room belongs to
  //       this clinic and whose WorkDayID matches.
  //    2. proposed.start  must be <=  earliestDoctorStart.
  //       proposed.end    must be >=  latestDoctorEnd.
  //    3. Trying to mark the day as "Вихідний" while at least one
  //       doctor is scheduled is also a conflict.
  //
  //  Persistence: clear ClinicSchedules + their WorkHours, then
  //  recreate from the validated payload, all in one $transaction.
  // ==================================================================
  async updateClinicSchedule(
    clinicId: number,
    days: Array<{
      day: string;
      isActive: boolean;
      start?: string | null;
      end?: string | null;
    }>,
  ) {
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Невалідний clinicId');
    }
    if (!Array.isArray(days)) {
      throw new BadRequestException('Невалідний payload розкладу');
    }

    const clinic = await this.prisma.clinics.findUnique({
      where: { ClinicID: clinicId },
      select: { ClinicID: true },
    });
    if (!clinic) throw new NotFoundException('Клініку не знайдено');

    // Resolve WeekDay → WorkDayID once.
    const workDays = await this.prisma.workDays.findMany({
      select: { WorkDayID: true, WeekDay: true },
    });
    const dayMap = new Map<string, number>();
    for (const w of workDays) if (w.WeekDay) dayMap.set(w.WeekDay, w.WorkDayID);

    // Normalize + validate every entry up-front.
    const normalized = days.map((d) => {
      if (!d || !d.day || !WEEK_ORDER.includes(d.day)) {
        throw new BadRequestException(`Невалідний день: ${d?.day}`);
      }
      const workDayId = dayMap.get(d.day);
      if (!workDayId) {
        throw new BadRequestException(`Не знайдено WorkDayID для ${d.day}`);
      }
      if (d.isActive) {
        if (!d.start || !d.end || !/^\d{2}:\d{2}$/.test(d.start) || !/^\d{2}:\d{2}$/.test(d.end)) {
          throw new BadRequestException(`Введіть час у форматі HH:MM для ${d.day}`);
        }
        const startMin = toMinutes(d.start);
        const endMin = toMinutes(d.end);
        if (endMin <= startMin) {
          throw new BadRequestException(
            `Кінець робочого дня має бути пізніше за початок (${d.day})`,
          );
        }
      }
      return {
        day: d.day,
        workDayId,
        isActive: Boolean(d.isActive),
        start: d.isActive ? (d.start as string) : null,
        end: d.isActive ? (d.end as string) : null,
      };
    });

    // Pull every doctor schedule that belongs to this clinic, indexed
    // by WorkDayID. We do this once and validate in memory because
    // SQL Server's @db.Time doesn't compare cleanly against JS Date,
    // matching the workaround already used in appointments.service.
    const docSchedules = await this.prisma.doctorSchedules.findMany({
      where: { Doctors: { Rooms: { ClinicID: clinicId } } },
      select: {
        WorkDayID: true,
        WorkHours: { select: { WorkHourStartTime: true, WorkHourEndTime: true } },
        Doctors: { select: { DoctorFullName: true } },
      },
    });

    // Index by WorkDayID, but store *integers* (minutes-from-midnight
    // UTC) instead of "HH:MM" strings. This is the timezone-bug fix:
    // we read UTC parts straight off the JS Date that Prisma returns
    // for `@db.Time`, completely sidestepping the local-time
    // conversion that was making 09:00-stored values look like 06:00
    // (Kyiv = UTC+03) on the way back in.
    const docByDay = new Map<
      number,
      Array<{ startMin: number; endMin: number; doctor: string }>
    >();
    for (const ds of docSchedules) {
      if (ds.WorkDayID == null) continue;
      const startMin = dateToMinutesUTC(ds.WorkHours?.WorkHourStartTime);
      const endMin = dateToMinutesUTC(ds.WorkHours?.WorkHourEndTime);
      if (startMin == null || endMin == null) continue;
      const arr = docByDay.get(ds.WorkDayID) || [];
      arr.push({
        startMin,
        endMin,
        doctor: ds.Doctors?.DoctorFullName || 'Лікар',
      });
      docByDay.set(ds.WorkDayID, arr);
    }

    // ---- Validation: for every active day, encompass all doctors. ----
    // Everything below is integer math (minutes-from-midnight UTC) so
    // the host server's timezone offset can never poison the result.
    for (const n of normalized) {
      const docs = docByDay.get(n.workDayId) || [];
      if (docs.length === 0) continue;

      if (!n.isActive) {
        const offender = docs[0];
        throw new BadRequestException(
          `Неможливо позначити ${n.day} як вихідний: ${offender.doctor} має зміну ${fromMinutes(offender.startMin)}–${fromMinutes(offender.endMin)}.`,
        );
      }

      // Incoming HH:MM is parsed as plain integers — no Date round-trip.
      const proposedStart = toMinutes(n.start as string);
      const proposedEnd = toMinutes(n.end as string);

      let earliestDocStart = Number.POSITIVE_INFINITY;
      let earliestDoc = '';
      let latestDocEnd = Number.NEGATIVE_INFINITY;
      let latestDoc = '';
      for (const d of docs) {
        if (d.startMin < earliestDocStart) {
          earliestDocStart = d.startMin;
          earliestDoc = d.doctor;
        }
        if (d.endMin > latestDocEnd) {
          latestDocEnd = d.endMin;
          latestDoc = d.doctor;
        }
      }

      if (proposedStart > earliestDocStart) {
        throw new BadRequestException(
          `Неможливо встановити час відкриття на ${n.start} у ${n.day}: ${earliestDoc} має зміну з ${fromMinutes(earliestDocStart)}.`,
        );
      }
      if (proposedEnd < latestDocEnd) {
        throw new BadRequestException(
          `Неможливо встановити час закриття на ${n.end} у ${n.day}: ${latestDoc} працює до ${fromMinutes(latestDocEnd)}.`,
        );
      }
    }

    // ---- Persist: full replace of ClinicSchedules for this clinic ----
    //
    // Wrapped in try/catch so any DB-level failure (FK violation,
    // @db.Time conversion, deadlock) is logged with full context
    // instead of bubbling up as an opaque 500. The catch re-wraps
    // the error as BadRequestException so the FE toast receives a
    // clean message instead of "Internal server error".
    try {
      await this.prisma.$transaction(async (tx) => {
        // 1. Snapshot the WorkHourIDs currently bound to this clinic.
        const oldRows = await tx.clinicSchedules.findMany({
          where: { ClinicID: clinicId },
          select: { ClinicScheduleID: true, WorkHourID: true },
        });
        const oldWhIds = oldRows
          .map((r) => r.WorkHourID)
          .filter((id): id is number => id !== null && id !== undefined);

        // 2. Drop the ClinicSchedules rows first — they hold the FK
        //    into WorkHours, so deleting them frees the parent rows.
        await tx.clinicSchedules.deleteMany({ where: { ClinicID: clinicId } });

        // 3. Of the snapshot, keep only those WorkHours rows that are
        //    NOT still referenced by a DoctorSchedules row. SQL
        //    Server's FK is `NoAction`, so deleting a shared row would
        //    raise constraint error 547 → the original 500 we saw.
        //    This guard makes the cleanup safe even if seed data /
        //    legacy rows happened to share WorkHourIDs across
        //    schedule types.
        if (oldWhIds.length > 0) {
          const stillReferenced = await tx.doctorSchedules.findMany({
            where: { WorkHourID: { in: oldWhIds } },
            select: { WorkHourID: true },
          });
          const referencedSet = new Set(
            stillReferenced
              .map((r) => r.WorkHourID)
              .filter((id): id is number => id !== null && id !== undefined),
          );
          const safeToDelete = oldWhIds.filter((id) => !referencedSet.has(id));
          if (safeToDelete.length > 0) {
            await tx.workHours.deleteMany({
              where: { WorkHourID: { in: safeToDelete } },
            });
          }
        }

        // 4. Recreate WorkHours + ClinicSchedules from the validated
        //    payload. SQL Server `@db.Time` is happy with a Date whose
        //    *time* portion encodes the desired HH:mm — we stamp the
        //    epoch date as a stable anchor (matches the pattern used
        //    in `users.service` and `appointments.service`).
        for (const n of normalized) {
          if (!n.isActive) continue;
          const startObj = new Date(`1970-01-01T${n.start}:00.000Z`);
          const endObj = new Date(`1970-01-01T${n.end}:00.000Z`);
          if (Number.isNaN(startObj.getTime()) || Number.isNaN(endObj.getTime())) {
            // Should be unreachable thanks to the HH:MM regex above,
            // but defending here gives a clearer error than a Prisma
            // type-coercion failure deep in the driver.
            throw new BadRequestException(
              `Не вдалося розпізнати час для ${n.day} (${n.start}–${n.end}).`,
            );
          }
          const wh = await tx.workHours.create({
            data: {
              WorkHourStartTime: startObj,
              WorkHourEndTime: endObj,
            },
            select: { WorkHourID: true },
          });
          await tx.clinicSchedules.create({
            data: {
              ClinicID: clinicId,
              WorkDayID: n.workDayId,
              WorkHourID: wh.WorkHourID,
            },
          });
        }
      });
    } catch (error) {
      // Re-throw our own validation errors untouched so the FE keeps
      // getting the precise 400 message it expects.
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      // Anything else — Prisma errors, FK violations, network — is
      // logged in full (with the SQL message) and surfaced as a 400
      // with a human-readable hint. `error?.meta` carries the SQL
      // Server detail for `PrismaClientKnownRequestError`.
      // eslint-disable-next-line no-console
      console.error('[updateClinicSchedule] DB error', {
        clinicId,
        code: (error as any)?.code,
        meta: (error as any)?.meta,
        message: (error as any)?.message,
        error,
      });
      throw new BadRequestException(
        'Не вдалося зберегти графік клініки. Перевірте, що всі введені часи коректні, та спробуйте ще раз.',
      );
    }

    // Return the freshly-stored schedule so the FE can sync its state.
    return this.getClinicSchedule(clinicId);
  }
}

// ---------------- helpers (file-local) -----------------
const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map((x) => Number(x));
  return h * 60 + m;
};

// Read an `@db.Time` value as minutes-from-midnight in UTC. Prisma
// hands these back as `1970-01-01T<hh>:<mm>:<ss>Z`, so reading the
// UTC parts is the only timezone-safe way to derive the original
// HH:MM the admin typed in. Returning a plain integer lets every
// downstream comparison stay in pure integer arithmetic.
const dateToMinutesUTC = (raw: any): number | null => {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const fromMinutes = (mins: number): string => {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};
