import { Module } from '@nestjs/common';
import { ContentModule } from '../content/content.module';
import { SecretsModule } from '../hotels/secrets.module';
import { CloudInstagramMedia, INSTAGRAM_MEDIA } from '../retail/instagram/instagram-media';
import { ProductsModule } from '../retail/products/products.module';
import { ListingImportController } from './instagram/listing-import.controller';
import { ListingImportService } from './instagram/listing-import.service';
import { ListingsController } from './listings/listings.controller';
import { ListingsService } from './listings/listings.service';
import { ListingSyncService } from './supabase/listing-sync.service';
import { RestSupabaseSource, SUPABASE_SOURCE } from './supabase/supabase-source';
import { SupabaseController } from './supabase/supabase.controller';

/**
 * Real-estate businesses: property listings, map pins and landmarks, and
 * draft listings from new Instagram posts, and listings synced from the
 * client's own Supabase table. Posting a listing to Instagram is
 * the shop's Posts page (InstagramPublishModule), opened to real estate.
 */
@Module({
  // Listing photos share the shop's photo search index.
  imports: [ContentModule, ProductsModule, SecretsModule],
  controllers: [ListingsController, ListingImportController, SupabaseController],
  providers: [
    ListingsService,
    ListingImportService,
    ListingSyncService,
    { provide: SUPABASE_SOURCE, useClass: RestSupabaseSource },
    { provide: INSTAGRAM_MEDIA, useClass: CloudInstagramMedia },
  ],
  exports: [ListingsService],
})
export class RealtyModule {}
