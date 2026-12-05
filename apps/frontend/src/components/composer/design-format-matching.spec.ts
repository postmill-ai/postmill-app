import { describe, expect, it } from 'vitest';
import type { DesignExportedFormatsResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';
import {
  applyDesignFormatMatches,
  designAttachmentKey,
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

  it('leaves media without a catalog unchanged', () => {
    const values = [{ id: 'value-1', media: [{ id: 'plain', path: '/plain.png' }] }];
    expect(applyDesignFormatMatches(values, {}, 'channel', 'instagram', 'post', {})[0].media)
      .toEqual(values[0].media);
  });
});
