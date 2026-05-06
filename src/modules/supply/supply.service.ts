import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';

export interface GetSupplyRequestsParams {
  clinicId: number;
  page?: number;
  limit?: number;
  supplierId?: number;
  statusId?: number; // legacy single
  statusIds?: number[]; // new multi
  startDate?: string;
  endDate?: string;
  sortBy?: string;
  order?: 'asc' | 'desc';
}

@Injectable()
export class SupplyService {
  constructor(private readonly prisma: PrismaService) {}

  // ============================================================
  //   GET /supply/requests
  // ============================================================
  async getRequests(params: GetSupplyRequestsParams) {
    const clinicId = Number(params.clinicId);
    if (!clinicId || Number.isNaN(clinicId)) {
      throw new BadRequestException("clinicId є обов'язковим");
    }

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(params.limit) || 12));
    const skip = (page - 1) * limit;

    const supplierId = params.supplierId ? Number(params.supplierId) : undefined;

    // Multi-select statuses (preferred). Falls back to single statusId for backward compat.
    const statusIds = Array.isArray(params.statusIds)
      ? params.statusIds.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)
      : [];
    const singleStatusId = params.statusId ? Number(params.statusId) : undefined;

    const where: any = { ClinicID: clinicId };
    if (supplierId) where.SupplierID = supplierId;
    if (statusIds.length > 0) {
      where.SupplyRequestStatusID = { in: statusIds };
    } else if (singleStatusId) {
      where.SupplyRequestStatusID = singleStatusId;
    }
    if (params.startDate || params.endDate) {
      where.SupplyRequestCreatedAt = {};
      if (params.startDate) where.SupplyRequestCreatedAt.gte = new Date(params.startDate);
      if (params.endDate) {
        const end = new Date(params.endDate);
        end.setUTCHours(23, 59, 59, 999);
        where.SupplyRequestCreatedAt.lte = end;
      }
    }

    // Sorting (default: newest first)
    const order: 'asc' | 'desc' = params.order === 'asc' ? 'asc' : 'desc';
    const sortField = (params.sortBy || '').trim();
    const sortMap: Record<string, any> = {
      createdAt: { SupplyRequestCreatedAt: order },
      total: { SupplyRequestTotalAmount: order },
      number: { SupplyRequestNumber: order },
    };
    const orderBy = sortMap[sortField] || { CreateDatetime: order };

    const [rows, totalCount, allInClinic] = await Promise.all([
      this.prisma.supplyRequests.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          Clinics: { select: { ClinicName: true } },
          Suppliers: {
            select: {
              SupplierName: true,
              SupplierPhone: true,
              SupplierAddress: true,
              Cities: {
                select: {
                  CityName: true,
                  Countries: { select: { CountryName: true } },
                },
              },
            },
          },
          SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
          SupplyRequestMaterials: {
            select: {
              SupplyRequestMaterialsID: true,
              SupplyRequestPacksQuantity: true,
              SupplyDeliveryMaterials: {
                select: { SupplyDeliveryPacksQuantity: true },
              },
            },
          },
        },
      }),
      this.prisma.supplyRequests.count({ where }),
      this.prisma.supplyRequests.findMany({
        where: { ClinicID: clinicId },
        select: {
          SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
        },
      }),
    ]);

    const items = rows.map((r) => {
      const requestedTotal = (r.SupplyRequestMaterials || []).reduce(
        (sum, m) => sum + Number(m.SupplyRequestPacksQuantity || 0),
        0,
      );
      const deliveredTotal = (r.SupplyRequestMaterials || []).reduce((sum, m) => {
        const d = (m.SupplyDeliveryMaterials || []).reduce(
          (s, d) => s + Number(d.SupplyDeliveryPacksQuantity || 0),
          0,
        );
        return sum + d;
      }, 0);
      const progress = requestedTotal > 0
        ? Math.min(100, Math.round((deliveredTotal / requestedTotal) * 100))
        : 0;

      return {
        id: r.SupplyRequestID,
        number: r.SupplyRequestNumber || `REQ-${r.SupplyRequestID}`,
        createdAt: r.SupplyRequestCreatedAt,
        totalAmount: Number(r.SupplyRequestTotalAmount || 0),
        clinicId: r.ClinicID,
        clinicName: r.Clinics?.ClinicName || '',
        supplierId: r.SupplierID,
        supplierName: r.Suppliers?.SupplierName || '',
        supplierPhone: r.Suppliers?.SupplierPhone || '',
        supplierAddress: [
          r.Suppliers?.SupplierAddress,
          r.Suppliers?.Cities?.CityName,
          r.Suppliers?.Cities?.Countries?.CountryName,
        ]
          .filter(Boolean)
          .join(', ') || '',
        statusId: r.SupplyRequestStatusID,
        statusName: r.SupplyRequestStatuses?.SupplyRequestStatusName || '',
        progress,
        requestedTotal,
        deliveredTotal,
      };
    });

    // Aggregated stats for header (per clinic, ignoring filters)
    const totalAll = allInClinic.length;
    const pendingNames = ['В обробці', 'Очікує', 'Очікується', 'Нова', 'Створено'];
    const pending = allInClinic.filter((r) =>
      pendingNames.includes(r.SupplyRequestStatuses?.SupplyRequestStatusName || ''),
    ).length;

    return {
      items,
      pagination: {
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / limit)),
        currentPage: page,
        limit,
      },
      stats: {
        totalAll,
        pending,
      },
    };
  }

  // ============================================================
  //   GET /supply/requests/:id/details
  // ============================================================
  async getRequestDetails(id: number) {
    const requestId = Number(id);
    if (!requestId || Number.isNaN(requestId)) {
      throw new BadRequestException('Невірний id заявки');
    }

    const request = await this.prisma.supplyRequests.findUnique({
      where: { SupplyRequestID: requestId },
      include: {
        Clinics: { select: { ClinicName: true } },
        Suppliers: {
          select: {
            SupplierName: true,
            SupplierPhone: true,
            SupplierAddress: true,
            Cities: {
              select: {
                CityName: true,
                Countries: { select: { CountryName: true } },
              },
            },
          },
        },
        SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
        SupplyRequestMaterials: {
          include: {
            Materials: {
              select: {
                MaterialID: true,
                MaterialName: true,
                MaterialArticle: true,
                MaterialBaseUnit: { select: { MaterialBaseUnitName: true } },
              },
            },
            SupplyDeliveryMaterials: {
              select: {
                SupplyDeliveryMaterialsID: true,
                SupplyDeliveryPacksQuantity: true,
                SupplyDeliveryID: true,
                SupplyDeliveries: {
                  select: {
                    SupplyDeliveryID: true,
                    SupplyDeliveryNumber: true,
                    SupplyDeliveryDateTime: true,
                    SupplyDeliveryTotalAmount: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!request) throw new NotFoundException('Заявку не знайдено');

    // Build request items
    const requestItems = (request.SupplyRequestMaterials || []).map((m) => {
      const requestedQty = Number(m.SupplyRequestPacksQuantity || 0);
      const pricePerPack = Number(m.SupplyRequestPricePerPack || 0);
      const deliveredQty = (m.SupplyDeliveryMaterials || []).reduce(
        (s, d) => s + Number(d.SupplyDeliveryPacksQuantity || 0),
        0,
      );
      const remainingBalance = Math.max(0, requestedQty - deliveredQty);
      const sum = Math.round(requestedQty * pricePerPack * 100) / 100;
      return {
        id: m.SupplyRequestMaterialsID,
        materialId: m.Materials?.MaterialID ?? null,
        article: m.Materials?.MaterialArticle || '',
        name: m.Materials?.MaterialName || '',
        unit: m.Materials?.MaterialBaseUnit?.MaterialBaseUnitName || '',
        requestedQty,
        pricePerPack,
        sum,
        deliveredQty,
        remainingBalance,
      };
    });

    // Group deliveries by SupplyDeliveryID
    const deliveryMap = new Map<number, any>();
    for (const m of request.SupplyRequestMaterials || []) {
      for (const d of m.SupplyDeliveryMaterials || []) {
        const dh = d.SupplyDeliveries;
        if (!dh) continue;
        const key = dh.SupplyDeliveryID;
        if (!deliveryMap.has(key)) {
          deliveryMap.set(key, {
            id: dh.SupplyDeliveryID,
            number: dh.SupplyDeliveryNumber || `DEL-${dh.SupplyDeliveryID}`,
            dateTime: dh.SupplyDeliveryDateTime,
            totalAmount: Number(dh.SupplyDeliveryTotalAmount || 0),
            items: [],
          });
        }
        deliveryMap.get(key).items.push({
          id: d.SupplyDeliveryMaterialsID,
          materialId: m.Materials?.MaterialID ?? null,
          requestMaterialId: m.SupplyRequestMaterialsID,
          materialName: m.Materials?.MaterialName || '',
          article: m.Materials?.MaterialArticle || '',
          unit: m.Materials?.MaterialBaseUnit?.MaterialBaseUnitName || '',
          pricePerPack: Number(m.SupplyRequestPricePerPack || 0),
          quantity: Number(d.SupplyDeliveryPacksQuantity || 0),
        });
      }
    }
    const deliveries = Array.from(deliveryMap.values()).sort((a, b) => {
      const ad = a.dateTime ? new Date(a.dateTime).getTime() : 0;
      const bd = b.dateTime ? new Date(b.dateTime).getTime() : 0;
      return ad - bd;
    });

    return {
      request: {
        id: request.SupplyRequestID,
        number: request.SupplyRequestNumber || `REQ-${request.SupplyRequestID}`,
        createdAt: request.SupplyRequestCreatedAt,
        totalAmount: Number(request.SupplyRequestTotalAmount || 0),
        clinicId: request.ClinicID ?? null,
        clinicName: request.Clinics?.ClinicName || '',
        supplierId: request.SupplierID ?? null,
        statusId: request.SupplyRequestStatusID ?? null,
        supplierName: request.Suppliers?.SupplierName || '',
        supplierPhone: request.Suppliers?.SupplierPhone || '',
        supplierAddress: [
          request.Suppliers?.SupplierAddress,
          request.Suppliers?.Cities?.CityName,
          request.Suppliers?.Cities?.Countries?.CountryName,
        ]
          .filter(Boolean)
          .join(', ') || '',
        statusName: request.SupplyRequestStatuses?.SupplyRequestStatusName || '',
      },
      requestItems,
      deliveries,
    };
  }

  // ============================================================
  //   Dictionary endpoints
  // ============================================================
  async getSuppliers() {
    const rows = await this.prisma.suppliers.findMany({
      orderBy: { SupplierName: 'asc' },
      select: { SupplierID: true, SupplierName: true },
    });
    return rows.map((s) => ({ id: s.SupplierID, name: s.SupplierName || '' }));
  }

  async getStatuses() {
    const rows = await this.prisma.supplyRequestStatuses.findMany({
      orderBy: { SupplyRequestStatusID: 'asc' },
      select: { SupplyRequestStatusID: true, SupplyRequestStatusName: true },
    });
    return rows.map((s) => ({ id: s.SupplyRequestStatusID, name: s.SupplyRequestStatusName || '' }));
  }

  async getClinics() {
    const rows = await this.prisma.clinics.findMany({
      orderBy: { ClinicName: 'asc' },
      select: { ClinicID: true, ClinicName: true, ClinicAddress: true },
    });
    return rows.map((c) => ({
      id: c.ClinicID,
      name: c.ClinicName || '',
      address: c.ClinicAddress || '',
    }));
  }

  async searchMaterials(query: string) {
    const q = (query || '').trim();
    const where: any = q
      ? {
          OR: [
            { MaterialName: { contains: q } },
            { MaterialArticle: { contains: q } },
          ],
        }
      : {};
    const rows = await this.prisma.materials.findMany({
      where,
      take: 25,
      orderBy: { MaterialName: 'asc' },
      include: {
        MaterialBaseUnit: { select: { MaterialBaseUnitName: true } },
        MaterialPackagingType: { select: { MaterialPackagingTypeName: true } },
      },
    });
    return rows.map((m) => ({
      id: m.MaterialID,
      name: m.MaterialName || '',
      article: m.MaterialArticle || '',
      unit: m.MaterialBaseUnit?.MaterialBaseUnitName || '',
      packFormat: m.MaterialPackagingType?.MaterialPackagingTypeName || '',
    }));
  }

  // ============================================================
  //   POST /supply/requests
  // ============================================================
  async createRequest(payload: {
    clinicId: number;
    supplierId?: number | null;
    newSupplier?: {
      name?: string;
      address?: string;
      phone?: string;
      country?: string;
      city?: string;
    } | null;
    items: Array<{ materialId: number; quantity: number; price: number }>;
  }) {
    const clinicId = Number(payload.clinicId);
    if (!clinicId || Number.isNaN(clinicId)) {
      throw new BadRequestException("clinicId є обов'язковим");
    }
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new BadRequestException('Заявка повинна містити хоча б одну позицію');
    }
    for (const [idx, it] of payload.items.entries()) {
      if (!it.materialId || Number.isNaN(Number(it.materialId))) {
        throw new BadRequestException(`Позиція №${idx + 1}: не вказано матеріал`);
      }
      if (!Number(it.quantity) || Number(it.quantity) <= 0) {
        throw new BadRequestException(`Позиція №${idx + 1}: кількість має бути > 0`);
      }
      if (Number(it.price) < 0 || it.price === undefined || it.price === null) {
        throw new BadRequestException(`Позиція №${idx + 1}: некоректна ціна`);
      }
    }

    // Validate supplier specification
    let supplierId = payload.supplierId ? Number(payload.supplierId) : null;
    const ns = payload.newSupplier;
    if (!supplierId && !(ns && ns.name && ns.name.trim())) {
      throw new BadRequestException('Не вказано постачальника');
    }

    // Resolve "Створено" status (or fall back to "Нова", then first)
    const newStatus =
      (await this.prisma.supplyRequestStatuses.findFirst({
        where: { SupplyRequestStatusName: 'Створено' },
        select: { SupplyRequestStatusID: true },
      })) ||
      (await this.prisma.supplyRequestStatuses.findFirst({
        where: { SupplyRequestStatusName: 'Нова' },
        select: { SupplyRequestStatusID: true },
      })) ||
      (await this.prisma.supplyRequestStatuses.findFirst({
        orderBy: { SupplyRequestStatusID: 'asc' },
        select: { SupplyRequestStatusID: true },
      }));
    if (!newStatus) {
      throw new BadRequestException('Не знайдено жодного статусу заявки');
    }

    return this.prisma.$transaction(async (tx) => {
      // ---- Create supplier inline if needed ----
      if (!supplierId && ns) {
        supplierId = await this.resolveInlineSupplier(tx, ns);
      }

      // ---- Create request (TotalAmount left to DB trigger) ----
      const now = new Date();
      const ymd =
        now.getFullYear().toString() +
        String(now.getMonth() + 1).padStart(2, '0') +
        String(now.getDate()).padStart(2, '0');
      // 4-digit random suffix; unique constraint not present, but collision risk is tiny.
      const suffix = String(Math.floor(1000 + Math.random() * 9000));
      const requestNumber = `REQ-${ymd}-${suffix}`;

      const request = await tx.supplyRequests.create({
        data: {
          ClinicID: clinicId,
          SupplierID: supplierId!,
          SupplyRequestStatusID: newStatus.SupplyRequestStatusID,
          SupplyRequestCreatedAt: now,
          SupplyRequestNumber: requestNumber,
        },
        select: { SupplyRequestID: true, SupplyRequestNumber: true },
      });

      // ---- Create items ----
      await tx.supplyRequestMaterials.createMany({
        data: payload.items.map((it) => ({
          SupplyRequestID: request.SupplyRequestID,
          MaterialID: Number(it.materialId),
          SupplyRequestPacksQuantity: Number(it.quantity),
          SupplyRequestPricePerPack: Number(it.price),
        })),
      });

      return { id: request.SupplyRequestID, number: request.SupplyRequestNumber };
    });
  }

  // ============================================================
  //   PUT /supply/requests/:id   (edit)
  // ============================================================
  async updateRequest(
    id: number,
    payload: {
      clinicId: number;
      supplierId?: number | null;
      newSupplier?: {
        name?: string;
        address?: string;
        phone?: string;
        country?: string;
        city?: string;
      } | null;
      items: Array<{ materialId: number; quantity: number; price: number }>;
    },
  ) {
    const requestId = Number(id);
    if (!requestId || Number.isNaN(requestId)) {
      throw new BadRequestException('Невірний id заявки');
    }

    // Validate items
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new BadRequestException('Заявка повинна містити хоча б одну позицію');
    }
    for (const [idx, it] of payload.items.entries()) {
      if (!it.materialId) throw new BadRequestException(`Позиція №${idx + 1}: не вказано матеріал`);
      if (!Number(it.quantity) || Number(it.quantity) <= 0) {
        throw new BadRequestException(`Позиція №${idx + 1}: кількість має бути > 0`);
      }
      if (Number(it.price) < 0 || it.price === undefined || it.price === null) {
        throw new BadRequestException(`Позиція №${idx + 1}: некоректна ціна`);
      }
    }

    // Load existing
    const existing = await this.prisma.supplyRequests.findUnique({
      where: { SupplyRequestID: requestId },
      include: {
        SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
        SupplyRequestMaterials: {
          select: {
            SupplyRequestMaterialsID: true,
            SupplyDeliveryMaterials: { select: { SupplyDeliveryMaterialsID: true } },
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Заявку не знайдено');

    const statusName = existing.SupplyRequestStatuses?.SupplyRequestStatusName || '';
    if (statusName === 'Виконано') {
      throw new ConflictException('Не можна редагувати виконану заявку');
    }
    if (statusName === 'Скасовано') {
      throw new ConflictException('Не можна редагувати скасовану заявку');
    }
    // If any items already have deliveries, refuse to rewrite — would orphan delivery rows.
    const hasDeliveries = (existing.SupplyRequestMaterials || []).some(
      (m) => (m.SupplyDeliveryMaterials || []).length > 0,
    );
    if (hasDeliveries) {
      throw new ConflictException(
        'Не можна редагувати заявку, по якій вже є поставки. Створіть нову заявку.',
      );
    }

    // Validate supplier
    let supplierId = payload.supplierId ? Number(payload.supplierId) : null;
    const ns = payload.newSupplier;
    if (!supplierId && !(ns && ns.name && ns.name.trim())) {
      throw new BadRequestException('Не вказано постачальника');
    }

    return this.prisma.$transaction(async (tx) => {
      // ---- Create supplier inline if needed ----
      if (!supplierId && ns) {
        supplierId = await this.resolveInlineSupplier(tx, ns);
      }

      // Update request header
      await tx.supplyRequests.update({
        where: { SupplyRequestID: requestId },
        data: {
          ClinicID: Number(payload.clinicId),
          SupplierID: supplierId!,
          UpdateDatetime: new Date(),
        },
      });

      // Replace items: delete old, insert new
      await tx.supplyRequestMaterials.deleteMany({
        where: { SupplyRequestID: requestId },
      });
      await tx.supplyRequestMaterials.createMany({
        data: payload.items.map((it) => ({
          SupplyRequestID: requestId,
          MaterialID: Number(it.materialId),
          SupplyRequestPacksQuantity: Number(it.quantity),
          SupplyRequestPricePerPack: Number(it.price),
        })),
      });

      return { id: requestId };
    });
  }

  // ============================================================
  //   PATCH /supply/requests/:id/cancel   (status -> "Скасовано")
  // ============================================================
  async cancelRequest(id: number) {
    const requestId = Number(id);
    if (!requestId || Number.isNaN(requestId)) {
      throw new BadRequestException('Невірний id заявки');
    }

    const existing = await this.prisma.supplyRequests.findUnique({
      where: { SupplyRequestID: requestId },
      include: {
        SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
      },
    });
    if (!existing) throw new NotFoundException('Заявку не знайдено');

    const statusName = existing.SupplyRequestStatuses?.SupplyRequestStatusName || '';
    if (statusName === 'Виконано') {
      throw new ConflictException(
        'Неможливо скасувати виконану заявку — це порушить цілісність даних бухгалтерії',
      );
    }
    if (statusName === 'Скасовано') {
      // Idempotent — already cancelled
      return { ok: true, id: requestId, statusName };
    }

    const cancelledStatus = await this.prisma.supplyRequestStatuses.findFirst({
      where: { SupplyRequestStatusName: 'Скасовано' },
      select: { SupplyRequestStatusID: true, SupplyRequestStatusName: true },
    });
    if (!cancelledStatus) {
      throw new BadRequestException('Статус "Скасовано" не налаштований у системі');
    }

    await this.prisma.supplyRequests.update({
      where: { SupplyRequestID: requestId },
      data: {
        SupplyRequestStatusID: cancelledStatus.SupplyRequestStatusID,
        UpdateDatetime: new Date(),
      },
    });

    return { ok: true, id: requestId, statusName: cancelledStatus.SupplyRequestStatusName };
  }

  // ============================================================
  //   POST /supply/deliveries   (register a new delivery)
  // ============================================================
  async createDelivery(payload: {
    // New shape (preferred)
    supplyRequestId?: number;
    deliveryDateTime?: string | Date;
    // Legacy shape (kept for back-compat)
    requestId?: number;
    deliveryNumber?: string;
    items: Array<{
      // New shape
      materialId?: number;
      receivedQuantity?: number;
      price?: number;
      // Legacy
      requestMaterialId?: number;
      quantity?: number;
    }>;
  }) {
    const requestId = Number(payload?.supplyRequestId ?? payload?.requestId);
    if (!requestId || Number.isNaN(requestId)) {
      throw new BadRequestException("Не вказано id заявки");
    }
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new BadRequestException('Поставка повинна містити хоча б одну позицію');
    }

    // ---- Load request + items + statuses ----
    const request = await this.prisma.supplyRequests.findUnique({
      where: { SupplyRequestID: requestId },
      include: {
        SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
        SupplyRequestMaterials: {
          select: {
            SupplyRequestMaterialsID: true,
            MaterialID: true,
            SupplyRequestPacksQuantity: true,
            SupplyDeliveryMaterials: {
              select: { SupplyDeliveryPacksQuantity: true },
            },
          },
        },
      },
    });
    if (!request) throw new NotFoundException('Заявку не знайдено');
    const statusName = request.SupplyRequestStatuses?.SupplyRequestStatusName || '';
    if (statusName === 'Виконано' || statusName === 'Скасовано') {
      throw new BadRequestException(
        'Cannot add a delivery to a completed or cancelled request',
      );
    }

    // Build helpers: requestMaterialId -> remainingBalance, materialId -> requestMaterialId
    const reqMaterials = request.SupplyRequestMaterials || [];
    const remainingByReqMatId = new Map<number, number>();
    const reqMatIdByMaterialId = new Map<number, number>();
    for (const m of reqMaterials) {
      const requested = Number(m.SupplyRequestPacksQuantity || 0);
      const delivered = (m.SupplyDeliveryMaterials || []).reduce(
        (s, d) => s + Number(d.SupplyDeliveryPacksQuantity || 0),
        0,
      );
      const remaining = Math.max(0, requested - delivered);
      remainingByReqMatId.set(m.SupplyRequestMaterialsID, remaining);
      if (m.MaterialID != null) {
        reqMatIdByMaterialId.set(m.MaterialID, m.SupplyRequestMaterialsID);
      }
    }

    // ---- Resolve items to {requestMaterialId, quantity} and validate ----
    type ResolvedItem = { requestMaterialId: number; quantity: number };
    const resolved: ResolvedItem[] = [];
    const seenReqMatIds = new Set<number>();

    for (const [idx, it] of payload.items.entries()) {
      const rawQty = Number(it.receivedQuantity ?? it.quantity);
      if (!rawQty || rawQty <= 0) {
        throw new BadRequestException(`Позиція №${idx + 1}: кількість має бути > 0`);
      }

      let reqMatId: number | undefined;
      if (it.requestMaterialId) {
        reqMatId = Number(it.requestMaterialId);
      } else if (it.materialId != null) {
        reqMatId = reqMatIdByMaterialId.get(Number(it.materialId));
      }
      if (!reqMatId) {
        throw new BadRequestException(
          `Позиція №${idx + 1}: матеріал не належить до заявки`,
        );
      }
      if (seenReqMatIds.has(reqMatId)) {
        throw new BadRequestException(
          `Позиція №${idx + 1}: матеріал зустрічається у поставці більше одного разу`,
        );
      }
      seenReqMatIds.add(reqMatId);

      const remaining = remainingByReqMatId.get(reqMatId);
      if (remaining == null) {
        throw new BadRequestException(
          `Позиція №${idx + 1}: матеріал не належить до заявки`,
        );
      }
      if (rawQty > remaining) {
        throw new BadRequestException(
          `Позиція №${idx + 1}: отримано (${rawQty}) перевищує залишок (${remaining})`,
        );
      }

      resolved.push({ requestMaterialId: reqMatId, quantity: rawQty });
    }

    // ---- Determine delivery date ----
    let deliveryDate = new Date();
    if (payload.deliveryDateTime) {
      const d = new Date(payload.deliveryDateTime);
      if (!isNaN(d.getTime())) deliveryDate = d;
    }

    return this.prisma.$transaction(async (tx) => {
      const ymd =
        deliveryDate.getFullYear().toString() +
        String(deliveryDate.getMonth() + 1).padStart(2, '0') +
        String(deliveryDate.getDate()).padStart(2, '0');
      const suffix = String(Math.floor(1000 + Math.random() * 9000));
      const deliveryNumber = (payload.deliveryNumber || '').trim() || `DEL-${ymd}-${suffix}`;

      const delivery = await tx.supplyDeliveries.create({
        data: {
          SupplyRequestID: requestId,
          SupplyDeliveryNumber: deliveryNumber,
          SupplyDeliveryDateTime: deliveryDate,
        },
        select: { SupplyDeliveryID: true, SupplyDeliveryNumber: true },
      });

      await tx.supplyDeliveryMaterials.createMany({
        data: resolved.map((it) => ({
          SupplyDeliveryID: delivery.SupplyDeliveryID,
          SupplyRequestMaterialsID: it.requestMaterialId,
          SupplyDeliveryPacksQuantity: it.quantity,
        })),
      });

      // ---- Auto-update request status based on cumulative delivery ----
      // Recompute remaining after this delivery (in-memory).
      const updatedRemaining = new Map(remainingByReqMatId);
      for (const it of resolved) {
        updatedRemaining.set(
          it.requestMaterialId,
          (updatedRemaining.get(it.requestMaterialId) || 0) - it.quantity,
        );
      }
      const allFulfilled = Array.from(updatedRemaining.values()).every((v) => v <= 0);
      const anyDelivered = reqMaterials.length > 0; // there is at least one delivery now

      const targetStatusName = allFulfilled ? 'Виконано' : (anyDelivered ? 'Частково' : statusName);
      if (targetStatusName && targetStatusName !== statusName) {
        const target = await tx.supplyRequestStatuses.findFirst({
          where: { SupplyRequestStatusName: targetStatusName },
          select: { SupplyRequestStatusID: true },
        });
        if (target) {
          await tx.supplyRequests.update({
            where: { SupplyRequestID: requestId },
            data: {
              SupplyRequestStatusID: target.SupplyRequestStatusID,
              UpdateDatetime: new Date(),
            },
          });
        }
      }

      return { id: delivery.SupplyDeliveryID, number: delivery.SupplyDeliveryNumber };
    });
  }

  // ============================================================
  //   PUT /supply/deliveries/:id   (edit a delivery)
  // ============================================================
  async updateDelivery(
    id: number,
    payload: {
      deliveryDateTime?: string | Date;
      items: Array<{
        materialId?: number;
        receivedQuantity?: number;
        // Legacy aliases
        requestMaterialId?: number;
        quantity?: number;
        supplyDeliveryMaterialsId?: number;
      }>;
    },
  ) {
    const deliveryId = Number(id);
    if (!deliveryId || Number.isNaN(deliveryId)) {
      throw new BadRequestException('Невірний id поставки');
    }
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new BadRequestException('Поставка повинна містити хоча б одну позицію');
    }

    // ---- Load delivery + parent request + all request materials (with deliveries) ----
    const delivery = await this.prisma.supplyDeliveries.findUnique({
      where: { SupplyDeliveryID: deliveryId },
      include: {
        SupplyDeliveryMaterials: {
          select: {
            SupplyDeliveryMaterialsID: true,
            SupplyRequestMaterialsID: true,
            SupplyDeliveryPacksQuantity: true,
          },
        },
        SupplyRequests: {
          include: {
            SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
            SupplyRequestMaterials: {
              select: {
                SupplyRequestMaterialsID: true,
                MaterialID: true,
                SupplyRequestPacksQuantity: true,
                SupplyDeliveryMaterials: {
                  select: {
                    SupplyDeliveryID: true,
                    SupplyDeliveryPacksQuantity: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!delivery) throw new NotFoundException('Поставку не знайдено');
    const request = delivery.SupplyRequests;
    if (!request) throw new NotFoundException('Заявку поставки не знайдено');

    const statusName = request.SupplyRequestStatuses?.SupplyRequestStatusName || '';
    if (statusName === 'Виконано' || statusName === 'Скасовано') {
      throw new ConflictException(
        'Неможливо редагувати поставку для виконаної або скасованої заявки',
      );
    }

    // Maps
    const reqMaterials = request.SupplyRequestMaterials || [];
    const reqMatIdByMaterialId = new Map<number, number>();
    // Effective remaining IGNORING this delivery (so we can replace its values)
    const remainingExclThisDelivery = new Map<number, number>();
    for (const m of reqMaterials) {
      const requested = Number(m.SupplyRequestPacksQuantity || 0);
      const deliveredOther = (m.SupplyDeliveryMaterials || [])
        .filter((d) => d.SupplyDeliveryID !== deliveryId)
        .reduce((s, d) => s + Number(d.SupplyDeliveryPacksQuantity || 0), 0);
      remainingExclThisDelivery.set(m.SupplyRequestMaterialsID, requested - deliveredOther);
      if (m.MaterialID != null) {
        reqMatIdByMaterialId.set(m.MaterialID, m.SupplyRequestMaterialsID);
      }
    }

    // Existing rows of this delivery, keyed by SupplyRequestMaterialsID
    const existingByReqMatId = new Map<number, { id: number; qty: number }>();
    for (const dm of delivery.SupplyDeliveryMaterials || []) {
      if (dm.SupplyRequestMaterialsID != null) {
        existingByReqMatId.set(dm.SupplyRequestMaterialsID, {
          id: dm.SupplyDeliveryMaterialsID,
          qty: Number(dm.SupplyDeliveryPacksQuantity || 0),
        });
      }
    }

    // ---- Resolve & validate incoming items ----
    type ResolvedItem = { requestMaterialId: number; quantity: number };
    const resolved: ResolvedItem[] = [];
    const seen = new Set<number>();

    for (const [idx, it] of payload.items.entries()) {
      const qty = Number(it.receivedQuantity ?? it.quantity);
      if (!qty || qty <= 0) {
        throw new BadRequestException(`Позиція №${idx + 1}: кількість має бути > 0`);
      }

      let reqMatId: number | undefined;
      if (it.requestMaterialId) {
        reqMatId = Number(it.requestMaterialId);
      } else if (it.materialId != null) {
        reqMatId = reqMatIdByMaterialId.get(Number(it.materialId));
      } else if (it.supplyDeliveryMaterialsId) {
        const found = (delivery.SupplyDeliveryMaterials || []).find(
          (d) => d.SupplyDeliveryMaterialsID === Number(it.supplyDeliveryMaterialsId),
        );
        reqMatId = found?.SupplyRequestMaterialsID ?? undefined;
      }
      if (!reqMatId) {
        throw new BadRequestException(`Позиція №${idx + 1}: матеріал не належить до заявки`);
      }
      if (seen.has(reqMatId)) {
        throw new BadRequestException(
          `Позиція №${idx + 1}: матеріал зустрічається у поставці більше одного разу`,
        );
      }
      seen.add(reqMatId);

      const cap = remainingExclThisDelivery.get(reqMatId);
      if (cap == null) {
        throw new BadRequestException(`Позиція №${idx + 1}: матеріал не належить до заявки`);
      }
      if (qty > cap) {
        throw new BadRequestException(
          `Позиція №${idx + 1}: отримано (${qty}) перевищує доступний залишок (${cap})`,
        );
      }
      resolved.push({ requestMaterialId: reqMatId, quantity: qty });
    }

    // ---- Determine new delivery date (optional) ----
    let newDate: Date | null = null;
    if (payload.deliveryDateTime) {
      const d = new Date(payload.deliveryDateTime);
      if (!isNaN(d.getTime())) newDate = d;
    }

    return this.prisma.$transaction(async (tx) => {
      // Update each existing row OR create new ones
      const incomingReqMatIds = new Set(resolved.map((r) => r.requestMaterialId));

      // 1. Delete existing rows that are no longer in the payload
      const toDeleteIds: number[] = [];
      for (const [reqMatId, ex] of existingByReqMatId.entries()) {
        if (!incomingReqMatIds.has(reqMatId)) toDeleteIds.push(ex.id);
      }
      if (toDeleteIds.length > 0) {
        await tx.supplyDeliveryMaterials.deleteMany({
          where: { SupplyDeliveryMaterialsID: { in: toDeleteIds } },
        });
      }

      // 2. Update or create
      for (const it of resolved) {
        const ex = existingByReqMatId.get(it.requestMaterialId);
        if (ex) {
          if (ex.qty !== it.quantity) {
            await tx.supplyDeliveryMaterials.update({
              where: { SupplyDeliveryMaterialsID: ex.id },
              data: {
                SupplyDeliveryPacksQuantity: it.quantity,
                UpdateDatetime: new Date(),
              },
            });
          }
        } else {
          await tx.supplyDeliveryMaterials.create({
            data: {
              SupplyDeliveryID: deliveryId,
              SupplyRequestMaterialsID: it.requestMaterialId,
              SupplyDeliveryPacksQuantity: it.quantity,
            },
          });
        }
      }

      // 3. Optionally update delivery datetime / touch UpdateDatetime
      await tx.supplyDeliveries.update({
        where: { SupplyDeliveryID: deliveryId },
        data: {
          ...(newDate ? { SupplyDeliveryDateTime: newDate } : {}),
          UpdateDatetime: new Date(),
        },
      });

      return { ok: true, id: deliveryId };
    });
  }

  // ============================================================
  //   DELETE /supply/deliveries/:id   (delete a delivery)
  // ============================================================
  async deleteDelivery(id: number) {
    const deliveryId = Number(id);
    if (!deliveryId || Number.isNaN(deliveryId)) {
      throw new BadRequestException('Невірний id поставки');
    }

    const delivery = await this.prisma.supplyDeliveries.findUnique({
      where: { SupplyDeliveryID: deliveryId },
      include: {
        SupplyRequests: {
          include: {
            SupplyRequestStatuses: { select: { SupplyRequestStatusName: true } },
          },
        },
      },
    });
    if (!delivery) throw new NotFoundException('Поставку не знайдено');

    const statusName =
      delivery.SupplyRequests?.SupplyRequestStatuses?.SupplyRequestStatusName || '';
    if (statusName === 'Виконано' || statusName === 'Скасовано') {
      throw new ConflictException(
        'Неможливо видалити поставку для виконаної або скасованої заявки',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Delete child SupplyDeliveryMaterials (DB triggers will revert stock)
      await tx.supplyDeliveryMaterials.deleteMany({
        where: { SupplyDeliveryID: deliveryId },
      });

      // 2. Delete the delivery itself (DB triggers recalc parent request totals/status)
      await tx.supplyDeliveries.delete({
        where: { SupplyDeliveryID: deliveryId },
      });

      return { ok: true, id: deliveryId };
    });
  }

  // ============================================================
  //   (legacy/internal) hard delete — no longer exposed via API
  // ============================================================
  private async _hardDeleteRequest(id: number) {
    const requestId = Number(id);
    return this.prisma.$transaction(async (tx) => {
      // 1. Find all SupplyRequestMaterials for this request
      const reqMaterials = await tx.supplyRequestMaterials.findMany({
        where: { SupplyRequestID: requestId },
        select: { SupplyRequestMaterialsID: true },
      });
      const reqMaterialIds = reqMaterials.map((m) => m.SupplyRequestMaterialsID);

      if (reqMaterialIds.length > 0) {
        // 2. Cascade-delete delivery items pointing to these request materials,
        //    then any deliveries that became empty (FK safety for non-completed
        //    requests that may still have partial deliveries linked).
        const deliveryMaterialIds = await tx.supplyDeliveryMaterials.findMany({
          where: { SupplyRequestMaterialsID: { in: reqMaterialIds } },
          select: { SupplyDeliveryID: true },
        });
        const affectedDeliveryIds = Array.from(
          new Set(deliveryMaterialIds.map((d) => d.SupplyDeliveryID).filter((v): v is number => v != null)),
        );

        await tx.supplyDeliveryMaterials.deleteMany({
          where: { SupplyRequestMaterialsID: { in: reqMaterialIds } },
        });

        if (affectedDeliveryIds.length > 0) {
          // Drop deliveries that no longer have any items
          const stillHave = await tx.supplyDeliveryMaterials.findMany({
            where: { SupplyDeliveryID: { in: affectedDeliveryIds } },
            select: { SupplyDeliveryID: true },
          });
          const stillHaveSet = new Set(stillHave.map((d) => d.SupplyDeliveryID));
          const emptyDeliveryIds = affectedDeliveryIds.filter((id) => !stillHaveSet.has(id));
          if (emptyDeliveryIds.length > 0) {
            await tx.supplyDeliveries.deleteMany({
              where: { SupplyDeliveryID: { in: emptyDeliveryIds } },
            });
          }
        }

        // 3. Delete request materials
        await tx.supplyRequestMaterials.deleteMany({
          where: { SupplyRequestID: requestId },
        });
      }

      // 4. Delete the request itself
      await tx.supplyRequests.delete({
        where: { SupplyRequestID: requestId },
      });

      return { ok: true, id: requestId };
    });
  }

  // ============================================================
  //   PRIVATE: find-or-create country + city, then create supplier
  // ============================================================
  /**
   * Resolves a new-supplier payload to a real SupplierID.
   *
   * Strategy (all inside the caller's transaction `tx`):
   *   Country — case-insensitive match; create if absent.
   *   City    — case-insensitive match scoped to resolved country;
   *             create if absent (same city name can exist in different
   *             countries, so we scope by CountryID).
   *   Supplier — always created fresh (inline path is only taken when
   *              the user explicitly typed a new name).
   */
  private async resolveInlineSupplier(
    tx: Omit<
      import('@prisma/client').PrismaClient,
      '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
    >,
    ns: {
      name?: string;
      address?: string;
      phone?: string;
      country?: string;
      city?: string;
    },
  ): Promise<number> {
    let cityId: number | null = null;
    const countryName = (ns.country || '').trim();
    const cityName    = (ns.city    || '').trim();

    if (cityName) {
      let countryId: number | null = null;

      if (countryName) {
        // SQL Server CI_AS collation makes string comparisons case-insensitive by default.
        const existingCountry = await tx.countries.findFirst({
          where: { CountryName: countryName },
          select: { CountryID: true },
        });
        const country = existingCountry
          ?? await tx.countries.create({
              data:   { CountryName: countryName },
              select: { CountryID: true },
            });
        countryId = country.CountryID;
      }

      // Scope city lookup to the resolved country so "Kyiv (UA)"
      // and "Kyiv (PL)" remain separate rows.
      const existingCity = await tx.cities.findFirst({
        where: {
          CityName: cityName,
          ...(countryId != null ? { CountryID: countryId } : {}),
        },
        select: { CityID: true },
      });
      cityId = existingCity
        ? existingCity.CityID
        : (await tx.cities.create({
            data:   { CityName: cityName, CountryID: countryId },
            select: { CityID: true },
          })).CityID;
    }

    const supplier = await tx.suppliers.create({
      data: {
        SupplierName:    (ns.name    || '').trim(),
        SupplierAddress: (ns.address || '').trim() || null,
        SupplierPhone:   (ns.phone   || '').trim() || null,
        CityID: cityId,
      },
      select: { SupplierID: true },
    });
    return supplier.SupplierID;
  }
}
