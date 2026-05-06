import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';
import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { AppointmentsGateway } from './appointments.gateway';

@Injectable()
export class AppointmentsService {
  constructor(private prisma: PrismaService, private readonly gateway: AppointmentsGateway) { }

  async getDailySchedule(date: string, clinicId: number) {
    const startOfDay = new Date(date);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const ukrainianDays = [
      'Неділя', 'Понеділок', 'Вівторок', 'Середа', 'Четвер', 'П\'ятниця', 'Субота'
    ];
    const weekDayName = ukrainianDays[startOfDay.getUTCDay()];

    const clinicSchedule = await this.prisma.clinicSchedules.findFirst({
      where: {
        ClinicID: clinicId,
        WorkDays: { WeekDay: weekDayName }
      },
      include: { WorkHours: true }
    });

    let clinicStartHour = 9;
    let clinicEndHour = 18;

    if (clinicSchedule?.WorkHours) {
      const startRaw = clinicSchedule.WorkHours.WorkHourStartTime;
      const endRaw = clinicSchedule.WorkHours.WorkHourEndTime;
      const startD = startRaw ? new Date(startRaw) : new Date();
      const endD = endRaw ? new Date(endRaw) : new Date();

      clinicStartHour = startD.getUTCHours();
      clinicEndHour = endD.getUTCHours();

      // Якщо клініка закривається напр. о 18:30, сітка має малюватися до 19:00
      if (endRaw && endD.getUTCMinutes() > 0) {
        clinicEndHour += 1;
      }
    }

    // _count.DoctorSchedules === 0 is our soft-delete signal
    // (deletion flow wipes all schedules, so a zero count means deactivated).
    const doctors = await this.prisma.doctors.findMany({
      where: { Rooms: { ClinicID: clinicId } },
      select: {
        DoctorID: true,
        DoctorFullName: true,
        DoctorSpecializationID: true,
        RoomID: true,
        Rooms: { select: { RoomNumber: true, RoomFloor: true } },
        DoctorSpecializations: { select: { DoctorSpecializationName: true } },
        DoctorSchedules: {
          where: { WorkDays: { WeekDay: weekDayName } },
          include: { WorkHours: true }
        },
        _count: { select: { DoctorSchedules: true } }
      }
    });

    const formattedDoctors = doctors.map(doc => {
      const shifts = (doc.DoctorSchedules || [])
        .filter(ds => ds.WorkHours?.WorkHourStartTime && ds.WorkHours?.WorkHourEndTime)
        .map(ds => ({
          start: ds.WorkHours!.WorkHourStartTime,
          end: ds.WorkHours!.WorkHourEndTime,
        }));

      return {
        id: doc.DoctorID,
        name: doc.DoctorFullName,
        specialization: doc.DoctorSpecializations?.DoctorSpecializationName || 'Лікар',
        roomName: doc.Rooms?.RoomNumber || 'Кабінет не призначено',
        roomFloor: doc.Rooms?.RoomFloor || '-',
        shifts,
        // Internal flag — stripped before returning to the FE.
        _isDeleted: (doc._count?.DoctorSchedules ?? 0) === 0,
      };
    });

    const bookingsRaw = await this.prisma.procedureBookings.findMany({
      where: {
        ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay },
        DoctorProcedures: {
          Doctors: { Rooms: { ClinicID: clinicId } }
        },
        // Show cancelled bookings only if they belong to an active appointment (cancelled mid-session).
        OR: [
          { ProcedureBookingStatuses: { ProcedureBookingStatusName: { not: 'Скасовано' } } },
          { BookingsOfAppointments: { isNot: null } }
        ]
      },
      include: {
        Patients: { select: { PatientFullName: true, PatientPhone: true } },
        ProcedureBookingStatuses: { select: { ProcedureBookingStatusName: true } },
        DoctorProcedures: {
          include: {
            Doctors: { select: { DoctorID: true } },
            Procedures: { select: { ProcedureID: true, ProcedureName: true, ProcedureDuration: true, ProcedureCategoryID: true } }
          }
        }
      }
    });

    const formattedAppointments = bookingsRaw.map(booking => {
      const startTime = new Date(booking.ProcedureBookingDateTime);
      let endTime = new Date(startTime);

      const procedureDuration = booking.DoctorProcedures?.Procedures?.ProcedureDuration;

      if (procedureDuration) {
        const durationDate = new Date(procedureDuration);
        endTime.setUTCHours(startTime.getUTCHours() + durationDate.getUTCHours());
        endTime.setUTCMinutes(startTime.getUTCMinutes() + durationDate.getUTCMinutes());
      } else {
        endTime.setUTCMinutes(startTime.getUTCMinutes() + 30);
      }

      // Omit trailing 'Z' so the FE doesn't interpret the string as UTC and shift the time.
      const formatLocal = (d: Date) => {
        const pad = (n: number) => (n < 10 ? '0' + n : n);
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
      };

      return {
        id: booking.ProcedureBookingID,
        startTime: formatLocal(startTime),
        endTime: formatLocal(endTime),
        doctorId: booking.DoctorProcedures?.Doctors?.DoctorID,
        patientId: booking.PatientID,
        patientName: booking.Patients?.PatientFullName,
        procedureId: booking.DoctorProcedures?.Procedures?.ProcedureID,
        procedureName: booking.DoctorProcedures?.Procedures?.ProcedureName,
        categoryId: booking.DoctorProcedures?.Procedures?.ProcedureCategoryID,
        status: booking.ProcedureBookingStatuses?.ProcedureBookingStatusName,
        statusId: booking.ProcedureBookingStatusID,
        patientPhone: booking.Patients?.PatientPhone,
      };
    });

