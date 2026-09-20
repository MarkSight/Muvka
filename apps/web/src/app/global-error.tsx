"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useEffect } from "react";

/**
 * Global error boundary caught by Next.js when the root layout itself crashes.
 * This is the outermost fallback — it cannot rely on the I18nProvider or any
 * other React context that lives inside the layout, so it uses English defaults.
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/global-error
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Global error:", error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <ErrorPage
          title="Something went wrong"
          message="An unexpected error occurred. Please try again or return to the home page."
          error={error}
          onRetry={() => reset()}
        />
      </body>
    </html>
  );
}
