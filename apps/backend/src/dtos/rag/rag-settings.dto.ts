import { IsBoolean, IsInt, IsOptional, IsString } from 'class-validator';

/**
 * Body for `PUT /rag/settings`. Inline `Object`-typed bodies bypass the global
 * ValidationPipe (whitelist + forbidNonWhitelisted), so a wrong-typed value
 * could reach the handler and throw a 500. `@IsOptional()` skips validation for
 * both `undefined` and `null`, which lets nullable fields use `null` to clear.
 */
export class SaveRagSettingsBodyDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  vectorStore?: string;

  @IsOptional()
  @IsString()
  qdrantUrl?: string;

  @IsOptional()
  @IsString()
  qdrantApiKey?: string | null;

  @IsOptional()
  @IsString()
  qdrantCollection?: string;

  @IsOptional()
  @IsString()
  distance?: string;

  @IsOptional()
  @IsString()
  pgUrl?: string | null;

  @IsOptional()
  @IsString()
  pgTable?: string;

  @IsOptional()
  @IsString()
  pineconeApiKey?: string | null;

  @IsOptional()
  @IsString()
  pineconeIndex?: string;

  @IsOptional()
  @IsString()
  pineconeHost?: string;

  /** Empty string or null clears the override and falls back to the provider default. */
  @IsOptional()
  @IsString()
  embeddingModel?: string | null;

  @IsOptional()
  @IsInt()
  embeddingDimension?: number;

  @IsOptional()
  @IsInt()
  chunkSize?: number;

  @IsOptional()
  @IsInt()
  chunkOverlap?: number;
}

export class TestRagConnectionBodyDto {
  @IsString()
  vectorStore!: string;

  @IsOptional()
  @IsString()
  qdrantUrl?: string;

  @IsOptional()
  @IsString()
  qdrantApiKey?: string | null;

  @IsOptional()
  @IsString()
  qdrantCollection?: string;

  @IsOptional()
  @IsString()
  distance?: string;

  @IsOptional()
  @IsString()
  pgUrl?: string | null;

  @IsOptional()
  @IsString()
  pgTable?: string;

  @IsOptional()
  @IsString()
  pineconeApiKey?: string | null;

  @IsOptional()
  @IsString()
  pineconeIndex?: string;

  @IsOptional()
  @IsString()
  pineconeHost?: string;

  @IsOptional()
  @IsInt()
  embeddingDimension?: number;
}
