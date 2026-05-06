import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service';

export interface GetInventoryStockParams {
  clinicId: number;
  page?: number;
  limit?: number;
  search?: string;
  stockMin?: number;
  stockMax?: number;
  categoryId?: number;
  manufacturer?: string;
}

export interface MaterialPayload {
  article?: string;
  name?: string;
  description?: string;
  packQuantity?: number;
  packagingTypeId?: number;
  manufacturerId?: number;
  categoryId?: number;
  baseUnitId?: number;
}

export interface CreateMaterialPayload extends MaterialPayload {
  clinicId: number;
  initialQuantity?: number;
}

@Injectable()
export class InventoryService {
  constructor(private readonly prisma: PrismaService) {}

  // ============================================================
  //   GET /inventory/stock
  // ============================================================
  async getStock(params: GetInventoryStockParams) {
    const clinicId = Number(params.clinicId);
    if (!clinicId || Number.isNaN(clinicId)) {
      throw new BadRequestException("clinicId є обов'язковим");
    }

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(params.limit) || 10));
    const skip = (page - 1) * limit;

    const search = (params.search || '').trim();
    const stockMin = params.stockMin !== undefined && params.stockMin !== null && !Number.isNaN(Number(params.stockMin))
      ? Number(params.stockMin)
      : undefined;
    const stockMax = params.stockMax !== undefined && params.stockMax !== null && !Number.isNaN(Number(params.stockMax))
      ? Number(params.stockMax)
      : undefined;
    const categoryId = params.categoryId ? Number(params.categoryId) : undefined;
    const manufacturer = (params.manufacturer || '').trim();

    // ---- WHERE ----
    const where: any = { ClinicID: clinicId };

    if (stockMin !== undefined || stockMax !== undefined) {
      where.ClinicMaterialQuantityOnHand = {};
      if (stockMin !== undefined) where.ClinicMaterialQuantityOnHand.gte = stockMin;
      if (stockMax !== undefined) where.ClinicMaterialQuantityOnHand.lte = stockMax;
    }

    const materialFilter: any = {};
    if (search) {
      materialFilter.OR = [
        { MaterialName: { contains: search } },
        { MaterialArticle: { contains: search } },
      ];
    }
    if (categoryId) materialFilter.MaterialCategoryID = categoryId;
    if (manufacturer) {
      materialFilter.MaterialManufacturer = {
        MaterialManufacturerName: { contains: manufacturer },
      };
    }
    if (Object.keys(materialFilter).length > 0) {
      where.Materials = materialFilter;
    }

    // ---- DATA + COUNT ----
    const [rows, totalCount] = await Promise.all([
      this.prisma.clinicMaterialStock.findMany({
        where,
        skip,
        take: limit,
        orderBy: { ClinicMaterialStockID: 'asc' },
        include: {
          Materials: {
            include: {
              MaterialCategories: true,
              MaterialBaseUnit: true,
              MaterialManufacturer: true,
              MaterialPackagingType: true,
              SupplyRequestMaterials: {
                select: { SupplyRequestPricePerPack: true },
              },
            },
          },
        },
      }),
      this.prisma.clinicMaterialStock.count({ where }),
    ]);

    const calcAvgPrice = (prices: any[]): number => {
      const valid = (prices || [])
        .map(p => Number(p?.SupplyRequestPricePerPack || 0))
        .filter(p => p > 0);
      if (!valid.length) return 0;
      return valid.reduce((a, b) => a + b, 0) / valid.length;
    };

    const items = rows.map((s) => {
      const m: any = s.Materials;
      const avgPrice = calcAvgPrice(m?.SupplyRequestMaterials);
      return {
        id: s.ClinicMaterialStockID,
        materialId: m?.MaterialID ?? null,
        article: m?.MaterialArticle || '',
        name: m?.MaterialName || '',
        description: m?.MaterialDescription || '',
        packQuantity: m?.MaterialPackQuantity ?? 0,
        packFormat: m?.MaterialPackagingType?.MaterialPackagingTypeName || '',
        categoryId: m?.MaterialCategoryID ?? null,
        categoryName: m?.MaterialCategories?.MaterialCategoryName || '',
        baseUnitId: m?.MaterialBaseUnitID ?? null,
        unitOfMeasure: m?.MaterialBaseUnit?.MaterialBaseUnitName || '',
        quantityOnHand: Number(s.ClinicMaterialQuantityOnHand || 0),
        manufacturerId: m?.MaterialManufacturerID ?? null,
        manufacturer: m?.MaterialManufacturer?.MaterialManufacturerName || '',
        packagingTypeId: m?.MaterialPackagingTypeID ?? null,
        avgPricePerPack: Math.round(avgPrice * 100) / 100,
      };
    });

    // ============================================================
    //   STATS (для віджетів знизу) — рахуємо по ВСІЙ клініці
    // ============================================================
    // Поточний місяць (UTC)
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    // Останні 30 днів
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);

    const [totalUniqueItems, allStockForValue, usageAgg, deliveriesLast30Days] = await Promise.all([
      this.prisma.clinicMaterialStock.count({ where: { ClinicID: clinicId } }),

      this.prisma.clinicMaterialStock.findMany({
        where: { ClinicID: clinicId },
        select: {
          ClinicMaterialQuantityOnHand: true,
          Materials: {
            select: {
              SupplyRequestMaterials: { select: { SupplyRequestPricePerPack: true } },
            },
          },
        },
      }),

      // Витрачено матеріалів за поточний місяць
      this.prisma.materialUsage.aggregate({
        _sum: { MaterialQuantityUsed: true },
        where: {
          MaterialUsageDateTime: { gte: monthStart },
          ClinicMaterialStock: { ClinicID: clinicId },
        },
      }),

      // Поставки за останні 30 днів
      this.prisma.supplyDeliveries.count({
        where: {
          SupplyDeliveryDateTime: { gte: thirtyDaysAgo },
          SupplyRequests: { ClinicID: clinicId },
        },
      }),
    ]);

    const totalValue = allStockForValue.reduce((sum, s) => {
      const avg = calcAvgPrice(s.Materials?.SupplyRequestMaterials || []);
      return sum + Number(s.ClinicMaterialQuantityOnHand || 0) * avg;
    }, 0);

    const usedThisMonth = Number(usageAgg._sum.MaterialQuantityUsed || 0);

    return {
      items,
      pagination: {
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / limit)),
        currentPage: page,
        limit,
      },
      stats: {
        totalUniqueItems,
        usedThisMonth: Math.round(usedThisMonth * 1000) / 1000,
        deliveriesLast30Days,
        totalValue: Math.round(totalValue * 100) / 100,
      },
    };
  }

  // ============================================================
  //   ДОПОМІЖНІ ЕНДПОЇНТИ ДЛЯ ФІЛЬТРІВ
  // ============================================================
  async getCategories() {
    const cats = await this.prisma.materialCategories.findMany({
      orderBy: { MaterialCategoryName: 'asc' },
      select: { MaterialCategoryID: true, MaterialCategoryName: true },
    });
    return cats.map(c => ({ id: c.MaterialCategoryID, name: c.MaterialCategoryName || '' }));
  }

  async getManufacturers() {
    const mfs = await this.prisma.materialManufacturer.findMany({
      orderBy: { MaterialManufacturerName: 'asc' },
      select: {
        MaterialManufacturerID: true,
        MaterialManufacturerName: true,
        CountryID: true,
        Countries: { select: { CountryName: true } },
      },
    });
    return mfs.map(m => ({
      id: m.MaterialManufacturerID,
      name: m.MaterialManufacturerName || '',
      countryId: m.CountryID ?? null,
      countryName: m.Countries?.CountryName || '',
    }));
  }

  async getPackagingTypes() {
    const rows = await this.prisma.materialPackagingType.findMany({
      orderBy: { MaterialPackagingTypeName: 'asc' },
      select: { MaterialPackagingTypeID: true, MaterialPackagingTypeName: true },
    });
    return rows.map(r => ({ id: r.MaterialPackagingTypeID, name: r.MaterialPackagingTypeName || '' }));
  }

  async getBaseUnits() {
    const rows = await this.prisma.materialBaseUnit.findMany({
      orderBy: { MaterialBaseUnitName: 'asc' },
      select: { MaterialBaseUnitID: true, MaterialBaseUnitName: true },
    });
    return rows.map(r => ({ id: r.MaterialBaseUnitID, name: r.MaterialBaseUnitName || '' }));
  }

  // ============================================================
  //   CRUD: Materials
  // ============================================================
  async createMaterial(payload: CreateMaterialPayload) {
    const clinicId = Number(payload.clinicId);
    if (!clinicId || Number.isNaN(clinicId)) {
      throw new BadRequestException("clinicId є обов'язковим");
    }
    if (!payload.name || !String(payload.name).trim()) {
      throw new BadRequestException('Назва матеріалу є обовʼязковою');
    }

    const initialQuantity = Number(payload.initialQuantity ?? 0);

    return this.prisma.$transaction(async (tx) => {
      const material = await tx.materials.create({
        data: {
          MaterialName: payload.name?.trim() ?? null,
          MaterialArticle: payload.article?.trim() || null,
          MaterialDescription: payload.description?.trim() || null,
          MaterialPackQuantity: payload.packQuantity != null ? Number(payload.packQuantity) : null,
          MaterialPackagingTypeID: payload.packagingTypeId ? Number(payload.packagingTypeId) : null,
          MaterialManufacturerID: payload.manufacturerId ? Number(payload.manufacturerId) : null,
          MaterialCategoryID: payload.categoryId ? Number(payload.categoryId) : null,
          MaterialBaseUnitID: payload.baseUnitId ? Number(payload.baseUnitId) : null,
        },
      });

      const stock = await tx.clinicMaterialStock.create({
        data: {
          ClinicID: clinicId,
          MaterialID: material.MaterialID,
          ClinicMaterialQuantityOnHand: initialQuantity,
        },
      });

      return {
        materialId: material.MaterialID,
        clinicMaterialStockId: stock.ClinicMaterialStockID,
      };
    });
  }

  async updateMaterial(id: number, payload: MaterialPayload) {
    const materialId = Number(id);
    if (!materialId || Number.isNaN(materialId)) {
      throw new BadRequestException('Невірний id матеріалу');
    }

    const existing = await this.prisma.materials.findUnique({
      where: { MaterialID: materialId },
    });
    if (!existing) throw new NotFoundException('Матеріал не знайдено');

    const data: any = { UpdateDatetime: new Date() };
    if (payload.name !== undefined) data.MaterialName = payload.name?.trim() || null;
    if (payload.article !== undefined) data.MaterialArticle = payload.article?.trim() || null;
    if (payload.description !== undefined) data.MaterialDescription = payload.description?.trim() || null;
    if (payload.packQuantity !== undefined)
      data.MaterialPackQuantity = payload.packQuantity != null ? Number(payload.packQuantity) : null;
    if (payload.packagingTypeId !== undefined)
      data.MaterialPackagingTypeID = payload.packagingTypeId ? Number(payload.packagingTypeId) : null;
    if (payload.manufacturerId !== undefined)
      data.MaterialManufacturerID = payload.manufacturerId ? Number(payload.manufacturerId) : null;
    if (payload.categoryId !== undefined)
      data.MaterialCategoryID = payload.categoryId ? Number(payload.categoryId) : null;
    if (payload.baseUnitId !== undefined)
      data.MaterialBaseUnitID = payload.baseUnitId ? Number(payload.baseUnitId) : null;

    await this.prisma.materials.update({
      where: { MaterialID: materialId },
      data,
    });

    return { materialId, ok: true };
  }

  async deleteMaterial(id: number) {
    const materialId = Number(id);
    if (!materialId || Number.isNaN(materialId)) {
      throw new BadRequestException('Невірний id матеріалу');
    }

    const existing = await this.prisma.materials.findUnique({
      where: { MaterialID: materialId },
      select: { MaterialID: true },
    });
    if (!existing) throw new NotFoundException('Матеріал не знайдено');

    // Перевірка історії руху матеріалу
    const stockIds = await this.prisma.clinicMaterialStock.findMany({
      where: { MaterialID: materialId },
      select: { ClinicMaterialStockID: true },
    });
    const stockIdList = stockIds.map(s => s.ClinicMaterialStockID);

    const [usageCount, deliveryCount, supplyReqCount] = await Promise.all([
      stockIdList.length
        ? this.prisma.materialUsage.count({ where: { ClinicMaterialStockID: { in: stockIdList } } })
        : Promise.resolve(0),
      stockIdList.length
        ? this.prisma.supplyDeliveryMaterials.count({ where: { ClinicMaterialStockID: { in: stockIdList } } })
        : Promise.resolve(0),
      this.prisma.supplyRequestMaterials.count({ where: { MaterialID: materialId } }),
    ]);

    if (usageCount > 0 || deliveryCount > 0 || supplyReqCount > 0) {
      throw new ConflictException(
        'Неможливо видалити матеріал: існує історія руху (використання, поставки або заявки).',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      if (stockIdList.length) {
        await tx.clinicMaterialStock.deleteMany({
          where: { ClinicMaterialStockID: { in: stockIdList } },
        });
      }
      await tx.materials.delete({ where: { MaterialID: materialId } });
    });

    return { ok: true, materialId };
  }
}
