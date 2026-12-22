"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Droplets,
  Leaf,
  RotateCcw,
  Save,
  Sprout,
  Thermometer,
  Wind,
} from "lucide-react";
import Header from "../components/Header";
import Sidebar from "../components/Sidebar";
import { useApiResource } from "../hooks/useApiResource";
import { useCropProfile } from "../hooks/useCropProfile";
import { useTelemetry } from "../hooks/useTelemetry";
import { displayTime } from "../lib/api";
import {
  CROP_METRIC_SPECS,
  clampPercent,
  evaluateCropProfile,
  extractLiveCropInputs,
  sameCropProfile,
  verdictBadgeClass,
  type CropMetricKey,
} from "../lib/crops";
import type { CropProfile } from "../lib/types";

interface DraftForm {
  name: string;
  stage: string;
  soilMin: string;
  soilMax: string;
  tempMin: string;
  tempMax: string;
  humMin: string;
  humMax: string;
}

interface AlertRow {
  station_id?: string;
  station_name?: string;
  window_type?: string;
  created_at?: number;
  anomalies?: { type?: string; msg?: string; severity?: string }[];
}

const CROP_ALERT_TYPES = new Set([
  "SOIL_MOISTURE_CRITICAL_LOW",
  "SOIL_MOISTURE_SATURATED",
  "LOW_AIR_TEMP",
  "EXTREME_HEAT_ALERT",
  "LOW_AIR_HUMIDITY",
  "HIGH_AIR_HUMIDITY",
]);

function toDraft(profile: CropProfile): DraftForm {
  return {
    name: profile.name,
    stage: profile.stage,
    soilMin: String(profile.soil[0]),
    soilMax: String(profile.soil[1]),
    tempMin: String(profile.temperature[0]),
    tempMax: String(profile.temperature[1]),
    humMin: String(profile.humidity[0]),
    humMax: String(profile.humidity[1]),
  };
}

function parseDraft(draft: DraftForm): { profile?: Omit<CropProfile, "updatedAt">; error?: string } {
  const name = draft.name.trim();
  const stage = draft.stage.trim();
  if (!name || name.length > 60 || !stage || stage.length > 60) {
    return { error: "Tên cây và giai đoạn cần từ 1 đến 60 ký tự." };
  }
  const parsePair = (lowStr: string, highStr: string, label: string, min: number, max: number): [number, number] | string => {
    const low = Number(lowStr);
    const high = Number(highStr);
    if (!lowStr.trim() || !highStr.trim() || !Number.isFinite(low) || !Number.isFinite(high)) {
      return `${label}: vui lòng nhập số hợp lệ.`;
    }
    if (low < min || high > max || low >= high) {
      return `${label}: mức thấp phải nhỏ hơn mức cao và nằm trong khoảng ${min} đến ${max}.`;
    }
    return [low, high];
  };
  const soil = parsePair(draft.soilMin, draft.soilMax, "Độ ẩm đất", 0, 100);
  if (typeof soil === "string") return { error: soil };
  const temperature = parsePair(draft.tempMin, draft.tempMax, "Nhiệt độ không khí", -50, 70);
  if (typeof temperature === "string") return { error: temperature };
  const humidity = parsePair(draft.humMin, draft.humMax, "Độ ẩm không khí", 0, 100);
  if (typeof humidity === "string") return { error: humidity };

  return { profile: { name, stage, soil, temperature, humidity } };
}

function metricIcon(field: CropMetricKey) {
  if (field === "soil") return Droplets;
  if (field === "temperature") return Thermometer;
  return Wind;
}

