import { Firestore } from '@google-cloud/firestore';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AuthStorageAdapter } from '../../../domain/AuthStorageAdapter';
import { ErrorHandler } from '../../logging/ErrorHandler';

export interface FirestoreAuthAdapterOptions {
  collectionName?: string;
  projectId?: string;
  databaseId?: string;
  clientEmail?: string;
  privateKey?: string;
  localDir?: string;
  syncDebounceMs?: number;
}

export class FirestoreAuthAdapter implements AuthStorageAdapter {
  private firestore: Firestore;
  private collectionName: string;
  private localDir: string;
  private syncDebounceMs: number;
  private syncTimer: NodeJS.Timeout | null = null;
  private lastSyncedHashes: Map<string, string> = new Map();
  private knownRemoteDocs: Set<string> = new Set();

  constructor(options: FirestoreAuthAdapterOptions = {}) {
    this.collectionName = options.collectionName || process.env.FIRESTORE_COLLECTION_NAME || 'whatsapp_auth';
    this.localDir = options.localDir || process.env.AUTH_DIR || './auth_info';
    this.syncDebounceMs = options.syncDebounceMs ?? 5000;

    const firestoreOptions: any = {};
    const projectId = options.projectId || process.env.GCP_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
    if (projectId) {
      firestoreOptions.projectId = projectId;
    }

    const databaseId = options.databaseId || process.env.FIRESTORE_DATABASE_ID || process.env.DATABASE;
    if (databaseId) {
      firestoreOptions.databaseId = databaseId;
    }

    const clientEmail = options.clientEmail || process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    const privateKey = options.privateKey || process.env.GOOGLE_PRIVATE_KEY;

    if (clientEmail && privateKey) {
      firestoreOptions.credentials = {
        client_email: clientEmail,
        private_key: privateKey.replace(/\\n/g, '\n')
      };
    }

    this.firestore = new Firestore(firestoreOptions);
  }

  private shouldSyncFile(fileName: string): boolean {
    if (fileName === 'creds.json') return true;
    if (fileName.startsWith('app-state-sync-key-')) return true;
    if (fileName.startsWith('lid-mapping-')) return true;
    return false;
  }

  private computeHash(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
  }

  async beforeAuth(): Promise<void> {
    if (!fs.existsSync(this.localDir)) {
      fs.mkdirSync(this.localDir, { recursive: true });
    }

    try {
      ErrorHandler.logSystem('FirestoreAuthAdapter', `Consultando credenciales en Firestore (Colección: '${this.collectionName}')...`);
      const collectionRef = this.firestore.collection(this.collectionName);
      const snapshot = await collectionRef.get();

      this.lastSyncedHashes.clear();
      this.knownRemoteDocs.clear();

      if (snapshot.empty) {
        const localCreds = path.join(this.localDir, 'creds.json');
        if (fs.existsSync(localCreds)) {
          ErrorHandler.logSystem('FirestoreAuthAdapter', `Firestore vacío pero existe sesión local en '${this.localDir}'. Se conservará la sesión local.`);
        } else {
          ErrorHandler.logSystem('FirestoreAuthAdapter', `No se encontraron credenciales en Firestore (Colección: '${this.collectionName}'). Se iniciará sesión limpia.`);
        }
        return;
      }

      let count = 0;
      for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data && typeof data.content === 'string') {
          const fileName = doc.id.replace(/___/g, '/');
          this.knownRemoteDocs.add(fileName);
          this.lastSyncedHashes.set(fileName, this.computeHash(data.content));

          if (this.shouldSyncFile(fileName) || !fs.existsSync(path.join(this.localDir, fileName))) {
            const filePath = path.join(this.localDir, fileName);
            const parentDir = path.dirname(filePath);
            if (!fs.existsSync(parentDir)) {
              fs.mkdirSync(parentDir, { recursive: true });
            }
            fs.writeFileSync(filePath, data.content, 'utf-8');
            count++;
          }
        }
      }

