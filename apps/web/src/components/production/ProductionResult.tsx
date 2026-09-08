"use client";

import { useI18n } from "@/lib/i18n/provider";

/**
 * I-01 — current work panel. Renders the latest valid preview or the complete
 * film with an explicit version and verification label. Historical previews
 * that were never gate-verified are labelled as such — never silently shown
 * as approved results.
 */

export interface ProductionArtifact {
  artifactId: string;
  version: number;
  contentHash: string;
  /** Whether a valid quality gate backs this exact hash. */
  verified: boolean;
  downloadUrl: string | null;
  previewUrl: string | null;
}

export function ProductionResult(props: { artifact: ProductionArtifact | null }) {
  const { t } = useI18n();
  const { artifact } = props;
  if (!artifact) {
    return (
      <section
        className="production-result production-result-empty"
        aria-label={t.production_result_current}
      >
        <h2>{t.production_result_current}</h2>
        <p>{t.production_result_empty}</p>
      </section>
    );
  }
  return (
    <section className="production-result" aria-label={t.production_result_current}>
      <h2>{t.production_result_current}</h2>
      <p className="production-result-version">
        {t.production_result_version}: v{artifact.version}
      </p>
      <p
        className={
          artifact.verified ? "production-result-verified" : "production-result-unverified"
        }
      >
        {artifact.verified ? t.production_result_verified : t.production_result_unverified}
      </p>
      {artifact.previewUrl ? (
        <video data-testid="production-preview" src={artifact.previewUrl} controls>
          <track kind="captions" />
        </video>
      ) : null}
      {artifact.verified && artifact.downloadUrl ? (
        <a
          className="production-download"
          href={artifact.downloadUrl}
          data-artifact-hash={artifact.contentHash}
        >
          {t.production_result_download}
        </a>
      ) : null}
    </section>
  );
}
