import { Controller, Get, Headers } from '@nestjs/common';
import { DoctorsService } from './doctors.service';

@Controller('doctors')
export class DoctorsController {
  constructor(private readonly doctorsService: DoctorsService) {}

  @Get('me')
  async getMe(@Headers('authorization') authHeader?: string) {
    // Authorization: Bearer <Firebase ID token>
    const token =
      authHeader && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    return this.doctorsService.getMyProfile(token);
  }
}
