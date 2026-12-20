import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within, cleanup } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { OverflowTabs, splitOverflowItems, type OverflowTabItem } from './overflow-tabs';

const items = (n: number): OverflowTabItem[] =>
  Array.from({ length: n }, (_, i) => ({ key: `k${i}`, label: `Tab ${i}` }));

const inlineNames = () =>
  [...document.querySelectorAll('[data-overflow-slot="inline"]')].map((e) => e.textContent);
const desktopOnlyNames = () =>
  [...document.querySelectorAll('[data-overflow-slot="desktop-only"]')].map((e) => e.textContent);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('splitOverflowItems', () => {
  it('keeps everything inline when it fits', () => {
    const { visible, overflow } = splitOverflowItems(items(3), 'k0');
    expect(visible).toHaveLength(3);
    expect(overflow).toHaveLength(0);
  });

  it('shows the first three and folds the rest', () => {
    const { visible, overflow } = splitOverflowItems(items(7), 'k1');
    expect(visible.map((i) => i.key)).toEqual(['k0', 'k1', 'k2']);
    expect(overflow.map((i) => i.key)).toEqual(['k3', 'k4', 'k5', 'k6']);
  });

  it('pulls a hidden active item into the last visible slot', () => {
    // Landing on /analytics?tab=usage must not show three tabs with none selected.
    const { visible, overflow } = splitOverflowItems(items(7), 'k6');
    expect(visible.map((i) => i.key)).toEqual(['k0', 'k1', 'k6']);
    expect(overflow.map((i) => i.key)).toEqual(['k2', 'k3', 'k4', 'k5']);
  });

  it('never loses or duplicates an item', () => {
    for (const active of ['k0', 'k3', 'k6', undefined]) {
      const { visible, overflow } = splitOverflowItems(items(7), active);
      const keys = [...visible, ...overflow].map((i) => i.key).sort();
      expect(new Set(keys).size).toBe(7);
      expect(keys).toHaveLength(7);
    }
  });

  it('supports an independent desktop limit while keeping three mobile items', () => {
    const { visible, overflow } = splitOverflowItems(items(12), 'k11', 7);
    expect(visible).toHaveLength(7);
    expect(visible.at(-1)?.key).toBe('k11');
    expect(overflow).toHaveLength(5);
  });

  it('handles the boundary counts', () => {
    expect(splitOverflowItems([], 'x').visible).toHaveLength(0);
    expect(splitOverflowItems(items(4), 'k3').visible.map((i) => i.key)).toEqual([
      'k0',
      'k1',
      'k3',
    ]);
    expect(splitOverflowItems(items(47), 'k46').overflow).toHaveLength(44);
  });
});

