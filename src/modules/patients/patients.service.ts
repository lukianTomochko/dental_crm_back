import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../core/prisma/prisma.service';

export interface PatientsRegistryParams {
  page?: number;
  limit?: number;
  search?: string;
  sort?: string;
  filter?: string;
  // When provided, the registry restricts the patient list AND its summary
  // statistics to patients who have at least one ProcedureBooking attached
  // to a doctor whose room belongs to that clinic. When omitted/zero, the
  // page shows the global, system-wide registry.
  clinicId?: number;
  // RBAC: when role === 'Лікар' AND doctorId is set, the registry is
  // hard-restricted to patients who have at least one ProcedureBooking
  // assigned to THIS doctor (regardless of clinic scope).
  role?: string;
  doctorId?: number;
}

export interface CreatePatientDto {
  fullName: string;
  phone: string;
  birthDate: string; // YYYY-MM-DD
}

export interface PatientVisitsParams {
  clinicId?: number;
  startDate?: string;
  endDate?: string;
  statusId?: number;
  doctorId?: number;
  minAmount?: number;
  maxAmount?: number;
  // RBAC context (caller's role + their SQL DoctorID).
  role?: string;
  callerDoctorId?: number;
}

export interface PatientSummaryParams {
  clinicId?: number;
  role?: string;
  callerDoctorId?: number;
}

const calcAgeYears = (birth: Date | null | undefined): number | null => {
  if (!birth) return null;
  const b = new Date(birth);
  if (isNaN(b.getTime())) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - b.getUTCFullYear();
  const m = now.getUTCMonth() - b.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < b.getUTCDate())) age--;
  return age;
};

