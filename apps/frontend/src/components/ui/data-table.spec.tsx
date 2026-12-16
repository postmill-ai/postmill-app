import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { DataTable, type Column } from './data-table';

type Row = { id: string; name: string };

const columns: Column<Row>[] = [
  { key: 'name', header: 'Name', render: (r) => <span>{r.name}</span> },
];

const rows: Row[] = [
  { id: 'f1', name: 'alpha.png' },
  { id: 'f2', name: 'beta.png' },
];

const folderRows = (
  <tr data-testid="folder-row">
    <td>Brand assets</td>
  </tr>
);

afterEach(cleanup);

describe('DataTable leadingRows', () => {
  it('renders leading rows above the data rows', () => {
    render(
      <DataTable
        columns={columns}
        data={rows}
        keyExtractor={(r) => r.id}
        leadingRows={folderRows}
      />
    );

    const bodyRows = screen.getAllByRole('row').filter((r) => r.closest('tbody'));
    expect(bodyRows[0].getAttribute('data-testid')).toBe('folder-row');
    expect(bodyRows).toHaveLength(3);
  });

  it('renders the table (not the empty state) when data is empty but leadingRows exist', () => {
    // A folder-only directory must not read "No files found".
    render(
      <DataTable
        columns={columns}
        data={[]}
        keyExtractor={(r) => r.id}
        emptyState={{ title: 'No files found' }}
        leadingRows={folderRows}
      />
    );

    expect(screen.queryByText('No files found')).toBeNull();
    expect(screen.getByTestId('folder-row')).toBeTruthy();
  });

  it('still shows the empty state when there is nothing at all', () => {
    render(
      <DataTable
        columns={columns}
        data={[]}
        keyExtractor={(r) => r.id}
        emptyState={{ title: 'No files found' }}
      />
    );

    expect(screen.getByText('No files found')).toBeTruthy();
  });

  it('excludes leading rows from select-all', () => {
    const onSelectionChange = vi.fn();
    render(
      <DataTable
        columns={columns}
        data={rows}
        keyExtractor={(r) => r.id}
        selectedIds={[]}
        onSelectionChange={onSelectionChange}
        leadingRows={folderRows}
      />
    );

    fireEvent.click(screen.getByLabelText('Select all rows'));

    // Only the file ids — folders never enter the selection model.
    expect(onSelectionChange).toHaveBeenCalledWith(['f1', 'f2']);
  });

  it('leaves existing consumers unchanged when leadingRows is omitted', () => {
    render(<DataTable columns={columns} data={rows} keyExtractor={(r) => r.id} />);

    const bodyRows = screen.getAllByRole('row').filter((r) => r.closest('tbody'));
    expect(bodyRows).toHaveLength(2);
  });
});

describe('DataTable sortable headers', () => {
  const sortColumns: Column<Row>[] = [
    { key: 'name', header: 'Name', sortable: true, render: (r) => <span>{r.name}</span> },
    { key: 'id', header: 'Id', sortable: true, render: (r) => <span>{r.id}</span> },
    { key: 'plain', header: 'Plain', render: () => <span>plain</span> },
  ];

  it('renders sortable headers as keyboard-focusable buttons', () => {
    render(
      <DataTable
        columns={sortColumns}
        data={rows}
        keyExtractor={(r) => r.id}
        sortKey="name"
        sortDir="asc"
        onSort={vi.fn()}
      />
    );

    const headerButton = screen.getByRole('button', { name: /name/i });
    expect(headerButton.tagName).toBe('BUTTON');
    expect(headerButton.tabIndex).toBe(0);

    headerButton.focus();
    expect(document.activeElement).toBe(headerButton);

    // Non-sortable headers stay plain text, so they are not tab stops.
    expect(screen.queryByRole('button', { name: /^plain$/i })).toBeNull();
  });

  it('announces the active sort direction and toggles it on activation', () => {
    const onSort = vi.fn();
    const { rerender } = render(
      <DataTable
        columns={sortColumns}
        data={rows}
        keyExtractor={(r) => r.id}
        sortKey="name"
        sortDir="asc"
        onSort={onSort}
      />
    );

    const header = screen.getByRole('columnheader', { name: /name/i });
    expect(header.getAttribute('aria-sort')).toBe('ascending');
    expect(screen.getByRole('columnheader', { name: /^id$/i }).getAttribute('aria-sort')).toBe(
      'none'
    );
    expect(screen.getByRole('columnheader', { name: /^plain$/i }).getAttribute('aria-sort')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /name/i }));
    expect(onSort).toHaveBeenCalledWith('name', 'desc');

    rerender(
      <DataTable
        columns={sortColumns}
        data={rows}
        keyExtractor={(r) => r.id}
        sortKey="name"
        sortDir="desc"
        onSort={onSort}
      />
    );
    expect(
      screen.getByRole('columnheader', { name: /name/i }).getAttribute('aria-sort')
    ).toBe('descending');
  });

  it('starts a newly chosen column at ascending', () => {
    const onSort = vi.fn();
    render(
      <DataTable
        columns={sortColumns}
        data={rows}
        keyExtractor={(r) => r.id}
        sortKey="name"
        sortDir="desc"
        onSort={onSort}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /^id$/i }));
    expect(onSort).toHaveBeenCalledWith('id', 'asc');
  });
});

describe('DataTable isSelectable', () => {
  it('renders no checkbox for non-selectable rows and skips them in select-all', () => {
    const onSelectionChange = vi.fn();
    render(
      <DataTable
        columns={columns}
        data={rows}
        keyExtractor={(r) => r.id}
        selectedIds={[]}
        onSelectionChange={onSelectionChange}
        isSelectable={(r) => r.id !== 'f1'}
      />
    );

    expect(screen.getAllByLabelText('Select row')).toHaveLength(1);

    fireEvent.click(screen.getByLabelText('Select all rows'));

    expect(onSelectionChange).toHaveBeenCalledWith(['f2']);
  });

  it('hides select-all when no row is selectable', () => {
    render(
      <DataTable
        columns={columns}
        data={rows}
        keyExtractor={(r) => r.id}
        selectedIds={[]}
        onSelectionChange={vi.fn()}
        isSelectable={() => false}
      />
    );

    expect(screen.queryByLabelText('Select row')).toBeNull();
    expect(screen.queryByLabelText('Select all rows')).toBeNull();
  });
});
