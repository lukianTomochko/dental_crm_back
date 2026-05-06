import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ClinicsService } from './clinics.service';

interface ClinicWriteDto {
  name?: string;
  address?: string;
  phone?: string;
  cityId?: number | null;
}

interface RoomWriteDto {
  number?: string;
  floor?: number | null;
}

interface ScheduleDayDto {
  day: string;
  isActive: boolean;
  start?: string | null;
  end?: string | null;
}

@Controller('clinics')
export class ClinicsController {
  constructor(private readonly clinicsService: ClinicsService) {}

  // Grid of clinic cards — name, address, phone, city, room count.
  @Get()
  async list() {
    return this.clinicsService.listClinics();
  }

  // Cascading Country → Cities lookup for the clinic modal.
  // Note: declared BEFORE the `:id/...` routes so the literal path
  // takes precedence over the dynamic `:id` segment.
  @Get('locations')
  async locations() {
    return this.clinicsService.getLocations();
  }

  // Searchable pool of users that aren't bound to any clinic yet.
  // Used by the "Assign existing employee" modal on the staff tab.
  @Get('assignable-users')
  async assignableUsers(
    @Query('search') search?: string,
    @Query('role') role?: string,
    @Query('excludeClinicId') excludeClinicId?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const idToken =
      authHeader && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    return this.clinicsService.listAssignableUsers({
      search,
      role,
      excludeClinicId: excludeClinicId ? Number(excludeClinicId) : undefined,
      idToken,
    });
  }

  @Post()
  async create(@Body() dto: ClinicWriteDto) {
    return this.clinicsService.createClinic(dto || {});
  }

  @Put(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ClinicWriteDto,
  ) {
    return this.clinicsService.updateClinic(id, dto || {});
  }

  // Conditional hard delete — blocked when the clinic still has
  // employees / supply history / inventory.
  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.clinicsService.deleteClinic(id);
  }

  // Paginated staff list for one clinic.
  @Get(':id/staff')
  async staff(
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('role') role?: string,
  ) {
    return this.clinicsService.getClinicStaff(
      id,
      page ? Number(page) : 1,
      limit ? Number(limit) : 10,
      role,
    );
  }

  // Always-7-days schedule (Mon → Sun), gaps marked isActive: false.
  @Get(':id/schedule')
  async schedule(@Param('id', ParseIntPipe) id: number) {
    return this.clinicsService.getClinicSchedule(id);
  }

  // Paginated rooms list for one clinic.
  @Get(':id/rooms')
  async rooms(
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.clinicsService.getClinicRooms(
      id,
      page ? Number(page) : 1,
      limit ? Number(limit) : 10,
    );
  }

  // ----- Staff: unassign user from this clinic (no account delete). -----
  // We use DELETE since the resource being removed is the clinic-staff
  // membership, not the user itself.
  @Delete(':id/staff/:uid')
  async unassignStaff(
    @Param('id', ParseIntPipe) id: number,
    @Param('uid') uid: string,
  ) {
    return this.clinicsService.removeStaffFromClinic(id, uid);
  }

  // ----- Staff: assign an existing system user to this clinic. -----
  // Body: { userId: string, roomId?: number }. The service decides
  // whether the room is required (it is, for Doctors).
  @Post(':id/assign-staff')
  async assignStaff(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { userId?: string; roomId?: number | null },
    // Authorization header is required so the service can verify the
    // caller's UID and reject self-transfer attempts. We extract the
    // bearer token here (mirroring `doctors/me`) instead of in the
    // service to keep the HTTP concern at the controller boundary.
    @Headers('authorization') authHeader?: string,
  ) {
    const idToken =
      authHeader && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    return this.clinicsService.assignUserToClinic(
      id,
      {
        userId: body?.userId || '',
        roomId:
          body?.roomId == null || body?.roomId === ('' as any)
            ? null
            : Number(body.roomId),
      },
      idToken,
    );
  }

  // ----- Rooms: clinic-scoped CRUD. -----
  @Post(':id/rooms')
  async createRoom(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RoomWriteDto,
  ) {
    return this.clinicsService.createRoom(id, dto || {});
  }

  // Room edit/delete stay nested under the parent clinic so the
  // dynamic `:id` route for clinic update doesn't accidentally match
  // a path like `/clinics/rooms/123`.
  @Put(':id/rooms/:roomId')
  async updateRoom(
    @Param('roomId', ParseIntPipe) roomId: number,
    @Body() dto: RoomWriteDto,
  ) {
    return this.clinicsService.updateRoom(roomId, dto || {});
  }

  @Delete(':id/rooms/:roomId')
  async deleteRoom(@Param('roomId', ParseIntPipe) roomId: number) {
    return this.clinicsService.deleteRoom(roomId);
  }

  // ----- Schedule: full replace with strict boundary validation. -----
  @Patch(':id/schedule')
  async updateSchedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { days: ScheduleDayDto[] },
  ) {
    return this.clinicsService.updateClinicSchedule(id, body?.days || []);
  }
}