describe('OverflowTabs', () => {
  it('uses white text on the active solid pill in every theme', () => {
    render(<OverflowTabs items={items(3)} activeKey="k0" variant="pill" ariaLabel="Tabs" />);

    const active = screen.getByRole('tab', { name: 'Tab 0' });
    expect(active.className).toContain('bg-btnPrimary');
    expect(active.className).toContain('text-white');
    expect(active.className).not.toContain('text-btnText');
  });

  it('renders three inline and the rest behind the ⋮', () => {
    render(<OverflowTabs items={items(7)} activeKey="k0" ariaLabel="More tabs" />);

    expect(inlineNames()).toEqual(['Tab 0', 'Tab 1', 'Tab 2']);
    expect(desktopOnlyNames()).toHaveLength(4);

    fireEvent.click(screen.getByRole('button', { name: 'More tabs' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(4);
  });

  it('renders no overflow trigger when nothing overflows', () => {
    render(<OverflowTabs items={items(3)} activeKey="k0" ariaLabel="More tabs" />);
    expect(screen.queryByRole('button', { name: 'More tabs' })).toBeNull();
  });

  it('keeps viewport-based folding as the default for existing callers', () => {
    const { container } = render(
      <OverflowTabs items={items(7)} activeKey="k0" ariaLabel="More tabs" />
    );

    expect(container.firstElementChild?.className).not.toContain('@container');
    expect(document.querySelector('[data-overflow-slot="desktop-only"]')?.className)
      .toContain('mobile:hidden');
    expect(screen.getByRole('button', { name: 'More tabs' }).parentElement?.parentElement?.className)
      .toContain('mobile:flex');
  });

  it('folds against its own container when container-aware', () => {
    const { container } = render(
      <OverflowTabs items={items(7)} activeKey="k0" containerAware ariaLabel="More tabs" />
    );

    expect(container.firstElementChild?.className).toContain('@container');
    expect(document.querySelector('[data-overflow-slot="desktop-only"]')?.className)
      .toContain('@max-[1025px]:hidden');
    expect(screen.getByRole('button', { name: 'More tabs' }).parentElement?.parentElement?.className)
      .toContain('@max-[1025px]:flex');
  });

  it('passes container-aware hiding through custom item slot props', () => {
    render(
      <OverflowTabs
        items={items(7)}
        activeKey="k0"
        containerAware
        ariaLabel="More tabs"
        renderItem={(item, { hiddenOnOverflow, slotProps }) => (
          <button {...slotProps}>
            {item.label}:{String(hiddenOnOverflow)}
          </button>
        )}
      />
    );

    const tail = document.querySelector('[data-overflow-slot="desktop-only"]');
    expect(tail?.className).toContain('@max-[1025px]:hidden');
    expect(tail?.textContent).toContain('true');
  });

  it('applies optional track classes for items that overhang the track', () => {
    render(
      <OverflowTabs
        items={items(3)}
        activeKey="k0"
        ariaLabel="Tabs"
        trackClassName="py-[10px] -my-[10px]"
      />
    );

    const track = screen.getByRole('tablist');
    expect(track.className).toContain('py-[10px]');
    expect(track.className).toContain('-my-[10px]');
  });

  it('can wrap pills without a forced minimum row width or horizontal scrolling', () => {
    render(
      <OverflowTabs items={items(6)} activeKey="k0" variant="pill" wrap ariaLabel="More tabs" />
    );

    const track = screen.getByRole('tablist');
    expect(track.className).toContain('overflow-visible');
    expect(track.firstElementChild?.className).toContain('flex-wrap');
    expect(track.firstElementChild?.className).toContain('min-w-0');
    expect(track.firstElementChild?.className).not.toContain('min-w-max');
  });

  it('keeps the desktop order stable when the active item is pulled forward', () => {
    // Reordering the DOM by activeness would visibly reshuffle desktop tabs.
    render(<OverflowTabs items={items(7)} activeKey="k6" ariaLabel="More tabs" />);
    const all = [...document.querySelectorAll('[data-overflow-slot]')].map((e) => e.textContent);
    expect(all).toEqual(['Tab 0', 'Tab 1', 'Tab 2', 'Tab 3', 'Tab 4', 'Tab 5', 'Tab 6']);
    expect(inlineNames()).toEqual(['Tab 0', 'Tab 1', 'Tab 6']);
  });

  it('never hides the active item in the menu — it is always one of the three', () => {
    render(<OverflowTabs items={items(7)} activeKey="k5" ariaLabel="More tabs" />);

    expect(inlineNames()).toContain('Tab 5');
    fireEvent.click(screen.getByRole('button', { name: 'More tabs' }));
    expect(
      within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'Tab 5' })
    ).toBeNull();
  });

  it('selects from inline and from the menu', () => {
    const onSelect = vi.fn();
    render(
      <OverflowTabs items={items(7)} activeKey="k0" onSelect={onSelect} ariaLabel="More tabs" />
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Tab 1' }));
    expect(onSelect).toHaveBeenCalledWith('k1');

    fireEvent.click(screen.getByRole('button', { name: 'More tabs' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tab 4' }));
    expect(onSelect).toHaveBeenCalledWith('k4');
  });

  it('supports roving focus and keyboard selection', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <OverflowTabs items={items(3)} activeKey="k0" onSelect={onSelect} ariaLabel="More tabs" />
    );
    const tab0 = screen.getByRole('tab', { name: 'Tab 0' });
    const tab1 = screen.getByRole('tab', { name: 'Tab 1' });
    const tab2 = screen.getByRole('tab', { name: 'Tab 2' });

    expect(tab0.tabIndex).toBe(0);
    expect(tab1.tabIndex).toBe(-1);
    expect(tab0.getAttribute('aria-selected')).toBe('true');
    expect(tab1.getAttribute('aria-selected')).toBe('false');

    fireEvent.keyDown(tab0, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenLastCalledWith('k1');
    expect(document.activeElement).toBe(tab1);

    rerender(
      <OverflowTabs items={items(3)} activeKey="k1" onSelect={onSelect} ariaLabel="More tabs" />
    );
    expect(tab0.tabIndex).toBe(-1);
    expect(tab1.tabIndex).toBe(0);
    fireEvent.keyDown(tab1, { key: 'ArrowLeft' });
    expect(onSelect).toHaveBeenLastCalledWith('k0');
    expect(document.activeElement).toBe(tab0);

    fireEvent.keyDown(tab0, { key: 'ArrowLeft' });
    expect(onSelect).toHaveBeenLastCalledWith('k2');
    expect(document.activeElement).toBe(tab2);
    fireEvent.keyDown(tab2, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenLastCalledWith('k0');

    fireEvent.keyDown(tab0, { key: 'End' });
    expect(onSelect).toHaveBeenLastCalledWith('k2');
    fireEvent.keyDown(tab2, { key: 'Home' });
    expect(onSelect).toHaveBeenLastCalledWith('k0');
  });

  it('keeps keyboard focus on an overflow item pulled into the inline slots', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <OverflowTabs items={items(7)} activeKey="k5" onSelect={onSelect} ariaLabel="More tabs" />
    );
    const tab5 = screen.getByRole('tab', { name: 'Tab 5' });
    const tab6 = screen.getByRole('tab', { name: 'Tab 6' });
    vi.spyOn(tab6, 'focus').mockImplementation(() => {
      if (!tab6.classList.contains('mobile:hidden')) {
        HTMLElement.prototype.focus.call(tab6);
      }
    });

    fireEvent.keyDown(tab5, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenCalledWith('k6');

    rerender(
      <OverflowTabs items={items(7)} activeKey="k6" onSelect={onSelect} ariaLabel="More tabs" />
    );
    expect(tab6.getAttribute('data-overflow-slot')).toBe('inline');
    expect(inlineNames()).toEqual(['Tab 0', 'Tab 1', 'Tab 6']);
    expect(document.activeElement).toBe(tab6);
  });

  it('does not restore focus after a no-op keyboard selection', () => {
    function StatefulTabs() {
      const [activeKey, setActiveKey] = React.useState('k0');
      const [value, setValue] = React.useState('');
      return (
        <>
          <OverflowTabs
            items={items(7)}
            activeKey={activeKey}
            onSelect={setActiveKey}
            ariaLabel="More tabs"
          />
          <input
            aria-label="Panel field"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </>
      );
    }

    render(<StatefulTabs />);
    const tab0 = screen.getByRole('tab', { name: 'Tab 0' });
    const field = screen.getByRole('textbox', { name: 'Panel field' });
    tab0.focus();
    fireEvent.keyDown(tab0, { key: 'Home' });
    field.focus();
    fireEvent.change(field, { target: { value: 'a' } });

    expect(document.activeElement).toBe(field);
  });

  it('gives custom-rendered tabs roving focus and keyboard selection', () => {
    const onSelect = vi.fn();
    const renderCustom = (activeKey: string) => (
      <OverflowTabs
        items={items(7)}
        activeKey={activeKey}
        onSelect={onSelect}
        ariaLabel="More tabs"
        renderItem={(item, { active, slotProps, tabProps }) => (
          <button
            type="button"
            role="tab"
            aria-selected={active}
            {...slotProps}
            {...tabProps}
            onClick={() => onSelect(item.key)}
          >
            {item.label}
          </button>
        )}
      />
    );
    const { rerender } = render(renderCustom('k0'));
    const tab0 = screen.getByRole('tab', { name: 'Tab 0' });
    const tab1 = screen.getByRole('tab', { name: 'Tab 1' });
    const tab6 = screen.getByRole('tab', { name: 'Tab 6' });

    expect(tab0.tabIndex).toBe(0);
    expect(tab1.tabIndex).toBe(-1);

    fireEvent.keyDown(tab0, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenLastCalledWith('k1');
    expect(document.activeElement).toBe(tab1);

    fireEvent.keyDown(tab0, { key: 'ArrowLeft' });
    expect(onSelect).toHaveBeenLastCalledWith('k6');
    expect(document.activeElement).toBe(tab6);

    fireEvent.keyDown(tab0, { key: 'End' });
    expect(onSelect).toHaveBeenLastCalledWith('k6');
    fireEvent.keyDown(tab6, { key: 'Home' });
    expect(onSelect).toHaveBeenLastCalledWith('k0');
    expect(document.activeElement).toBe(tab0);

    // Moving onto a tab that the folded layout hides pulls it inline and keeps
    // the roving tab stop on the active item.
    rerender(renderCustom('k5'));
    const tab5 = screen.getByRole('tab', { name: 'Tab 5' });
    fireEvent.keyDown(tab5, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenLastCalledWith('k6');
    expect(document.activeElement).toBe(tab6);

    rerender(renderCustom('k6'));
    expect(tab6.getAttribute('data-overflow-slot')).toBe('inline');
    expect(tab6.tabIndex).toBe(0);
    expect(tab5.tabIndex).toBe(-1);
  });

  it('keeps keyboard focus on a folded custom-rendered tab pulled inline', () => {
    const onSelect = vi.fn();
    const renderCustom = (activeKey: string) => (
      <OverflowTabs
        items={items(7)}
        activeKey={activeKey}
        onSelect={onSelect}
        ariaLabel="More tabs"
        renderItem={(item, { active, slotProps, tabProps }) => (
          <button
            type="button"
            role="tab"
            aria-selected={active}
            {...slotProps}
            {...tabProps}
            onClick={() => onSelect(item.key)}
          >
            {item.label}
          </button>
        )}
      />
    );
    const { rerender } = render(renderCustom('k5'));
    const tab5 = screen.getByRole('tab', { name: 'Tab 5' });
    const tab6 = screen.getByRole('tab', { name: 'Tab 6' });
    vi.spyOn(tab6, 'focus').mockImplementation(() => {
      if (!tab6.classList.contains('mobile:hidden')) {
        HTMLElement.prototype.focus.call(tab6);
      }
    });

    fireEvent.keyDown(tab5, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenCalledWith('k6');
    expect(document.activeElement).not.toBe(tab6);

    rerender(renderCustom('k6'));
    expect(tab6.getAttribute('data-overflow-slot')).toBe('inline');
    expect(document.activeElement).toBe(tab6);
  });

  describe('keyboard selection of a folded tab', () => {
    const nativeFocus = HTMLElement.prototype.focus;

    function StatefulTabs({ initial }: { initial: string }) {
      const [activeKey, setActiveKey] = React.useState(initial);
      return (
        <OverflowTabs
          items={items(7)}
          activeKey={activeKey}
          onSelect={setActiveKey}
          ariaLabel="More tabs"
        />
      );
    }

    /**
     * jsdom applies no Tailwind, so display:none never stops focus(). Mimic the
     * browser: a tab still carrying `mobile:hidden` at focus() time is not
     * focusable. Before the fix the synchronous focus() was the only attempt,
     * so focus was lost when the active item swap hid the tab it came from.
     */
    const refuseFocusWhileFolded = (tab: HTMLElement) =>
      vi.spyOn(tab, 'focus').mockImplementation(function (this: HTMLElement) {
        if (!this.classList.contains('mobile:hidden')) nativeFocus.call(this);
      });

    it.each([
      { key: 'ArrowRight', from: 'Tab 2', fromKey: 'k2', to: 'Tab 3' },
      { key: 'ArrowLeft', from: 'Tab 0', fromKey: 'k0', to: 'Tab 6' },
      { key: 'End', from: 'Tab 2', fromKey: 'k2', to: 'Tab 6' },
    ])(
      '$key moves focus to a folded tab once the active item swap reveals it',
      ({ key, from, fromKey, to }) => {
        render(<StatefulTabs initial={fromKey} />);
        const source = screen.getByRole('tab', { name: from });
        const target = screen.getByRole('tab', { name: to });
        expect(target.getAttribute('data-overflow-slot')).toBe('desktop-only');
        refuseFocusWhileFolded(target);
        source.focus();

        fireEvent.keyDown(source, { key });

        expect(target.getAttribute('data-overflow-slot')).toBe('inline');
        expect(document.activeElement).toBe(target);
      }
    );

    it('does not restore focus after a no-op keyboard selection', () => {
      function StatefulTabsWithField() {
        const [activeKey, setActiveKey] = React.useState('k0');
        const [value, setValue] = React.useState('');
        return (
          <>
            <OverflowTabs
              items={items(7)}
              activeKey={activeKey}
              onSelect={setActiveKey}
              ariaLabel="More tabs"
            />
            <input
              aria-label="Panel field"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </>
        );
      }

      render(<StatefulTabsWithField />);
      const tab0 = screen.getByRole('tab', { name: 'Tab 0' });
      const field = screen.getByRole('textbox', { name: 'Panel field' });
      tab0.focus();
      fireEvent.keyDown(tab0, { key: 'Home' });
      field.focus();
      fireEvent.change(field, { target: { value: 'a' } });

      expect(document.activeElement).toBe(field);
    });
  });

  it('scrolls the selected tab fully into the visible track', () => {
    const { rerender } = render(
      <OverflowTabs items={items(7)} activeKey="k5" ariaLabel="More tabs" />
    );
    const track = document.querySelector('[data-slot="tabs-track"]') as HTMLDivElement;
    const tab6 = screen.getByRole('tab', { name: 'Tab 6' });
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 300 } as DOMRect);
    vi.spyOn(tab6, 'getBoundingClientRect').mockReturnValue({ left: 350, right: 400 } as DOMRect);

    rerender(<OverflowTabs items={items(7)} activeKey="k6" ariaLabel="More tabs" />);

    expect(track.scrollLeft).toBe(100);
  });

  it('keeps the ⋮ outside the tablist — a menu is not a valid tab', () => {
    render(<OverflowTabs items={items(7)} activeKey="k0" ariaLabel="More tabs" />);

    const track = screen.getByRole('tablist');
    const trigger = screen.getByRole('button', { name: 'More tabs' });
    expect(track.contains(trigger)).toBe(false);
  });

  it('applies optional item IDs to tabs for panel labeling', () => {
    render(
      <OverflowTabs
        items={items(2).map((item) => ({
          ...item,
          id: `test-${item.key}-tab`,
          panelId: `test-${item.key}-panel`,
        }))}
        activeKey="k0"
        semantics="tabs"
        ariaLabel="More tabs"
      />,
    );
    expect(screen.getByRole('tab', { name: 'Tab 0' }).id).toBe('test-k0-tab');
    expect(screen.getByRole('tab', { name: 'Tab 1' }).id).toBe('test-k1-tab');
    expect(screen.getByRole('tab', { name: 'Tab 0' }).getAttribute('aria-controls')).toBe(
      'test-k0-panel'
    );
  });

  it('uses navigation semantics for link bars, never tab roles', () => {
    render(
      <OverflowTabs
        items={items(5).map((i) => ({ ...i, href: `/x/${i.key}` }))}
        activeKey="k1"
        semantics="nav"
        ariaLabel="More sections"
      />
    );

    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.getByRole('navigation')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tab 1' }).getAttribute('aria-current')).toBe('page');
  });

  it('uses pressed state for filter pills', () => {
    render(
      <OverflowTabs items={items(5)} activeKey="k0" semantics="toolbar" ariaLabel="More filters" />
    );
    expect(screen.getByRole('button', { name: 'Tab 0' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('groups the overflow menu by section', () => {
    const sectioned: OverflowTabItem[] = [
      { key: 'a', label: 'A', section: 'Platform' },
      { key: 'b', label: 'B', section: 'Platform' },
      { key: 'c', label: 'C', section: 'Platform' },
      { key: 'd', label: 'D', section: 'AI Media' },
      { key: 'e', label: 'E', section: 'AI Media' },
      { key: 'f', label: 'F', section: 'Content Pack' },
    ];
    const { container } = render(
      <OverflowTabs items={sectioned} activeKey="a" ariaLabel="More tools" />
    );
    expect(container.querySelector('[data-slot="tabs-section"]')).toBeNull();
    expect(screen.queryByText('AI Media:')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More tools' }));

    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('AI Media')).toBeTruthy();
    expect(within(menu).getByText('Content Pack')).toBeTruthy();
  });

  it('keeps mobile at three while folding a larger desktop set behind its own menu', () => {
    render(
      <OverflowTabs items={items(12)} activeKey="k11" maxVisible={7} ariaLabel="More tabs" />
    );

    expect(inlineNames()).toEqual(['Tab 0', 'Tab 1', 'Tab 11']);
    const triggers = screen.getAllByRole('button', { name: 'More tabs' });
    expect(triggers).toHaveLength(2);
    fireEvent.click(triggers[1]);
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(5);
    expect(within(menu).queryByRole('menuitem', { name: 'Tab 11' })).toBeNull();
  });

  it('applies rich labels and accessible names to inline and overflow navigation', () => {
    const richItems: OverflowTabItem[] = [
      {
        key: 'first',
        label: <span>First destination</span>,
        ariaLabel: 'First destination (leaves Settings)',
        href: '/first',
      },
      ...items(3).slice(1).map((item) => ({ ...item, href: `/${item.key}` })),
      {
        key: 'last',
        label: (
          <span>
            <span>Last destination</span>
            <span>Opens Last destination</span>
          </span>
        ),
        ariaLabel: 'Last destination (leaves Settings)',
        href: '/last',
      },
    ];
    render(
      <OverflowTabs
        items={richItems}
        semantics="nav"
        mobileOnly
        ariaLabel="More sections"
      />,
    );

    expect(
      screen.getByRole('link', { name: 'First destination (leaves Settings)' }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'More sections' }));
    const last = within(screen.getByRole('menu')).getByRole('menuitem', {
      name: 'Last destination (leaves Settings)',
    });
    expect(last.getAttribute('href')).toBe('/last');
    expect(within(last).getByText('Opens Last destination')).toBeTruthy();
  });

  it('skips the desktop copies entirely when the host is mobile-only', () => {
    // SubmenuStrip is `hidden mobile:block`; 44 unreachable nodes would be waste.
    render(<OverflowTabs items={items(47)} activeKey="k0" mobileOnly ariaLabel="More" />);
    expect(desktopOnlyNames()).toHaveLength(0);
    expect(inlineNames()).toHaveLength(3);
  });
});
