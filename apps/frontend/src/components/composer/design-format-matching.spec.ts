import { describe, expect, it } from 'vitest';
import type { DesignExportedFormatsResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';
import {
  applyDesignFormatMatches,
  designAttachmentKey,
  designProviderName,
  designSelectionKey,
  matchDesignFormat,
} from './design-format-matching';

const catalog: DesignExportedFormatsResponse = {
  design: { id: 'design-1', name: 'Launch' },
  sourceFileId: 'file-ig',
  sourceOutputId: 'ig',
  formats: [
    {
      outputId: 'ig', formatId: 'ig-portrait', name: 'IG Portrait', width: 1080, height: 1350,
      provider: 'instagram', category: 'social', file: { id: 'file-ig', path: '/ig.png' },
    },
    {
      outputId: 'fb', formatId: 'fb-post', name: 'Facebook', width: 1200, height: 630,
      provider: 'facebook', category: 'social', file: { id: 'file-fb', path: '/fb.png' },
    },
    {
      outputId: 'story', formatId: 'ig-story', name: 'Story', width: 1080, height: 1920,
      provider: 'instagram', category: 'story', file: { id: 'file-story', path: '/story.png' },
    },
  ],
};

describe('Designer format matching', () => {
  it('matches providers and prefers the attached output for a feed post', () => {
    expect(matchDesignFormat(catalog, 'instagram', 'post')?.format.file.id).toBe('file-ig');
    expect(matchDesignFormat(catalog, 'instagram-standalone', 'post')?.format.file.id).toBe('file-ig');
    expect(matchDesignFormat(catalog, 'facebook', 'post')?.format.file.id).toBe('file-fb');
  });

  it('matches Story independently of Post', () => {
    expect(matchDesignFormat(catalog, 'instagram', 'story')?.format.file.id).toBe('file-story');
    expect(matchDesignFormat(catalog, 'facebook', 'story')).toBeNull();
  });

  it('returns no match for a platform with no suitable format', () => {
    expect(matchDesignFormat(catalog, 'linkedin', 'post')).toBeNull();
    expect(matchDesignFormat(catalog, 'linkedin-page', 'post')).toBeNull();
  });

  it('honors a manual same-design format even when automatic matching changes', () => {
    const match = matchDesignFormat(catalog, 'instagram', 'post', 'story');
    expect(match).toEqual(expect.objectContaining({ manual: true }));
    expect(match?.format.file.id).toBe('file-story');
  });

  it('applies per-channel media while retaining content and unmatched originals', () => {
    const values = [{
      id: 'value-1',
      content: '<p>Same caption</p>',
      delay: 0,
      media: [{ id: 'file-ig', path: '/ig.png' }],
    }];
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    const catalogs = { [attachmentKey]: catalog };

    const facebook = applyDesignFormatMatches(values, catalogs, 'fb-channel', 'facebook', 'post', {});
    const linkedin = applyDesignFormatMatches(values, catalogs, 'li-channel', 'linkedin-page', 'post', {});
    const manual = applyDesignFormatMatches(values, catalogs, 'ig-channel', 'instagram', 'post', {
      [designSelectionKey(attachmentKey, 'ig-channel')]: 'story',
    });

    expect(facebook[0]).toMatchObject({ content: '<p>Same caption</p>' });
    expect(facebook[0].media[0]).toMatchObject({
      id: 'file-fb',
      path: '/fb.png',
      designFormat: { designId: 'design-1', sourceFileId: 'file-ig', width: 1200, height: 630 },
    });
    expect(linkedin[0].media[0]).toEqual({ id: 'file-ig', path: '/ig.png' });
    expect(manual[0].media[0]).toMatchObject({ id: 'file-story', designFormat: { manual: true } });
  });

  it('matches TikTok to its static story-category preset', () => {
    const tiktokCatalog: DesignExportedFormatsResponse = {
      ...catalog,
      formats: [{
        outputId: 'tiktok', formatId: 'tiktok', name: 'TikTok', width: 1080, height: 1920,
        provider: 'tiktok', category: 'story', file: { id: 'file-tiktok', path: '/tiktok.png' },
      }],
    };

    expect(matchDesignFormat(tiktokCatalog, 'tiktok', 'post')?.format.file.id).toBe('file-tiktok');
  });

  it('keeps three attached pages distinct on every matched channel', () => {
    const media = [0, 1, 2].map((page) => ({ id: `ig-page-${page}`, path: `/ig-${page}.png` }));
    const catalogs = Object.fromEntries(media.map((item, page) => [
      designAttachmentKey('value-1', item.id),
      {
        ...catalog,
        sourceFileId: item.id,
        formats: catalog.formats.map((format) => ({
          ...format,
          file: { id: `${format.outputId}-page-${page}`, path: `/${format.outputId}-${page}.png` },
        })),
      },
    ]));
    const values = [{ id: 'value-1', media }];

    expect(applyDesignFormatMatches(values, catalogs, 'ig', 'instagram', 'post', {})[0].media.map((item) => item.id))
      .toEqual(['ig-page-0', 'ig-page-1', 'ig-page-2']);
    expect(applyDesignFormatMatches(values, catalogs, 'fb', 'facebook', 'post', {})[0].media.map((item) => item.id))
      .toEqual(['fb-page-0', 'fb-page-1', 'fb-page-2']);
  });

  it('keeps the attached file when the sibling format has no matching page', () => {
    const withoutFacebook = {
      ...catalog,
      formats: catalog.formats.filter((format) => format.provider !== 'facebook'),
    };
    const values = [{ id: 'value-1', media: [{ id: 'file-ig', path: '/ig.png' }] }];
    const catalogs = { [designAttachmentKey('value-1', 'file-ig')]: withoutFacebook };

    expect(applyDesignFormatMatches(values, catalogs, 'fb', 'facebook', 'post', {})[0].media)
      .toEqual(values[0].media);
  });

  it('does not duplicate a channel format when two design formats are attached', () => {
    const values = [{
      id: 'value-1',
      media: [{ id: 'file-ig', path: '/ig.png' }, { id: 'file-fb', path: '/fb.png' }],
    }];
    const catalogs = {
      [designAttachmentKey('value-1', 'file-ig')]: catalog,
      [designAttachmentKey('value-1', 'file-fb')]: {
        ...catalog,
        sourceFileId: 'file-fb',
        sourceOutputId: 'fb',
      },
    };

    expect(applyDesignFormatMatches(values, catalogs, 'ig', 'instagram', 'post', {})[0].media.map((item) => item.id))
      .toEqual(['file-ig']);
    expect(applyDesignFormatMatches(values, catalogs, 'fb', 'facebook', 'post', {})[0].media.map((item) => item.id))
      .toEqual(['file-fb']);
  });

  it('leaves media without a catalog unchanged', () => {
    const values = [{ id: 'value-1', media: [{ id: 'plain', path: '/plain.png' }] }];
    expect(applyDesignFormatMatches(values, {}, 'channel', 'instagram', 'post', {})[0].media)
      .toEqual(values[0].media);
  });

  it('names X without the retired Twitter suffix', () => {
    expect(designProviderName('x')).toBe('X');
    expect(designProviderName('instagram-standalone')).toBe('Instagram');
    expect(designProviderName('linkedin-page')).toBe('LinkedIn');
  });
});
