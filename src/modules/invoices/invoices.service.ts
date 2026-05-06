import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';

@Injectable()
export class InvoicesService {
  constructor(private prisma: PrismaService) { }

  async getPaymentMethods() {
    const methods = await this.prisma.paymentMethods.findMany({
      orderBy: { PaymentMethodID: 'asc' },
    });
    return methods.map(m => ({
      id: m.PaymentMethodID,
      name: m.PaymentMethodName,
    }));
  }

  // INSERT only. trg_CalculateInvoiceAmount and trg_Invoices_SyncProcedureStatus run
  // automatically and handle amount + procedure status updates (status 4 → Completed).
  // Do NOT issue any manual ProcedureBookings UPDATEs around this call;
  // doing so causes a lock conflict with the trigger and results in a deadlock.
  async payInvoice(appointmentId: number, paymentMethodId: number) {
    if (!appointmentId || !paymentMethodId) {
      throw new BadRequestException('appointmentId та paymentMethodId є обовʼязковими');
    }

    // Local wall-clock time stored in UTC fields — same convention as appointments.service.ts.
    const now = new Date();
    const localNow = new Date(now.getTime() - now.getTimezoneOffset() * 60000);

    const created = await this.prisma.invoices.create({
      data: {
        AppointmentID: appointmentId,
        PaymentMethodID: paymentMethodId,
        PaymentDateTime: localNow,
        CreateDatetime: localNow,
      },
    });

    // INV-<ID> format mirrors what the frontend displays.
    const invoiceNumber = `INV-${created.InvoiceID}`;
    const updated = await this.prisma.invoices.update({
      where: { InvoiceID: created.InvoiceID },
      data: { InvoiceNumber: invoiceNumber },
    });

    return {
      id: invoiceNumber,
      invoiceId: updated.InvoiceID,
      invoiceNumber,
      appointmentId: updated.AppointmentID,
      paymentDateTime: updated.PaymentDateTime,
    };
  }

