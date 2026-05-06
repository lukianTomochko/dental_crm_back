import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { SupplyService } from './supply.service';

@Controller('supply')
export class SupplyController {
  constructor(private readonly supplyService: SupplyService) {}

  @Get('requests')
  async getRequests(
    @Query('clinicId') clinicId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('supplierId') supplierId?: string,
    @Query('statusId') statusId?: string,
    @Query('statusIds') statusIds?: string | string[],
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('sortBy') sortBy?: string,
    @Query('order') order?: string,
  ) {
    // statusIds may arrive as repeated query (?statusIds=1&statusIds=2) → array,
    // or as a CSV string ("1,2"), or undefined.
    let statusIdsArr: number[] | undefined;
    if (Array.isArray(statusIds)) {
      statusIdsArr = statusIds.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
    } else if (typeof statusIds === 'string' && statusIds.trim()) {
      statusIdsArr = statusIds
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isFinite(v) && v > 0);
    }

    return this.supplyService.getRequests({
      clinicId: Number(clinicId),
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      supplierId: supplierId ? Number(supplierId) : undefined,
      statusId: statusId ? Number(statusId) : undefined,
      statusIds: statusIdsArr,
      startDate,
      endDate,
      sortBy,
      order: order === 'asc' ? 'asc' : order === 'desc' ? 'desc' : undefined,
    });
  }

  @Get('requests/:id/details')
  async getRequestDetails(@Param('id', ParseIntPipe) id: number) {
    return this.supplyService.getRequestDetails(id);
  }

  @Get('suppliers')
  async getSuppliers() {
    return this.supplyService.getSuppliers();
  }

  @Get('statuses')
  async getStatuses() {
    return this.supplyService.getStatuses();
  }

  @Get('clinics')
  async getClinics() {
    return this.supplyService.getClinics();
  }

  @Get('materials/search')
  async searchMaterials(@Query('q') q?: string) {
    return this.supplyService.searchMaterials(q || '');
  }

  @Post('requests')
  async createRequest(@Body() body: any) {
    return this.supplyService.createRequest(body);
  }

  @Put('requests/:id')
  async updateRequest(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.supplyService.updateRequest(id, body);
  }

  @Patch('requests/:id/cancel')
  async cancelRequest(@Param('id', ParseIntPipe) id: number) {
    return this.supplyService.cancelRequest(id);
  }

  @Post('deliveries')
  async createDelivery(@Body() body: any) {
    return this.supplyService.createDelivery(body);
  }

  @Put('deliveries/:id')
  async updateDelivery(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.supplyService.updateDelivery(id, body);
  }

  @Delete('deliveries/:id')
  async deleteDelivery(@Param('id', ParseIntPipe) id: number) {
    return this.supplyService.deleteDelivery(id);
  }
}
