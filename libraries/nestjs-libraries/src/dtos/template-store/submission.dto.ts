import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class TemplateStoreOfferDto {
  @IsIn(['non_exclusive', 'limited_run', 'exclusive'])
  licenseType: 'non_exclusive' | 'limited_run' | 'exclusive';

  @IsInt()
  @Min(0)
  @Max(2147483647)
  priceCents: number;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(100000)
  editionLimit?: number;
}

export class CreateTemplateStoreSubmissionDto {
  @IsString()
  @MaxLength(128)
  designId: string;

  @IsString()
  @Length(1, 200)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  categories: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(15)
  @IsString({ each: true })
  @MaxLength(128, { each: true })
  tags?: string[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => TemplateStoreOfferDto)
  offers: TemplateStoreOfferDto[];

  @IsString()
  @MaxLength(128)
  sellerAgreementVersion: string;
}

export class TemplateStoreTagQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}