    const activeBookings = await this.prisma.procedureBookings.findMany({
      where: {
        ProcedureBookingStatusID: 5, // "Виконується"
        DoctorProcedures: { Doctors: { Rooms: { ClinicID: clinicId } } }
      },
      select: { DoctorProcedures: { select: { DoctorID: true } } }
    });

    const activeDoctorIds = activeBookings
      .map(b => b.DoctorProcedures?.DoctorID)
      .filter(id => id !== undefined);

    // Soft-deleted doctors (zero schedules) remain visible as long as they have at least one
    // non-cancelled booking on or after the requested date. One batched query covers all of them.
    const deletedDoctorIds = formattedDoctors
      .filter((d) => d._isDeleted)
      .map((d) => d.id);

    let deletedDoctorsStillVisible = new Set<number>();
    if (deletedDoctorIds.length > 0) {
      const futureValidBookings = await this.prisma.procedureBookings.findMany({
        where: {
          ProcedureBookingDateTime: { gte: startOfDay },
          ProcedureBookingStatusID: { notIn: [1, 3] }, // not Заплановано / Скасовано
          DoctorProcedures: {
            DoctorID: { in: deletedDoctorIds },
          },
        },
        select: { DoctorProcedures: { select: { DoctorID: true } } },
        distinct: ['DoctorProcedureID'],
      });
      deletedDoctorsStillVisible = new Set(
        futureValidBookings
          .map((b) => b.DoctorProcedures?.DoctorID)
          .filter((id): id is number => id != null),
      );
    }

    const visibleDoctors = formattedDoctors
      .filter((d) => {
        if (!d._isDeleted) return true; // Active → always visible
        return deletedDoctorsStillVisible.has(d.id);
      })
      // Strip the internal flag before sending to the FE.
      .map(({ _isDeleted, ...rest }) => rest);

