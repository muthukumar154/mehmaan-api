import { Module } from '@nestjs/common';
import { ContentModule } from '../../content/content.module';
import { LlmModule } from '../../llm/llm.module';
import { ProductImportService } from './import.service';
import { PhotoDetailsService } from './photo-details.service';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

/** A shop's catalogue: products, stock, size charts and their photos. */
@Module({
  imports: [ContentModule, LlmModule],
  controllers: [ProductsController],
  providers: [ProductsService, PhotoDetailsService, ProductImportService],
  exports: [ProductsService],
})
export class ProductsModule {}
