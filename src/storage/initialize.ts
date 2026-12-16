import { LocalStorageEngine } from './engines/LocalStorageEngine';
import { FirebaseStorageEngine } from './engines/FirebaseStorageEngine';
import { StorageEngine } from './engines/types';

export async function initializeStorageEngine() {
  let storageEngine: StorageEngine | undefined;
  let fallback = false;

  const storageEngineName: string = import.meta.env.VITE_STORAGE_ENGINE;

  if (storageEngineName === 'supabase') {
    const { SupabaseStorageEngine } = await import('./engines/SupabaseStorageEngine');
    const supabaseStorageEngine = new SupabaseStorageEngine();
    await supabaseStorageEngine.connect();

    if (supabaseStorageEngine.isConnected()) {
      storageEngine = supabaseStorageEngine;
    } else {
      fallback = true;
    }
  }

  if (storageEngineName === 'firebase') {
    const firebaseStorageEngine = new FirebaseStorageEngine();
    await firebaseStorageEngine.connect();

    // Never fall back to this browser's own storage: the participant could finish the survey and nothing would
    // arrive. Without a connection the study page tries again and then says that it could not be loaded.
    storageEngine = firebaseStorageEngine;
  }

  if (storageEngineName === 'localStorage' || fallback) {
    const localStorageEngine = new LocalStorageEngine();
    await localStorageEngine.connect();

    storageEngine = localStorageEngine;
  }

  return storageEngine!;
}
