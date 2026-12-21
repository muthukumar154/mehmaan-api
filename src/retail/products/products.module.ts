import { Module } from '@nestjs/common';
import { ContentModule } from '../../content/content.module';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

/** A shop's catalogue: products, stock, size charts and their photos. */
@Module({
  imports: [ContentModule],
  controllers: [ProductsController],
  providers: [ProductsService],
  exports: [ProductsService],
})
export class ProductsModule {}
