import { Injectable } from '@nestjs/common';
import { SignatureRepository } from '@postmill-ai/nestjs-libraries/database/prisma/signatures/signature.repository';
import { SignatureDto } from '@postmill-ai/nestjs-libraries/dtos/signature/signature.dto';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';

@Injectable()
export class SignatureService {
  constructor(
    private _signatureRepository: SignatureRepository,
    private _fileService: FileService,
  ) {}

  getSignaturesByOrgId(orgId: string) {
    return this._signatureRepository.getSignaturesByOrgId(orgId);
  }

  getDefaultSignature(orgId: string) {
    return this._signatureRepository.getDefaultSignature(orgId);
  }

  getAutoAddSignatures(orgId: string) {
    return this._signatureRepository.getAutoAddSignatures(orgId);
  }

  trackUsage(orgId: string, id: string) {
    return this._signatureRepository.incrementUsage(orgId, id);
  }

  async createOrUpdateSignature(orgId: string, signature: SignatureDto, id?: string) {
    if (signature.pictureId) {
      await this._fileService.assertFileAvailable(orgId, signature.pictureId);
    }
    return this._signatureRepository.createOrUpdateSignature(
      orgId,
      signature,
      id
    );
  }

  deleteSignature(orgId: string, id: string) {
    return this._signatureRepository.deleteSignature(orgId, id);
  }
}
