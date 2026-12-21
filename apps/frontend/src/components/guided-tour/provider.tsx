'use client';

import {
  createContext,
  FC,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { usePathname } from 'next/navigation';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useHasOpenModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { GuidedTourOverlay, resolveGuidedTourSteps } from './overlay';
import { useGuidedTourPreferences } from './preferences';
import { GuidedTourRegistration, guidedTourSeenId } from './types';

interface GuidedTourContextValue {
  canReplay: boolean;
  registerTour: (registration: GuidedTourRegistration) => () => void;
  replayTour: () => void;
}

export const GuidedTourContext = createContext<GuidedTourContextValue>({
  canReplay: false,
  registerTour: () => () => {},
  replayTour: () => {},
});

export const useGuidedTour = () => useContext(GuidedTourContext);

const useMobileViewport = () => {
  const [mobile, setMobile] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 1025
  );
  useEffect(() => {
    const query = window.matchMedia('(max-width: 1025px)');
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return mobile;
};

export const GuidedTourProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const pathname = usePathname();
  const user = useUser();
  const hasOpenModals = useHasOpenModals();
  const mobile = useMobileViewport();
  const [registrations, setRegistrations] = useState<
    Record<string, GuidedTourRegistration>
  >({});
  const [active, setActive] = useState<{
    registration: GuidedTourRegistration;
    replay: boolean;
  } | null>(null);
  const [pendingReplay, setPendingReplay] =
    useState<GuidedTourRegistration | null>(null);
  const previousPath = useRef(pathname);
  const { preferences, loaded, markSeen, setDisabled } = useGuidedTourPreferences(user?.id);

  const current = useMemo(
    () =>
      Object.values(registrations).find(
        (registration) => registration.definition.path === pathname
      ),
    [pathname, registrations]
  );

  const registerTour = useCallback((registration: GuidedTourRegistration) => {
    const id = registration.definition.id;
    setRegistrations((currentRegistrations) => ({
      ...currentRegistrations,
      [id]: registration,
    }));
    return () => {
      setRegistrations((currentRegistrations) => {
        if (currentRegistrations[id] !== registration) return currentRegistrations;
        const next = { ...currentRegistrations };
        delete next[id];
        return next;
      });
    };
  }, []);

  const closeActive = useCallback(() => {
    if (active?.replay) active.registration.onReplayClose?.();
    setActive(null);
  }, [active]);

  const onStarted = useCallback(() => {
    if (active) markSeen(guidedTourSeenId(active.registration.definition));
  }, [active, markSeen]);

  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    // Drop only a tour that belongs to another page. This runs a frame after
    // the navigation, so the new page's tour may already have started; an
    // unconditional reset wiped it before it was seen, and nothing restarted
    // it until the next navigation.
    const frame = requestAnimationFrame(() => {
      const stale = (path: string) => path !== pathname;
      if (active?.replay && stale(active.registration.definition.path)) {
        active.registration.onReplayClose?.();
      }
      setActive((current) =>
        current && stale(current.registration.definition.path) ? null : current
      );
      setPendingReplay((current) =>
        current && stale(current.definition.path) ? null : current
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [active, pathname]);

  useEffect(() => {
    if (!hasOpenModals || !active) return;
    const frame = requestAnimationFrame(closeActive);
    return () => cancelAnimationFrame(frame);
  }, [active, closeActive, hasOpenModals]);

  useEffect(() => {
    if (
      !current?.enabled ||
      active ||
      pendingReplay ||
      !user?.id ||
      !loaded ||
      mobile ||
      hasOpenModals ||
      preferences.disabled ||
      preferences.seen.includes(guidedTourSeenId(current.definition))
    ) {
      return;
    }
    let observer: MutationObserver | null = null;
    let frame = 0;
    const check = () => {
      if (!resolveGuidedTourSteps(current.definition).length) return false;
      setActive({ registration: current, replay: false });
      observer?.disconnect();
      return true;
    };
    if (check()) return;
    observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'data-tour'],
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [active, current, hasOpenModals, loaded, mobile, pendingReplay, preferences, user?.id]);

  useEffect(() => {
    if (!pendingReplay || active || hasOpenModals) return;
    let observer: MutationObserver | null = null;
    let frame = 0;
    const finishPending = () => {
      if (pendingReplay.onReplayClose) pendingReplay.onReplayClose();
      setPendingReplay(null);
    };
    const check = () => {
      if (!resolveGuidedTourSteps(pendingReplay.definition).length) return false;
      setActive({ registration: pendingReplay, replay: true });
      setPendingReplay(null);
      observer?.disconnect();
      return true;
    };
    if (check()) return;
    observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    const timeout = window.setTimeout(finishPending, 5000);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
      observer?.disconnect();
    };
  }, [active, hasOpenModals, pendingReplay]);

  const replayTour = useCallback(() => {
    if (!current || (!current.enabled && !current.prepareReplay)) return;
    if (active?.replay) active.registration.onReplayClose?.();
    setActive(null);
    setPendingReplay(current);
    current.prepareReplay?.();
  }, [active, current]);

  const value = useMemo(
    () => ({
      canReplay: !!current && (!!current.prepareReplay || current.enabled),
      registerTour,
      replayTour,
    }),
    [current, registerTour, replayTour]
  );

  return (
    <GuidedTourContext.Provider value={value}>
      {children}
      {active && (
        <GuidedTourOverlay
          definition={active.registration.definition}
          disabled={preferences.disabled}
          onDisableChange={setDisabled}
          onStarted={onStarted}
          onClose={closeActive}
        />
      )}
    </GuidedTourContext.Provider>
  );
};
