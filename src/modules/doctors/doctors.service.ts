import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';
import { FirebaseService } from '../../core/firebase/firebase.service';

@Injectable()
export class DoctorsService {
  constructor(
    private prisma: PrismaService,
    private firebase: FirebaseService,
  ) {}

  // ============================================================
  //   GET /doctors/me
  //
  //   Hybrid lookup chain:
  //     1. Verify the Firebase ID token to recover the UID.
  //     2. Read the Firestore `users/{uid}` document — this is the
  //        Single Source of Truth for identity. The doc must have
  //        a numeric `doctorId` field linking to the SQL row.
  //     3. Pull the matching `Doctors` row from Prisma, joined with
  //        the doctor's specialization for display.

  async getMyProfile(idToken: string | undefined) {
    if (!idToken) {
      throw new UnauthorizedException('Missing Firebase ID token');
    }

    let uid: string;
    try {
      const decoded = await this.firebase.getAuth().verifyIdToken(idToken);
      uid = decoded.uid;
    } catch (e) {
      throw new UnauthorizedException('Invalid Firebase ID token');
    }

    const userDoc = await this.firebase
      .getFirestore()
      .collection('users')
      .doc(uid)
      .get();

    if (!userDoc.exists) {
      throw new NotFoundException('Firestore user document not found');
    }

    const data: any = userDoc.data() || {};
    const doctorId = Number(data.doctorId);
    if (!Number.isFinite(doctorId) || doctorId <= 0) {
      throw new NotFoundException(
        'Firestore user has no `doctorId` field — cannot link to SQL Doctor',
      );
    }

    const doctor = await this.prisma.doctors.findUnique({
      where: { DoctorID: doctorId },
      include: {
        DoctorSpecializations: {
          select: {
            DoctorSpecializationID: true,
            DoctorSpecializationName: true,
          },
        },
      },
    });

    if (!doctor) {
      throw new NotFoundException(
        `SQL Doctor with ID ${doctorId} not found (Firestore link is stale)`,
      );
    }

    return {
      // SQL — clinical identity
      doctorId: doctor.DoctorID,
      fullName: doctor.DoctorFullName || '',
      phone: doctor.DoctorPhone || '',
      roomId: doctor.RoomID,
      specialization: doctor.DoctorSpecializations
        ? {
            id: doctor.DoctorSpecializations.DoctorSpecializationID,
            name: doctor.DoctorSpecializations.DoctorSpecializationName || '',
          }
        : null,

      // Firestore — auth identity (echoed back so the FE can render
      // a single coherent profile without a second round-trip)
      uid,
      login: data.login || '',
      email: data.email || '',
      role: data.role || '',
      clinicId: data.clinicId ?? null,
      firestoreFullName: data.fullName || '',
    };
  }
}
