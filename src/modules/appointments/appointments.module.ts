import { Module } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsGateway } from './appointments.gateway';

@Module({
  providers: [AppointmentsService,  AppointmentsGateway], 
  controllers: [AppointmentsController]
})
export class AppointmentsModule {}