  async getAllInvoices(clinicId?: number, startDateStr?: string, endDateStr?: string) {
    let startOfDay: Date | undefined;
    let endOfDay: Date | undefined;

    const formatLocal = (d: Date | null | undefined) => {
      if (!d) return null;
      const pad = (n: number) => (n < 10 ? '0' + n : '' + n);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    if (startDateStr && startDateStr !== 'all' && startDateStr !== 'undefined' && startDateStr !== 'null') {
      const s = new Date(startDateStr);
      if (!isNaN(s.getTime())) {
        startOfDay = s;
        startOfDay.setUTCHours(0, 0, 0, 0);
      }

      if (endDateStr && endDateStr !== 'undefined' && endDateStr !== 'null') {
        const e = new Date(endDateStr);
        if (!isNaN(e.getTime())) endOfDay = e;
      }
      if (!endOfDay && startOfDay) endOfDay = new Date(startOfDay);
      if (endOfDay) endOfDay.setUTCHours(23, 59, 59, 999);
    }

    // Filter pending invoices by ProcedureBookingDateTime (the booked time),
    // not AppointmentEndDateTime (the session-complete timestamp).
    const pbDateFilter = (startOfDay && endOfDay && !isNaN(startOfDay.getTime()) && !isNaN(endOfDay.getTime()))
      ? { ProcedureBookingDateTime: { gte: startOfDay, lte: endOfDay } }
      : {};

    const pendingWhereClause: any = {
      Invoices: null, // Ще немає згенерованого рахунку
      BookingsOfAppointments: {
        some: {
          ProcedureBookings: {
            ProcedureBookingStatusID: 4, // 4 = Очікує оплати
            ...pbDateFilter,
            ...((clinicId && !isNaN(clinicId)) ? {
              DoctorProcedures: {
                Doctors: { Rooms: { ClinicID: clinicId } }
              }
            } : {})
          }
        }
      }
    };

    const pendingAppointmentsRaw = await this.prisma.appointments.findMany({
      where: pendingWhereClause,
      include: {
        BookingsOfAppointments: {
          include: {
            ProcedureBookings: {
              include: {
                Patients: true,
                DoctorProcedures: {
                  include: {
                    Procedures: true,
                    Doctors: true
                  }
                }
              }
            }
          }
        }
      },
      orderBy: { AppointmentID: 'desc' }
    });

    const pendingInvoices = pendingAppointmentsRaw.map(app => {
      const firstBooking = app.BookingsOfAppointments[0]?.ProcedureBookings;
      const patientName = firstBooking?.Patients?.PatientFullName || 'Невідомий';
      const doctorName = firstBooking?.DoctorProcedures?.Doctors?.DoctorFullName || 'Невідомий';

      let totalAmount = 0;
      const proceduresList: { name: string; price: number; time: string | null; doctorName: string }[] = [];

      app.BookingsOfAppointments.forEach(ba => {
        const pb = ba.ProcedureBookings;
        if (pb && pb.ProcedureBookingStatusID === 4) {
          const proc = pb.DoctorProcedures?.Procedures;
          const price = proc?.ProcedurePrice || 0;
          totalAmount += Number(price);

          proceduresList.push({
            name: proc?.ProcedureName || 'Процедура',
            price: Number(price),
            time: formatLocal(pb.ProcedureBookingDateTime),
            doctorName: pb.DoctorProcedures?.Doctors?.DoctorFullName || ''
          });
        }
      });

      return {
        id: `APP-${app.AppointmentID}`,
        appointmentId: app.AppointmentID,
        date: formatLocal(firstBooking?.ProcedureBookingDateTime),
        patientName,
        doctorName,
        amount: totalAmount,
        status: 'pending',
        procedures: proceduresList
      };
    });

    const paidWhereClause: any = {};

    if (startOfDay && endOfDay && !isNaN(startOfDay.getTime()) && !isNaN(endOfDay.getTime())) {
      paidWhereClause.PaymentDateTime = {
        gte: startOfDay,
        lte: endOfDay
      };
    }

    if (clinicId && !isNaN(clinicId)) {
      paidWhereClause.Appointments = {
        BookingsOfAppointments: {
          some: {
            ProcedureBookings: {
              DoctorProcedures: {
                Doctors: { Rooms: { ClinicID: clinicId } }
              }
            }
          }
        }
      };
    }

    const paidInvoicesRaw = await this.prisma.invoices.findMany({
      where: paidWhereClause,
      include: {
        Appointments: {
          include: {
            BookingsOfAppointments: {
              include: {
                ProcedureBookings: {
                  include: {
                    Patients: true,
                    DoctorProcedures: {
                      include: {
                        Procedures: true,
                        Doctors: true
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      orderBy: { PaymentDateTime: 'desc' }
    });

    const paidInvoices = paidInvoicesRaw.map(inv => {
      const app = inv.Appointments;
      const firstBooking = app?.BookingsOfAppointments[0]?.ProcedureBookings;
      const patientName = firstBooking?.Patients?.PatientFullName || 'Невідомий';
      const doctorName = firstBooking?.DoctorProcedures?.Doctors?.DoctorFullName || 'Невідомий';

      const proceduresList = app?.BookingsOfAppointments.map(ba => {
        const proc = ba.ProcedureBookings?.DoctorProcedures?.Procedures;
        return {
          name: proc?.ProcedureName || 'Процедура',
          price: Number(proc?.ProcedurePrice || 0)
        };
      }) || [];

      return {
        id: inv.InvoiceNumber || `INV-${inv.InvoiceID}`,
        invoiceId: inv.InvoiceID,
        invoiceNumber: inv.InvoiceNumber,
        appointmentId: inv.AppointmentID,
        date: formatLocal(inv.CreateDatetime),
        paymentDateTime: formatLocal(inv.PaymentDateTime),
        patientName,
        doctorName,
        amount: Number(inv.InvoiceAmount),
        status: 'paid',
        procedures: proceduresList
      };
    });

    const totalPendingAmount = pendingInvoices.reduce((sum, item) => sum + item.amount, 0);
    const totalPaidAmount = paidInvoices.reduce((sum, item) => sum + item.amount, 0);

    // Clinic info for invoice header / PDF generation.
    let clinic: { id: number; name: string | null; address: string | null; phone: string | null } | null = null;
    if (clinicId && !isNaN(clinicId)) {
      const c = await this.prisma.clinics.findUnique({
        where: { ClinicID: clinicId },
        select: {
          ClinicID: true,
          ClinicName: true,
          ClinicAddress: true,
          ClinicPhone: true,
        },
      });
      if (c) {
        clinic = {
          id: c.ClinicID,
          name: c.ClinicName,
          address: c.ClinicAddress,
          phone: c.ClinicPhone,
        };
      }
    }

    return {
      stats: {
        totalPaidAmount,
        totalPendingAmount,
        growthPercentage: 12.5
      },
      clinic,
      invoices: [...pendingInvoices, ...paidInvoices].sort((a, b) => {
        const dateA = new Date(a.date || 0).getTime();
        const dateB = new Date(b.date || 0).getTime();
        return dateB - dateA;
      })
    };
  }
}