import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { InventoryService } from './inventory.service';
import type {
  CreateMaterialPayload,
  MaterialPayload,
} from './inventory.service';

@Controller('inventory')
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @Get('stock')
  async getStock(
    @Query('clinicId') clinicId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('stockMin') stockMin?: string,
    @Query('stockMax') stockMax?: string,
    @Query('categoryId') categoryId?: string,
    @Query('manufacturer') manufacturer?: string,
  ) {
    return this.inventoryService.getStock({
      clinicId: Number(clinicId),
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      search,
      stockMin: stockMin !== undefined ? Number(stockMin) : undefined,
      stockMax: stockMax !== undefined ? Number(stockMax) : undefined,
      categoryId: categoryId ? Number(categoryId) : undefined,
      manufacturer,
    });
  }

  @Get('categories')
  async getCategories() {
    return this.inventoryService.getCategories();
  }

  @Get('manufacturers')
  async getManufacturers() {
    return this.inventoryService.getManufacturers();
  }

  @Get('packaging-types')
  async getPackagingTypes() {
    return this.inventoryService.getPackagingTypes();
  }

  @Get('base-units')
  async getBaseUnits() {
    return this.inventoryService.getBaseUnits();
  }

  @Post('materials')
  async createMaterial(@Body() body: CreateMaterialPayload) {
    return this.inventoryService.createMaterial(body);
  }

  @Put('materials/:id')
  async updateMaterial(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: MaterialPayload,
  ) {
    return this.inventoryService.updateMaterial(id, body);
  }

  @Delete('materials/:id')
  async deleteMaterial(@Param('id', ParseIntPipe) id: number) {
    return this.inventoryService.deleteMaterial(id);
  }
}
