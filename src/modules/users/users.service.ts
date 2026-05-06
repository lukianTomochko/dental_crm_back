import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';
import { FirebaseService } from '../../core/firebase/firebase.service';

export interface SystemUsersParams {
  search?: string;
  role?: string;
  clinicId?: number;
}

// ============================================================
//   CREATE-USER PAYLOAD TYPES
// ============================================================
export interface CreateUserDto {
  userData: {
    role: string;            // internal value: 'Doctor' | 'Admin' | 'SupplyManager' | ...
    fullName: string;
    login: string;
    password: string;
    phone: string;
    clinicId: number;
  };
  // Required when role === 'Doctor'.
  doctorData?: {
    specializationId: number;
    roomId: number;
  };
  // Required when role === 'Doctor'. Day name must match WorkDays.WeekDay
  // verbatim (e.g. 'Понеділок').
  schedule?: {
    day: string;
    shifts: { start: string; end: string }[]; // 'HH:mm'
  }[];
  // Optional list of procedure IDs the new doctor is allowed to perform.
  procedureIds?: number[];
}

// Edit-user payload. All fields optional so the wizard can submit
// only what actually changed; password is omitted when the admin
// leaves the field blank in edit mode.
export interface UpdateUserDto {
  userData?: {
    role?: string;
    fullName?: string;
    phone?: string;
    clinicId?: number;
    password?: string;
  };
  doctorData?: {
    specializationId: number;
    roomId: number;
  };
  schedule?: {
    day: string;
    shifts: { start: string; end: string }[];
  }[];
  procedureIds?: number[];
}

// Status mapping (mirrors the seed in ProcedureBookingStatuses).
//   1 = Заплановано, 2 = Виконується, 3 = Скасовано, 4 = Очікує оплати, 5 = Виконано
const PB_STATUS_PLANNED = 1;
const PB_STATUS_CANCELLED = 3;

