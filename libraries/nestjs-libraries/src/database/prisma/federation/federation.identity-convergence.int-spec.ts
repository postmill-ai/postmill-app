import { inject } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import { verify } from 'jsonwebtoken';
import { PrismaRepository } from '../prisma.service';
import { getTestPrisma } from '../../../testing/test-db';
import { FederationRepository } from './federation.repository';
import { FEDERATION_AUDIENCE, FederationService } from './federation.service';

// Real-Postgres guard for the federation signing identity. The instance identity
// is a singleton row; two replicas serving their very first JWKS/token request at
// the same time must persist and use ONE key, and every id_token a replica signs
// must carry a kid that any other replica's JWKS advertises.
//
// The unit spec models this with a fake store; this spec exercises the actual
// unique constraint from `schema.prisma`, so dropping or weakening it fails here.
const REDIRECT_URI = 'https://store.example.com/cb';
const ISSUER = 'https://instance.example.com';

const encryption = {
  encrypt: (value: string) => `enc:${value}`,
  decrypt: (value: string) => value.replace(/^enc:/, ''),
};

const s256Challenge = (verifier: string) =>
  crypto.createHash('sha256').update(verifier).digest('base64url').replace(/=+$/, '');

const newKeyPair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  return {
    publicJwk: publicKey.export({ format: 'jwk' }) as Record<string, string>,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    kid: crypto
      .createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex')
      .slice(0, 16),
  };
};

const jwkToPublicKey = (jwk: { kty: string; n: string; e: string }) =>
  crypto.createPublicKey({
    key: { kty: jwk.kty, n: jwk.n, e: jwk.e },
    format: 'jwk',
  });

describe('federation instance identity convergence (real Postgres)', () => {
  let prisma: PrismaClient;
  let createdUserId: string | undefined;
  let createdOrgId: string | undefined;

  // One FederationService per deployment replica — each owns an independent
  // in-process identity cache, exactly like separate Node processes.
  const replica = () =>
    new FederationService(
      new FederationRepository(
        new PrismaRepository<'instanceIdentity'>(prisma as any),
        new PrismaRepository<'federationGrant'>(prisma as any)
      ),
      encryption as any,
      {} as any
    );

  beforeAll(() => {
    prisma = getTestPrisma(inject('dbUrl'));
    process.env.BACKEND_URL = ISSUER;
    process.env.FRONTEND_URL = 'https://app.example.com';
  });

  afterAll(async () => {
    delete process.env.BACKEND_URL;
    delete process.env.FRONTEND_URL;
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.federationGrant.deleteMany();
    await prisma.instanceIdentity.deleteMany();
  });

  // The integration harness shares one database across every `*.int-spec.ts`
  // file, so this spec must leave no users/organizations behind — otherwise
  // `test-db.int-spec.ts` (which asserts an empty `User` table) fails depending
  // on file order.
  afterEach(async () => {
    await prisma.federationGrant.deleteMany();
    if (createdOrgId) {
      await prisma.organization.deleteMany({ where: { id: createdOrgId } });
    }
    if (createdUserId) {
      await prisma.user.deleteMany({ where: { id: createdUserId } });
    }
    await prisma.instanceIdentity.deleteMany();
    createdUserId = undefined;
    createdOrgId = undefined;
  });

  it('converges the first-use race of many replicas on one persisted identity', async () => {
    const replicas = Array.from({ length: 4 }, replica);

    const jwks = await Promise.all(replicas.map((r) => r.getJwks()));

    const kids = new Set(jwks.map((j) => j.keys[0].kid));
    expect(kids.size).toBe(1);
    expect(await prisma.instanceIdentity.count()).toBe(1);

    // A replica that starts after the race must adopt the same identity, not mint
    // another one.
    const late = await replica().getJwks();
    expect(late.keys[0].kid).toBe([...kids][0]);
    expect(await prisma.instanceIdentity.count()).toBe(1);
  });

  it('signs id_tokens with a kid advertised by every other replica', async () => {
    const signer = replica();

    // Build a consent grant directly: this spec is about signing identity, not
    // about the authorize flow (covered by the unit spec).
    const user = await prisma.user.create({
      data: {
        email: 'jane@acme.com',
        password: 'x',
        activated: true,
        providerName: 'LOCAL',
      } as any,
    });
    const org = await prisma.organization.create({
      data: { name: 'Acme', users: { create: { userId: user.id } } } as any,
    });
    createdUserId = user.id;
    createdOrgId = org.id;
    const code = 'the-code';
    await prisma.federationGrant.create({
      data: {
        userId: user.id,
        organizationId: org.id,
        authorizationCode: `sha256:${crypto
          .createHash('sha256')
          .update(code)
          .digest('hex')}`,
        codeChallenge: s256Challenge('verifier-1'),
        codeChallengeMethod: 'S256',
        redirectUri: REDIRECT_URI,
        scope: 'profile email org',
        codeExpiresAt: new Date(Date.now() + 60_000),
      },
    });

    const token = await signer.exchangeCode(code, REDIRECT_URI, 'verifier-1');

    const header = JSON.parse(
      Buffer.from(token.id_token.split('.')[0], 'base64url').toString()
    ) as { kid: string };

    // Two brand-new replicas (fresh caches, as after a restart) must both serve
    // the signing kid, and either JWKS must verify the token.
    for (const other of [replica(), replica()]) {
      const jwks = await other.getJwks();
      expect(jwks.keys.map((k) => k.kid)).toContain(header.kid);
      expect(
        verify(token.id_token, jwkToPublicKey(jwks.keys[0]), {
          algorithms: ['RS256'],
          audience: FEDERATION_AUDIENCE,
          issuer: ISSUER,
        })
      ).toMatchObject({ sub: user.id });
    }
  });

  it('adopts the oldest identity when a deployment already holds divergent rows', async () => {
    // Reproduces a deployment written by the pre-fix code: several rows, each
    // with a different key and no singleton key. Every replica must resolve the
    // same (oldest) row so the deployment converges without deleting history.
    const oldest = newKeyPair();
    const newer = newKeyPair();
    await prisma.instanceIdentity.create({
      data: {
        kid: oldest.kid,
        publicJwk: oldest.publicJwk,
        privateKeyEnc: encryption.encrypt(oldest.privateKeyPem),
        singletonKey: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    await prisma.instanceIdentity.create({
      data: {
        kid: newer.kid,
        publicJwk: newer.publicJwk,
        privateKeyEnc: encryption.encrypt(newer.privateKeyPem),
        singletonKey: null,
        createdAt: new Date('2026-02-01T00:00:00Z'),
      },
    });

    const jwks = await Promise.all([replica().getJwks(), replica().getJwks(), replica().getJwks()]);

    expect(jwks.every((j) => j.keys[0].kid === oldest.kid)).toBe(true);
    expect(await prisma.instanceIdentity.count()).toBe(2);
  });
});
