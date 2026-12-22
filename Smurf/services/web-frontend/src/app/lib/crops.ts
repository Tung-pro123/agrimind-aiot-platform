import type { CropProfile } from "./types";

export type CropMetricKey = "soil" | "temperature" | "humidity";
export type MetricVerdict = "low" | "ok" | "high" | "missing";

export interface CropMetricSpec {
  field: CropMetricKey;
  deviceId: "SOIL_01" | "WEATHER_01";
  readingKey: "soil_moisture" | "temperature" | "humidity";
  label: string;
  unit: string;
  minBound: number;
  maxBound: number;
  scaleMin: number;
  scaleMax: number;
  lowLabel: string;
  highLabel: string;
  lowAdvice: string;
  highAdvice: string;
  okAdvice: string;
}

export const CROP_METRIC_SPECS: CropMetricSpec[] = [
  {
    field: "soil",
    deviceId: "SOIL_01",
    readingKey: "soil_moisture",
    label: "Độ ẩm đất",
    unit: "%",
    minBound: 0,
    maxBound: 100,
    scaleMin: 0,
    scaleMax: 100,
    lowLabel: "Thiếu ẩm đất",
    highLabel: "Thừa ẩm / úng",
    lowAdvice: "Đất đang khô hơn nhu cầu của cây — cân nhắc tưới bổ sung.",
    highAdvice: "Đất đang ẩm hơn ngưỡng phù hợp — tránh tưới thêm, kiểm tra thoát nước.",
    okAdvice: "Độ ẩm đất nằm trong khoảng phù hợp cho hồ sơ cây này.",
  },
  {
    field: "temperature",
    deviceId: "WEATHER_01",
    readingKey: "temperature",
    label: "Nhiệt độ không khí",
    unit: "°C",
    minBound: -50,
    maxBound: 70,
    scaleMin: 0,
    scaleMax: 50,
    lowLabel: "Lạnh hơn ngưỡng",
    highLabel: "Nóng vượt ngưỡng",
    lowAdvice: "Nhiệt độ không khí thấp hơn khoảng phù hợp của cây.",
    highAdvice: "Nhiệt độ không khí cao hơn ngưỡng chịu nhiệt — theo dõi che nắng hoặc làm mát.",
    okAdvice: "Nhiệt độ không khí phù hợp với giai đoạn sinh trưởng hiện tại.",
  },
  {
    field: "humidity",
    deviceId: "WEATHER_01",
    readingKey: "humidity",
    label: "Độ ẩm không khí",
    unit: "%",
    minBound: 0,
    maxBound: 100,
    scaleMin: 0,
    scaleMax: 100,
    lowLabel: "Không khí khô",
    highLabel: "Không khí ẩm cao",
    lowAdvice: "Độ ẩm không khí thấp hơn ngưỡng — cây có thể thoát hơi nước nhanh.",
    highAdvice: "Độ ẩm không khí cao hơn ngưỡng — lưu ý thông gió và nguy cơ nấm bệnh.",
    okAdvice: "Độ ẩm không khí nằm trong khoảng phù hợp.",
  },
];

export interface MetricEvaluation {
  spec: CropMetricSpec;
  range: [number, number];
  value: number | null;
  verdict: MetricVerdict;
  statusLabel: string;
  advice: string;
}

export interface CropEvaluation {
  items: MetricEvaluation[];
  outOfRangeCount: number;
  measuredCount: number;
  overall: "ok" | "attention" | "missing";
  summary: string;
}

export function extractLiveCropInputs(telemetry: Record<string, Record<string, unknown>>) {
  const readNum = (device: string, key: string) => {
    const val = telemetry[device]?.[key];
    return typeof val === "number" && Number.isFinite(val) ? val : null;
  };
  return {
    soil: readNum("SOIL_01", "soil_moisture"),
    soilTemp: readNum("SOIL_01", "temperature"),
    temperature: readNum("WEATHER_01", "temperature"),
    humidity: readNum("WEATHER_01", "humidity"),
  };
}

export function evaluateCropProfile(
  profile: CropProfile,
  inputs: { soil: number | null; temperature: number | null; humidity: number | null },
): CropEvaluation {
  const items: MetricEvaluation[] = CROP_METRIC_SPECS.map(spec => {
    const range = profile[spec.field];
    const value = inputs[spec.field];
    if (value == null) {
      return {
        spec,
        range,
        value: null,
        verdict: "missing",
        statusLabel: "Chưa có số đo",
        advice: `Chưa nhận được số đo mới từ ${spec.deviceId}.`,
      };
    }
    if (value < range[0]) {
      return {
        spec,
        range,
        value,
        verdict: "low",
        statusLabel: spec.lowLabel,
        advice: spec.lowAdvice,
      };
    }
    if (value > range[1]) {
      return {
        spec,
        range,
        value,
        verdict: "high",
        statusLabel: spec.highLabel,
        advice: spec.highAdvice,
      };
    }
    return {
      spec,
      range,
      value,
      verdict: "ok",
      statusLabel: "Trong khoảng",
      advice: spec.okAdvice,
    };
  });

  const measured = items.filter(item => item.verdict !== "missing");
  const issues = items.filter(item => item.verdict === "low" || item.verdict === "high");

  if (!measured.length) {
    return {
      items,
      outOfRangeCount: 0,
      measuredCount: 0,
      overall: "missing",
      summary: "Đang chờ dữ liệu cảm biến SOIL_01 và WEATHER_01.",
    };
  }
  if (!issues.length) {
    return {
      items,
      outOfRangeCount: 0,
      measuredCount: measured.length,
      overall: "ok",
      summary: `Tất cả ${measured.length} chỉ số đang nằm trong khoảng đặt cho ${profile.name}.`,
    };
  }
  return {
    items,
    outOfRangeCount: issues.length,
    measuredCount: measured.length,
    overall: "attention",
    summary: issues.map(item => item.statusLabel).join(" · "),
  };
}

export function sameCropProfile(a?: CropProfile | null, b?: CropProfile | null) {
  if (!a || !b) return false;
  return (
    a.name.trim() === b.name.trim() &&
    a.stage.trim() === b.stage.trim() &&
    a.soil[0] === b.soil[0] &&
    a.soil[1] === b.soil[1] &&
    a.temperature[0] === b.temperature[0] &&
    a.temperature[1] === b.temperature[1] &&
    a.humidity[0] === b.humidity[0] &&
    a.humidity[1] === b.humidity[1]
  );
}

export function clampPercent(value: number, min: number, max: number) {
  if (max <= min) return 0;
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
}

export function verdictBadgeClass(verdict: MetricVerdict) {
  if (verdict === "ok") return "bg-emerald-50 text-emerald-700 border-emerald-200";
  if (verdict === "low") return "bg-amber-50 text-amber-800 border-amber-200";
  if (verdict === "high") return "bg-red-50 text-red-700 border-red-200";
  return "bg-slate-100 text-slate-600 border-slate-200";
}
