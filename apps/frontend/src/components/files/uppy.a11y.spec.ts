import { describe, it, expect } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { applyUppyDashboardRoles, useUppyDashboardA11y } from './uppy.a11y';

describe('applyUppyDashboardRoles', () => {
  it('gives every Uppy Dashboard root a role that permits its aria-label', () => {
    document.body.innerHTML = `
      <div class="uppy-Container">
        <div class="uppy-Dashboard" aria-label="Uppy Dashboard" aria-disabled="false"></div>
      </div>
      <div class="uppy-Dashboard" aria-label="Second dashboard"></div>
    `;

    applyUppyDashboardRoles(document);

    const roots = document.querySelectorAll('.uppy-Dashboard');
    expect(roots).toHaveLength(2);
    roots.forEach((root) => expect(root.getAttribute('role')).toBe('group'));
  });

  it('leaves an existing role untouched', () => {
    document.body.innerHTML =
      '<div class="uppy-Dashboard" role="region" aria-label="Dashboard"></div>';

    applyUppyDashboardRoles(document);

    expect(
      document.querySelector('.uppy-Dashboard')!.getAttribute('role'),
    ).toBe('region');
  });

  it('can be scoped to a container', () => {
    document.body.innerHTML = `
      <section id="scope"><div class="uppy-Dashboard"></div></section>
      <div class="uppy-Dashboard" id="outside"></div>
    `;

    applyUppyDashboardRoles(document.getElementById('scope')!);

    expect(
      document.querySelector('#scope .uppy-Dashboard')!.getAttribute('role'),
    ).toBe('group');
    expect(document.getElementById('outside')!.getAttribute('role')).toBeNull();
  });
});

describe('useUppyDashboardA11y', () => {
  it('tags a dashboard Uppy mounts after the hook ran', async () => {
    renderHook(() => useUppyDashboardA11y());

    const container = document.createElement('div');
    container.innerHTML =
      '<div class="uppy-Dashboard" aria-label="Uppy Dashboard"></div>';
    document.body.appendChild(container);

    await waitFor(() =>
      expect(
        document.querySelector('.uppy-Dashboard')!.getAttribute('role'),
      ).toBe('group'),
    );
  });
});
