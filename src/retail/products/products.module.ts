import { Module } from '@nestjs/common';
import { ContentModule } from '../../content/content.module';
import { SecretsModule } from '../../hotels/secrets.module';
import { LlmModule } from '../../llm/llm.module';
import { CloudInstagramMedia, INSTAGRAM_MEDIA } from '../instagram/instagram-media';
import { InstagramImportController } from '../instagram/instagram-import.controller';
import { InstagramPostImportService } from '../instagram/post-import.service';
import { ProductImportService } from './import.service';
import { PhotoDetailsService } from './photo-details.service';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

/**
 * A shop's catalogue: products, stock, size charts and their photos, and
 * products made from its Instagram posts.
 */
@Module({
  imports: [ContentModule, LlmModule, SecretsModule],
  // The Instagram routes are listed first so "products/instagram/..." is never
  // read as a product id.
  controllers: [InstagramImportController, ProductsController],
  providers: [
    ProductsService,
    PhotoDetailsService,
    ProductImportService,
    InstagramPostImportService,
    { provide: INSTAGRAM_MEDIA, useClass: CloudInstagramMedia },
  ],
  exports: [ProductsService],
})
export class ProductsModule {}
