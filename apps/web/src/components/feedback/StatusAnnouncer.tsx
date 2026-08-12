"use client";

import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import React from "react";

const STATUS_ROLE = "status";

export function StatusAnnouncer() {
  const politeText = useStatusAnnouncerStore((state) => state.politeText);
  const assertiveText = useStatusAnnouncerStore((state) => state.assertiveText);
  const nonce = useStatusAnnouncerStore((state) => state.nonce);
  return (
    <>
      <span
        key={`polite-${nonce}`}
        className="sr-only"
        role={STATUS_ROLE}
        aria-live="polite"
        aria-atomic="true"
      >
        {politeText}
      </span>
      <span
        key={`assertive-${nonce}`}
        className="sr-only"
        role={STATUS_ROLE}
        aria-live="assertive"
        aria-atomic="true"
      >
        {assertiveText}
      </span>
    </>
  );
}