      ErrorHandler.logSystem('FirestoreAuthAdapter', `Sesión descargada exitosamente desde Firestore (${count} archivos cargados en '${this.localDir}').`);
    } catch (error: any) {
      ErrorHandler.logSystem('FirestoreAuthAdapter', `Aviso al conectar con Firestore: ${error.message}. Continuando con directorio local.`);
    }
  }

  async afterSaveCreds(): Promise<void> {
    if (this.syncDebounceMs <= 0) {
      await this.flushSyncToFirestore();
      return;
    }

    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
    }

    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.flushSyncToFirestore().catch((err) => {
        ErrorHandler.handle('FirestoreAuthAdapter', err, { collectionName: this.collectionName });
      });
    }, this.syncDebounceMs);
  }

  private async flushSyncToFirestore(): Promise<void> {
    try {
      if (!fs.existsSync(this.localDir)) return;

      const files = fs.readdirSync(this.localDir);
      const batch = this.firestore.batch();
      const collectionRef = this.firestore.collection(this.collectionName);

      const currentCriticalFiles = new Set<string>();
      let pendingWrites = 0;

      for (const fileName of files) {
        if (!this.shouldSyncFile(fileName)) continue;

        const filePath = path.join(this.localDir, fileName);
        if (fs.statSync(filePath).isFile()) {
          currentCriticalFiles.add(fileName);
          const content = fs.readFileSync(filePath, 'utf-8');
          const hash = this.computeHash(content);

          if (this.lastSyncedHashes.get(fileName) !== hash) {
            const docId = fileName.replace(/\//g, '___');
            const docRef = collectionRef.doc(docId);
            batch.set(docRef, {
              content,
              updatedAt: new Date().toISOString()
            }, { merge: true });

            this.lastSyncedHashes.set(fileName, hash);
            this.knownRemoteDocs.add(fileName);
            pendingWrites++;
          }
        }
      }

      for (const remoteFileName of Array.from(this.knownRemoteDocs)) {
        if (!currentCriticalFiles.has(remoteFileName)) {
          const docId = remoteFileName.replace(/\//g, '___');
          batch.delete(collectionRef.doc(docId));
          this.knownRemoteDocs.delete(remoteFileName);
          this.lastSyncedHashes.delete(remoteFileName);
          pendingWrites++;
        }
      }

      if (pendingWrites === 0) return;

      await batch.commit();
      ErrorHandler.logSystem('FirestoreAuthAdapter', `Credenciales sincronizadas en Firestore (${pendingWrites} cambios aplicados).`);
    } catch (error: any) {
      ErrorHandler.handle('FirestoreAuthAdapter', error, { collectionName: this.collectionName });
    }
  }

  getAuthDir(): string {
    return this.localDir;
  }

  private clearLocalDir(): void {
    if (fs.existsSync(this.localDir)) {
      try {
        const files = fs.readdirSync(this.localDir);
        for (const file of files) {
          const fullPath = path.join(this.localDir, file);
          if (fs.statSync(fullPath).isFile()) {
            fs.unlinkSync(fullPath);
          }
        }
      } catch (e: any) {
        ErrorHandler.logSystem('FirestoreAuthAdapter', `Error al limpiar directorio local: ${e.message}`);
      }
    }
  }

  async clearAuth(): Promise<void> {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.lastSyncedHashes.clear();
    this.knownRemoteDocs.clear();

    try {
      const collectionRef = this.firestore.collection(this.collectionName);
      const snapshot = await collectionRef.get();
      if (!snapshot.empty) {
        const batch = this.firestore.batch();
        for (const doc of snapshot.docs) {
          batch.delete(doc.ref);
        }
        await batch.commit();
      }
      ErrorHandler.logSystem('FirestoreAuthAdapter', `Credenciales eliminadas de Firestore (Colección: '${this.collectionName}').`);
    } catch (error: any) {
      ErrorHandler.logSystem('FirestoreAuthAdapter', `Error al eliminar credenciales en Firestore: ${error.message}`);
      this.clearLocalDir();
      throw error;
    }
    this.clearLocalDir();
  }
}
