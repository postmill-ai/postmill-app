import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Organization } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { ApiTags } from '@nestjs/swagger';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { IsString, IsOptional, IsBoolean, IsArray, IsObject, IsTimeZone } from 'class-validator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import type { BrandLogoFileEntry, BrandPaletteEntry } from '@postmill-ai/nestjs-libraries/brands/brand-kit';
import { IsBrandLogoFileIds, IsBrandPalette } from './brand-profile-validators';

export class CreateBrandDto {
  @IsString()
  name!: string;

  @IsOptional()
  @IsString()
  instructions?: string;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsTimeZone()
  timezone?: string | null;

  @IsOptional()
  platformInstructions?: Record<string, string>;

  // Per-language datasets: { [lang]: { instructions, overrides: { [channelId]: string } } }.
  @IsOptional()
  @IsObject()
  languageProfiles?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsArray()
  @IsBrandLogoFileIds()
  logoFileIds?: Array<string | BrandLogoFileEntry>;

  @IsOptional()
  @IsArray()
  @IsBrandPalette()
  palette?: Array<string | BrandPaletteEntry>;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  fontFamilies?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  preferredFormats?: string[];

  // Attached brand assets — [{ fileId?, url, caption? }].
  @IsOptional()
  @IsArray()
  assets?: { fileId?: string; url: string; caption?: string }[];

  @IsOptional()
  @IsObject()
  enforcement?: Record<string, any>;
}

export class UpdateBrandDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  instructions?: string;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsTimeZone()
  timezone?: string | null;

  @IsOptional()
  platformInstructions?: Record<string, string>;

  // Per-language datasets: { [lang]: { instructions, overrides: { [channelId]: string } } }.
  @IsOptional()
  @IsObject()
  languageProfiles?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsArray()
  @IsBrandLogoFileIds()
  logoFileIds?: Array<string | BrandLogoFileEntry>;

  @IsOptional()
  @IsArray()
  @IsBrandPalette()
  palette?: Array<string | BrandPaletteEntry>;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  fontFamilies?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  preferredFormats?: string[];

  @IsOptional()
  @IsString()
  introFileId?: string;

  @IsOptional()
  @IsString()
  outroFileId?: string;

  // Attached brand assets — [{ fileId?, url, caption? }].
  @IsOptional()
  @IsArray()
  assets?: { fileId?: string; url: string; caption?: string }[];

  @IsOptional()
  @IsObject()
  enforcement?: Record<string, any>;
}

@ApiTags('Brands')
@Controller('/brands')
@UseGuards(OrgRbacGuard)
export class BrandsController {
  constructor(private _brandsService: BrandsService) {}

  @Get('/')
  @RequirePermission('brands', 'read')
  @CheckPolicies([AuthorizationActions.Read, Sections.BRANDS])
  async list(@GetOrgFromRequest() org: Organization) {
    return this._brandsService.getBrands(org.id);
  }

  @Post('/')
  @RequirePermission('brands', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.BRANDS])
  async create(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateBrandDto,
  ) {
    return this._brandsService.createBrand(org.id, body);
  }

  @Put('/:id')
  @RequirePermission('brands', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.BRANDS])
  async update(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateBrandDto,
  ) {
    const result = await this._brandsService.updateBrand(org.id, id, body);
    if (!result) {
      throw new HttpException('Brand not found', HttpStatus.NOT_FOUND);
    }
    return result;
  }

  @Delete('/:id')
  @RequirePermission('brands', 'delete')
  @CheckPolicies([AuthorizationActions.Delete, Sections.BRANDS])
  async delete(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    const result = await this._brandsService.deleteBrand(org.id, id);
    if (!result) {
      throw new HttpException('Brand not found', HttpStatus.NOT_FOUND);
    }
    return { success: true };
  }

  @Post('/:id/default')
  @RequirePermission('brands', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.BRANDS])
  async setDefault(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    const result = await this._brandsService.setDefaultBrand(org.id, id);
    if (!result) {
      throw new HttpException('Brand not found', HttpStatus.NOT_FOUND);
    }
    return result;
  }
}
