import 'reflect-metadata';
import {
  Controller,
  INestApplication,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NextFunction, Request, Response } from 'express';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import fs from 'fs';
import path from 'path';
import { User } from '@prisma/client';

import { AdminLifetimeCodesController } from './admin.lifetime-codes.controller';
import { MintLifetimeCodesDto } from '@postmill-ai/backend/dtos/billing/mint-lifetime-codes.dto';
import { SuperAdminGuard } from '@postmill-ai/backend/services/auth/rbac/super-admin.guard';

const GUARDS_METADATA = '__guards__';
const PIPE = { whitelist: true, forbidNonWhitelisted: true } as const;

const superAdmin = { isSuperAdmin: true } as User;
const member = { isSuperAdmin: false } as User;

describe('AdminLifetimeCodesController — registration (proves auth middleware applies)', () => {
  it('is registered in the authenticatedController array in api.module.ts', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'api.module.ts'),
      'utf8'
    );
    const block = source.match(/authenticatedController = \[([\s\S]*?)\];/);
    expect(block, 'authenticatedController array not found').toBeTruthy();
    expect(block![1]).toContain('AdminLifetimeCodesController');
    expect(source).toContain(
      "import { AdminLifetimeCodesController } from '@postmill-ai/backend/api/routes/admin.lifetime-codes.controller'"
    );
  });

  it('carries SuperAdminGuard at the class level', () => {
    const guards =
      Reflect.getMetadata(GUARDS_METADATA, AdminLifetimeCodesController) ?? [];
    expect(guards).toContain(SuperAdminGuard);
  });
});

describe('AdminLifetimeCodesController — tenant cannot reach the minting path', () => {
  let app: INestApplication;
  let baseUrl: string;
  const codesService = {
    mintLifetimeCodes: vi.fn().mockReturnValue(['v2:code-1']),
  };

  @Controller('/admin/lifetime-codes')
  @UseGuards(SuperAdminGuard)
  class TestAdminLifetimeCodesController extends AdminLifetimeCodesController {
    constructor() {
      super(codesService as any);
    }
  }

  const post = (body: unknown, superAdminCaller = false) =>
    fetch(`${baseUrl}/admin/lifetime-codes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(superAdminCaller ? { 'x-super-admin': 'true' } : {}),
      },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      controllers: [TestAdminLifetimeCodesController],
    }).compile();
    app = testingModule.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).user =
        req.headers['x-super-admin'] === 'true' ? superAdmin : member;
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    vi.clearAllMocks();
    codesService.mintLifetimeCodes.mockReturnValue(['v2:code-1']);
  });

  it('rejects a tenant org owner with 403 and mints nothing', async () => {
    const response = await post({ count: 1 });

    expect(response.status).toBe(403);
    expect(codesService.mintLifetimeCodes).not.toHaveBeenCalled();
  });

  it('mints for a super-admin', async () => {
    const response = await post({ count: 2 }, true);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      codes: ['v2:code-1'],
      count: 2,
    });
    expect(codesService.mintLifetimeCodes).toHaveBeenCalledWith(2);
  });

  it('rejects a tenant even when the body would be valid', async () => {
    const response = await post({ count: 10_000 });

    expect(response.status).toBe(403);
    expect(codesService.mintLifetimeCodes).not.toHaveBeenCalled();
  });
});

describe('AdminLifetimeCodesController.mint', () => {
  const makeController = (codes = ['v2:code-1']) => {
    const service = {
      mintLifetimeCodes: vi.fn().mockReturnValue(codes),
    };
    return {
      controller: new AdminLifetimeCodesController(service as any),
      service,
    };
  };

  it('rejects a tenant org owner who is not a super-admin (guard bypassed)', () => {
    const { controller, service } = makeController();
    expect(() => controller.mint(member, { count: 1 })).toThrowError(
      expect.objectContaining({ status: 403 })
    );
    expect(service.mintLifetimeCodes).not.toHaveBeenCalled();
  });

  it('mints one code by default for a super-admin', () => {
    const { controller, service } = makeController();
    expect(controller.mint(superAdmin, {})).toEqual({
      codes: ['v2:code-1'],
      count: 1,
    });
    expect(service.mintLifetimeCodes).toHaveBeenCalledWith(1);
  });

  it('mints the requested batch for a super-admin', () => {
    const { controller, service } = makeController(['a', 'b', 'c']);
    expect(controller.mint(superAdmin, { count: 3 })).toEqual({
      codes: ['a', 'b', 'c'],
      count: 3,
    });
    expect(service.mintLifetimeCodes).toHaveBeenCalledWith(3);
  });
});

describe('MintLifetimeCodesDto', () => {
  it('accepts an omitted count', async () => {
    const dto = plainToInstance(MintLifetimeCodesDto, {});
    expect(await validate(dto, PIPE)).toHaveLength(0);
  });

  it('accepts a positive integer count', async () => {
    const dto = plainToInstance(MintLifetimeCodesDto, { count: 25 });
    expect(await validate(dto, PIPE)).toHaveLength(0);
  });

  it('rejects zero, negative, fractional, and oversized counts', async () => {
    for (const count of [0, -1, 1.5, 10_001]) {
      const dto = plainToInstance(MintLifetimeCodesDto, { count });
      expect(
        await validate(dto, PIPE),
        `count ${count} should be rejected`
      ).not.toHaveLength(0);
    }
  });

  it('rejects unknown fields under the global pipe options', async () => {
    const dto = plainToInstance(MintLifetimeCodesDto, {
      count: 1,
      seed: 'operator-seed',
    });
    expect(await validate(dto, PIPE)).not.toHaveLength(0);
  });
});
