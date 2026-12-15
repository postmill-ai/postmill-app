import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { BrandProfileWrite, pickBrandProfileWrite } from '@postmill-ai/nestjs-libraries/brands/brand-kit';
import { MAX_HASHTAG_SETS_PER_BRAND } from '@postmill-ai/helpers/utils/hashtags';

// Stable ordering for every "the default" / "the first" pick. Without the id
// tiebreaker two rows created in the same millisecond resolve arbitrarily.
const BRAND_ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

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
      orderBy: [{ isDefault: 'desc' as const }, ...BRAND_ORDER],
    });
  }

  getBrandSummaries(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findMany({
      where: { organizationId },
      orderBy: [{ isDefault: 'desc' as const }, ...BRAND_ORDER],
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
      orderBy: BRAND_ORDER,
    });
  }

  getFirstBrand(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { organizationId },
      orderBy: BRAND_ORDER,
    });
  }

  countBrands(organizationId: string) {
    return this._aiBrandProfile.model.aIBrandProfile.count({
      where: { organizationId },
    });
  }

  /**
   * Run a brand-default transition in one transaction that first locks the owning
   * Organization row (`FOR UPDATE`). Every writer that can move the default takes
   * that same lock, so transitions for one org serialize instead of interleaving
   * their clear/set steps. AIBrandProfile has no DB-level "one default per org"
   * constraint (Prisma cannot model a partial unique index), so this lock is the
   * invariant's enforcement point.
   */
  private _serialized<T>(
    organizationId: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this._transaction.model.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
        return work(tx);
      },
      { maxWait: 15_000, timeout: 15_000 },
    );
  }

  private async _createBrandLocked(
    tx: Prisma.TransactionClient,
    organizationId: string,
    data: BrandProfileWrite & { name: string },
  ) {
    const values = pickBrandProfileWrite(data);
    const existingDefault = await tx.aIBrandProfile.findFirst({
      where: { organizationId, isDefault: true },
      select: { id: true },
    });
    return tx.aIBrandProfile.create({
      data: {
        ...values,
        organizationId,
        platformInstructions: values.platformInstructions || {},
        languageProfiles: values.languageProfiles ?? {},
        enabled: values.enabled ?? true,
        // The transition owns isDefault: a brand created while the org has no
        // default becomes it, otherwise the caller cannot mint a second default.
        isDefault: !existingDefault,
        logoFileIds: values.logoFileIds ?? [],
        palette: values.palette ?? [],
        fontFamilies: values.fontFamilies ?? [],
        preferredFormats: values.preferredFormats ?? [],
        assets: values.assets ?? [],
        enforcement: values.enforcement ?? {},
      },
    });
  }

  /** Keep the earliest default (or `preferredId`) and demote any legacy duplicates. */
  private async _collapseDuplicateDefaults(
    tx: Prisma.TransactionClient,
    organizationId: string,
    preferredId?: string,
  ) {
    const defaults = await tx.aIBrandProfile.findMany({
      where: { organizationId, isDefault: true },
      orderBy: BRAND_ORDER,
      select: { id: true },
    });
    const keepId = preferredId && defaults.some((brand) => brand.id === preferredId)
      ? preferredId
      : defaults[0]?.id;
    if (!keepId || defaults.length < 2) return;
    await tx.aIBrandProfile.updateMany({
      where: { organizationId, isDefault: true, id: { not: keepId } },
      data: { isDefault: false },
    });
  }

  /** An org that still has brands must leave every transition with a default. */
  private async _promoteFirstBrandIfNoDefault(
    tx: Prisma.TransactionClient,
    organizationId: string,
  ) {
    const existingDefault = await tx.aIBrandProfile.findFirst({
      where: { organizationId, isDefault: true },
      select: { id: true },
    });
    if (existingDefault) {
      await this._collapseDuplicateDefaults(tx, organizationId);
      return;
    }
    const first = await tx.aIBrandProfile.findFirst({
      where: { organizationId },
      orderBy: BRAND_ORDER,
      select: { id: true },
    });
    if (!first) return;
    await tx.aIBrandProfile.update({
      where: { id: first.id, organizationId },
      data: { isDefault: true },
    });
  }

  createBrand(organizationId: string, data: BrandProfileWrite & { name: string }) {
    return this._serialized(organizationId, async (tx) => {
      const brand = await this._createBrandLocked(tx, organizationId, data);
      await this._collapseDuplicateDefaults(tx, organizationId);
      return brand;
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
    // Default flips go through setBrandAsDefault (or a create) so they take the
    // org lock; a plain update must never mint a second default.
    const { isDefault: _ignored, ...values } = pickBrandProfileWrite(data);
    return this._aiBrandProfile.model.aIBrandProfile.update({
      where: { id: brandId, organizationId },
      data: values,
    });
  }

  async deleteBrand(organizationId: string, brandId: string) {
    return this._serialized(organizationId, async (tx) => {
      const brand = await tx.aIBrandProfile.findFirst({
        where: { id: brandId, organizationId },
      });
      if (!brand) return null;
      const deleted = await tx.aIBrandProfile.delete({
        where: { id: brandId, organizationId },
      });
      // Deleting the default (or a legacy org that had none) promotes the
      // earliest survivor in the same transaction, so callers never observe a
      // default-less org and a failed transition rolls the delete back.
      await this._promoteFirstBrandIfNoDefault(tx, organizationId);
      return deleted;
    });
  }

  async unsetDefaultBrand(organizationId: string) {
    await this._aiBrandProfile.model.aIBrandProfile.updateMany({
      where: { organizationId, isDefault: true },
      data: { isDefault: false },
    });
  }

  setBrandAsDefault(organizationId: string, brandId: string) {
    return this._serialized(organizationId, async (tx) => {
      const brand = await tx.aIBrandProfile.findFirst({
        where: { id: brandId, organizationId },
        select: { id: true },
      });
      if (!brand) return null;
      // Clear every other default before setting the target; never clear the
      // target itself, so there is no zero-default window even inside the tx.
      await tx.aIBrandProfile.updateMany({
        where: { organizationId, isDefault: true, id: { not: brandId } },
        data: { isDefault: false },
      });
      return tx.aIBrandProfile.update({
        where: { id: brandId, organizationId },
        data: { isDefault: true },
      });
    });
  }

  upsertDefaultBrand(
    organizationId: string,
    data: BrandProfileWrite & { name?: string },
  ) {
    return this._serialized(organizationId, async (tx) => {
      const existing = await tx.aIBrandProfile.findFirst({
        where: { organizationId, isDefault: true },
        orderBy: BRAND_ORDER,
      });
      if (existing) {
        await this._collapseDuplicateDefaults(tx, organizationId, existing.id);
        const { isDefault: _ignored, ...values } = pickBrandProfileWrite(data);
        return tx.aIBrandProfile.update({
          where: { id: existing.id, organizationId },
          data: values,
        });
      }
      const brand = await this._createBrandLocked(tx, organizationId, {
        ...data,
        name: data.name || 'Default Brand',
      });
      await this._collapseDuplicateDefaults(tx, organizationId);
      return brand;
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

  async createHashtagSet(
    organizationId: string,
    brandProfileId: string,
    data: { name: string; hashtags: string[] }
  ) {
    let attempt = 0;
    while (true) {
      try {
        return await this._transaction.model.$transaction(async (tx) => {
          const count = await tx.brandHashtagSet.count({
            where: { organizationId, brandProfileId },
          });
          if (count >= MAX_HASHTAG_SETS_PER_BRAND) {
            throw new BadRequestException(
              `A brand can have at most ${MAX_HASHTAG_SETS_PER_BRAND} hashtag sets`
            );
          }
          return tx.brandHashtagSet.create({
            data: { organizationId, brandProfileId, ...data },
          });
        }, { isolationLevel: 'Serializable' });
      } catch (error) {
        if ((error as { code?: string })?.code !== 'P2034' || attempt === 4) throw error;
        attempt++;
      }
    }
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
        orderBy: BRAND_ORDER,
      })) ||
      (await client.aIBrandProfile.findFirst({
        where: { organizationId },
        orderBy: BRAND_ORDER,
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
    return this._serialized(organizationId, async (tx) => {
      let brand = await this._brandForFontsWith(tx, organizationId, brandId);
      if (!brand) {
        if (brandId) throw new NotFoundException('Brand not found');
        // Fonts live on the org's default profile — an org with zero profiles
        // used to get a silent no-op here (the upload "succeeded" and vanished).
        // Create the default profile inside this transaction so concurrent first
        // uploads cannot each mint one.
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
    return this._serialized(organizationId, async (tx) => {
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