const toLocalIso = (d: Date | null | undefined): string | null => {
  if (!d) return null;
  const dt = d instanceof Date ? d : new Date(d as any);
  if (isNaN(dt.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}` +
    `T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`
  );
};

@Injectable()
export class PatientsService {
  constructor(private prisma: PrismaService) {}

  async searchPatients(query: string) {
    if (!query || query.length < 2) return [];

    return this.prisma.patients.findMany({
      where: {
        OR: [
          { PatientFullName: { contains: query } },
          { PatientPhone: { contains: query } },
        ],
      },
      select: {
        PatientID: true,
        PatientFullName: true,
        PatientPhone: true,
        PatientBirthDate: true,
      },
      take: 10,
    });
  }

  // ===========================
  //   РЕЄСТР ПАЦІЄНТІВ
  // ===========================
  async getRegistry(params: PatientsRegistryParams) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(params.limit) || 10));
    const skip = (page - 1) * limit;
    const search = (params.search || '').trim();
    const sort = params.sort || 'name_asc';
    const filter = params.filter || 'all';
    const clinicId =
      params.clinicId && Number(params.clinicId) > 0 ? Number(params.clinicId) : null;

    const now = new Date();
    const todayStart = new Date(now);
    todayStart.setUTCHours(0, 0, 0, 0);
    const todayEnd = new Date(now);
    todayEnd.setUTCHours(23, 59, 59, 999);
    const weekAgo = new Date(todayStart);
    weekAgo.setUTCDate(weekAgo.getUTCDate() - 7);

    // RBAC: a Лікар is only ever allowed to see HIS OWN patients.
    const isDoctor = params.role === 'Лікар';
    const callerDoctorId =
      isDoctor && params.doctorId && Number(params.doctorId) > 0
        ? Number(params.doctorId)
        : null;
    if (isDoctor && !callerDoctorId) {
      throw new ForbiddenException('Doctor identity is missing from the request.');
    }

    // Build a single "booking scope" combining clinic + doctor filters.
    const bookingScope: any = {};
    if (clinicId) {
      bookingScope.DoctorProcedures = {
        ...(bookingScope.DoctorProcedures || {}),
        Doctors: { Rooms: { ClinicID: clinicId } },
      };
    }
    if (callerDoctorId) {
      bookingScope.DoctorProcedures = {
        ...(bookingScope.DoctorProcedures || {}),
        DoctorID: callerDoctorId,
      };
    }
    const hasBookingScope = Object.keys(bookingScope).length > 0;

    const where: any = {};

    if (search) {
      where.OR = [
        { PatientFullName: { contains: search } },
        { PatientPhone: { contains: search } },
      ];
    }

    if (filter === 'scheduled') {
      where.ProcedureBookings = {
        some: {
          ProcedureBookingStatusID: 1,
          ProcedureBookingDateTime: { gte: todayStart },
          ...bookingScope,
        },
      };
    } else if (hasBookingScope) {
      where.ProcedureBookings = { some: bookingScope };
    }

    let orderBy: any = { PatientFullName: 'asc' };
    switch (sort) {
      case 'name_desc':
        orderBy = { PatientFullName: 'desc' };
        break;
      case 'newest':
        orderBy = { CreateDatetime: 'desc' };
        break;
      case 'oldest':
        orderBy = { CreateDatetime: 'asc' };
        break;
      case 'name_asc':
      default:
        orderBy = { PatientFullName: 'asc' };
        break;
    }

    const [rows, totalCount] = await Promise.all([
      this.prisma.patients.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        select: {
          PatientID: true,
          PatientFullName: true,
          PatientPhone: true,
          PatientBirthDate: true,
          CreateDatetime: true,
        },
      }),
      this.prisma.patients.count({ where }),
    ]);

    const calcAge = (birth: Date | null | undefined): number | null => {
      if (!birth) return null;
      const b = new Date(birth);
      if (isNaN(b.getTime())) return null;
      let age = now.getUTCFullYear() - b.getUTCFullYear();
      const m = now.getUTCMonth() - b.getUTCMonth();
      if (m < 0 || (m === 0 && now.getUTCDate() < b.getUTCDate())) age--;
      return age;
    };

    const patients = rows.map((p) => ({
      id: p.PatientID,
      fullName: p.PatientFullName || '',
      phone: p.PatientPhone || '',
      birthDate: p.PatientBirthDate ? p.PatientBirthDate.toISOString().slice(0, 10) : null,
      age: calcAge(p.PatientBirthDate),
    }));

    const totalPatientsWhere: any = hasBookingScope
      ? { ProcedureBookings: { some: bookingScope } }
      : {};
    const newLastWeekWhere: any = {
      CreateDatetime: { gte: weekAgo },
      ...(hasBookingScope ? { ProcedureBookings: { some: bookingScope } } : {}),
    };

    const [totalPatients, activityTodayCount, newLastWeek, pendingProcs] = await Promise.all([
      this.prisma.patients.count({ where: totalPatientsWhere }),
      this.prisma.procedureBookings.findMany({
        where: {
          ProcedureBookingDateTime: { gte: todayStart, lte: todayEnd },
          ProcedureBookingStatuses: { ProcedureBookingStatusName: { not: 'Скасовано' } },
          ...bookingScope,
        },
        select: { PatientID: true },
        distinct: ['PatientID'],
      }),
      this.prisma.patients.count({ where: newLastWeekWhere }),
      this.prisma.procedureBookings.findMany({
        where: {
          ProcedureBookingStatusID: 4,
          ...bookingScope,
        },
        select: {
          DoctorProcedures: {
            select: { Procedures: { select: { ProcedurePrice: true } } },
          },
        },
      }),
    ]);

    const activityToday = activityTodayCount.length;
    const totalDebt = pendingProcs.reduce((sum, pb) => {
      const price = pb.DoctorProcedures?.Procedures?.ProcedurePrice;
      return sum + Number(price || 0);
    }, 0);

    return {
      patients,
      pagination: {
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / limit)),
        currentPage: page,
        limit,
      },
      stats: {
        totalPatients,
        activityToday,
        newLastWeek,
        totalDebt,
      },
    };
  }

  // ===========================
  //   СТВОРЕННЯ ПАЦІЄНТА
  // ===========================
  async createPatient(dto: CreatePatientDto) {
    const fullName = (dto?.fullName || '').trim();
    const phone = (dto?.phone || '').trim();
    const birthDateStr = (dto?.birthDate || '').trim();

    if (!fullName) throw new BadRequestException('ПІБ є обовʼязковим');

    const birthDate = new Date(`${birthDateStr}T00:00:00.000Z`);
    if (isNaN(birthDate.getTime())) {
      throw new BadRequestException('Некоректна дата народження');
    }
    if (birthDate.getTime() >= Date.now()) {
      throw new BadRequestException('Дата народження має бути у минулому');
    }

    const existing = await this.prisma.patients.findFirst({
      where: { PatientPhone: phone.replace(/\s+/g, '') },
      select: { PatientID: true },
    });
    if (existing) {
      throw new ConflictException('Пацієнт з таким номером телефону вже існує');
    }

    const created = await this.prisma.patients.create({
      data: {
        PatientFullName: fullName,
        PatientPhone: phone.replace(/\s+/g, ''),
        PatientBirthDate: birthDate,
      },
      select: {
        PatientID: true,
        PatientFullName: true,
        PatientPhone: true,
        PatientBirthDate: true,
      },
    });

    return {
      id: created.PatientID,
      fullName: created.PatientFullName,
      phone: created.PatientPhone,
      birthDate: created.PatientBirthDate
        ? created.PatientBirthDate.toISOString().slice(0, 10)
        : null,
    };
  }

  // ===========================
  //   РЕДАГУВАННЯ ПАЦІЄНТА
  // ===========================
  // ============================================================
  //   DELETE /patients/:id
  // ============================================================
  async deletePatient(id: number): Promise<{ id: number }> {
    const patientId = Number(id);
    if (!patientId || Number.isNaN(patientId)) {
      throw new BadRequestException('Невірний id пацієнта');
    }
    try {
      await this.prisma.patients.delete({ where: { PatientID: patientId } });
      return { id: patientId };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === 'P2003') {
          throw new BadRequestException(
            'Неможливо видалити пацієнта, оскільки з ним пов\u2019язані медичні або фінансові записи.',
          );
        }
        if (err.code === 'P2025') {
          throw new NotFoundException('Пацієнта не знайдено');
        }
      }
      throw err;
    }
  }

  async updatePatient(id: number, dto: Partial<CreatePatientDto>) {
    const patientId = Number(id);
    if (!patientId || Number.isNaN(patientId)) {
      throw new BadRequestException('Невірний id пацієнта');
    }

    const existing = await this.prisma.patients.findUnique({
      where: { PatientID: patientId },
      select: { PatientID: true },
    });
    if (!existing) throw new NotFoundException('Пацієнта не знайдено');

    const data: any = {};

    if (dto.fullName !== undefined) {
      const fullName = String(dto.fullName || '').trim();
      if (!fullName) throw new BadRequestException('ПІБ є обовʼязковим');
      data.PatientFullName = fullName;
    }

    if (dto.phone !== undefined) {
      const phone = String(dto.phone || '').replace(/\s+/g, '');
      if (!phone) throw new BadRequestException('Телефон є обовʼязковим');
      const dup = await this.prisma.patients.findFirst({
        where: { PatientPhone: phone, NOT: { PatientID: patientId } },
        select: { PatientID: true },
      });
      if (dup) throw new ConflictException('Пацієнт з таким номером телефону вже існує');
      data.PatientPhone = phone;
    }

    if (dto.birthDate !== undefined) {
      const bd = new Date(`${String(dto.birthDate).trim()}T00:00:00.000Z`);
      if (isNaN(bd.getTime())) {
        throw new BadRequestException('Некоректна дата народження');
      }
      if (bd.getTime() >= Date.now()) {
        throw new BadRequestException('Дата народження має бути у минулому');
      }
      data.PatientBirthDate = bd;
    }

    const updated = await this.prisma.patients.update({
      where: { PatientID: patientId },
      data,
      select: {
        PatientID: true,
        PatientFullName: true,
        PatientPhone: true,
        PatientBirthDate: true,
      },
    });

    return {
      id: updated.PatientID,
      fullName: updated.PatientFullName,
      phone: updated.PatientPhone,
      birthDate: updated.PatientBirthDate
        ? updated.PatientBirthDate.toISOString().slice(0, 10)
        : null,
    };
  }

  // ============================================================
  //   GET /patients/:id/summary
  // ============================================================
  async getPatientSummary(id: number, params: PatientSummaryParams = {}) {
    const patientId = Number(id);
    if (!patientId || Number.isNaN(patientId)) {
      throw new BadRequestException('Невірний id пацієнта');
    }
    const clinicId =
      params.clinicId && Number(params.clinicId) > 0 ? Number(params.clinicId) : null;
    if (!clinicId) {
      throw new BadRequestException(
        'clinicId обовʼязковий: профіль обмежується клінікою адміністратора',
      );
    }

    const patient = await this.prisma.patients.findUnique({
      where: { PatientID: patientId },
      select: {
        PatientID: true,
        PatientFullName: true,
        PatientPhone: true,
        PatientBirthDate: true,
      },
    });
    if (!patient) throw new NotFoundException('Пацієнта не знайдено');

    // RBAC gate: a Лікар may only view a patient he is/was treating.
    const isDoctor = params.role === 'Лікар';
    const callerDoctorId =
      isDoctor && params.callerDoctorId && Number(params.callerDoctorId) > 0
        ? Number(params.callerDoctorId)
        : null;
    if (isDoctor) {
      if (!callerDoctorId) {
        throw new ForbiddenException('Doctor identity is missing from the request.');
      }
      const owns = await this.prisma.procedureBookings.findFirst({
        where: {
          PatientID: patientId,
          DoctorProcedures: { DoctorID: callerDoctorId },
        },
        select: { ProcedureBookingID: true },
      });
      if (!owns) {
        throw new ForbiddenException(
          "You do not have permission to view this patient's profile.",
        );
      }
    }

    const now = new Date();
    // Combine clinic scope with the doctor scope (when applicable) so the
    // "next visit" / debt summary widgets only count rows owned by the
    // caller doctor.
    const clinicScope: any = {
      DoctorProcedures: callerDoctorId
        ? { Doctors: { Rooms: { ClinicID: clinicId } }, DoctorID: callerDoctorId }
        : { Doctors: { Rooms: { ClinicID: clinicId } } },
    };

    const nextBooking = await this.prisma.procedureBookings.findFirst({
      where: {
        PatientID: patientId,
        ProcedureBookingStatusID: 1,
        ProcedureBookingDateTime: { gte: now },
        ...clinicScope,
      },
      orderBy: { ProcedureBookingDateTime: 'asc' },
      select: {
        ProcedureBookingID: true,
        ProcedureBookingDateTime: true,
        DoctorProcedures: {
          select: {
            Doctors: { select: { DoctorFullName: true } },
            Procedures: { select: { ProcedureName: true } },
          },
        },
      },
    });

    const debtBookings = await this.prisma.procedureBookings.findMany({
      where: {
        PatientID: patientId,
        ProcedureBookingStatuses: { ProcedureBookingStatusName: 'Очікує оплати' },
        ...clinicScope,
      },
      select: {
        DoctorProcedures: {
          select: { Procedures: { select: { ProcedurePrice: true } } },
        },
      },
    });
    const totalDebt = debtBookings.reduce(
      (sum, b) => sum + Number(b.DoctorProcedures?.Procedures?.ProcedurePrice || 0),
      0,
    );

    return {
      id: patient.PatientID,
      fullName: patient.PatientFullName || '',
      phone: patient.PatientPhone || '',
      birthDate: patient.PatientBirthDate
        ? patient.PatientBirthDate.toISOString().slice(0, 10)
        : null,
      age: calcAgeYears(patient.PatientBirthDate),
      nextVisit: nextBooking
        ? {
            bookingId: nextBooking.ProcedureBookingID,
            dateTime: toLocalIso(nextBooking.ProcedureBookingDateTime),
            doctorName: nextBooking.DoctorProcedures?.Doctors?.DoctorFullName || '',
            procedureName: nextBooking.DoctorProcedures?.Procedures?.ProcedureName || '',
          }
        : null,
      totalDebt,
    };
  }

  // ============================================================
  //   GET /patients/:id/visits
  // ============================================================
  async getPatientVisits(id: number, params: PatientVisitsParams = {}) {
    const patientId = Number(id);
    if (!patientId || Number.isNaN(patientId)) {
      throw new BadRequestException('Невірний id пацієнта');
    }
    const clinicId =
      params.clinicId && Number(params.clinicId) > 0 ? Number(params.clinicId) : null;
    if (!clinicId) {
      throw new BadRequestException(
        'clinicId обовʼязковий: візити обмежуються клінікою адміністратора',
      );
    }

    const exists = await this.prisma.patients.findUnique({
      where: { PatientID: patientId },
      select: { PatientID: true },
    });
    if (!exists) throw new NotFoundException('Пацієнта не знайдено');

    // RBAC gate: a Лікар may only see his own visits for this patient.
    const isDoctor = params.role === 'Лікар';
    const callerDoctorId =
      isDoctor && params.callerDoctorId && Number(params.callerDoctorId) > 0
        ? Number(params.callerDoctorId)
        : null;
    if (isDoctor) {
      if (!callerDoctorId) {
        throw new ForbiddenException('Doctor identity is missing from the request.');
      }
      const owns = await this.prisma.procedureBookings.findFirst({
        where: {
          PatientID: patientId,
          DoctorProcedures: { DoctorID: callerDoctorId },
        },
        select: { ProcedureBookingID: true },
      });
      if (!owns) {
        throw new ForbiddenException(
          "You do not have permission to view this patient's profile.",
        );
      }
    }

    const where: any = {
      PatientID: patientId,
      // Combine clinic scope with the doctor-only scope so a Лікар only
      // ever sees the visits HE was personally involved in.
      DoctorProcedures: callerDoctorId
        ? { Doctors: { Rooms: { ClinicID: clinicId } }, DoctorID: callerDoctorId }
        : { Doctors: { Rooms: { ClinicID: clinicId } } },
    };

    if (params.startDate || params.endDate) {
      where.ProcedureBookingDateTime = {};
      if (params.startDate) {
        const s = new Date(params.startDate);
        if (!isNaN(s.getTime())) where.ProcedureBookingDateTime.gte = s;
      }
      if (params.endDate) {
        const e = new Date(params.endDate);
        if (!isNaN(e.getTime())) {
          e.setUTCHours(23, 59, 59, 999);
          where.ProcedureBookingDateTime.lte = e;
        }
      }
    }

    if (params.statusId && Number(params.statusId) > 0) {
      where.ProcedureBookingStatusID = Number(params.statusId);
    }

    // Optional admin-side filter by a specific doctor. For \u041b\u0456\u043a\u0430\u0440 the
    // DoctorID was already locked to himself above; we never let him
    // widen scope by passing a different doctorId.
    if (!callerDoctorId && params.doctorId && Number(params.doctorId) > 0) {
      where.DoctorProcedures = {
        ...(where.DoctorProcedures || {}),
        DoctorID: Number(params.doctorId),
      };
    }

    const minAmount =
      params.minAmount != null && (params.minAmount as any) !== ''
        ? Number(params.minAmount)
        : null;
    const maxAmount =
      params.maxAmount != null && (params.maxAmount as any) !== ''
        ? Number(params.maxAmount)
        : null;

    if (minAmount != null && Number.isFinite(minAmount)) {
      where.DoctorProcedures = {
        ...(where.DoctorProcedures || {}),
        Procedures: {
          ...(where.DoctorProcedures?.Procedures || {}),
          ProcedurePrice: {
            ...((where.DoctorProcedures?.Procedures?.ProcedurePrice as any) || {}),
            gte: minAmount,
          },
        },
      };
    }
    if (maxAmount != null && Number.isFinite(maxAmount)) {
      where.DoctorProcedures = {
        ...(where.DoctorProcedures || {}),
        Procedures: {
          ...(where.DoctorProcedures?.Procedures || {}),
          ProcedurePrice: {
            ...((where.DoctorProcedures?.Procedures?.ProcedurePrice as any) || {}),
            lte: maxAmount,
          },
        },
      };
    }

    const rows = await this.prisma.procedureBookings.findMany({
      where,
      orderBy: { ProcedureBookingDateTime: 'desc' },
      include: {
        ProcedureBookingStatuses: {
          select: { ProcedureBookingStatusID: true, ProcedureBookingStatusName: true },
        },
        DoctorProcedures: {
          include: {
            Doctors: {
              select: {
                DoctorID: true,
                DoctorFullName: true,
                DoctorSpecializations: { select: { DoctorSpecializationName: true } },
              },
            },
            Procedures: {
              select: { ProcedureID: true, ProcedureName: true, ProcedurePrice: true },
            },
          },
        },
        BookingsOfAppointments: {
          include: {
            Appointments: {
              include: {
                Invoices: {
                  select: {
                    InvoiceID: true,
                    InvoiceNumber: true,
                    InvoiceAmount: true,
                    PaymentDateTime: true,
                    CreateDatetime: true,
                  },
                },
                MaterialUsage: {
                  include: {
                    ClinicMaterialStock: {
                      include: {
                        Materials: {
                          select: {
                            MaterialID: true,
                            MaterialName: true,
                            MaterialBaseUnit: { select: { MaterialBaseUnitName: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const statusColor = (name: string): string => {
      const n = (name || '').toLowerCase();
      if (n.includes('заплан')) return 'gray';
      if (n.includes('очік')) return 'orange';
      if (n.includes('оплачено') || n.includes('виконано') || n.includes('заверш')) return 'green';
      if (n.includes('скасов')) return 'red';
      if (n.includes('в процесі') || n.includes('йде')) return 'blue';
      return 'gray';
    };

    type Acc = {
      bookingIds: number[];
      statusId: number | null;
      statusName: string;
      startDateTime: Date | null;
      endDateTime: Date | null;
      doctor: { id: number | null; name: string; specialization: string } | null;
      services: { id: number | null; name: string; price: number }[];
      materialsByKey: Map<string, { materialId: number | null; name: string; quantity: number; unit: string }>;
      invoice: any | null;
      appointment: any | null;
      appointmentId: number | null;
      recommendations: string;
    };

    const groups = new Map<string, Acc>();

    for (const b of rows) {
      const proc = b.DoctorProcedures?.Procedures;
      const doc = b.DoctorProcedures?.Doctors;
      const appt = b.BookingsOfAppointments?.Appointments || null;
      const procedurePrice = Number(proc?.ProcedurePrice || 0);

      const key =
        appt?.AppointmentID != null
          ? `appt-${appt.AppointmentID}`
          : `solo-${b.ProcedureBookingID}`;

      let acc = groups.get(key);
      if (!acc) {
        acc = {
          bookingIds: [],
          statusId: b.ProcedureBookingStatusID ?? null,
          statusName: b.ProcedureBookingStatuses?.ProcedureBookingStatusName || '',
          startDateTime: b.ProcedureBookingDateTime || null,
          endDateTime: appt?.AppointmentEndDateTime || null,
          doctor: doc
            ? {
                id: doc.DoctorID ?? null,
                name: doc.DoctorFullName || '',
                specialization: doc.DoctorSpecializations?.DoctorSpecializationName || '',
              }
            : null,
          services: [],
          materialsByKey: new Map(),
          invoice: appt?.Invoices
            ? {
                id: appt.Invoices.InvoiceID,
                number: appt.Invoices.InvoiceNumber || `INV-${appt.Invoices.InvoiceID}`,
                amount: Number(appt.Invoices.InvoiceAmount || 0),
                paid: Boolean(appt.Invoices.PaymentDateTime),
                paymentDateTime: toLocalIso(appt.Invoices.PaymentDateTime),
                createdAt: toLocalIso(appt.Invoices.CreateDatetime),
              }
            : null,
          appointment: appt
            ? {
                id: appt.AppointmentID,
                description: appt.AppointmentDescription || '',
                recommendations: appt.AppointmentRecommendations || '',
                startDateTime: toLocalIso(appt.AppointmentStartDateTime),
                endDateTime: toLocalIso(appt.AppointmentEndDateTime),
                createdAt: toLocalIso(appt.CreateDatetime),
              }
            : null,
          appointmentId: appt?.AppointmentID ?? null,
          recommendations: appt?.AppointmentRecommendations || '',
        };

        if (appt?.MaterialUsage?.length) {
          for (const mu of appt.MaterialUsage) {
            const m = mu.ClinicMaterialStock?.Materials;
            const matId = m?.MaterialID ?? null;
            const matKey = matId != null ? `m-${matId}` : `m-noid-${acc.materialsByKey.size}`;
            const existingMat = acc.materialsByKey.get(matKey);
            const qty = Number(mu.MaterialQuantityUsed || 0);
            if (existingMat) {
              existingMat.quantity += qty;
            } else {
              acc.materialsByKey.set(matKey, {
                materialId: matId,
                name: m?.MaterialName || '',
                quantity: qty,
                unit: m?.MaterialBaseUnit?.MaterialBaseUnitName || '',
              });
            }
          }
        }
        groups.set(key, acc);
      }

      acc.bookingIds.push(b.ProcedureBookingID);
      if (proc) {
        acc.services.push({
          id: proc.ProcedureID ?? null,
          name: proc.ProcedureName || '',
          price: procedurePrice,
        });
      }
    }

    const visits = Array.from(groups.values())
      .map((g) => {
        const servicesTotal = g.services.reduce((s, x) => s + Number(x.price || 0), 0);
        const totalAmount = g.invoice ? Number(g.invoice.amount || 0) : servicesTotal;
        return {
          bookingId: g.bookingIds[0],
          bookingIds: g.bookingIds,
          statusId: g.statusId,
          statusName: g.statusName,
          statusColor: statusColor(g.statusName),
          date: toLocalIso(g.startDateTime),
          startDateTime: toLocalIso(g.startDateTime),
          endDateTime: toLocalIso(g.endDateTime),
          doctor: g.doctor,
          doctorName: g.doctor?.name || '',
          doctorSpecialization: g.doctor?.specialization || '',
          procedure: g.services[0] || null,
          procedureName:
            g.services.length > 1
              ? `${g.services[0]?.name || ''} +${g.services.length - 1}`
              : g.services[0]?.name || '',
          amount: totalAmount,
          invoice: g.invoice,
          invoiceNumber: g.invoice?.number || null,
          appointment: g.appointment,
          appointmentId: g.appointmentId,
          services: g.services,
          materials: Array.from(g.materialsByKey.values()),
          recommendations: g.recommendations,
        };
      })
      .sort((a, b) => {
        const ad = a.startDateTime || '';
        const bd = b.startDateTime || '';
        return ad < bd ? 1 : ad > bd ? -1 : 0;
      });

    return visits;
  }
}
