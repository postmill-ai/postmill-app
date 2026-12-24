import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
import { parseCsv, BulkImport } from './bulk.import';
import { parseSpreadsheetText } from '@postmill-ai/frontend/components/shared/csv';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/ui/data-table', () => ({
  DataTable: ({ data }: any) => (
    <div data-testid="data-table" data-rows={JSON.stringify(data)} />
  ),
}));

vi.mock('./useBulkImport', () => ({
  useBulkImport: () => ({
    submit: vi.fn(),
    loading: false,
    results: null as null,
    error: '',
    reset: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('parseCsv (RFC-4180 quoted fields)', () => {
  it('preserves a comma inside a quoted field', () => {
    const rows = parseCsv(
      'content,channel,schedule_at\n"Hello, world",x;linkedin,2026-07-06T10:00'
    );
    expect(rows).toHaveLength(2);
    expect(rows[1][0]).toBe('Hello, world');
    expect(rows[1][1]).toBe('x;linkedin');
    expect(rows[1][2]).toBe('2026-07-06T10:00');
  });

  it('handles escaped double-quotes and embedded newlines', () => {
    const rows = parseCsv('a\n"line1\nline2 ""q"""');
    expect(rows).toHaveLength(2);
    expect(rows[1][0]).toBe('line1\nline2 "q"');
  });

  it('drops blank rows', () => {
    expect(parseCsv('a,b\n\n1,2\n')).toHaveLength(2);
  });

  it('detects TSV, preserves quoted multiline cells and strips a BOM', () => {
    expect(parseSpreadsheetText('\ufeffname\tcopy\nAda\t"first line\nsecond line"')).toEqual([
      ['name', 'copy'],
      ['Ada', 'first line\nsecond line'],
    ]);
  });

  it('rejects unclosed quotes and text after a closing quote', () => {
    expect(() => parseCsv('name\n"unclosed')).toThrow(/unclosed/);
    expect(() => parseCsv('name\n"Ada"oops')).toThrow(/closing quote/);
  });
});

describe('BulkImport upload validation', () => {
  const uploadFile = async (container: HTMLElement, contents: string) => {
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    const file = new File([contents], 'test.csv', { type: 'text/csv' });
    fireEvent.change(input, { target: { files: [file] } });
    // FileReader.onload resolves on a microtask/macrotask in jsdom.
    await new Promise((r) => setTimeout(r, 0));
  };

  it('shows an error for a header-less / invalid-header file', async () => {
    const { container } = render(<BulkImport />);
    await uploadFile(container, 'foo,bar\n1,2');
    expect(
      await screen.findByText(/Invalid or missing header/i)
    ).toBeTruthy();
  });

  it('shows an error for an empty file', async () => {
    const { container } = render(<BulkImport />);
    await uploadFile(container, '\n\n');
    expect(await screen.findByText(/file is empty/i)).toBeTruthy();
  });

  it('ignores stale load and error callbacks after a newer file is selected', () => {
    const readers: any[] = [];
    class MockFileReader {
      onload: any = null;
      onerror: any = null;

      constructor() {
        readers.push(this);
      }

      readAsText() {}
    }
    vi.stubGlobal('FileReader', MockFileReader);
    const { container } = render(<BulkImport />);
    const input = container.querySelector('input[type="file"]')!;
    const select = (name: string) => {
      fireEvent.change(input, {
        target: { files: [new File(['csv'], name, { type: 'text/csv' })] },
      });
    };

    select('older.csv');
    select('newer.csv');
    expect(readers).toHaveLength(2);

    act(() => {
      readers[1].onload({
        target: {
          result: 'content,channel,schedule_at\nNewest,x,2026-07-06T10:00',
        },
      });
    });
    expect(screen.getByTestId('data-table').getAttribute('data-rows')).toContain(
      'Newest'
    );

    act(() => {
      readers[0].onerror();
      readers[0].onload({
        target: {
          result: 'content,channel,schedule_at\nOlder,x,2026-07-06T10:00',
        },
      });
    });
    expect(screen.getByTestId('data-table').getAttribute('data-rows')).toContain(
      'Newest'
    );
    expect(screen.getByTestId('data-table').getAttribute('data-rows')).not.toContain(
      'Older'
    );
    expect(screen.queryByText('Could not read the file.')).toBeNull();
  });
});
