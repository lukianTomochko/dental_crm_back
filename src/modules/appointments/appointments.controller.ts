import { Controller, Get, Query, BadRequestException, Param, Post, Body, HttpException, HttpStatus, Patch, Delete } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';
import { CreateAppointmentDto } from './dto/create-appointment.dto';

@Controller('appointments')
export class AppointmentsController {
  constructor(private readonly appointmentsService: AppointmentsService) {}

  @Get('daily')
  async getDailySchedule(
    @Query('date') date: string,
    @Query('clinicId') clinicId: string 
  ) {
    if (!date) {
      throw new BadRequestException('Параметр date є обов\'язковим (формат YYYY-MM-DD)');
    }
    // Defence-in-depth: never silently fall back to clinic 1. The
    // frontend pulls `clinicId` from the auth state and is responsible
    // for sending it; rejecting the request is far safer than serving
    // another clinic's schedule.
    const targetClinicId = clinicId ? parseInt(clinicId, 10) : NaN;
    if (!Number.isFinite(targetClinicId) || targetClinicId <= 0) {
      throw new BadRequestException('Параметр clinicId є обов\'язковим');
    }
    return this.appointmentsService.getDailySchedule(date, targetClinicId);
  }

  @Get('doctors/:id/procedures')
  async getProcedures(@Param('id') id: string) {
    return this.appointmentsService.getDoctorProcedures(Number(id));
  }

  // НОВИЙ МЕТОД ДЛЯ ВИДАЛЕННЯ
  @Delete('doctors/:doctorId/procedures/:procedureId')
  async removeProcedure(
    @Param('doctorId') doctorId: string,
    @Param('procedureId') procedureId: string
  ) {
    try {
      return await this.appointmentsService.removeDoctorProcedure(Number(doctorId), Number(procedureId));
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  @Post()
  async create(@Body() createAppointmentDto: CreateAppointmentDto) {
    try {
      return await this.appointmentsService.create(createAppointmentDto);
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }
  
  @Patch(':id')
  async update(@Param('id') id: string, @Body() updateAppointmentDto: CreateAppointmentDto) {
    try {
      return await this.appointmentsService.update(Number(id), updateAppointmentDto);
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }
  
  // === НОВІ МАРШРУТИ ДЛЯ СТАТУСІВ ===
  
  @Patch(':id/start')
  async start(@Param('id') id: string) {
    try {
      return await this.appointmentsService.start(Number(id));
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  @Patch(':id/cancel')
  async cancel(@Param('id') id: string) {
    try {
      return await this.appointmentsService.cancel(Number(id));
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  @Get('doctor/:doctorId/weekly')
  async getDoctorWeeklySchedule(@Param('doctorId') doctorId: string) {
    return this.appointmentsService.getDoctorWeeklySchedule(Number(doctorId));
  }

  @Get('doctor/:doctorId')
  async getDoctorSchedule(
    @Param('doctorId') doctorId: string,
    @Query('date') date: string,
  ) {
    if (!date) {
      throw new BadRequestException('Параметр date є обов\'язковим (формат YYYY-MM-DD)');
    }
    return this.appointmentsService.getDoctorSchedule(Number(doctorId), date);
  }


  @Get('categories/all')
  async getCategories() {
    return this.appointmentsService.getCategories();
  }

  // Маршрут для отримання списку доступних процедур (які можна додати)
  @Get('doctors/:id/procedures/available')
  async getAvailableProcedures(@Param('id') id: string) {
    return this.appointmentsService.getAvailableProceduresForDoctor(Number(id));
  }

  // Маршрут для збереження масиву нових процедур
  @Post('doctors/:id/procedures')
  async addProceduresToDoctor(
    @Param('id') id: string,
    @Body() body: { procedureIds: number[] }
  ) {
    try {
      return await this.appointmentsService.addProceduresToDoctor(Number(id), body.procedureIds);
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  // Отримання списку кабінетів
  @Get('rooms/all')
  async getRooms(@Query('clinicId') clinicId: string) {
    const targetClinicId = clinicId ? parseInt(clinicId, 10) : undefined;
    return this.appointmentsService.getRooms(targetClinicId);
  }
  @Patch('doctor/:doctorId/schedule')
  async updateDoctorSchedule(@Param('doctorId') doctorId: string, @Body() body: any) {
    try {
      return await this.appointmentsService.updateDoctorSchedule(Number(doctorId), body);
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  // Отримання даних для сторінки "Активний прийом"
  @Get('session/:bookingId')
  async getSessionData(@Param('bookingId') bookingId: string) {
    try {
      return await this.appointmentsService.getSessionData(Number(bookingId));
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  // Отримання даних для сторінки "Деталі прийому"
  @Get('session/:bookingId/details')
  async getAppointmentDetails(@Param('bookingId') bookingId: string) {
    try {
      return await this.appointmentsService.getAppointmentDetails(Number(bookingId));
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  // Завершення прийому та збереження протоколу
  @Post('session/:appointmentId/complete')
  async completeSession(
    @Param('appointmentId') appointmentId: string,
    @Body() body: any
  ) {
    try {
      return await this.appointmentsService.completeSession(Number(appointmentId), body);
    } catch (error: any) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }


}