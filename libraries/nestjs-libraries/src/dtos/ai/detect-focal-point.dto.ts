import { IsString, IsUrl } from 'class-validator';

export class DetectFocalPointDto {
  @IsString()
  // Local installs use FRONTEND_URL=http://localhost:4200 and store uploads as
  // http://localhost:4200/uploads/...; detectFocalPoint inlines those local
  // uploads, so the DTO must accept bare hostnames too.
  @IsUrl({ require_tld: false })
  imageUrl: string;
}