    return {
      clinicHours: { start: clinicStartHour, end: clinicEndHour },
      doctors: visibleDoctors,
      appointments: formattedAppointments,
      activeDoctorIds
    };

  }

  async getDoctorProcedures(doctorId: number) {
    const doctorProcs = await this.prisma.doctorProcedures.findMany({
      where: { DoctorID: doctorId },
      include: {
        Procedures: {
          include: {
            ProcedureCategories: true
          }
        }
      }
    });

    // Групуємо процедури по категоріях
    const grouped = new Map();

    for (const dp of doctorProcs) {
      const proc = dp.Procedures;
      if (!proc) continue;

      const catId = proc.ProcedureCategoryID || 0;
      const catName = proc.ProcedureCategories?.ProcedureCategoryName || 'Без категорії';

      if (!grouped.has(catId)) {
        grouped.set(catId, {
          categoryId: catId,
          categoryName: catName,
          procedures: []
        });
      }

      // Переводимо SQL @db.Time у зручні хвилини (наприклад, 01:30:00 -> 90)
      let durationMinutes = 0;
      if (proc.ProcedureDuration) {
        const d = new Date(proc.ProcedureDuration);
        durationMinutes = (d.getUTCHours() * 60) + d.getUTCMinutes();
      }

      grouped.get(catId).procedures.push({
        id: proc.ProcedureID,
        doctorProcedureId: dp.DoctorProcedureID,
        name: proc.ProcedureName,
        duration: durationMinutes,
        price: proc.ProcedurePrice
      });
    }

    return Array.from(grouped.values());
  }

  async removeDoctorProcedure(doctorId: number, procedureId: number) {
    const link = await this.prisma.doctorProcedures.findFirst({
      where: { DoctorID: doctorId, ProcedureID: procedureId }
    });

    if (!link) {
      throw new Error('Цю процедуру не знайдено у профілі лікаря');
    }

    // Cannot remove if existing patient bookings reference this procedure.
    const bookingsCount = await this.prisma.procedureBookings.count({
      where: { DoctorProcedureID: link.DoctorProcedureID }
    });

    if (bookingsCount > 0) {
      throw new Error('Неможливо видалити процедуру, оскільки до неї вже існують прив\'язані записи пацієнтів.');
    }

    return this.prisma.doctorProcedures.delete({
      where: { DoctorProcedureID: link.DoctorProcedureID }
    });
  }

  async getAvailableProceduresForDoctor(doctorId: number) {
    const existingDoctorProcs = await this.prisma.doctorProcedures.findMany({
      where: { DoctorID: doctorId },
      select: { ProcedureID: true }
    });

    const existingProcedureIds = existingDoctorProcs
      .map(dp => dp.ProcedureID)
      .filter(id => id !== null) as number[];

    const availableProcedures = await this.prisma.procedures.findMany({
      where: {
        ProcedureID: { notIn: existingProcedureIds }
      },
      include: {
        ProcedureCategories: {
          select: { ProcedureCategoryName: true }
        }
      }
    });

    return availableProcedures.map(proc => ({
      id: proc.ProcedureID,
      name: proc.ProcedureName,
      categoryName: proc.ProcedureCategories?.ProcedureCategoryName || 'Без категорії'
    }));
  }

  async addProceduresToDoctor(doctorId: number, procedureIds: number[]) {
    if (!procedureIds || procedureIds.length === 0) {
      throw new Error('Масив процедур порожній');
    }

    const dataToInsert = procedureIds.map(procId => ({
      DoctorID: doctorId,
      ProcedureID: procId
    }));

    await this.prisma.doctorProcedures.createMany({
      data: dataToInsert,
    });

    return { success: true, message: 'Процедури успішно додані' };
  }


  async create(dto: CreateAppointmentDto) {
    return this.prisma.$transaction(async (tx) => {
      let finalPatientId = dto.patientId;

      if (dto.isNewPatient && dto.patientData) {
        const newPatient = await tx.patients.create({
          data: {
            PatientFullName: `${dto.patientData.lastName} ${dto.patientData.firstName}`,
            PatientPhone: dto.patientData.phone,
            PatientBirthDate: new Date(dto.patientData.birthDate),
          },
        });
        finalPatientId = newPatient.PatientID;
      }

      const currentDoctor = await tx.doctors.findUnique({
        where: { DoctorID: dto.doctorId },
        select: { RoomID: true }
      });

      if (!currentDoctor) throw new Error('Лікаря не знайдено');

      const doctorProc = await tx.doctorProcedures.findFirst({
        where: { DoctorID: dto.doctorId, ProcedureID: dto.procedureId },
        include: { Procedures: true }
      });

      if (!doctorProc) throw new Error('Цей лікар не виконує обрану процедуру');

      const start = new Date(dto.startTime);
      const end = new Date(dto.endTime);

      const startOfDay = new Date(start);
      startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(start);
      endOfDay.setUTCHours(23, 59, 59, 999);

      const todaysBookings = await tx.procedureBookings.findMany({
        where: {
          ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay },
          ProcedureBookingStatuses: { ProcedureBookingStatusName: { not: 'Скасовано' } },
          OR: [
            // Умова 1: Зайнятий лікар або кабінет
            {
              DoctorProcedures: {
                Doctors: {
                  OR: [
                    { DoctorID: dto.doctorId },
                    { RoomID: currentDoctor.RoomID }
                  ]
                }
              }
            },
            // Умова 2: Зайнятий сам пацієнт (додаємо тільки якщо finalPatientId існує)
            ...(finalPatientId ? [{ PatientID: finalPatientId }] : [])
          ]
        },
        include: {
          DoctorProcedures: {
            include: {
              Procedures: true,
              Doctors: true
            }
          }
        }
      });

      for (const booking of todaysBookings) {
        if (!booking.DoctorProcedures || !booking.DoctorProcedures.Procedures) {
          continue;
        }
        const bStart = new Date(booking.ProcedureBookingDateTime);
        const durationRaw = booking.DoctorProcedures.Procedures.ProcedureDuration;
        if (!durationRaw) {
          continue;
        }
        const bDuration = new Date(durationRaw);
        const bEnd = new Date(bStart);
        bEnd.setUTCHours(bStart.getUTCHours() + bDuration.getUTCHours());
        bEnd.setUTCMinutes(bStart.getUTCMinutes() + bDuration.getUTCMinutes());

        if (start < bEnd && end > bStart) {
          if (booking.PatientID === finalPatientId) {
            throw new Error('Цей пацієнт вже записаний на іншу процедуру в цей самий час!');
          } else if (booking.DoctorProcedures.DoctorID === dto.doctorId) {
            throw new Error('Цей час вже зайнятий іншим пацієнтом у цього лікаря!');
          } else {
            const otherDoctorName = booking.DoctorProcedures.Doctors?.DoctorFullName || 'іншим лікарем';
            throw new Error(`Кабінет на цей час вже зайнятий (${otherDoctorName})!`);
          }
        }
      }

      return tx.procedureBookings.create({
        data: {
          PatientID: finalPatientId,
          DoctorProcedureID: doctorProc.DoctorProcedureID,
          ProcedureBookingDateTime: start,
          ProcedureBookingStatusID: 1, // "Заплановано"
        },
      });
    });
  }

  async update(bookingId: number, dto: any) {
    return this.prisma.$transaction(async (tx) => {
      const existingBooking = await tx.procedureBookings.findUnique({
        where: { ProcedureBookingID: bookingId },
        include: { DoctorProcedures: true }
      });

      if (!existingBooking) throw new Error('Запис не знайдено');

      let finalPatientId = dto.patientId;

      if (dto.isNewPatient && dto.patientData) {
        const newPatient = await tx.patients.create({
          data: {
            PatientFullName: `${dto.patientData.lastName} ${dto.patientData.firstName}`,
            PatientPhone: dto.patientData.phone,
            PatientBirthDate: new Date(dto.patientData.birthDate),
          },
        });
        finalPatientId = newPatient.PatientID;
      }

      if (!finalPatientId) {
        finalPatientId = existingBooking.PatientID;
      }

      const currentDoctor = await tx.doctors.findUnique({
        where: { DoctorID: dto.doctorId },
        select: { RoomID: true }
      });

      if (!currentDoctor) throw new Error('Лікаря не знайдено');

      const doctorProc = await tx.doctorProcedures.findFirst({
        where: { DoctorID: dto.doctorId, ProcedureID: dto.procedureId },
        include: { Procedures: true }
      });

      if (!doctorProc) throw new Error('Цей лікар не виконує обрану процедуру');

      const start = new Date(dto.startTime);
      const end = new Date(dto.endTime);

      const startOfDay = new Date(start);
      startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(start);
      endOfDay.setUTCHours(23, 59, 59, 999);

      const todaysBookings = await tx.procedureBookings.findMany({
        where: {
          ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay },
          ProcedureBookingStatuses: { ProcedureBookingStatusName: { not: 'Скасовано' } },
          ProcedureBookingID: { not: bookingId }, // Ігноруємо поточний запис
          OR: [
            {
              DoctorProcedures: {
                Doctors: {
                  OR: [
                    { DoctorID: dto.doctorId },
                    { RoomID: currentDoctor.RoomID }
                  ]
                }
              }
            },
            ...(finalPatientId ? [{ PatientID: finalPatientId }] : [])
          ]
        },
        include: {
          DoctorProcedures: {
            include: {
              Procedures: true,
              Doctors: true
            }
          }
        }
      });

      for (const booking of todaysBookings) {
        if (!booking.DoctorProcedures || !booking.DoctorProcedures.Procedures) continue;
        const bStart = new Date(booking.ProcedureBookingDateTime);
        const durationRaw = booking.DoctorProcedures.Procedures.ProcedureDuration;
        if (!durationRaw) continue;
        const bDuration = new Date(durationRaw);
        const bEnd = new Date(bStart);
        bEnd.setUTCHours(bStart.getUTCHours() + bDuration.getUTCHours());
        bEnd.setUTCMinutes(bStart.getUTCMinutes() + bDuration.getUTCMinutes());

        if (start < bEnd && end > bStart) {
          if (booking.PatientID === finalPatientId) {
            throw new Error('Цей пацієнт вже записаний на іншу процедуру в цей самий час!');
          } else if (booking.DoctorProcedures.DoctorID === dto.doctorId) {
            throw new Error('Цей час вже зайнятий іншим пацієнтом у цього лікаря!');
          } else {
            const otherDoctorName = booking.DoctorProcedures.Doctors?.DoctorFullName || 'іншим лікарем';
            throw new Error(`Кабінет на цей час вже зайнятий (${otherDoctorName})!`);
          }
        }
      }

      return tx.procedureBookings.update({
        where: { ProcedureBookingID: bookingId },
        data: {
          PatientID: finalPatientId,
          DoctorProcedureID: doctorProc.DoctorProcedureID,
          ProcedureBookingDateTime: start,
        },
      });
    });
  }

  async start(bookingId: number) {
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.procedureBookings.findUnique({
        where: { ProcedureBookingID: bookingId },
        include: {
          DoctorProcedures: { include: { Doctors: true } },
          Patients: true
        }
      });

      if (!booking) throw new Error('Запис не знайдено');
      if (!booking.DoctorProcedures) throw new Error('Процедуру не знайдено');
      if (!booking.DoctorProcedures.DoctorID) throw new Error('Лікаря не призначено');
      if (!booking.Patients) throw new Error('Пацієнта не знайдено');
      if (!booking.Patients.PatientFullName) throw new Error('Ім\'я пацієнта не вказано');

      const activeBooking = await tx.procedureBookings.findFirst({
        where: {
          DoctorProcedures: { DoctorID: booking.DoctorProcedures.DoctorID },
          ProcedureBookingStatusID: 5 // Статус "Виконується"
        }
      });

      if (activeBooking) {
        throw new Error('Цей лікар вже має активний прийом! Завершіть його перед початком нового.');
      }

      const now = new Date();
      const localNow = new Date(now.getTime() - (now.getTimezoneOffset() * 60000));

      const appointment = await tx.appointments.create({
        data: {
          AppointmentStartDateTime: localNow,
        }
      });

      await tx.procedureBookings.update({
        where: { ProcedureBookingID: bookingId },
        data: {
          ProcedureBookingStatusID: 5 // Виконується
        }
      });

      await tx.bookingsOfAppointments.upsert({
        where: { ProcedureBookingsID: bookingId },
        create: {
          ProcedureBookingsID: bookingId,
          AppointmentID: appointment.AppointmentID
        },
        update: {
          AppointmentID: appointment.AppointmentID
        }
      });

      this.gateway.broadcastScheduleUpdate();
      this.gateway.notifyAppointmentStarted({
        appointmentId: appointment.AppointmentID,
        doctorId: booking.DoctorProcedures.DoctorID,
        patientName: booking.Patients.PatientFullName
      });

      return appointment;
    });
  }

  async cancel(bookingId: number) {
    const updatedBooking = await this.prisma.procedureBookings.update({
      where: { ProcedureBookingID: bookingId },
      data: { ProcedureBookingStatusID: 3 } // Скасовано
    });

    this.gateway.broadcastScheduleUpdate();

    return updatedBooking;
  }

  async getDoctorSchedule(doctorId: number, date: string) {
    const startOfDay = new Date(date);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const ukrainianDays = ['Неділя', 'Понеділок', 'Вівторок', 'Середа', 'Четвер', 'П\'ятниця', 'Субота'];
    const weekDayName = ukrainianDays[startOfDay.getUTCDay()];

    const doctor = await this.prisma.doctors.findUnique({
      where: { DoctorID: doctorId },
      include: {
        DoctorSpecializations: true,
        DoctorSchedules: {
          where: { WorkDays: { WeekDay: weekDayName } },
          include: { WorkHours: true }
        }
      }
    });

    if (!doctor) throw new Error('Лікаря не знайдено');

    const bookingsRaw = await this.prisma.procedureBookings.findMany({
      where: {
        ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay },
        DoctorProcedures: { DoctorID: doctorId },
        OR: [
          { ProcedureBookingStatuses: { ProcedureBookingStatusName: { not: 'Скасовано' } } },
          { BookingsOfAppointments: { isNot: null } }
        ]
      },
      include: {
        Patients: { select: { PatientFullName: true, PatientPhone: true } },
        ProcedureBookingStatuses: { select: { ProcedureBookingStatusName: true } },
        DoctorProcedures: {
          include: {
            Procedures: { select: { ProcedureID: true, ProcedureName: true, ProcedureDuration: true, ProcedureCategoryID: true } }
          }
        }
      },
      orderBy: { ProcedureBookingDateTime: 'asc' }
    });

    const formattedAppointments = bookingsRaw.map(booking => {
      const startTime = new Date(booking.ProcedureBookingDateTime);
      let endTime = new Date(startTime);
      const procedureDuration = booking.DoctorProcedures?.Procedures?.ProcedureDuration;

      if (procedureDuration) {
        const durationDate = new Date(procedureDuration);
        endTime.setUTCHours(startTime.getUTCHours() + durationDate.getUTCHours());
        endTime.setUTCMinutes(startTime.getUTCMinutes() + durationDate.getUTCMinutes());
      } else {
        endTime.setUTCMinutes(startTime.getUTCMinutes() + 30);
      }

      const formatLocal = (d: Date) => {
        const pad = (n: number) => (n < 10 ? '0' + n : n);
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
      };


      return {
        id: booking.ProcedureBookingID,
        startTime: formatLocal(startTime),
        endTime: formatLocal(endTime),
        doctorId: booking.DoctorProcedures?.DoctorID,
        patientId: booking.PatientID,
        patientName: booking.Patients?.PatientFullName,
        procedureId: booking.DoctorProcedures?.Procedures?.ProcedureID,
        procedureName: booking.DoctorProcedures?.Procedures?.ProcedureName,
        status: booking.ProcedureBookingStatuses?.ProcedureBookingStatusName,
        statusId: booking.ProcedureBookingStatusID,
        patientPhone: booking.Patients?.PatientPhone,
      };
    });

    const activeSession = await this.prisma.procedureBookings.findFirst({
      where: {
        DoctorProcedures: { DoctorID: doctorId },
        ProcedureBookingStatusID: 5 // "Виконується"
      }
    });

    return {
      doctor: {
        id: doctor.DoctorID,
        name: doctor.DoctorFullName,
        specialization: doctor.DoctorSpecializations?.DoctorSpecializationName || 'Лікар',
      },
      shift: doctor.DoctorSchedules && doctor.DoctorSchedules.length > 0 ? {
        start: doctor.DoctorSchedules[0].WorkHours?.WorkHourStartTime,
        end: doctor.DoctorSchedules[0].WorkHours?.WorkHourEndTime,
      } : null,
      appointments: formattedAppointments,
      activeBookingId: activeSession ? activeSession.ProcedureBookingID : null
    };
  }

  async getCategories() {
    return this.prisma.procedureCategories.findMany({
      select: {
        ProcedureCategoryID: true,
        ProcedureCategoryName: true
      }
    });
  }

  async getRooms(clinicId?: number) {
    const whereClause = clinicId ? { ClinicID: clinicId } : {};

    const rooms = await this.prisma.rooms.findMany({
      where: whereClause,
      select: { RoomID: true, RoomNumber: true, ClinicID: true }
    });

    return rooms;
  }

  async getDoctorWeeklySchedule(doctorId: number) {
    const doctor = await this.prisma.doctors.findUnique({
      where: { DoctorID: doctorId },
      include: {
        Rooms: { include: { Clinics: true } },
        DoctorSchedules: { include: { WorkDays: true, WorkHours: true } }
      }
    });

    if (!doctor) throw new Error('Лікаря не знайдено');

    // Функція безпечного конвертування часу з БД у рядок "HH:mm"
    const formatDBTime = (date: any) => {
      if (!date) return '';
      const d = new Date(date);
      return `${d.getUTCHours().toString().padStart(2, '0')}:${d.getUTCMinutes().toString().padStart(2, '0')}`;
    };

    const scheduleMap = new Map();
    doctor.DoctorSchedules.forEach(ds => {
      if (!ds.WorkDays) return;
      const day = ds.WorkDays.WeekDay;
      if (!scheduleMap.has(day)) scheduleMap.set(day, []);
      scheduleMap.get(day).push({
        startTime: formatDBTime(ds.WorkHours?.WorkHourStartTime),
        endTime: formatDBTime(ds.WorkHours?.WorkHourEndTime),
      });
    });

    const schedule = Array.from(scheduleMap.entries()).map(([day, shifts]) => ({ day, shifts }));

    return {
      doctorName: doctor.DoctorFullName,
      roomId: doctor.RoomID,
      roomNumber: doctor.Rooms?.RoomNumber || 'Не призначено',
      location: doctor.Rooms?.Clinics?.ClinicName || 'Центральна філія',
      schedule: schedule
    };
  }

  async updateDoctorSchedule(doctorId: number, dto: { roomId: number, schedule: { day: string, shifts: { start: string, end: string }[] }[] }) {
    return this.prisma.$transaction(async (tx) => {
      const dbDays = await tx.workDays.findMany();
      const dayMap = new Map(dbDays.map(d => [d.WeekDay, d.WorkDayID]));

      for (const day of dto.schedule) {
        const workDayId = dayMap.get(day.day);
        if (!workDayId) continue;

        for (const shift of day.shifts) {
          // Загортаємо в new Date(), щоб Prisma передала в SQL Server правильний тип @db.Time
          const startObj = new Date(`1970-01-01T${shift.start}:00.000Z`);
          const endObj = new Date(`1970-01-01T${shift.end}:00.000Z`);

          const schedulesForRoomAndDay = await tx.doctorSchedules.findMany({
            where: {
              WorkDayID: workDayId,
              DoctorID: { not: doctorId },
              Doctors: { RoomID: dto.roomId }
            },
            include: { Doctors: true, WorkHours: true }
          });

          // Фільтруємо в пам'яті (щоб уникнути помилки Prisma "time and datetimeoffset are incompatible")
          const conflict = schedulesForRoomAndDay.find(s => {
            if (!s.WorkHours?.WorkHourStartTime || !s.WorkHours?.WorkHourEndTime) return false;
            const sStart = new Date(s.WorkHours.WorkHourStartTime);
            const sEnd = new Date(s.WorkHours.WorkHourEndTime);
            return sStart < endObj && sEnd > startObj;
          });

          if (conflict) {
            const cStart = new Date(conflict.WorkHours?.WorkHourStartTime || '').getUTCHours() + ':' + new Date(conflict.WorkHours?.WorkHourStartTime || '').getUTCMinutes().toString().padStart(2, '0');
            const cEnd = new Date(conflict.WorkHours?.WorkHourEndTime || '').getUTCHours() + ':' + new Date(conflict.WorkHours?.WorkHourEndTime || '').getUTCMinutes().toString().padStart(2, '0');
            const docName = conflict.Doctors?.DoctorFullName || 'Інший лікар';
            throw new Error(`Конфлікт: Кабінет №${dto.roomId} зайнятий. ${docName} приймає тут у ${day.day} з ${cStart} до ${cEnd}.`);
          }
        }
      }

      if (dto.roomId) {
        await tx.doctors.update({
          where: { DoctorID: doctorId },
          data: { RoomID: Number(dto.roomId) }
        });
      }

      // Clear existing schedule entries and work hours before writing the new ones.
      const oldSchedules = await tx.doctorSchedules.findMany({ where: { DoctorID: doctorId } });
      const oldWorkHourIds = oldSchedules.map(s => s.WorkHourID).filter(id => id !== null);

      await tx.doctorSchedules.deleteMany({ where: { DoctorID: doctorId } });

      if (oldWorkHourIds.length > 0) {
        await tx.workHours.deleteMany({
          where: { WorkHourID: { in: oldWorkHourIds as number[] } }
        });
      }

      for (const day of dto.schedule) {
        const workDayId = dayMap.get(day.day);
        if (!workDayId) continue;

        for (const shift of day.shifts) {
          const startObj = new Date(`1970-01-01T${shift.start}:00.000Z`);
          const endObj = new Date(`1970-01-01T${shift.end}:00.000Z`);

          const workHour = await tx.workHours.create({
            data: { WorkHourStartTime: startObj, WorkHourEndTime: endObj }
          });

          await tx.doctorSchedules.create({
            data: { DoctorID: doctorId, WorkDayID: workDayId, WorkHourID: workHour.WorkHourID }
          });
        }
      }

      return { success: true };
    });
  }

  async getSessionData(bookingId: number) {
    const activeBooking = await this.prisma.procedureBookings.findUnique({
      where: { ProcedureBookingID: bookingId },
      include: {
        Patients: true,
        BookingsOfAppointments: { include: { Appointments: true } },
        DoctorProcedures: {
          include: { Doctors: { include: { Rooms: true } } }
        }
      }
    });

    if (!activeBooking) throw new Error("Запис не знайдено");

    const patient = activeBooking.Patients;
    const doctorId = activeBooking.DoctorProcedures?.DoctorID;
    const clinicId = activeBooking.DoctorProcedures?.Doctors?.Rooms?.ClinicID;
    const appointment = activeBooking.BookingsOfAppointments?.Appointments;

    if (!patient || !doctorId || !clinicId || !appointment) {
      throw new Error("Не вдалося завантажити повні дані прийому");
    }

    // Розрахунок віку пацієнта
    let age: number | null = null;
    if (patient.PatientBirthDate) {
      const ageDifMs = Date.now() - new Date(patient.PatientBirthDate).getTime();
      age = Math.abs(new Date(ageDifMs).getUTCFullYear() - 1970);
    }

    const startOfDay = new Date(activeBooking.ProcedureBookingDateTime);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(startOfDay);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const todaysProceduresRaw = await this.prisma.procedureBookings.findMany({
      where: {
        PatientID: patient.PatientID,
        DoctorProcedures: { DoctorID: doctorId },
        ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay }
      },
      include: {
        DoctorProcedures: {
          include: { Procedures: true, Doctors: true }
        },
        ProcedureBookingStatuses: true
      },
      orderBy: { ProcedureBookingDateTime: 'asc' }
    });

    const timeline = todaysProceduresRaw.map(p => {
      const startTime = new Date(p.ProcedureBookingDateTime);
      let endTime = new Date(startTime);
      const duration = p.DoctorProcedures?.Procedures?.ProcedureDuration;

      if (duration) {
        const d = new Date(duration);
        endTime.setUTCHours(startTime.getUTCHours() + d.getUTCHours());
        endTime.setUTCMinutes(startTime.getUTCMinutes() + d.getUTCMinutes());
      } else {
        endTime.setUTCMinutes(startTime.getUTCMinutes() + 30);
      }

      const formatTime = (d: Date) => `${d.getUTCHours().toString().padStart(2, '0')}:${d.getUTCMinutes().toString().padStart(2, '0')}`;

      return {
        id: p.ProcedureBookingID,
        name: p.DoctorProcedures?.Procedures?.ProcedureName,
        timeRange: `${formatTime(startTime)} - ${formatTime(endTime)}`,
        doctorName: p.DoctorProcedures?.Doctors?.DoctorFullName,
        status: p.ProcedureBookingStatuses?.ProcedureBookingStatusName,
        statusId: p.ProcedureBookingStatusID,
        isActive: p.ProcedureBookingID === bookingId
      };
    });

    const stock = await this.prisma.clinicMaterialStock.findMany({
      where: {
        ClinicID: clinicId,
        ClinicMaterialQuantityOnHand: { gt: 0 }
      },
      include: {
        Materials: { include: { MaterialCategories: true } }
      }
    });

    const materials = stock.map(s => ({
      stockId: s.ClinicMaterialStockID,
      name: s.Materials?.MaterialName,
      category: s.Materials?.MaterialCategories?.MaterialCategoryName || 'Без категорії',
      available: s.ClinicMaterialQuantityOnHand
    }));

    return {
      appointmentId: appointment.AppointmentID,
      patient: {
        id: patient.PatientID,
        name: patient.PatientFullName,
        age: age
      },
      startTime: appointment.AppointmentStartDateTime,
      timeline,
      materials
    };
  }

  async getAppointmentDetails(bookingId: number) {
    const activeBooking = await this.prisma.procedureBookings.findUnique({
      where: { ProcedureBookingID: bookingId },
      include: {
        Patients: true,
        ProcedureBookingStatuses: true,
        BookingsOfAppointments: { include: { Appointments: true } },
        DoctorProcedures: {
          include: { Doctors: { include: { Rooms: true } } }
        }
      }
    });

    if (!activeBooking) throw new Error("Запис не знайдено");

    const patient = activeBooking.Patients;
    const doctorId = activeBooking.DoctorProcedures?.DoctorID;
    const appointment = activeBooking.BookingsOfAppointments?.Appointments;

    if (!patient || !doctorId || !appointment) {
      throw new Error("Не вдалося завантажити повні дані прийому");
    }

    // Розрахунок віку пацієнта
    let age: number | null = null;
    if (patient.PatientBirthDate) {
      const ageDifMs = Date.now() - new Date(patient.PatientBirthDate).getTime();
      age = Math.abs(new Date(ageDifMs).getUTCFullYear() - 1970);
    }

    const startOfDay = new Date(activeBooking.ProcedureBookingDateTime);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(startOfDay);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const todaysProceduresRaw = await this.prisma.procedureBookings.findMany({
      where: {
        PatientID: patient.PatientID,
        DoctorProcedures: { DoctorID: doctorId },
        ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay }
      },
      include: {
        DoctorProcedures: {
          include: { Procedures: true, Doctors: true }
        },
        ProcedureBookingStatuses: true
      },
      orderBy: { ProcedureBookingDateTime: 'asc' }
    });

    const timeline = todaysProceduresRaw.map(p => {
      const startTime = new Date(p.ProcedureBookingDateTime);
      let endTime = new Date(startTime);
      const duration = p.DoctorProcedures?.Procedures?.ProcedureDuration;

      if (duration) {
        const d = new Date(duration);
        endTime.setUTCHours(startTime.getUTCHours() + d.getUTCHours());
        endTime.setUTCMinutes(startTime.getUTCMinutes() + d.getUTCMinutes());
      } else {
        endTime.setUTCMinutes(startTime.getUTCMinutes() + 30);
      }

      const formatTime = (d: Date) => `${d.getUTCHours().toString().padStart(2, '0')}:${d.getUTCMinutes().toString().padStart(2, '0')}`;

      return {
        id: p.ProcedureBookingID,
        name: p.DoctorProcedures?.Procedures?.ProcedureName,
        price: Number(p.DoctorProcedures?.Procedures?.ProcedurePrice || 0),
        time: p.ProcedureBookingDateTime?.toISOString() ?? null,
        timeRange: `${formatTime(startTime)} - ${formatTime(endTime)}`,
        doctorName: p.DoctorProcedures?.Doctors?.DoctorFullName,
        status: p.ProcedureBookingStatuses?.ProcedureBookingStatusName,
        statusId: p.ProcedureBookingStatusID,
        isActive: p.ProcedureBookingID === bookingId
      };
    });

    const materialUsage = await this.prisma.materialUsage.findMany({
      where: { AppointmentID: appointment.AppointmentID },
      include: {
        ClinicMaterialStock: {
          include: {
            Materials: { include: { MaterialCategories: true } }
          }
        }
      }
    });

    const usedMaterials = materialUsage.map(m => ({
      id: m.MaterialUsageID,
      name: m.ClinicMaterialStock?.Materials?.MaterialName,
      category: m.ClinicMaterialStock?.Materials?.MaterialCategories?.MaterialCategoryName || 'Без категорії',
      quantity: m.MaterialQuantityUsed
    }));

    return {
      appointmentId: appointment.AppointmentID,
      mainStatus: activeBooking.ProcedureBookingStatuses?.ProcedureBookingStatusName,
      patient: {
        id: patient.PatientID,
        name: patient.PatientFullName,
        age: age
      },
      startTime: appointment.AppointmentStartDateTime,
      endTime: appointment.AppointmentEndDateTime,
      description: appointment.AppointmentDescription,
      recommendations: appointment.AppointmentRecommendations,
      timeline,
      usedMaterials
    };
  }

  async completeSession(appointmentId: number, dto: {
    description: string;
    recommendations: string;
    completedBookingIds: number[];
    cancelledBookingIds: number[];
    materials: { stockId: number; quantity: number }[];
  }) {
    return this.prisma.$transaction(async (tx) => {

      const now = new Date();
      const localNow = new Date(now.getTime() - (now.getTimezoneOffset() * 60000));

      await tx.appointments.update({
        where: { AppointmentID: appointmentId },
        data: {
          AppointmentDescription: dto.description,
          AppointmentRecommendations: dto.recommendations,
          AppointmentEndDateTime: localNow
        }
      });

      // Use a loop instead of createMany to ensure the per-row material SQL trigger fires for each entry.
      if (dto.materials && dto.materials.length > 0) {
        for (const m of dto.materials) {
          await tx.materialUsage.create({
            data: {
              AppointmentID: appointmentId,
              ClinicMaterialStockID: m.stockId,
              MaterialQuantityUsed: m.quantity,
              MaterialUsageDateTime: localNow
            }
          });
        }
      }

      for (const bookingId of dto.completedBookingIds) {
        await tx.bookingsOfAppointments.upsert({
          where: { ProcedureBookingsID: bookingId },
          create: { ProcedureBookingsID: bookingId, AppointmentID: appointmentId },
          update: { AppointmentID: appointmentId }
        });
        await tx.procedureBookings.update({
          where: { ProcedureBookingID: bookingId },
          data: { ProcedureBookingStatusID: 4 } // Очікує оплати
        });
      }

      for (const bookingId of dto.cancelledBookingIds) {
        await tx.bookingsOfAppointments.upsert({
          where: { ProcedureBookingsID: bookingId },
          create: { ProcedureBookingsID: bookingId, AppointmentID: appointmentId },
          update: { AppointmentID: appointmentId }
        });
        await tx.procedureBookings.update({
          where: { ProcedureBookingID: bookingId },
          data: { ProcedureBookingStatusID: 3 } // Скасовано
        });
      }

      this.gateway.broadcastScheduleUpdate();

      return { success: true, message: 'Прийом успішно завершено' };
    });
  }

}