export default function CropsPage() {
  const crop = useCropProfile();
  const alerts = useApiResource<AlertRow[]>("/alerts", 5000);
  const { telemetry, connected, error: telemetryError } = useTelemetry(event => {
    if (event.type === "CROP_PROFILE_UPDATED") crop.refresh();
    if (event.type === "ALERT_EVENT") alerts.refresh();
  });

  const [draft, setDraft] = useState<DraftForm | null>(null);
  const [formError, setFormError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (crop.active && !dirty) {
      setDraft(toDraft(crop.active));
    }
  }, [crop.active, dirty]);

  const liveInputs = extractLiveCropInputs(telemetry);
  const activeEval = crop.active ? evaluateCropProfile(crop.active, liveInputs) : null;

  const comparisonRows: { profile: CropProfile; isActive: boolean; isPreset: boolean }[] = [];
  if (crop.active && !crop.presets.some(p => sameCropProfile(p, crop.active))) {
    comparisonRows.push({ profile: crop.active, isActive: true, isPreset: false });
  }
  for (const preset of crop.presets) {
    comparisonRows.push({
      profile: preset,
      isActive: sameCropProfile(preset, crop.active),
      isPreset: true,
    });
  }

  const cropAlerts = (alerts.data ?? [])
    .flatMap(item =>
      (item.anomalies ?? [])
        .filter(a => a.type && CROP_ALERT_TYPES.has(a.type))
        .map((a, idx) => ({
          key: `${item.station_id ?? "dev"}-${item.created_at ?? 0}-${idx}`,
          station: item.station_name || (item.station_id === "device" ? "Toàn khu A" : item.station_id) || "Khu A",
          windowType: item.window_type,
          createdAt: item.created_at,
          msg: a.msg || "",
          severity: a.severity || "WARNING",
        })),
    )
    .slice(0, 6);

  function updateField<K extends keyof DraftForm>(key: K, value: string) {
    setDraft(prev => (prev ? { ...prev, [key]: value } : prev));
    setDirty(true);
    setFormError("");
    setSavedNotice("");
    crop.clearSaveError();
  }

  async function applyProfile(profile: Omit<CropProfile, "updatedAt">) {
    setFormError("");
    setSavedNotice("");
    try {
      const updated = await crop.save(profile);
      setDraft(toDraft(updated.active));
      setDirty(false);
      setSavedNotice(
        `Đã áp dụng hồ sơ ${updated.active.name} (${updated.active.stage}) cho khu A. Stream Engine sẽ dùng ngưỡng mới từ thời điểm ${displayTime(updated.active.updatedAt)}.`,
      );
    } catch {
      // Error is exposed via crop.saveError
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const parsed = parseDraft(draft);
    if (parsed.error || !parsed.profile) {
      setFormError(parsed.error || "Thông tin hồ sơ chưa hợp lệ.");
      return;
    }
    await applyProfile(parsed.profile);
  }

  function loadPresetToEditor(preset: CropProfile) {
    setDraft(toDraft(preset));
    setDirty(!sameCropProfile(preset, crop.active));
    setFormError("");
    setSavedNotice("");
    crop.clearSaveError();
  }

  const parsedDraft = draft ? parseDraft(draft).profile : undefined;
  const hasUnsavedChanges = Boolean(parsedDraft && crop.active && !sameCropProfile(parsedDraft, crop.active)) || dirty;

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Crops" />
      <div className="md:ml-64">
        <Header title="Hồ sơ cây trồng & chẩn đoán" connected={connected} />
        <main className="max-w-7xl mx-auto p-5 md:p-7 space-y-6">
          {/* Active Crop Banner */}
          <section className="auth-hero-panel rounded-2xl text-white p-6 md:p-7 flex flex-wrap justify-between items-center gap-5 shadow-md">
            <div className="space-y-1.5">
              <div className="text-emerald-200 flex items-center gap-2 text-xs font-semibold">
                <Sprout size={16} /> Khu A · Đánh giá ngưỡng riêng theo từng cây trồng
              </div>
              <h2 className="text-2xl md:text-[26px] font-bold text-white tracking-tight">
                {crop.active ? `${crop.active.name} · ${crop.active.stage}` : "Đang tải hồ sơ cây trồng…"}
              </h2>
              <p className="text-sm text-emerald-100/90">
                {crop.active?.updatedAt
                  ? `Cập nhật lúc ${displayTime(crop.active.updatedAt)} · `
                  : ""}
                Các khoảng mẫu là dữ liệu demo cho bộ mô phỏng, có thể tùy chỉnh ngay bên dưới.
              </p>
            </div>
            {activeEval && (
              <div className="rounded-xl bg-emerald-900/80 border border-emerald-700/80 px-4 py-3 text-sm max-w-sm">
                <p className="text-xs text-emerald-200 font-medium">Đánh giá tức thời trên số đo hiện tại</p>
                <p className="mt-1 font-semibold flex items-center gap-2">
                  {activeEval.overall === "ok" ? (
                    <CheckCircle2 size={17} className="text-emerald-300 shrink-0" />
                  ) : (
                    <AlertTriangle size={17} className="text-amber-300 shrink-0" />
                  )}
                  <span>{activeEval.summary}</span>
                </p>
              </div>
            )}
          </section>

          {(crop.error || telemetryError) && (
            <p role="alert" className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-900">
              {crop.error || telemetryError}
            </p>
          )}
          {savedNotice && (
            <p role="status" className="rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-900 flex items-center gap-2">
              <CheckCircle2 size={17} className="text-emerald-700 shrink-0" />
              <span>{savedNotice}</span>
            </p>
          )}
          {(formError || crop.saveError) && (
            <p role="alert" className="rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-800">
              {formError || crop.saveError}
            </p>
          )}

          {/* Main 2-column Editor + Live Diagnosis */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left: Presets + Custom Threshold Editor */}
            <section className="lg:col-span-5 clean-card p-5 space-y-5">
              <div>
                <h2 className="font-bold text-slate-900 text-base">1. Chọn hồ sơ mẫu (Demo)</h2>
                <p className="text-xs text-slate-500 mt-1">
                  Chọn nhanh một cây trồng mẫu để thấy cùng một số đo độ ẩm đất và thời tiết đổi đánh giá như thế nào.
                </p>
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-1 gap-2.5">
                  {crop.presets.map(preset => {
                    const isActive = sameCropProfile(preset, crop.active);
                    const isLoaded = Boolean(parsedDraft && sameCropProfile(preset, parsedDraft));
                    return (
                      <div
                        key={preset.name}
                        className={`rounded-xl border p-3 transition-colors ${
                          isActive
                            ? "border-emerald-600 bg-emerald-50/70"
                            : isLoaded
                              ? "border-emerald-300 bg-slate-50"
                              : "border-slate-200 bg-white"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <p className="font-semibold text-sm text-slate-900 flex items-center gap-1.5">
                              <Leaf size={14} className="text-emerald-700" />
                              {preset.name}
                              <span className="font-normal text-slate-500">· {preset.stage}</span>
                            </p>
                            <p className="text-xs text-slate-600 mt-1">
                              Đất {preset.soil[0]}–{preset.soil[1]}% · Không khí {preset.temperature[0]}–{preset.temperature[1]}°C · Ẩm KK {preset.humidity[0]}–{preset.humidity[1]}%
                            </p>
                          </div>
                          {isActive && (
                            <span className="shrink-0 rounded-full bg-emerald-700 px-2 py-0.5 text-[10px] font-semibold text-white">
                              Đang dùng
                            </span>
                          )}
                        </div>
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={crop.saving || isActive}
                            onClick={() => applyProfile(preset)}
                            className="rounded-md bg-emerald-700 hover:bg-emerald-800 disabled:opacity-40 px-2.5 py-1 text-xs font-semibold text-white"
                          >
                            Áp dụng ngay
                          </button>
                          <button
                            type="button"
                            disabled={crop.saving}
                            onClick={() => loadPresetToEditor(preset)}
                            className="rounded-md border border-slate-300 hover:bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700"
                          >
                            Nạp để chỉnh sửa
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="border-t border-slate-100 pt-4">
                <h2 className="font-bold text-slate-900 text-base">2. Tùy chỉnh ngưỡng cho khu A</h2>
                <p className="text-xs text-slate-500 mt-1">
                  Ngưỡng nhiệt độ không khí đọc từ <code className="bg-slate-100 px-1 rounded">WEATHER_01</code>, tách riêng với nhiệt độ đất của <code className="bg-slate-100 px-1 rounded">SOIL_01</code>.
                </p>

                {draft && (
                  <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="crop-name" className="block text-xs font-medium text-slate-700 mb-1">
                          Tên cây trồng
                        </label>
                        <input
                          id="crop-name"
                          type="text"
                          maxLength={60}
                          required
                          value={draft.name}
                          onChange={e => updateField("name", e.target.value)}
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:border-emerald-600"
                        />
                      </div>
                      <div>
                        <label htmlFor="crop-stage" className="block text-xs font-medium text-slate-700 mb-1">
                          Giai đoạn sinh trưởng
                        </label>
                        <input
                          id="crop-stage"
                          type="text"
                          maxLength={60}
                          required
                          value={draft.stage}
                          onChange={e => updateField("stage", e.target.value)}
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:border-emerald-600"
                        />
                      </div>
                    </div>

                    <fieldset className="rounded-lg bg-slate-50 p-3 space-y-2">
                      <legend className="text-xs font-semibold text-slate-700">Độ ẩm đất · SOIL_01 (%)</legend>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="text-xs text-slate-600">
                          Mức thấp (%)
                          <input
                            type="number"
                            step="any"
                            min={0}
                            max={100}
                            value={draft.soilMin}
                            onChange={e => updateField("soilMin", e.target.value)}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                          />
                        </label>
                        <label className="text-xs text-slate-600">
                          Mức cao (%)
                          <input
                            type="number"
                            step="any"
                            min={0}
                            max={100}
                            value={draft.soilMax}
                            onChange={e => updateField("soilMax", e.target.value)}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                          />
                        </label>
                      </div>
                    </fieldset>

                    <fieldset className="rounded-lg bg-slate-50 p-3 space-y-2">
                      <legend className="text-xs font-semibold text-slate-700">Nhiệt độ không khí · WEATHER_01 (°C)</legend>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="text-xs text-slate-600">
                          Mức thấp (°C)
                          <input
                            type="number"
                            step="any"
                            min={-50}
                            max={70}
                            value={draft.tempMin}
                            onChange={e => updateField("tempMin", e.target.value)}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                          />
                        </label>
                        <label className="text-xs text-slate-600">
                          Mức cao (°C)
                          <input
                            type="number"
                            step="any"
                            min={-50}
                            max={70}
                            value={draft.tempMax}
                            onChange={e => updateField("tempMax", e.target.value)}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                          />
                        </label>
                      </div>
                    </fieldset>

                    <fieldset className="rounded-lg bg-slate-50 p-3 space-y-2">
                      <legend className="text-xs font-semibold text-slate-700">Độ ẩm không khí · WEATHER_01 (%)</legend>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="text-xs text-slate-600">
                          Mức thấp (%)
                          <input
                            type="number"
                            step="any"
                            min={0}
                            max={100}
                            value={draft.humMin}
                            onChange={e => updateField("humMin", e.target.value)}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                          />
                        </label>
                        <label className="text-xs text-slate-600">
                          Mức cao (%)
                          <input
                            type="number"
                            step="any"
                            min={0}
                            max={100}
                            value={draft.humMax}
                            onChange={e => updateField("humMax", e.target.value)}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                          />
                        </label>
                      </div>
                    </fieldset>

                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="submit"
                        disabled={crop.saving}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white"
                      >
                        <Save size={15} />
                        {crop.saving ? "Đang lưu…" : "Lưu hồ sơ khu A"}
                      </button>
                      {hasUnsavedChanges && crop.active && (
                        <button
                          type="button"
                          onClick={() => {
                            setDraft(toDraft(crop.active!));
                            setDirty(false);
                            setFormError("");
                            crop.clearSaveError();
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <RotateCcw size={14} /> Khôi phục đang dùng
                        </button>
                      )}
                    </div>
                  </form>
                )}
              </div>
            </section>

            {/* Right: Live Evaluation for Active Crop + Stream Engine Alerts */}
            <div className="lg:col-span-7 space-y-5">
              <section className="clean-card p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-bold text-slate-900 text-base">
                      Chẩn đoán số đo hiện tại theo {crop.active ? crop.active.name : "hồ sơ khu A"}
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Cập nhật trực tiếp từ cảm biến mô phỏng theo từng lần đo mới nhất.
                    </p>
                  </div>
                  <Link href="/simulation" className="text-xs font-semibold text-emerald-700 inline-flex items-center gap-1 hover:underline">
                    Đổi tín hiệu mô phỏng <ArrowUpRight size={14} />
                  </Link>
                </div>

                {activeEval ? (
                  <div className="space-y-3.5">
                    {activeEval.items.map(item => {
                      const Icon = metricIcon(item.spec.field);
                      const rangeLeft = clampPercent(item.range[0], item.spec.scaleMin, item.spec.scaleMax);
                      const rangeRight = clampPercent(item.range[1], item.spec.scaleMin, item.spec.scaleMax);
                      const markerPos =
                        item.value != null
                          ? clampPercent(item.value, item.spec.scaleMin, item.spec.scaleMax)
                          : null;

                      return (
                        <article key={item.spec.field} className="rounded-xl border border-slate-200 p-4 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="p-2 rounded-lg bg-slate-100 text-emerald-700">
                                <Icon size={17} />
                              </span>
                              <div>
                                <h3 className="font-semibold text-sm text-slate-900">{item.spec.label}</h3>
                                <p className="text-xs text-slate-500">
                                  Nguồn: {item.spec.deviceId} · Khoảng đặt: {item.range[0]}–{item.range[1]}
                                  {item.spec.unit}
                                </p>
                              </div>
                            </div>
                            <div className="flex items-center gap-3">
                              <span className="text-xl font-bold tabular-nums text-slate-900">
                                {item.value == null ? "—" : `${item.value.toLocaleString("vi-VN")}${item.spec.unit}`}
                              </span>
                              <span
                                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${verdictBadgeClass(item.verdict)}`}
                              >
                                {item.statusLabel}
                              </span>
                            </div>
                          </div>

                          {/* Visual range bar */}
                          <div className="space-y-1">
                            <div className="relative h-2.5 rounded-full bg-slate-100 overflow-visible">
                              <div
                                className="absolute top-0 bottom-0 rounded-full bg-emerald-200 border border-emerald-400"
                                style={{ left: `${rangeLeft}%`, width: `${Math.max(2, rangeRight - rangeLeft)}%` }}
                              />
                              {markerPos != null && (
                                <div
                                  className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full border-2 border-white shadow ${
                                    item.verdict === "ok"
                                      ? "bg-emerald-700"
                                      : item.verdict === "low"
                                        ? "bg-amber-600"
                                        : "bg-red-600"
                                  }`}
                                  style={{ left: `${markerPos}%` }}
                                  title={`${item.spec.label}: ${item.value}${item.spec.unit}`}
                                />
                              )}
                            </div>
                            <div className="flex justify-between text-[11px] text-slate-400 tabular-nums">
                              <span>{item.spec.scaleMin}{item.spec.unit}</span>
                              <span className="text-emerald-700 font-medium">
                                Khoảng phù hợp: {item.range[0]}–{item.range[1]}{item.spec.unit}
                              </span>
                              <span>{item.spec.scaleMax}{item.spec.unit}</span>
                            </div>
                          </div>

                          <p className="text-xs text-slate-600">{item.advice}</p>
                        </article>
                      );
                    })}

                    <div className="rounded-lg bg-slate-50 border border-slate-200 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                      <span>
                        <strong>Nhiệt độ đất (SOIL_01)</strong> được theo dõi tách riêng, không trộn vào ngưỡng nhiệt độ không khí:
                      </span>
                      <span className="font-semibold text-slate-900 tabular-nums">
                        {liveInputs.soilTemp == null ? "—" : `${liveInputs.soilTemp.toLocaleString("vi-VN")}°C`}
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-slate-500">Đang tải thông tin chẩn đoán…</p>
                )}
              </section>

              {/* Stream Engine Alerts matching crop profile */}
              <section className="clean-card p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-bold text-slate-900 text-base">Cảnh báo theo cây trồng từ Stream Engine</h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Phát sinh sau mỗi cửa sổ tổng hợp 1 phút trên các mẫu đo mới hơn thời điểm đổi hồ sơ.
                    </p>
                  </div>
                  <Link href="/ai-insights" className="text-xs font-semibold text-emerald-700 inline-flex items-center gap-1 hover:underline">
                    Xem tất cả cảnh báo <ArrowUpRight size={14} />
                  </Link>
                </div>

                {!cropAlerts.length ? (
                  <p className="text-sm text-slate-500 rounded-lg bg-slate-50 p-3.5">
                    Chưa có cảnh báo cửa sổ mới cho hồ sơ hiện tại. Sau khi đổi cây trồng, chờ tối đa ~1 phút để Stream Engine chốt cửa sổ dữ liệu mới.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {cropAlerts.map(item => (
                      <article key={item.key} className="rounded-lg border border-amber-200 bg-amber-50/60 p-3 text-sm">
                        <div className="flex flex-wrap justify-between items-center gap-2 text-xs text-amber-900/80">
                          <span className="font-semibold">
                            {item.station}
                            {item.windowType ? ` · ${item.windowType}` : ""}
                          </span>
                          <span>{displayTime(item.createdAt)}</span>
                        </div>
                        <p className="mt-1 text-slate-800">{item.msg}</p>
                      </article>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>

          {/* Cross-crop comparison matrix */}
          <section className="clean-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-bold text-slate-900 text-base">
                  Đối chiếu cùng số đo hiện tại qua các loại cây trồng khác nhau
                </h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Số đo đang dùng để so sánh:{" "}
                  <strong>Độ ẩm đất {liveInputs.soil == null ? "—" : `${liveInputs.soil}%`}</strong> ·{" "}
                  <strong>Nhiệt độ không khí {liveInputs.temperature == null ? "—" : `${liveInputs.temperature}°C`}</strong> ·{" "}
                  <strong>Độ ẩm không khí {liveInputs.humidity == null ? "—" : `${liveInputs.humidity}%`}</strong>
                </p>
              </div>
              <span className="text-xs text-slate-500">Ngưỡng minh họa cho demo mô phỏng</span>
            </div>

            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead className="bg-slate-50 text-slate-600 text-xs uppercase">
                  <tr>
                    <th className="p-3">Cây trồng & giai đoạn</th>
                    {CROP_METRIC_SPECS.map(spec => (
                      <th key={spec.field} className="p-3">
                        {spec.label} ({spec.unit})
                      </th>
                    ))}
                    <th className="p-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {comparisonRows.map(row => {
                    const evaluated = evaluateCropProfile(row.profile, liveInputs);
                    return (
                      <tr
                        key={`${row.profile.name}-${row.profile.stage}-${row.isPreset ? "p" : "c"}`}
                        className={`border-t border-slate-100 ${row.isActive ? "bg-emerald-50/50" : ""}`}
                      >
                        <td className="p-3">
                          <div className="font-semibold text-slate-900 flex items-center gap-2">
                            <span>{row.profile.name}</span>
                            {row.isActive && (
                              <span className="rounded-full bg-emerald-700 px-2 py-0.5 text-[10px] font-semibold text-white">
                                Đang áp dụng
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-slate-500">{row.profile.stage}</div>
                        </td>
                        {evaluated.items.map(item => (
                          <td key={item.spec.field} className="p-3 align-top">
                            <div className="text-xs text-slate-500 tabular-nums">
                              Ngưỡng: {item.range[0]}–{item.range[1]}
                              {item.spec.unit}
                            </div>
                            <span
                              className={`mt-1 inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${verdictBadgeClass(item.verdict)}`}
                            >
                              {item.statusLabel}
                            </span>
                          </td>
                        ))}
                        <td className="p-3 text-right align-middle">
                          {row.isActive ? (
                            <span className="text-xs font-semibold text-emerald-700">Đang chọn</span>
                          ) : (
                            <button
                              type="button"
                              disabled={crop.saving}
                              onClick={() => applyProfile(row.profile)}
                              className="rounded-md border border-emerald-700 text-emerald-700 hover:bg-emerald-50 disabled:opacity-50 px-3 py-1.5 text-xs font-semibold"
                            >
                              Áp dụng
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
