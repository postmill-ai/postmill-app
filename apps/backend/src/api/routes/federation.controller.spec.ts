import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, HttpException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { DesignImportValidationPipe } from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { access, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/federation/federation.service', () => ({
  FEDERATION_AUDIENCE: 'postmill-template-store',
  FederationService: class {},
}));

import { FederationController } from './federation.controller';

const TTL_KEY = 'THROTTLER:TTLdefault';
const LIMIT_KEY = 'THROTTLER:LIMITdefault';

describe('FederationController install-template', () => {
  let federationService: { installTemplate: ReturnType<typeof vi.fn> };
  let controller: FederationController;

  beforeEach(() => {
    federationService = { installTemplate: vi.fn() };
    controller = new FederationController(federationService as any);
  });

  it('binds DesignImportValidationPipe to the FILE param (not method scope)', () => {
    const args =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, FederationController, 'installTemplate') ?? {};
    const fileEntries = Object.entries(args).filter(([key]) =>
      key.startsWith(`${RouteParamtypes.FILE}:`)
    );
    expect(fileEntries).toHaveLength(1);
    expect(
      (fileEntries[0][1] as any).pipes.some(
        (p: unknown) => p instanceof DesignImportValidationPipe
      )
    ).toBe(true);
  });

  it('carries the same 20/min throttle as the token endpoint', () => {
    expect(Reflect.getMetadata(LIMIT_KEY, FederationController.prototype.installTemplate)).toBe(20);
    expect(Reflect.getMetadata(TTL_KEY, FederationController.prototype.installTemplate)).toBe(60000);
  });

  it('401s without a Bearer posf_ token before touching the service', async () => {
    for (const header of [undefined, 'Basic abc', 'Bearer pos_something']) {
      await expect(
        controller.installTemplate(header, { originalname: 't.pdesign' } as any)
      ).rejects.toMatchObject({ status: 401 });
    }
    expect(federationService.installTemplate).not.toHaveBeenCalled();
  });

  it('deletes the spooled file when it 401s before calling the service', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'federation-install-'));
    const filePath = path.join(dir, 'upload');
    await writeFile(filePath, 'spooled upload');

    await expect(
      controller.installTemplate(undefined, { originalname: 't.pdesign', path: filePath } as any)
    ).rejects.toMatchObject({ status: 401 });

    await expect(access(filePath)).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });

  it('delegates to the service with the token and file, returning designId + openUrl', async () => {
    const file = { originalname: 't.pdesign', path: '/tmp/x' } as any;
    federationService.installTemplate.mockResolvedValue({
      designId: 'design-1',
      openUrl: 'https://app.example.com/media/designer?designId=design-1',
    });

    const out = await controller.installTemplate('Bearer posf_abc', file);

    expect(federationService.installTemplate).toHaveBeenCalledWith('posf_abc', file);
    expect(out).toEqual({
      designId: 'design-1',
      openUrl: 'https://app.example.com/media/designer?designId=design-1',
    });
  });

  it('propagates the 403 insufficient_scope from the service', async () => {
    federationService.installTemplate.mockRejectedValue(
      new HttpException({ error: 'insufficient_scope' }, 403)
    );

    await expect(
      controller.installTemplate('Bearer posf_abc', { originalname: 't.pdesign' } as any)
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('FederationController authorize query state', () => {
  it('rejects an array state query parameter before validating the request', () => {
    const federationService = { validateAuthorizeRequest: vi.fn() };
    const controller = new FederationController(federationService as any);

    expect(() =>
      controller.authorize({
        redirect_uri: 'https://client.example/callback',
        response_type: 'code',
        state: ['a', 'b'],
      } as any)
    ).toThrow(BadRequestException);
    expect(federationService.validateAuthorizeRequest).not.toHaveBeenCalled();
  });
});

describe('FederationController bearer scheme parsing', () => {
  let federationService: {
    getUserInfo: ReturnType<typeof vi.fn>;
    installTemplate: ReturnType<typeof vi.fn>;
  };
  let controller: FederationController;

  beforeEach(() => {
    federationService = {
      getUserInfo: vi.fn(),
      installTemplate: vi.fn(),
    };
    controller = new FederationController(federationService as any);
  });

  it.each(['Bearer', 'bearer', 'BEARER', 'BeArEr'])(
    'accepts the %s scheme on both userinfo methods',
    async (scheme) => {
      federationService.getUserInfo.mockResolvedValue({ sub: 'user-1' });

      await expect(controller.userinfoGet(`${scheme} posf_abc`)).resolves.toEqual({
        sub: 'user-1',
      });
      await expect(controller.userinfoPost(`${scheme} posf_abc`)).resolves.toEqual({
        sub: 'user-1',
      });

      expect(federationService.getUserInfo).toHaveBeenNthCalledWith(1, 'posf_abc');
      expect(federationService.getUserInfo).toHaveBeenNthCalledWith(2, 'posf_abc');
    }
  );

  it.each(['Bearer', 'bearer', 'BEARER'])(
    'accepts the %s scheme on install-template',
    async (scheme) => {
      const file = { originalname: 't.pdesign' } as any;
      federationService.installTemplate.mockResolvedValue({ designId: 'design-1' });

      await expect(
        controller.installTemplate(`${scheme} posf_abc`, file)
      ).resolves.toEqual({ designId: 'design-1' });

      expect(federationService.installTemplate).toHaveBeenCalledWith('posf_abc', file);
    }
  );

  it('401s when the scheme is present without a credential', async () => {
    for (const header of ['Bearer', 'bearer', 'BEARER']) {
      await expect(controller.userinfoGet(header)).rejects.toMatchObject({ status: 401 });
      await expect(controller.userinfoPost(header)).rejects.toMatchObject({ status: 401 });
      await expect(
        controller.installTemplate(header, { originalname: 't.pdesign' } as any)
      ).rejects.toMatchObject({ status: 401 });
    }

    expect(federationService.getUserInfo).not.toHaveBeenCalled();
    expect(federationService.installTemplate).not.toHaveBeenCalled();
  });

  it('still rejects non-posf_ credentials', async () => {
    for (const header of ['Bearer pos_something', 'bearer pos_something']) {
      await expect(controller.userinfoGet(header)).rejects.toMatchObject({ status: 401 });
    }

    expect(federationService.getUserInfo).not.toHaveBeenCalled();
  });
});
