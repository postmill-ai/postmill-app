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
import { ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsTimeZone,
  MaxLength,
} from 'class-validator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import type { BrandLogoFileEntry, BrandPaletteEntry } from '@postmill-ai/nestjs-libraries/brands/brand-kit';
import { IsBrandLogoFileIds, IsBrandPalette } from './brand-profile-validators';
import { ParseCuidPipe } from '@postmill-ai/nestjs-libraries/pipes/parse-cuid.pipe';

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

  // Attached brand assets — [{ fileId?, url, caption?, kind?: 'sticker' }].
  @IsOptional()
  @IsArray()
  assets?: { fileId?: string; url: string; caption?: string; kind?: 'sticker' }[];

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

  // Attached brand assets — [{ fileId?, url, caption?, kind?: 'sticker' }].
  @IsOptional()
  @IsArray()
  assets?: { fileId?: string; url: string; caption?: string; kind?: 'sticker' }[];

  @IsOptional()
  @IsObject()
  enforcement?: Record<string, any>;
}

export class HashtagSetDto {
  @ApiProperty({ maxLength: 80, example: 'Launch hashtags' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @ApiProperty({ type: [String], minItems: 1, maxItems: 50, example: ['launch', 'product'] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  hashtags!: string[];
}

@ApiTags('Brands')
@Controller('/brands')
@UseGuards(OrgRbacGuard)
export class BrandsController {
  constructor(private _brandsService: BrandsService) {}

  @Get('/')
  @ApiOkResponse({ schema: { type: 'array', items: { type: 'object' } } })
  @RequirePermission('brands', 'read')
  @CheckPolicies([AuthorizationActions.Read, Sections.BRANDS])
  async list(@GetOrgFromRequest() org: Organization) {
    return this._brandsService.getBrandSummaries(org.id);
  }

  @Get('/:id/hashtag-sets')
  @RequirePermission('brands', 'read')
  @CheckPolicies([AuthorizationActions.Read, Sections.BRANDS])
  listHashtagSets(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
  ) {
    return this._brandsService.listHashtagSets(org.id, id);
  }

  @Post('/:id/hashtag-sets')
  @RequirePermission('brands', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.BRANDS])
  createHashtagSet(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: HashtagSetDto,
  ) {
    return this._brandsService.createHashtagSet(org.id, id, body);
  }

  @Put('/:id/hashtag-sets/:setId')
  @RequirePermission('brands', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.BRANDS])
  updateHashtagSet(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Param('setId', ParseCuidPipe) setId: string,
    @Body() body: HashtagSetDto,
  ) {
    return this._brandsService.updateHashtagSet(org.id, id, setId, body);
  }

  @Delete('/:id/hashtag-sets/:setId')
  @RequirePermission('brands', 'delete')
  @CheckPolicies([AuthorizationActions.Delete, Sections.BRANDS])
  deleteHashtagSet(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Param('setId', ParseCuidPipe) setId: string,
  ) {
    return this._brandsService.deleteHashtagSet(org.id, id, setId);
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
