"use client";

import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import React from "react";
import { useEffect } from "react";
import { FeedbackStack } from "./FeedbackStack";
import { StatusAnnouncer } from "./StatusAnnouncer";

export function FeedbackProvider({ children }: { children: React.ReactNode }) {
  const setFeedbackMounted = useFeedbackStore((state) => state.setMounted);
  const setAnnouncerMounted = useStatusAnnouncerStore((state) => state.setMounted);

  useEffect(() => {
    setFeedbackMounted(true);
    setAnnouncerMounted(true);
    return () => {
      setFeedbackMounted(false);
      setAnnouncerMounted(false);
    };
  }, [setAnnouncerMounted, setFeedbackMounted]);

  return (
    <React.Fragment>
      <FeedbackStack />
      <StatusAnnouncer />
      {children}
    </React.Fragment>
  );
}
