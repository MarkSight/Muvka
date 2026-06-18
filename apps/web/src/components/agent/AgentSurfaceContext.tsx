"use client";

import { usePathname } from "next/navigation";
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { AgentSurfaceContext } from "./AgentConversation";

type AgentSurfaceContextValue = {
  context: AgentSurfaceContext;
  setOverrides: (next: Partial<AgentSurfaceContext>) => void;
};

const Context = createContext<AgentSurfaceContextValue | null>(null);

export function AgentSurfaceProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [overrides, setRawOverrides] = useState<Partial<AgentSurfaceContext>>({});
  const stage = pathname.split(`/p/${projectId}/`)[1]?.split("/")[0];
  const routeContext = useMemo<AgentSurfaceContext>(
    () => ({
      stage: stage ?? "unknown",
      route: pathname,
    }),
    [pathname, stage],
  );

  // Reset page-specific overrides whenever navigation changes the route.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname intentionally triggers the reset without being read.
  useEffect(() => {
    setRawOverrides({});
  }, [pathname]);

  const setOverrides = useCallback((next: Partial<AgentSurfaceContext>) => {
    setRawOverrides(next);
  }, []);

  const value = useMemo<AgentSurfaceContextValue>(
    () => ({
      context: {
        ...routeContext,
        ...overrides,
        stage: overrides.stage ?? routeContext.stage,
        route: overrides.route ?? routeContext.route,
      },
      setOverrides,
    }),
    [routeContext, overrides, setOverrides],
  );

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useAgentSurfaceContext(): AgentSurfaceContext {
  const value = useContext(Context);
  if (!value) return { stage: "unknown" };
  return value.context;
}

export function useAgentSurfaceOverrides(next: Partial<AgentSurfaceContext>): void {
  const value = useContext(Context);
  const setOverrides = value?.setOverrides;
  useEffect(() => {
    if (!setOverrides) return;
    setOverrides(next);
    return () => setOverrides({});
  }, [setOverrides, next]);
}
