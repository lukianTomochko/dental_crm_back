import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { UsersService } from './users.service';
import type { CreateUserDto, UpdateUserDto } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  async list(
    @Query('search') search?: string,
    @Query('role') role?: string,
    @Query('clinicId') clinicId?: string,
  ) {
    return this.usersService.getSystemUsers({
      search,
      role,
      clinicId: clinicId ? Number(clinicId) : undefined,
    });
  }

  // Lookups powering the Create-User wizard.
  @Get('specializations')
  async specializations() {
    return this.usersService.getSpecializations();
  }

  @Get('procedures')
  async procedures(@Query('q') q?: string) {
    return this.usersService.getProcedures(q);
  }

  // Single endpoint that creates Firebase Auth user + Firestore doc
  // (+ SQL Doctor record for doctors) inside a try/catch with rollback.
  @Post()
  async create(@Body() dto: CreateUserDto) {
    return this.usersService.createUser(dto);
  }

  // Public endpoint — returns System-role admins with clinic names.
  // No @Roles decorator → RolesGuard skips auth (open route).
  @Get('system-admins')
  async systemAdmins() {
    return this.usersService.getSystemAdmins();
  }

  // Prefill data for the edit wizard. Returns Firestore profile + (for
  // doctors) the SQL Doctor record, weekly schedule and procedure ids.
  @Get(':uid')
  async details(@Param('uid') uid: string) {
    return this.usersService.getUserDetails(uid);
  }

  // Universal edit: Firebase Auth + Firestore + (doctors only) SQL.
  // The X-Current-Uid header (auto-attached by the FE baseQuery)
  // powers the self-editing guard inside the service.
  @Put(':uid')
  async update(
    @Param('uid') uid: string,
    @Body() dto: UpdateUserDto,
    @Headers('x-current-uid') currentUid?: string,
  ) {
    return this.usersService.updateUser(uid, dto, currentUid);
  }

  // Universal delete with self-deletion guard. The frontend forwards
  // the logged-in user's Firebase UID via the X-Current-Uid header
  // (attached automatically by the RTK Query baseQuery). The service
  // rejects the request if it matches the target uid.
  @Delete(':uid')
  async remove(
    @Param('uid') uid: string,
    @Headers('x-current-uid') currentUid?: string,
  ) {
    return this.usersService.deleteUser(uid, currentUid);
  }
}
