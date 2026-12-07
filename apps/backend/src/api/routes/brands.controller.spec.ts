import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException, ValidationPipe } from '@nestjs/common';
import { Organization } from '@prisma/client';

vi.mock('@postmill-ai/nestjs-libraries/brands/brands.service', () => ({
  BrandsService: class {},
}));

import { BrandsController, UpdateBrandDto } from './brands.controller';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import type { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';

const org = { id: 'org-1' } as unknown as Organization;

describe('BrandsController', () => {
  let brandsService: {
    getBrands: ReturnType<typeof vi.fn>;
    createBrand: ReturnType<typeof vi.fn>;
    updateBrand: ReturnType<typeof vi.fn>;
    deleteBrand: ReturnType<typeof vi.fn>;
    setDefaultBrand: ReturnType<typeof vi.fn>;
  };
  let controller: BrandsController;

  beforeEach(() => {
    brandsService = {
      getBrands: vi.fn(),
      createBrand: vi.fn(),
      updateBrand: vi.fn(),
      deleteBrand: vi.fn(),
      setDefaultBrand: vi.fn(),
    };
    controller = new BrandsController(
      brandsService as unknown as BrandsService
    );
  });

  describe('RBAC metadata', () => {
    it('gates reads on brands:read and each mutation on its brand action', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          BrandsController.prototype.list
        )
      ).toEqual({ resource: 'brands', action: 'read' });

      const cases = [
        [BrandsController.prototype.create, 'create'],
        [BrandsController.prototype.update, 'update'],
        [BrandsController.prototype.delete, 'delete'],
        [BrandsController.prototype.setDefault, 'update'],
      ] as const;
      for (const [handler, action] of cases) {
        expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler)).toEqual({
          resource: 'brands',
          action,
        });
      }
    });
  });

  describe('list', () => {
    it('returns the org-scoped brand list', async () => {
      const brands = [{ id: 'b1' }];
      brandsService.getBrands.mockResolvedValue(brands);

      expect(await controller.list(org)).toBe(brands);
      expect(brandsService.getBrands).toHaveBeenCalledWith('org-1');
    });
  });

  describe('create', () => {
    it('delegates creation org-scoped with the body', async () => {
      const body = { name: 'My Brand', instructions: 'Be bold' };
      brandsService.createBrand.mockResolvedValue({ id: 'b1', ...body });

      const result = await controller.create(org, body);

      expect(brandsService.createBrand).toHaveBeenCalledWith('org-1', body);
      expect(result).toEqual({ id: 'b1', ...body });
    });
  });

  describe('update', () => {
    it('returns the updated brand', async () => {
      brandsService.updateBrand.mockResolvedValue({ id: 'b1', name: 'New' });

      const result = await controller.update(org, 'b1', { name: 'New' });

      expect(brandsService.updateBrand).toHaveBeenCalledWith('org-1', 'b1', {
        name: 'New',
      });
      expect(result).toEqual({ id: 'b1', name: 'New' });
    });

    it('404s when the brand is not found in the org', async () => {
      brandsService.updateBrand.mockResolvedValue(null);

      await expect(
        controller.update(org, 'foreign-brand', { name: 'x' })
      ).rejects.toMatchObject({ status: 404, message: 'Brand not found' });
      await expect(
        controller.update(org, 'foreign-brand', { name: 'x' })
      ).rejects.toBeInstanceOf(HttpException);
    });
  });

  describe('delete', () => {
    it('reports success when the brand is deleted', async () => {
      brandsService.deleteBrand.mockResolvedValue({ id: 'b1' });

      expect(await controller.delete(org, 'b1')).toEqual({ success: true });
      expect(brandsService.deleteBrand).toHaveBeenCalledWith('org-1', 'b1');
    });

    it('404s when the brand is not found in the org', async () => {
      brandsService.deleteBrand.mockResolvedValue(null);

      await expect(controller.delete(org, 'missing')).rejects.toMatchObject({
        status: 404,
        message: 'Brand not found',
      });
    });
  });

  describe('visual role DTO validation', () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const metadata = { type: 'body' as const, metatype: UpdateBrandDto };

    it('accepts legacy strings and valid color/logo role entries', async () => {
      const body = {
        palette: ['#111111', { hex: '#222222', role: 'primary' }],
        logoFileIds: ['legacy-logo', { fileId: 'main-logo', role: 'main' }],
      };
      await expect(pipe.transform(body, metadata)).resolves.toEqual(body);
    });

    it('rejects malformed roles and unknown entry keys', async () => {
      await expect(pipe.transform({ palette: [{ hex: '#222222', role: 'other' }] }, metadata))
        .rejects.toMatchObject({ status: 400 });
      await expect(pipe.transform({ logoFileIds: [{ fileId: 'logo', role: 'main', unexpected: true }] }, metadata))
        .rejects.toMatchObject({ status: 400 });
    });
  });

  describe('timezone DTO validation', () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const metadata = { type: 'body' as const, metatype: UpdateBrandDto };

    it.each(['Australia/Sydney', 'Asia/Manila', null])(
      'accepts %s as a brand calendar timezone',
      async (timezone) => {
        await expect(pipe.transform({ timezone }, metadata)).resolves.toEqual({ timezone });
      }
    );

    it('rejects an invalid IANA timezone', async () => {
      await expect(pipe.transform({ timezone: 'Sydney/Client' }, metadata)).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('setDefault', () => {
    it('returns the new default brand', async () => {
      brandsService.setDefaultBrand.mockResolvedValue({
        id: 'b2',
        isDefault: true,
      });

      const result = await controller.setDefault(org, 'b2');

      expect(brandsService.setDefaultBrand).toHaveBeenCalledWith(
        'org-1',
        'b2'
      );
      expect(result).toEqual({ id: 'b2', isDefault: true });
    });

    it('404s when the brand is not found in the org', async () => {
      brandsService.setDefaultBrand.mockResolvedValue(null);

      await expect(
        controller.setDefault(org, 'missing')
      ).rejects.toMatchObject({ status: 404, message: 'Brand not found' });
    });
  });
});
