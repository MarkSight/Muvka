import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { mediaAssetMemberships, mediaAssetVersions } from "../schema.js";

describe("media asset version schema", () => {
  it("owns immutable Data Root identity and technical metadata", () => {
    const version = getTableConfig(mediaAssetVersions);
    expect(version.name).toBe("media_asset_versions");
    expect(
      version.columns
        .filter((column) =>
          ["owner_user_id", "data_ref", "sha256", "byte_length"].includes(column.name),
        )
        .every((column) => column.notNull),
    ).toBe(true);
    expect(version.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "width",
        "height",
        "duration_ms",
        "fps",
        "audio_codec",
        "audio_sample_rate_hz",
        "audio_channels",
      ]),
    );
    expect(version.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "media_asset_versions_kind_check",
        "media_asset_versions_byte_length_check",
        "media_asset_versions_dimensions_check",
        "media_asset_versions_time_check",
        "media_asset_versions_audio_check",
      ]),
    );
    expect(
      version.indexes.find((entry) => entry.config.name.endsWith("owner_hash_unique"))?.config
        .unique,
    ).toBe(true);
  });

  it("models scope visibility independently from the stored payload", () => {
    const membership = getTableConfig(mediaAssetMemberships);
    expect(membership.name).toBe("media_asset_memberships");
    expect(membership.foreignKeys).toHaveLength(2);
    expect(membership.columns.find((column) => column.name === "scope_id")?.notNull).toBe(true);
    expect(membership.columns.find((column) => column.name === "media_version_id")?.notNull).toBe(
      true,
    );
    expect(membership.indexes.map((entry) => entry.config.name)).toEqual(
      expect.arrayContaining([
        "media_asset_memberships_scope_version_unique",
        "media_asset_memberships_scope_state_idx",
        "media_asset_memberships_version_idx",
      ]),
    );
    expect(membership.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "media_asset_memberships_state_check",
        "media_asset_memberships_removed_check",
      ]),
    );
  });
});