export interface AggregatedUser {
  uid: string;
  fullName: string;
  role: string;
  login: string;
  password: string;
  phone: string;
  clinicId: number | null;
}

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private firebase: FirebaseService,
  ) {}

  // ============================================================
  //   GET /users/specializations
  // ============================================================
  async getSpecializations() {
    const rows = await this.prisma.doctorSpecializations.findMany({
      orderBy: { DoctorSpecializationName: 'asc' },
      select: {
        DoctorSpecializationID: true,
        DoctorSpecializationName: true,
      },
    });
    return rows.map((r) => ({
      id: r.DoctorSpecializationID,
      name: r.DoctorSpecializationName || '',
    }));
  }

  // ============================================================
  //   GET /users/procedures?q=...
  //   Lightweight searchable list for the wizard's step-3 picker.
  // ============================================================
  async getProcedures(query?: string) {
    const q = (query || '').trim();
    const rows = await this.prisma.procedures.findMany({
      where: q ? { ProcedureName: { contains: q } } : undefined,
      orderBy: { ProcedureName: 'asc' },
      take: 50,
      select: {
        ProcedureID: true,
        ProcedureName: true,
        ProcedurePrice: true,
        ProcedureCategories: { select: { ProcedureCategoryName: true } },
      },
    });
    return rows.map((r) => ({
      id: r.ProcedureID,
      name: r.ProcedureName || '',
      price: r.ProcedurePrice ? Number(r.ProcedurePrice) : 0,
      category: r.ProcedureCategories?.ProcedureCategoryName || '',
    }));
  }

  // ============================================================
  //   POST /users
  //
  //   Hybrid creation flow:
  //     1) Firebase Auth user
  //     2) Firestore /users doc
  //     3) (Doctors only) SQL Doctor + DoctorSchedules + DoctorProcedures
  //
  //   Transaction safety: SQL work runs inside a single Prisma
  //   $transaction. If ANY step fails AFTER the Firebase user has
  //   been created, we delete it so we never leave "orphan" auth
  //   accounts that the SQL side knows nothing about.
  // ============================================================
  async createUser(dto: CreateUserDto) {
    const userData = dto?.userData;
    if (!userData) throw new BadRequestException('userData is required');

    const role = String(userData.role || '').trim();
    const fullName = String(userData.fullName || '').trim();
    const login = String(userData.login || '').trim();
    const password = String(userData.password || '');
    const phone = String(userData.phone || '').trim();
    const clinicId = Number(userData.clinicId);

    if (!role) throw new BadRequestException('Роль обовʼязкова');
    if (!fullName) throw new BadRequestException('ПІБ обовʼязковий');
    if (!login) throw new BadRequestException('Логін обовʼязковий');
    if (!password || password.length < 6) {
      throw new BadRequestException('Пароль повинен містити щонайменше 6 символів');
    }
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Будь ласка, оберіть клініку');
    }

    const isDoctor = role === 'Doctor';
    if (isDoctor) {
      if (!dto.doctorData?.specializationId) {
        throw new BadRequestException('Спеціалізація обовʼязкова для лікаря');
      }
      if (!dto.doctorData?.roomId) {
        throw new BadRequestException('Кабінет обовʼязковий для лікаря');
      }
    }

    // Pre-flight: login uniqueness in Firestore.
    const fs = this.firebase.getFirestore();
    const dupSnap = await fs
      .collection('users')
      .where('login', '==', login)
      .limit(1)
      .get();
    if (!dupSnap.empty) {
      throw new ConflictException('Користувач з таким логіном вже існує');
    }

    // Pre-flight: room/schedule overlap (BEFORE we touch Firebase).
    if (isDoctor) {
      await this.assertNoScheduleConflict({
        roomId: dto.doctorData!.roomId,
        schedule: dto.schedule || [],
      });
    }

    // Synthetic email so Firebase Auth can keep using email/password.
    // Login is what the user types on the LoginPage; the FE then
    // resolves the real email via the Firestore `users` doc.
    const email = `${login}@dentalcrm.local`;

    // 1) Firebase Auth
    let firebaseUid: string | null = null;
    try {
      const fbUser = await this.firebase.getAuth().createUser({
        email,
        password,
        displayName: fullName,
      });
      firebaseUid = fbUser.uid;
    } catch (err: any) {
      if (err?.code === 'auth/email-already-exists') {
        throw new ConflictException('Користувач з таким логіном вже існує');
      }
      throw new InternalServerErrorException(
        `Firebase Auth: ${err?.message || 'failed to create user'}`,
      );
    }

    // From this point on, ANY failure must roll back the Firebase user.
    try {
      let createdDoctorId: number | null = null;

      // 2) (Doctors only) SQL records inside a single transaction.
      if (isDoctor) {
        createdDoctorId = await this.prisma.$transaction(async (tx) => {
          const doctor = await tx.doctors.create({
            data: {
              DoctorFullName: fullName,
              DoctorPhone: phone || null,
              DoctorSpecializationID: dto.doctorData!.specializationId,
              RoomID: dto.doctorData!.roomId,
            },
            select: { DoctorID: true },
          });

          const dbDays = await tx.workDays.findMany({
            select: { WorkDayID: true, WeekDay: true },
          });
          const dayMap = new Map(dbDays.map((d) => [d.WeekDay, d.WorkDayID]));

          for (const day of dto.schedule || []) {
            const workDayId = dayMap.get(day.day);
            if (!workDayId || !day.shifts?.length) continue;

            for (const shift of day.shifts) {
              const startObj = new Date(`1970-01-01T${shift.start}:00.000Z`);
              const endObj = new Date(`1970-01-01T${shift.end}:00.000Z`);
              const wh = await tx.workHours.create({
                data: {
                  WorkHourStartTime: startObj,
                  WorkHourEndTime: endObj,
                },
                select: { WorkHourID: true },
              });
              await tx.doctorSchedules.create({
                data: {
                  DoctorID: doctor.DoctorID,
                  WorkDayID: workDayId,
                  WorkHourID: wh.WorkHourID,
                },
              });
            }
          }

          if (dto.procedureIds?.length) {
            await tx.doctorProcedures.createMany({
              data: dto.procedureIds.map((pid) => ({
                DoctorID: doctor.DoctorID,
                ProcedureID: Number(pid),
              })),
            });
          }

          return doctor.DoctorID;
        });
      }

      // 3) Firestore profile doc (last so we can store doctorId).
      await fs.collection('users').doc(firebaseUid).set({
        login,
        email,
        rawPassword: password, // matches existing convention in Firestore
        role,
        fullName,
        phone,
        clinicId,
        doctorId: createdDoctorId,
        createdAt: new Date().toISOString(),
      });

      return {
        success: true,
        uid: firebaseUid,
        login,
        role,
        fullName,
        clinicId,
        doctorId: createdDoctorId,
      };
    } catch (err: any) {
      // Roll back Firebase Auth so we never leak orphan accounts.
      try {
        if (firebaseUid) await this.firebase.getAuth().deleteUser(firebaseUid);
      } catch (rollbackErr) {
        // Swallow — surface the original error to the client.
        console.error('Firebase rollback failed:', rollbackErr);
      }
      if (err?.status) throw err; // re-throw NestHttpExceptions as-is
      throw new InternalServerErrorException(
        err?.message || 'Не вдалося створити користувача',
      );
    }
  }

  // ============================================================
  //   GET /users/:uid
  //
  //   Returns everything the edit-wizard needs to prefill itself:
  //   the Firestore profile + (when role === 'Doctor') the SQL
  //   Doctor record, weekly schedule and procedure ids.
  // ============================================================
  async getUserDetails(uid: string) {
    if (!uid) throw new BadRequestException('uid is required');

    const fs = this.firebase.getFirestore();
    const docSnap = await fs.collection('users').doc(uid).get();
    if (!docSnap.exists) throw new NotFoundException('Користувача не знайдено');
    const d: any = docSnap.data() || {};

    const base = {
      uid,
      role: String(d.role || ''),
      fullName: String(d.fullName || ''),
      login: String(d.login || ''),
      phone: String(d.phone || ''),
      clinicId: d.clinicId != null ? Number(d.clinicId) : null,
      doctorId: d.doctorId != null ? Number(d.doctorId) : null,
    };

    if (base.role !== 'Doctor' || !base.doctorId) {
      return { ...base, doctorData: null, schedule: [], procedureIds: [], procedures: [] };
    }

    const doctor = await this.prisma.doctors.findUnique({
      where: { DoctorID: base.doctorId },
      include: {
        DoctorSchedules: {
          include: { WorkDays: true, WorkHours: true },
        },
        DoctorProcedures: {
          select: {
            ProcedureID: true,
            // Hydrate the full procedure so the edit-wizard's chip list
            // can show real names instead of "#<id>" placeholders.
            Procedures: {
              select: {
                ProcedureID: true,
                ProcedureName: true,
                ProcedurePrice: true,
                ProcedureCategories: { select: { ProcedureCategoryName: true } },
              },
            },
          },
        },
      },
    });
    if (!doctor) {
      // SQL row was deleted by hand — fall back to Firestore-only view.
      return { ...base, doctorData: null, schedule: [], procedureIds: [], procedures: [] };
    }

    // Group schedules by weekday and convert WorkHours back to HH:mm.
    const fmt = (date: any) => {
      const d2 = new Date(date);
      return `${String(d2.getUTCHours()).padStart(2, '0')}:${String(
        d2.getUTCMinutes(),
      ).padStart(2, '0')}`;
    };
    const grouped = new Map<string, { start: string; end: string }[]>();
    for (const s of doctor.DoctorSchedules) {
      const day = s.WorkDays?.WeekDay;
      if (!day || !s.WorkHours?.WorkHourStartTime || !s.WorkHours?.WorkHourEndTime) {
        continue;
      }
      const arr = grouped.get(day) || [];
      arr.push({
        start: fmt(s.WorkHours.WorkHourStartTime),
        end: fmt(s.WorkHours.WorkHourEndTime),
      });
      grouped.set(day, arr);
    }
    const schedule = Array.from(grouped.entries()).map(([day, shifts]) => ({
      day,
      shifts: shifts.sort((a, b) => a.start.localeCompare(b.start)),
    }));

    // Shape procedures to match what GET /users/procedures already
    // returns, so the wizard can drop them straight into its chip
    // list / autocomplete without any client-side joining.
    const procedures = doctor.DoctorProcedures
      .map((dp) => dp.Procedures)
      .filter((p): p is NonNullable<typeof p> => !!p)
      .map((p) => ({
        id: p.ProcedureID,
        name: p.ProcedureName || '',
        price: p.ProcedurePrice ? Number(p.ProcedurePrice) : 0,
        category: p.ProcedureCategories?.ProcedureCategoryName || '',
      }));

    return {
      ...base,
      doctorData: {
        specializationId: doctor.DoctorSpecializationID,
        roomId: doctor.RoomID,
      },
      schedule,
      procedureIds: procedures.map((p) => p.id),
      procedures,
    };
  }

  // ============================================================
  //   PUT /users/:uid
  //
  //   Updates Firebase Auth (displayName, password if provided),
  //   Firestore /users doc, and (for doctors) the SQL Doctor +
  //   DoctorSchedules + DoctorProcedures inside a single transaction.
  //
  //   Login is intentionally NOT editable here — changing it would
  //   require re-creating the Firebase Auth account because the
  //   synthetic email (<login>@dentalcrm.local) embeds the login.
  // ============================================================
  async updateUser(targetUid: string, dto: UpdateUserDto, currentUid?: string) {
    if (!targetUid) throw new BadRequestException('uid is required');

    // Self-editing safeguard. Symmetric to the self-deletion guard:
    // an admin must not be able to mutate their own role/clinic/login
    // through this universal endpoint, otherwise they could lock
    // themselves out or silently escalate. Profile self-service should
    // live on a dedicated /me endpoint instead.
    if (currentUid && currentUid === targetUid) {
      throw new ForbiddenException(
        'Ви не можете редагувати власний обліковий запис через цю форму',
      );
    }

    const fs = this.firebase.getFirestore();
    const ref = fs.collection('users').doc(targetUid);
    const snap = await ref.get();
    if (!snap.exists) throw new NotFoundException('Користувача не знайдено');
    const existing: any = snap.data() || {};

    const u = dto.userData || {};
    const role = u.role !== undefined ? String(u.role).trim() : String(existing.role || '');
    const fullName =
      u.fullName !== undefined ? String(u.fullName).trim() : String(existing.fullName || '');
    const phone = u.phone !== undefined ? String(u.phone).trim() : String(existing.phone || '');
    const clinicId =
      u.clinicId !== undefined ? Number(u.clinicId) : Number(existing.clinicId);
    const newPassword = u.password ? String(u.password) : '';

    if (!role) throw new BadRequestException('Роль обовʼязкова');
    if (!fullName) throw new BadRequestException('ПІБ обовʼязковий');
    if (!Number.isFinite(clinicId) || clinicId <= 0) {
      throw new BadRequestException('Будь ласка, оберіть клініку');
    }
    if (newPassword && newPassword.length < 6) {
      throw new BadRequestException('Пароль повинен містити щонайменше 6 символів');
    }

    const isDoctor = role === 'Doctor';
    const existingDoctorId =
      existing.doctorId != null ? Number(existing.doctorId) : null;

    if (isDoctor) {
      if (!dto.doctorData?.specializationId) {
        throw new BadRequestException('Спеціалізація обовʼязкова для лікаря');
      }
      if (!dto.doctorData?.roomId) {
        throw new BadRequestException('Кабінет обовʼязковий для лікаря');
      }
      // Overlap check excludes our own existing schedules so the
      // doctor can keep the same shifts on save.
      await this.assertNoScheduleConflict({
        roomId: dto.doctorData.roomId,
        schedule: dto.schedule || [],
        excludeDoctorId: existingDoctorId ?? undefined,
      });
    }

    // 1) Firebase Auth — displayName + (optional) password.
    try {
      const updatePayload: any = { displayName: fullName };
      if (newPassword) updatePayload.password = newPassword;
      await this.firebase.getAuth().updateUser(targetUid, updatePayload);
    } catch (err: any) {
      throw new InternalServerErrorException(
        `Firebase Auth: ${err?.message || 'не вдалося оновити користувача'}`,
      );
    }

    // 2) SQL transaction (doctors only). For role transitions
    //    (e.g. Doctor → Admin) we wipe the schedule but keep the
    //    historical Doctors row intact.
    let updatedDoctorId: number | null = existingDoctorId;
    try {
      if (isDoctor && existingDoctorId) {
        await this.prisma.$transaction(async (tx) => {
          await tx.doctors.update({
            where: { DoctorID: existingDoctorId },
            data: {
              DoctorFullName: fullName,
              DoctorPhone: phone || null,
              DoctorSpecializationID: dto.doctorData!.specializationId,
              RoomID: dto.doctorData!.roomId,
              UpdateDatetime: new Date(),
            },
          });

          // Replace schedules wholesale: capture old WorkHour ids,
          // delete the join rows, then drop the orphan WorkHours so
          // we don't bloat the table.
          const oldSchedules = await tx.doctorSchedules.findMany({
            where: { DoctorID: existingDoctorId },
            select: { DoctorScheduleID: true, WorkHourID: true },
          });
          const oldWorkHourIds = oldSchedules
            .map((s) => s.WorkHourID)
            .filter((id): id is number => id != null);
          await tx.doctorSchedules.deleteMany({
            where: { DoctorID: existingDoctorId },
          });
          if (oldWorkHourIds.length) {
            await tx.workHours.deleteMany({
              where: { WorkHourID: { in: oldWorkHourIds } },
            });
          }

          // Recreate from payload.
          const dbDays = await tx.workDays.findMany({
            select: { WorkDayID: true, WeekDay: true },
          });
          const dayMap = new Map(dbDays.map((d) => [d.WeekDay, d.WorkDayID]));
          for (const day of dto.schedule || []) {
            const workDayId = dayMap.get(day.day);
            if (!workDayId || !day.shifts?.length) continue;
            for (const shift of day.shifts) {
              const wh = await tx.workHours.create({
                data: {
                  WorkHourStartTime: new Date(`1970-01-01T${shift.start}:00.000Z`),
                  WorkHourEndTime: new Date(`1970-01-01T${shift.end}:00.000Z`),
                },
                select: { WorkHourID: true },
              });
              await tx.doctorSchedules.create({
                data: {
                  DoctorID: existingDoctorId,
                  WorkDayID: workDayId,
                  WorkHourID: wh.WorkHourID,
                },
              });
            }
          }

          // Replace allowed procedures (additive replacement).
          await tx.doctorProcedures.deleteMany({
            where: { DoctorID: existingDoctorId },
          });
          if (dto.procedureIds?.length) {
            await tx.doctorProcedures.createMany({
              data: dto.procedureIds.map((pid) => ({
                DoctorID: existingDoctorId,
                ProcedureID: Number(pid),
              })),
            });
          }
        });
      } else if (!isDoctor && existingDoctorId) {
        // Role transition AWAY from Doctor: wipe their active schedule
        // and cancel any future bookings — same logic as deleteUser
        // (without touching Firebase). Doctors row stays for history.
        await this.cancelFutureBookingsAndWipeSchedule(existingDoctorId);
        updatedDoctorId = null;
      }
    } catch (err: any) {
      // No Firebase rollback here — admin can retry. Re-throw HTTP
      // exceptions verbatim so the FE shows the right message.
      if (err?.status) throw err;
      throw new InternalServerErrorException(
        err?.message || 'Не вдалося оновити користувача (SQL)',
      );
    }

    // 3) Firestore profile doc.
    const fsUpdate: any = {
      role,
      fullName,
      phone,
      clinicId,
      updatedAt: new Date().toISOString(),
    };
    if (newPassword) fsUpdate.rawPassword = newPassword;
    fsUpdate.doctorId = isDoctor ? updatedDoctorId : null;
    await ref.update(fsUpdate);

    return {
      success: true,
      uid: targetUid,
      role,
      fullName,
      clinicId,
      doctorId: fsUpdate.doctorId,
    };
  }

  // ============================================================
  //   DELETE /users/:uid
  //
  //   - Self-deletion guard (compares targetUid vs currentUid).
  //   - For doctors: cancels future ProcedureBookings (status 1 → 3)
  //     and wipes DoctorSchedules so they vanish from the calendar.
  //     We deliberately KEEP the Doctors row so historical
  //     appointments and invoices stay linkable.
  //   - Always: revokes Firebase Auth + Firestore /users doc.
  // ============================================================
  async deleteUser(targetUid: string, currentUid?: string) {
    if (!targetUid) throw new BadRequestException('uid is required');

    if (currentUid && currentUid === targetUid) {
      throw new ForbiddenException('Ви не можете видалити власний обліковий запис');
    }

    const fs = this.firebase.getFirestore();
    const ref = fs.collection('users').doc(targetUid);
    const snap = await ref.get();
    if (!snap.exists) throw new NotFoundException('Користувача не знайдено');
    const data: any = snap.data() || {};
    const role = String(data.role || '');
    const doctorId = data.doctorId != null ? Number(data.doctorId) : null;

    // 1) SQL side — only for doctors with a linked SQL row.
    if (role === 'Doctor' && doctorId) {
      await this.cancelFutureBookingsAndWipeSchedule(doctorId);
    }

    // 2) Firebase Auth.
    try {
      await this.firebase.getAuth().deleteUser(targetUid);
    } catch (err: any) {
      // Tolerate "user not found" so a half-broken state is recoverable.
      if (err?.code !== 'auth/user-not-found') {
        throw new InternalServerErrorException(
          `Firebase Auth: ${err?.message || 'не вдалося видалити користувача'}`,
        );
      }
    }

    // 3) Firestore doc.
    await ref.delete();

    return {
      success: true,
      uid: targetUid,
      role,
      doctorId,
      cancelledFutureBookings: role === 'Doctor' && !!doctorId,
    };
  }

  // ============================================================
  //   Cancel future bookings (status 1 → 3) and wipe DoctorSchedules
  //   for a given doctor. Shared by deleteUser and the role-transition
  //   branch of updateUser. Doctors row is intentionally preserved.
  // ============================================================
  private async cancelFutureBookingsAndWipeSchedule(doctorId: number) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.procedureBookings.updateMany({
        where: {
          ProcedureBookingStatusID: PB_STATUS_PLANNED,
          ProcedureBookingDateTime: { gte: now },
          DoctorProcedures: { DoctorID: doctorId },
        },
        data: {
          ProcedureBookingStatusID: PB_STATUS_CANCELLED,
          UpdateDatetime: now,
        },
      });

      const oldSchedules = await tx.doctorSchedules.findMany({
        where: { DoctorID: doctorId },
        select: { WorkHourID: true },
      });
      const workHourIds = oldSchedules
        .map((s) => s.WorkHourID)
        .filter((id): id is number => id != null);
      await tx.doctorSchedules.deleteMany({ where: { DoctorID: doctorId } });
      if (workHourIds.length) {
        await tx.workHours.deleteMany({
          where: { WorkHourID: { in: workHourIds } },
        });
      }
    });
  }

  // ============================================================
  //   Schedule overlap validation
  //
  //   Throws ConflictException if any of the new doctor's shifts
  //   collide with an EXISTING doctor's schedule in the same room
  //   on the same weekday. Two intervals overlap iff
  //     aStart < bEnd && aEnd > bStart
  // ============================================================
  private async assertNoScheduleConflict(params: {
    roomId: number;
    schedule: { day: string; shifts: { start: string; end: string }[] }[];
    // When set, schedules belonging to this doctor are ignored — used
    // by `updateUser` so a doctor's own existing shifts don't clash
    // with the very payload that's about to replace them.
    excludeDoctorId?: number;
  }) {
    const { roomId, schedule, excludeDoctorId } = params;
    if (!roomId || !schedule?.length) return;

    const dbDays = await this.prisma.workDays.findMany({
      select: { WorkDayID: true, WeekDay: true },
    });
    const dayMap = new Map(dbDays.map((d) => [d.WeekDay, d.WorkDayID]));

    for (const day of schedule) {
      const workDayId = dayMap.get(day.day);
      if (!workDayId) continue;

      // Validate intra-day overlaps within the new doctor's own shifts.
      const sortedShifts = (day.shifts || [])
        .map((s) => ({
          start: new Date(`1970-01-01T${s.start}:00.000Z`),
          end: new Date(`1970-01-01T${s.end}:00.000Z`),
          raw: s,
        }))
        .filter((s) => !isNaN(s.start.getTime()) && !isNaN(s.end.getTime()))
        .sort((a, b) => a.start.getTime() - b.start.getTime());

      for (let i = 0; i < sortedShifts.length; i++) {
        const s = sortedShifts[i];
        if (s.end.getTime() <= s.start.getTime()) {
          throw new BadRequestException(
            `Некоректна зміна у ${day.day}: кінець має бути пізніше початку.`,
          );
        }
        if (i > 0 && sortedShifts[i - 1].end > s.start) {
          throw new BadRequestException(
            `Зміни у ${day.day} перетинаються між собою.`,
          );
        }
      }

      // Now check against OTHER doctors in the same room/day. When
      // editing, ignore the doctor we're about to update.
      const existing = await this.prisma.doctorSchedules.findMany({
        where: {
          WorkDayID: workDayId,
          Doctors: { RoomID: roomId },
          ...(excludeDoctorId
            ? { NOT: { DoctorID: excludeDoctorId } }
            : {}),
        },
        include: { Doctors: true, WorkHours: true },
      });

      for (const s of sortedShifts) {
        const conflict = existing.find((e) => {
          if (!e.WorkHours?.WorkHourStartTime || !e.WorkHours?.WorkHourEndTime) {
            return false;
          }
          const eStart = new Date(e.WorkHours.WorkHourStartTime);
          const eEnd = new Date(e.WorkHours.WorkHourEndTime);
          return eStart < s.end && eEnd > s.start;
        });
        if (conflict) {
          const cs = new Date(conflict.WorkHours!.WorkHourStartTime!);
          const ce = new Date(conflict.WorkHours!.WorkHourEndTime!);
          const fmt = (d: Date) =>
            `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
          const docName = conflict.Doctors?.DoctorFullName || 'Інший лікар';
          throw new ConflictException(
            `Цей кабінет уже зайнятий іншим лікарем у вибраний час: ${docName} приймає у ${day.day} з ${fmt(cs)} до ${fmt(ce)}.`,
          );
        }
      }
    }
  }

  // ============================================================
  //   GET /users/system-admins  (no auth — called from login page)
  // ============================================================
  async getSystemAdmins() {
    const snapshot = await this.firebase
      .getFirestore()
      .collection('users')
      .where('role', '==', 'System')
      .get();

    const clinicIds = new Set<number>();
    const rawUsers = snapshot.docs.map((doc) => {
      const d: any = doc.data() || {};
      const clinicId =
        d.clinicId != null && d.clinicId !== '' ? Number(d.clinicId) : null;
      if (clinicId && Number.isFinite(clinicId)) clinicIds.add(clinicId);
      return {
        fullName: String(d.fullName || ''),
        phone:    String(d.phone    || ''),
        clinicId,
      };
    });

    const clinics =
      clinicIds.size > 0
        ? await this.prisma.clinics.findMany({
            where:  { ClinicID: { in: Array.from(clinicIds) } },
            select: { ClinicID: true, ClinicName: true },
          })
        : [];

    const clinicMap = new Map(clinics.map((c) => [c.ClinicID, c.ClinicName || '']));

    return rawUsers
      .sort((a, b) => a.fullName.localeCompare(b.fullName, 'uk'))
      .map((u) => ({
        fullName:   u.fullName,
        phone:      u.phone,
        clinicName: u.clinicId ? (clinicMap.get(u.clinicId) || '') : '',
      }));
  }

  async getSystemUsers(params: SystemUsersParams = {}) {
    const search = (params.search || '').trim().toLowerCase();
    const role = (params.role || '').trim();
    const filterClinicId =
      params.clinicId && Number(params.clinicId) > 0 ? Number(params.clinicId) : null;

    const clinics = await this.prisma.clinics.findMany({
      orderBy: { ClinicName: 'asc' },
      select: {
        ClinicID: true,
        ClinicName: true,
        ClinicAddress: true,
      },
    });

    const snapshot = await this.firebase.getFirestore().collection('users').get();

    const allUsers: AggregatedUser[] = snapshot.docs.map((doc) => {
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
        login: String(d.email || d.login || ''),
        password: String(d.rawPassword || ''),
        phone: String(d.phone || ''),
        clinicId: Number.isFinite(numClinicId) ? (numClinicId as number) : null,
      };
    });

    const filteredUsers = allUsers.filter((u) => {
      if (role && u.role !== role) return false;
      if (filterClinicId !== null && u.clinicId !== filterClinicId) return false;
      if (search) {
        const haystack = `${u.fullName} ${u.login}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });

    const usersByClinic = new Map<number, AggregatedUser[]>();
    for (const u of filteredUsers) {
      if (u.clinicId === null) continue;
      const arr = usersByClinic.get(u.clinicId) || [];
      arr.push(u);
      usersByClinic.set(u.clinicId, arr);
    }

    // Clinics with no matching users are hidden only when search/role filters are active.
    const hasUserLevelFilter = Boolean(search || role);
    const visibleClinics = clinics.filter((c) => {
      if (filterClinicId !== null && c.ClinicID !== filterClinicId) return false;
      if (hasUserLevelFilter && !(usersByClinic.get(c.ClinicID)?.length)) return false;
      return true;
    });

    const groups = visibleClinics.map((c) => {
      const users = (usersByClinic.get(c.ClinicID) || []).sort((a, b) =>
        a.fullName.localeCompare(b.fullName, 'uk'),
      );
      return {
        clinicId: c.ClinicID,
        clinicName: c.ClinicName || '',
        clinicAddress: c.ClinicAddress || '',
        userCount: users.length,
        users,
      };
    });

    // Distinct roles for the role dropdown — derived from real data so
    // the UI never shows roles that don't exist in Firestore.
    const roleSet = new Set<string>();
    for (const u of allUsers) if (u.role) roleSet.add(u.role);
    const availableRoles = Array.from(roleSet).sort((a, b) => a.localeCompare(b, 'uk'));

    const totalUsers = filteredUsers.length;
    const totalUsersUnfiltered = allUsers.length;

    return {
      clinics: groups,
      meta: {
        totalUsers,
        totalUsersUnfiltered,
        availableRoles,
        availableClinics: clinics.map((c) => ({
          clinicId: c.ClinicID,
          clinicName: c.ClinicName || '',
        })),
      },
    };
  }
}
