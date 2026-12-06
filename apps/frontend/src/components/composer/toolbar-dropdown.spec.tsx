import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MenuItem, ToolbarDropdown } from './toolbar-dropdown';

afterEach(cleanup);

describe('ToolbarDropdown', () => {
  it('closes on selection and preserves the nested item action', () => {
    const onSelect = vi.fn();

    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem nested label="Content Tools">
          <button type="button" onClick={onSelect}>
            Open Content Tools
          </button>
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByText('AI'));
    const item = screen.getByRole('button', {
      name: 'Open Content Tools',
    });

    fireEvent.click(item);

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('button', { name: 'Open Content Tools' })
    ).toBeNull();
  });
});
