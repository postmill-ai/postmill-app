import { IsIn, IsObject, IsOptional, IsString } from 'class-validator';

export class RunAsyncDto {
  @IsString()
  modelId!: string;

  // Ignored — the runner resolves the version of the allowlisted model itself
  // (KAN-1622). A version hash points at a whole model, so honouring a
  // caller-supplied one let an allowlisted modelId run a different, more
  // expensive model while the estimate and spend row kept the cheap one's cost.
  // Kept only so older clients that still send it are not rejected by the
  // global validation pipe (`forbidNonWhitelisted`).
  @IsOptional()
  @IsString()
  versionId?: string;

  @IsObject()
  input!: Record<string, unknown>;

  @IsOptional()
  @IsString()
  folderId?: string | null;

  @IsIn(['image', 'video', 'audio'])
  operation!: 'image' | 'video' | 'audio';
}
