import { useEffect } from 'react';

/**
 * Uppy's inline Dashboard root is a bare `<div aria-label="Uppy Dashboard">`.
 * A generic element's role forbids a name (axe: `aria-prohibited-attr`), and
 * `@uppy/react` renders the dashboard markup inside the plugin rather than
 * through the React tree, so no prop reaches that node. `group` permits both
 * `aria-label` and `aria-disabled` (both already set by Uppy) without adding a
 * landmark per uploader.
 */
export const UPPY_DASHBOARD_ROOT = '.uppy-Dashboard';

export function applyUppyDashboardRoles(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>(UPPY_DASHBOARD_ROOT).forEach((el) => {
    if (!el.hasAttribute('role')) {
      el.setAttribute('role', 'group');
    }
  });
}

/**
 * Keep a permissible role on every mounted Uppy dashboard (the plugin renders
 * asynchronously and re-renders on its own). The observer only reacts to
 * subtrees that actually contain a dashboard root, so app-wide typing/DOM
 * churn does not pay for a selector query.
 */
export function useUppyDashboardA11y() {
  useEffect(() => {
    applyUppyDashboardRoles();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches(UPPY_DASHBOARD_ROOT)) {
            if (!node.hasAttribute('role')) {
              node.setAttribute('role', 'group');
            }
          } else if (node.querySelector(UPPY_DASHBOARD_ROOT)) {
            applyUppyDashboardRoles(node);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
}
