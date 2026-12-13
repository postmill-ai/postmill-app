import { StreamableFile } from '@nestjs/common';
import { describe, it, expect, vi } from 'vitest';
import { CampaignsController } from './campaigns.controller';

describe('CampaignsController.getReport — binary downloads', () => {
  const org = { id: 'org-1' } as any;

  const make = (dispatchReport: ReturnType<typeof vi.fn>) => {
    const controller = new (CampaignsController as any)(
      {},
      {},
      {},
      { dispatchReport },
      {},
      {},
    );
    const res = {
      setHeader: vi.fn(),
      end: vi.fn(),
      json: vi.fn(),
    } as any;
    return { controller, res };
  };

  const readStream = async (file: StreamableFile): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of file.getStream()) {
      chunks.push(Buffer.from(chunk as any));
    }
    return Buffer.concat(chunks);
  };

  it('streams the PDF bytes instead of returning a JSON-serialized Buffer', async () => {
    const pdf = Buffer.from('%PDF-1.7\ncampaign report');
    const dispatchReport = vi.fn(async (_id, _org, format, res) => {
      expect(format).toBe('pdf');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="campaign-c1.pdf"',
      );
      return pdf;
    });
    const { controller, res } = make(dispatchReport);

    const result = await controller.getReport(org, 'c1', 'pdf', res);

    expect(result).toBeInstanceOf(StreamableFile);
    expect((await readStream(result)).equals(pdf)).toBe(true);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.json).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it('returns CSV as text so the adapter sends CSV bytes', async () => {
    const csv = 'id,title\np1,Hello';
    const dispatchReport = vi.fn(async (_id, _org, _format, res) => {
      res.setHeader('Content-Type', 'text/csv');
      return csv;
    });
    const { controller, res } = make(dispatchReport);

    const result = await controller.getReport(org, 'c1', 'csv', res);

    expect(result).toBe(csv);
    expect(result).not.toBeInstanceOf(StreamableFile);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv');
  });

  it('returns the JSON report object for the default format', async () => {
    const report = { campaign: { id: 'c1' }, posts: [] };
    const dispatchReport = vi.fn().mockResolvedValue(report);
    const { controller, res } = make(dispatchReport);

    const result = await controller.getReport(org, 'c1', 'json', res);

    expect(result).toBe(report);
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});
