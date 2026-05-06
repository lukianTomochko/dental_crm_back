import { Module } from '@nestjs/common';
import { PatientsController } from './patients.controller';
import { PatientsService } from './patients.service';
import { PrismaModule } from '../../core/prisma/prisma.module'; // Перевір правильність шляху до твого PrismaModule

@Module({
  // Тут ми підключаємо PrismaModule, щоб PatientsService міг використовувати PrismaService
  imports: [PrismaModule],
  
  // Реєструємо контролер, який обробляє HTTP-запити (/patients)
  controllers: [PatientsController],
  
  // Реєструємо сервіс, який містить логіку пошуку в базі даних
  providers: [PatientsService],
})
export class PatientsModule {}