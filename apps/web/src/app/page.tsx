"use client";

/**
 * Creation home (首页会话式生成与项目选择 D-001, T-E06-F01-031/T-E06-F02-032).
 *
 * `/` is the unified creation entry: the responsive CreationHomeShell owns the
 * layout, the session rail, and — since T-E06-F02-032 — the central workspace
 * (empty generator + scope shelf, or the active-session timeline with the
 * sticky composer and locked scope chip). Project management stays reachable
 * from the shell top bar and from the scope shelf; both link /projects.
 */

import { CreationHomeShell } from "@/components/home/CreationHomeShell";

export default function CreationHomePage() {
  return <CreationHomeShell />;
}
