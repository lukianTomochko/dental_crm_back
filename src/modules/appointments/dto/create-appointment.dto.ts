export class CreateAppointmentDto {
  isNewPatient!: boolean;
  patientId?: number;
  patientData?: {
    firstName: string;
    lastName: string;
    phone: string;
    birthDate: string;
  };
  doctorId!: number;
  procedureId!: number;
  date!: string; // Формат "YYYY-MM-DD"
  startTime!: string; // Об'єкт або рядок дати
  endTime!: string;
}