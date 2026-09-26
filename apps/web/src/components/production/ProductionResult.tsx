"use client";

/**
 * 制作首页的「当前作品」面板：展示最新一个有效预览或成片，并给出显式的版本号与验证状态。
 *
 * 数据通道：`artifact` 由上层传入（当前调用方 `ProductionRunWorkspace` 恒传 `null`，即只走空态）；
 * 本组件不发请求，也不自己判断质量门禁。
 * 边界：没有经过门禁核验的历史预览要显式标成未验证，绝不静默当作已批准结果展示。
 * 状态：`artifact === null` 表示「还没有结果」，与「有结果但未验证」是两件事。
 */

import { useI18n } from "@/lib/i18n/provider";

/** 一次产出的可展示信息；`verified` 是唯一能区分「已核验」与「只是有一版预览」的字段。 */
export interface ProductionArtifact {
  artifactId: string;
  version: number;
  /** 正文哈希；下载链接把它带在 `data-artifact-hash` 上，用于核对用户下的是哪一版内容。 */
  contentHash: string;
  /** 是否有一份有效质量门禁正好覆盖这个哈希。 */
  verified: boolean;
  /** 下载地址；null 表示这一版没有可下载文件（未验证的版本即使有地址也不展示链接）。 */
  downloadUrl: string | null;
  /** 预览地址；null 表示没有可内联播放的预览。 */
  previewUrl: string | null;
}

/**
 * 渲染当前作品或空态。
 *
 * 有作品时依次给出：版本号、验证标签（未验证走另一条样式）、可选预览、可选下载；下载链接只在
 * `verified && downloadUrl` 同时成立时出现。空态只给标题与提示文案。
 */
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
