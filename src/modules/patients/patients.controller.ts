import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { PatientsService } from './patients.service';
import type { CreatePatientDto } from './patients.service';

@Controller('patients')
export class PatientsController {
  constructor(private readonly patientsService: PatientsService) {}

  @Delete(':id')
  async delete(@Param('id', ParseIntPipe) id: number) {
    return this.patientsService.deletePatient(id);
  }

  @Get('search')
  async search(@Query('q') query: string) {
    return this.patientsService.searchPatients(query);
  }

  @Post()
  async create(@Body() dto: CreatePatientDto) {
    return this.patientsService.createPatient(dto);
  }

  @Put(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: Partial<CreatePatientDto>,
  ) {
    return this.patientsService.updatePatient(id, dto);
  }

  @Get('registry')
  async registry(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('sort') sort?: string,
    @Query('filter') filter?: string,
    @Query('clinicId') clinicId?: string,
    @Query('role') role?: string,
    @Query('doctorId') doctorId?: string,
  ) {
    return this.patientsService.getRegistry({
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      search,
      sort,
      filter,
      clinicId: clinicId ? Number(clinicId) : undefined,
      role,
      doctorId: doctorId ? Number(doctorId) : undefined,
    });
  }

  @Get(':id/summary')
  async summary(
    @Param('id', ParseIntPipe) id: number,
    @Query('clinicId') clinicId?: string,
    @Query('role') role?: string,
    @Query('callerDoctorId') callerDoctorId?: string,
  ) {
    return this.patientsService.getPatientSummary(id, {
      clinicId: clinicId ? Number(clinicId) : undefined,
      role,
      callerDoctorId: callerDoctorId ? Number(callerDoctorId) : undefined,
    });
  }

  @Get(':id/visits')
  async visits(
    @Param('id', ParseIntPipe) id: number,
    @Query('clinicId') clinicId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('statusId') statusId?: string,
    @Query('doctorId') doctorId?: string,
    @Query('minAmount') minAmount?: string,
    @Query('maxAmount') maxAmount?: string,
    @Query('role') role?: string,
    @Query('callerDoctorId') callerDoctorId?: string,
  ) {
    return this.patientsService.getPatientVisits(id, {
      clinicId: clinicId ? Number(clinicId) : undefined,
      startDate,
      endDate,
      statusId: statusId ? Number(statusId) : undefined,
      doctorId: doctorId ? Number(doctorId) : undefined,
      minAmount: minAmount ? Number(minAmount) : undefined,
      maxAmount: maxAmount ? Number(maxAmount) : undefined,
      role,
      callerDoctorId: callerDoctorId ? Number(callerDoctorId) : undefined,
    });
  }
}