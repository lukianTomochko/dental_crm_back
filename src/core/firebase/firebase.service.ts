import { Injectable, OnModuleInit } from '@nestjs/common';
import * as admin from 'firebase-admin';
import { readFileSync } from 'fs';
import { join } from 'path';

@Injectable()
export class FirebaseService implements OnModuleInit {
  onModuleInit() {
    // Читаємо наш JSON ключ
    const serviceAccount = JSON.parse(
      readFileSync(join(process.cwd(), 'firebase-service-account.json'), 'utf8'),
    );

    // Ініціалізуємо Firebase на сервері
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      console.log('Firebase Admin успішно ініціалізовано!');
    }
  }

  // Зручний метод для доступу до Auth
  getAuth() {
    return admin.auth();
  }

  // Зручний метод для доступу до Firestore
  getFirestore() {
    return admin.firestore();
  }
}