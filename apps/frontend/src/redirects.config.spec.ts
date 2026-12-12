import { describe, it, expect } from 'vitest';
import { redirects, redirectsList } from './redirects.config';

describe('redirects.config', () => {
  describe('redirectsList', () => {
    it('redirects /launches to /posts permanently', () => {
      expect(redirectsList).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: '/launches',
            destination: '/posts',
            permanent: true,
          }),
        ])
      );
    });

    it('redirects legacy /schedule (and sub-paths) to /posts permanently', () => {
      expect(redirectsList).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: '/schedule',
            destination: '/posts',
            permanent: true,
          }),
          expect.objectContaining({
            source: '/schedule/:path*',
            destination: '/posts/:path*',
            permanent: true,
          }),
        ])
      );
    });

    it('redirects /api/uploads/:path* to /uploads/:path* permanently', () => {
      expect(redirectsList).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: '/api/uploads/:path*',
            destination: '/uploads/:path*',
            permanent: true,
          }),
        ])
      );
    });

    it.each([
      ['kit', '/settings/ai/brands/:id/kit', '/brands/:id/kit'],
      [
        'knowledge',
        '/settings/ai/brands/:id/knowledge',
        '/brands/:id/knowledge',
      ],
      ['voice', '/settings/ai/brands/:id/voice', '/brands/:id/voice'],
    ])(
      'redirects the legacy Brand Studio %s section to /brands/:id/* permanently',
      (_section, source, destination) => {
        expect(redirectsList).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              source,
              destination,
              permanent: true,
            }),
          ]),
        );
      },
    );
  });

  describe('redirects()', () => {
    it('returns the redirects list', async () => {
      const result = await redirects();
      expect(result).toEqual(redirectsList);
    });
  });
});
