import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { InvoicesService } from './invoices.service';

@Controller('invoices')
export class InvoicesController {
  constructor(private readonly invoicesService: InvoicesService) { }

  @Get('all')
  async getAllInvoices(
    @Query('clinicId') clinicIdStr: string,
    @Query('startDate') startDateStr: string,
    @Query('endDate') endDateStr: string,
  ) {
    const clinicId = clinicIdStr ? parseInt(clinicIdStr, 10) : undefined;
    return this.invoicesService.getAllInvoices(clinicId, startDateStr, endDateStr);
  }

  @Get('payment-methods')
  async getPaymentMethods() {
    return this.invoicesService.getPaymentMethods();
  }

  @Post('pay')
  async payInvoice(
    @Body() body: { appointmentId: number; paymentMethodId: number },
  ) {
    return this.invoicesService.payInvoice(body.appointmentId, body.paymentMethodId);
  }
}