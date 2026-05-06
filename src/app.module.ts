import { Module } from '@nestjs/common';

import { AppController } from './app.controller';

import { AppService } from './app.service';

import { PrismaModule } from './core/prisma/prisma.module';

import { PatientsModule } from './modules/patients/patients.module';

import { FirebaseModule } from './core/firebase/firebase.module';

import { AppointmentsModule } from './modules/appointments/appointments.module';

import { PatientsController } from './modules/patients/patients.controller';

import { AppointmentsController } from './modules/appointments/appointments.controller';

import { InvoicesModule } from './modules/invoices/invoices.module';

import { InventoryModule } from './modules/inventory/inventory.module';

import { SupplyModule } from './modules/supply/supply.module';

import { UsersModule } from './modules/users/users.module';

import { DoctorsModule } from './modules/doctors/doctors.module';

import { ClinicsModule } from './modules/clinics/clinics.module';

import { DictionariesModule } from './modules/dictionaries/dictionaries.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';



@Module({

  imports: [PrismaModule, PatientsModule, FirebaseModule, AppointmentsModule, InvoicesModule, InventoryModule, SupplyModule, UsersModule, DoctorsModule, ClinicsModule, DictionariesModule, AnalyticsModule],

  controllers: [AppController],

  providers: [AppService],

})

export class AppModule {}

