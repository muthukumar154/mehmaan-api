import type { Provider } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { FILE_STORAGE, type FileStorage } from './file-storage';
import { LocalDiskStorage } from './local-disk.storage';
import { SupabaseStorage } from './supabase.storage';

/**
 * The FILE_STORAGE binding, chosen by STORAGE_DRIVER. Used by every module that
 * stores files, so uploads and reads always agree on where files live.
 */
export const fileStorageProvider: Provider = {
  provide: FILE_STORAGE,
  inject: [ConfigService],
  useFactory: (config: ConfigService): FileStorage => {
    if (config.storageDriver !== 'supabase') return new LocalDiskStorage(config);

    const supabase = config.supabaseStorage;
    // An explicit choice with no credentials is a deploy mistake. Falling back
    // to local disk would quietly lose uploads on a container restart.
    if (!supabase) {
      throw new Error('STORAGE_DRIVER=supabase needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    }
    return new SupabaseStorage(supabase);
  },
};
