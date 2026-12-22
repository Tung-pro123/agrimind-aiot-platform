"use client";

import { useCallback, useState } from "react";
import { readApi } from "../lib/api";
import type { CropProfile, CropProfilesResponse } from "../lib/types";
import { useApiResource } from "./useApiResource";

export function useCropProfile() {
  const resource = useApiResource<CropProfilesResponse>("/crops", 15000);
  const [override, setOverride] = useState<{ data: CropProfilesResponse; at: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const data =
    override && override.at >= (resource.startedAt ?? 0)
      ? override.data
      : resource.data;

  const save = useCallback(
    async (profile: Omit<CropProfile, "updatedAt">) => {
      setSaving(true);
      setSaveError("");
      try {
        const updated = await readApi<CropProfilesResponse>("/crops", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(profile),
        });
        setOverride({ data: updated, at: Date.now() });
        resource.refresh();
        return updated;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Không lưu được hồ sơ cây trồng.";
        setSaveError(message);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [resource],
  );

  return {
    active: data?.active ?? null,
    presets: data?.presets ?? [],
    loading: !data && !resource.error,
    error: resource.error,
    saving,
    saveError,
    clearSaveError: () => setSaveError(""),
    save,
    refresh: resource.refresh,
  };
}
