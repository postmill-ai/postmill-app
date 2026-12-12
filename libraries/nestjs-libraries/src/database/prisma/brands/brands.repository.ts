import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { BrandProfileWrite, pickBrandProfileWrite } from '@postmill-ai/nestjs-libraries/brands/brand-kit';

@Injectable()
export class BrandsRepository {
  constructor(
    private _aiBrandProfile: PrismaRepository<'aIBrandProfile'>,
    private _brandHashtagSet: PrismaRepository<'brandHashtagSet'>,
    private _transaction: PrismaTransaction,
  ) {}

  getBrands(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findMany({
      where: { organizationId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  }

  getBrandSummaries(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findMany({
      where: { organizationId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      include: {
        _count: {
          select: {
            designTemplates: { where: { deletedAt: null } },
          },
        },
      },
    });
  }

  getBrand(organizationId: string, brandId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { id: brandId, organizationId },
    });
  }

  getDefaultBrand(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { organizationId, isDefault: true },
    });
  }

  getFirstBrand(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
    });
  }

  countBrands(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.count({
      where: { organizationId },
    });
  }

  createBrand(organizationId: string, data: BrandProfileWrite & { name: string }) {
    const values = pickBrandProfileWrite(data);
    return this._aiBrandProfile.model.aIBrandProfile.create({
      data: {
        ...values,
        organizationId,
        platformInstructions: values.platformInstructions || {},
        languageProfiles: values.languageProfiles ?? {},
        enabled: values.enabled ?? true,
        isDefault: values.isDefault ?? false,
        logoFileIds: values.logoFileIds ?? [],
        palette: values.palette ?? [],
        fontFamilies: values.fontFamilies ?? [],
        preferredFormats: values.preferredFormats ?? [],
        assets: values.assets ?? [],
        enforcement: values.enforcement ?? {},
      },
    });
  }

  async updateBrand(
    organizationId: string,
    brandId: string,
    data: BrandProfileWrite,
  ) {
    const brand = await this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { id: brandId, organizationId },
    });
    if (!brand) return null;
    return this._aiBrandProfile.model.aIBrandProfile.update({
      where: { id: brandId, organizationId },
      data: pickBrandProfileWrite(data),
    });
  }

  async deleteBrand(organizationId: string, brandId: string) {
    const brand = await this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { id: brandId, organizationId },
    });
    if (!brand) return null;
    return this._aiBrandProfile.model.aIBrandProfile.delete({
      where: { id: brandId, organizationId },
    });
  }

  async unsetDefaultBrand(organizationId: string) {
    await this._aiBrandProfile.model.aIBrandProfile.updateMany({
      where: { organizationId, isDefault: true },
      data: { isDefault: false },
    });
  }

  async setBrandAsDefault(organizationId: string, brandId: string) {
    const brand = await this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { id: brandId, organizationId },
    });
    if (!brand) return null;
    await this._aiBrandProfile.model.aIBrandProfile.updateMany({
      where: { organizationId, isDefault: true },
      data: { isDefault: false },
    });
    return this._aiBrandProfile.model.aIBrandProfile.update({
      where: { id: brandId, organizationId },
      data: { isDefault: true },
    });
  }

  listHashtagSets(organizationId: string, brandProfileId: string) {
    return this._brandHashtagSet.model.brandHashtagSet.findMany({
      where: { organizationId, brandProfileId },
      orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
    });
  }

  countHashtagSets(organizationId: string, brandProfileId: string) {
    return this._brandHashtagSet.model.brandHashtagSet.count({
      where: { organizationId, brandProfileId },
    });
  }

  createHashtagSet(
    organizationId: string,
    brandProfileId: string,
    data: { name: string; hashtags: string[] }
  ) {
    return this._brandHashtagSet.model.brandHashtagSet.create({
      data: { organizationId, brandProfileId, ...data },
    });
  }

  async updateHashtagSet(
    organizationId: string,
    brandProfileId: string,
    id: string,
    data: { name: string; hashtags: string[] }
  ) {
    const existing = await this._brandHashtagSet.model.brandHashtagSet.findFirst({
      where: { id, organizationId, brandProfileId },
    });
    if (!existing) return null;
    return this._brandHashtagSet.model.brandHashtagSet.update({
      where: { id },
      data,
    });
  }

  async deleteHashtagSet(
    organizationId: string,
    brandProfileId: string,
    id: string
  ) {
    const existing = await this._brandHashtagSet.model.brandHashtagSet.findFirst({
      where: { id, organizationId, brandProfileId },
    });
    if (!existing) return null;
    return this._brandHashtagSet.model.brandHashtagSet.delete({ where: { id } });
  }

  private async _brandForFontsWith(
    client: Pick<Prisma.TransactionClient, 'aIBrandProfile'>,
    organizationId: string,
    brandId?: string | null,
  ) {
    if (brandId) {
      return client.aIBrandProfile.findFirst({
        where: { id: brandId, organizationId },
      });
    }
    if (brandId === null) return null;
    return (
      (await client.aIBrandProfile.findFirst({
        where: { organizationId, isDefault: true },
      })) ||
      (await client.aIBrandProfile.findFirst({
        where: { organizationId },
        orderBy: { createdAt: 'asc' },
      }))
    );
  }

  private _brandForFonts(organizationId: string, brandId?: string | null) {
    return this._brandForFontsWith(
      this._aiBrandProfile.model,
      organizationId,
      brandId,
    );
  }

  /**
   * Font entries are a JSON array, so every add/remove is a read-modify-write.
   * Serialize those writes through the organization row: two requests can
   * otherwise persist arrays read before the other committed, dropping one
   * font or restoring one that was just removed. The lock also covers the
   * first-upload case where concurrent requests would each create a default
   * brand and split the fonts across two profiles.
   */
  private async _lockFontWrites(
    tx: Prisma.TransactionClient,
    organizationId: string,
  ) {
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;
  }

  async getCustomFonts(organizationId: string, brandId?: string | null) {
    if (brandId === null) {
      const brands = await this.getBrands(organizationId);
      const faces = new Map<string, any>();
      for (const brand of brands) {
        const fonts = Array.isArray(brand.customFonts) ? brand.customFonts as any[] : [];
        for (const font of fonts) {
          for (const weight of font.weights?.length ? font.weights : [400]) {
            const key = `${(font.family || '').toLowerCase()}|${weight}|${font.italic ? 'i' : 'n'}`;
            if (!faces.has(key)) faces.set(key, { ...font, weights: [weight] });
          }
        }
      }
      return [...faces.values()];
    }
    const brand = await this._brandForFonts(organizationId, brandId);
    if (!brand) return [];
    const fonts = brand.customFonts as any[] | null;
    return Array.isArray(fonts) ? fonts : [];
  }

  async addCustomFont(
    organizationId: string,
    font: { family: string; fileId: string; path: string; weights: number[]; italic?: boolean; serverRender?: boolean },
    brandId?: string,
  ) {
    return this._transaction.model.$transaction(async (tx) => {
      await this._lockFontWrites(tx, organizationId);
      let brand = await this._brandForFontsWith(tx, organizationId, brandId);
      if (!brand) {
        if (brandId) throw new NotFoundException('Brand not found');
        // Fonts live on the org's default profile — an org with zero profiles
        // used to get a silent no-op here (the upload "succeeded" and vanished).
        // Create the default profile, named like the AI-settings upsert does.
        brand = await tx.aIBrandProfile.create({
          data: { organizationId, name: 'Default Brand', isDefault: true },
        });
      }
      // Identity is (family, weight, italic), not the row. Re-uploading a weight
      // used to append a second entry for it, and which of the two the renderers
      // picked depended on iteration order — the new file replaces the old one.
      const key = (f: { family?: string; weights?: number[]; italic?: boolean }) =>
        `${(f.family || '').toLowerCase()}|${f.weights?.[0] ?? 400}|${f.italic ? 'i' : 'n'}`;
      const existing = ((brand.customFonts as any[]) || []).filter(
        (f: any) => key(f) !== key(font)
      );
      existing.push(font);
      await tx.aIBrandProfile.update({
        where: { id: brand.id, organizationId },
        data: { customFonts: existing },
      });
      return existing;
    });
  }

  async removeCustomFont(organizationId: string, fileId: string, brandId?: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await this._lockFontWrites(tx, organizationId);
      const brand = await this._brandForFontsWith(tx, organizationId, brandId);
      if (!brand) return [];
      const existing = (brand.customFonts as any[]) || [];
      const next = existing.filter((f: any) => f.fileId !== fileId);
      await tx.aIBrandProfile.update({
        where: { id: brand.id, organizationId },
        data: { customFonts: next },
      });
      return next;
    });
  }
}
