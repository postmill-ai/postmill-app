import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GradientEditor } from './gradient-editor';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

afterEach(cleanup);

const renderEditor = () => {
  const onChange = vi.fn();
  const onCommit = vi.fn();
  render(
    <GradientEditor
      value={{
        type: 'linear',
        angle: 0,
        stops: [
          { offset: 0, color: '#112233' },
          { offset: 1, color: '#FFFFFF' },
        ],
      }}
      onChange={onChange}
      onCommit={onCommit}
    />
  );
  return { onChange, onCommit };
};

const stopEl = (index: number) =>
  document.querySelector(`[data-stop-index="${index}"]`)!;

describe('GradientEditor drag commits', () => {
  it('does not commit when a stop is clicked without moving', () => {
    const { onChange, onCommit } = renderEditor();

    act(() => {
      fireEvent.pointerDown(stopEl(0), { pointerId: 1, clientX: 10 });
      fireEvent.pointerUp(stopEl(0), { pointerId: 1 });
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('commits exactly once when a stop is dragged', () => {
    const { onChange, onCommit } = renderEditor();

    act(() => {
      fireEvent.pointerDown(stopEl(0), { pointerId: 1, clientX: 10 });
      fireEvent.pointerMove(stopEl(0), { pointerId: 1, clientX: 20 });
      fireEvent.pointerMove(stopEl(0), { pointerId: 1, clientX: 30 });
      fireEvent.pointerUp(stopEl(0), { pointerId: 1 });
    });

    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenCalledOnce();
  });

  it('commits on pointer-leave mid-drag and does not commit twice', () => {
    const { onCommit } = renderEditor();

    act(() => {
      fireEvent.pointerDown(stopEl(0), { pointerId: 1, clientX: 10 });
      fireEvent.pointerMove(stopEl(0), { pointerId: 1, clientX: 20 });
      fireEvent.pointerLeave(stopEl(0), { pointerId: 1 });
      fireEvent.pointerUp(stopEl(0), { pointerId: 1 });
    });

    expect(onCommit).toHaveBeenCalledOnce();
  });
});

describe('GradientEditor add/remove commits', () => {
  it('commits exactly once, after the new stop is present, when a stop is added', () => {
    const { onChange, onCommit } = renderEditor();

    act(() => {
      fireEvent.click(screen.getByText('Add stop'));
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].stops).toHaveLength(3);
    expect(onCommit).toHaveBeenCalledOnce();
    // The commit snapshots the document *after* the patch was written.
    expect(onChange.mock.invocationCallOrder[0]).toBeLessThan(
      onCommit.mock.invocationCallOrder[0]
    );
  });

  it('commits exactly once, after the stop is gone, when a stop is double-clicked away', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <GradientEditor
        value={{
          type: 'linear',
          angle: 0,
          stops: [
            { offset: 0, color: '#112233' },
            { offset: 0.5, color: '#445566' },
            { offset: 1, color: '#FFFFFF' },
          ],
        }}
        onChange={onChange}
        onCommit={onCommit}
      />
    );

    act(() => {
      fireEvent.dblClick(stopEl(1));
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].stops).toEqual([
      { offset: 0, color: '#112233' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    expect(onCommit).toHaveBeenCalledOnce();
    expect(onChange.mock.invocationCallOrder[0]).toBeLessThan(
      onCommit.mock.invocationCallOrder[0]
    );
  });
});

describe('GradientEditor frozen-format writes', () => {
  const renderRejected = () => {
    const onChange = vi.fn(() => false);
    const onCommit = vi.fn();
    render(
      <GradientEditor
        value={{
          type: 'linear',
          angle: 0,
          stops: [
            { offset: 0, color: '#112233' },
            { offset: 1, color: '#FFFFFF' },
          ],
        }}
        onChange={onChange}
        onCommit={onCommit}
      />
    );
    return { onChange, onCommit };
  };

  it('does not commit an added stop whose write was rejected', () => {
    const { onChange, onCommit } = renderRejected();

    act(() => {
      fireEvent.click(screen.getByText('Add stop'));
    });

    expect(onChange).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('does not commit a type switch whose write was rejected', () => {
    const { onChange, onCommit } = renderRejected();

    act(() => {
      fireEvent.click(screen.getByRole('radio', { name: 'Radial' }));
    });

    expect(onChange).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('does not commit a drag whose ticks were all rejected', () => {
    const { onChange, onCommit } = renderRejected();

    act(() => {
      fireEvent.pointerDown(stopEl(0), { pointerId: 1, clientX: 10 });
      fireEvent.pointerMove(stopEl(0), { pointerId: 1, clientX: 30 });
      fireEvent.pointerUp(stopEl(0), { pointerId: 1 });
    });

    expect(onChange).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('does not commit a slider whose ticks were all rejected', () => {
    const { onChange, onCommit } = renderRejected();

    act(() => {
      fireEvent.change(screen.getByRole('slider', { name: 'Angle' }), {
        target: { value: '45' },
      });
      fireEvent.pointerUp(screen.getByRole('slider', { name: 'Angle' }));
    });

    expect(onChange).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
