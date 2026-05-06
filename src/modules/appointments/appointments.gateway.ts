import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';

// Дозволяємо CORS для фронтенду
@WebSocketGateway({
  cors: {
    origin: '*', // В продакшені краще вказати конкретний URL фронтенду
  },
})
export class AppointmentsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  handleConnection(client: Socket) {
    console.log(`Клієнт підключився: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    console.log(`Клієнт відключився: ${client.id}`);
  }

  // Метод для розсилки оновлень розкладу всім
  broadcastScheduleUpdate() {
    this.server.emit('scheduleUpdated');
  }

  // Метод для сповіщення конкретного лікаря про початок прийому
  notifyAppointmentStarted(data: { appointmentId: number; doctorId: number; patientName: string }) {
    this.server.emit('appointmentStarted', data);
  }
}