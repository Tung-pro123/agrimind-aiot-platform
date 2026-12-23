// ============================================================================
// SMURF Smart Agriculture — TypeScript Data Models
// Maps to: database-saver/db.py schema + MQTT device codes from Track B
// ============================================================================

export type DeviceCode = 'SOIL_01' | 'WEATHER_01' | 'PUMP_01' | 'PH_01' | 'TANK_01' | 'SUN_01';

export interface SensorReading {
  deviceId: string;
  zoneId: string;
  metric: string;
  value: number;
  unit: string;
  timestamp: string;
  status: "online" | "offline" | "stale";
}

export interface AIInsight {
  zoneId: string;
  prediction: string;
  confidence: number;
  priority: "low" | "medium" | "high" | "critical";
  factors: string[];
  recommendation: string;
  evidenceId: string;
}

export interface Plan {
  id: string;
  zoneId: string;
  action: string;
  responsibleAgent: string;
  status:
    | "detected"
    | "analyzing"
    | "recommended"
    | "pending_approval"
    | "approved"
    | "executing"
    | "verified"
    | "failed";
  createdAt: string;
  duration?: string;
  expectedUsage?: string;
  reason?: string;
}

export interface Verification {
  expected: string;
  actual: string;
  status: "passed" | "failed";
}

export interface TaskItem {
  id: string;
  title: string;
  zone: string;
  responsible: string;
  priority: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  status: string;
  dueTime: string;
}

/** Raw telemetry from a single device (via WebSocket TELEMETRY_RAW) */
export interface DeviceTelemetry {
  device_id: DeviceCode;
  station_id?: string;
  timestamp: number;
  soil_moisture?: number;
  temperature?: number;
  humidity?: number;
  flow_rate?: number;
  power?: number;
  status?: string;
  ph?: number;
  level?: number;
  lux?: number;
  pressure?: number;
  protocol?: string;
  [key: string]: any;
}

export interface WindowData {
  device_id: string;
  window_type: string;
  metrics: Record<string, number>;
  anomalies?: string[];
  timestamp: number;
}

/** Multi-Agent reasoning trace log entry */
export interface AgentLogEntry {
  session_id: string;
  agent_name: string;
  action_type: string;
  input_prompt: string;
  output_response: string;
  evidence_data: Record<string, any>;
  created_at: number;
}

export interface WSMessage {
  type: 'TELEMETRY_RAW' | 'WINDOW_MINUTE' | 'WINDOW_HOURLY' | 'ALERT_EVENT' | 'AI_FORECAST'
    | 'AGENT_EVENT' | 'AGENT_LOG' | 'AGENT_NOTIFICATION' | 'AGENT_VERIFICATION'
    | 'IRRIGATION_PLAN' | 'PLAN_STATUS_CHANGED' | 'INSPECTION_TASK' | 'TASK_STATUS_CHANGED'
    | 'CROP_PROFILE_UPDATED' | 'FORUM_POST_CREATED' | 'FORUM_COMMENT_CREATED'
    | 'FORUM_POST_UPDATED' | 'FORUM_POST_DELETED' | 'IOT_DEVICE_INGESTED'
    | 'TELEMETRY_V2' | 'ZONE_TELEMETRY_V2' | 'WINDOW_V2' | 'ALERT_V2' | 'AI_RESULT_V2'
    | 'CROP_PROFILE_V2_UPDATED' | 'CONNECTED' | 'SUBSCRIBED' | 'RESYNC_REQUIRED' | 'ACCESS_REVOKED';
  tenant_id?: string | null;
  seq?: number;
  data: any;
  timestamp: number;
}

export type RoleCode = 'ADMIN' | 'EXPERT' | 'USER' | 'MANAGER' | 'TECHNICIAN' | 'SUPERVISOR';

export interface AuthSession {
  needsSetup: boolean;
  multiTenantMode?: boolean;
  id?: number | null;
  email: string | null;
  name?: string | null;
  role?: RoleCode | null;
  roleLabel?: string | null;
  tenantId?: string | null;
  permVersion?: number | null;
}

export interface AdminUserRecord {
  id: number;
  name: string;
  email: string;
  role: RoleCode;
  roleLabel: string;
  active: boolean;
  createdAt: number;
}

export interface AdminUsersResponse {
  total: number;
  roles: { code: RoleCode; label: string }[];
  data: AdminUserRecord[];
}

export interface ForumTelemetrySnapshot {
  captured_at: number;
  devices: Record<string, Record<string, number | string | null | undefined>>;
}

export interface ForumPost {
  id: number;
  authorId: number;
  authorName: string;
  authorRole: RoleCode;
  authorRoleLabel: string;
  title: string;
  content: string;
  category: string;
  cropName: string;
  status: 'OPEN' | 'EXPERT_ANSWERED' | 'RESOLVED';
  acceptedCommentId: number | null;
  telemetrySnapshot: ForumTelemetrySnapshot | null;
  cropSnapshot: CropProfile | null;
  images: string[];
  likeCount: number;
  commentCount: number;
  likedByMe: boolean;
  bookmarkedByMe: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ForumComment {
  id: number;
  postId: number;
  parentId: number | null;
  authorId: number;
  authorName: string;
  authorRole: RoleCode;
  authorRoleLabel: string;
  isExpertReply: boolean;
  isAccepted: boolean;
  content: string;
  likeCount: number;
  likedByMe: boolean;
  createdAt: number;
}

export interface ForumPostsResponse {
  total: number;
  stats: { total: number; open: number; expertAnswered: number; resolved: number };
  categories: string[];
  experts: AdminUserRecord[];
  data: ForumPost[];
}

export interface ForumPostDetailResponse {
  post: ForumPost;
  comments: ForumComment[];
}

export interface RagCitation {
  src_id: string;
  chunk_id: string;
  doc_id: string;
  title: string;
  section: string;
  snippet: string;
  source_type: 'GUIDE' | 'EXPERT_FORUM' | 'UPLOADED_DOC' | string;
  source_url: string;
  crop_tags: string[];
  uploaded_by: string;
  score: number;
}

export interface RagAnswerResponse {
  question: string;
  answer_vi: string;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  mode: 'llm' | 'extractive_fallback' | 'fast_lookup' | 'insufficient_evidence' | string;
  citations: RagCitation[];
  farm_context?: {
    crop_profile?: CropProfile | null;
    devices?: Record<string, { freshness: string; age_sec: number | null; metrics: Record<string, number | string> }>;
  } | null;
  recommend_ask_expert: boolean;
  suggested_followups: string[];
  latency_ms: number;
}

export interface RagDocument {
  doc_id: string;
  title: string;
  source_type: 'GUIDE' | 'EXPERT_FORUM' | 'UPLOADED_DOC' | string;
  source_url: string;
  crop_tags: string[];
  uploaded_by: string;
  chunk_count: number;
  updated_at: number;
}

export interface RagHistoryItem {
  id: number;
  question: string;
  answer_vi: string;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  mode: string;
  citations: RagCitation[];
  farm_context?: RagAnswerResponse['farm_context'];
  recommend_ask_expert: boolean;
  latency_ms: number;
  created_at: number;
}

export interface CropProfile {
  name: string;
  stage: string;
  soil: [number, number];
  temperature: [number, number];
  humidity: [number, number];
  updatedAt?: number;
}

export interface CropProfilesResponse {
  active: CropProfile;
  presets: CropProfile[];
}

export type IotDeviceType = 'SOIL' | 'WEATHER' | 'PUMP' | 'PH' | 'TANK' | 'SUN' | 'CUSTOM';
export type IotProtocol = 'HTTP_WEBHOOK' | 'MQTT';

export interface IotDeviceRecord {
  id: number;
  ownerId: number;
  ownerName: string;
  deviceCode: string;
  name: string;
  deviceType: IotDeviceType;
  zone: string;
  protocol: IotProtocol;
  keyPrefix: string;
  fieldMapping: Record<string, string>;
  active: boolean;
  lastSeenAt: number | null;
  messageCount: number;
  lastPayload: Record<string, any> | null;
  createdAt: number;
  updatedAt: number;
}

export interface IotIngestLogRecord {
  id: number;
  deviceId: number;
  deviceCode: string;
  source: 'HTTP_WEBHOOK' | 'WEB_TESTER';
  rawPayload: Record<string, any>;
  mappedPayload: Record<string, any>;
  kafkaPublished: boolean;
  createdAt: number;
}

export interface IotOverviewResponse {
  devices: IotDeviceRecord[];
  mqttInfo: {
    brokerHost: string;
    brokerPort: number;
    topic: string;
    webhookPath: string;
  };
  deviceTypes: { code: IotDeviceType; label: string; description: string }[];
  canonicalMetrics: { key: string; label: string; unit: string }[];
  presets: Record<
    IotDeviceType,
    { mapping: Record<string, string>; sampleRaw: Record<string, number | string> }
  >;
  logs: IotIngestLogRecord[];
}

export type TabId = "home" | "dashboard" | "chat" | "profile";

export interface ChatMessage {
  id: string;
  role: "assistant" | "user";
  content: string;
  timestamp: number;
  agent_name?: string;
  data_sources?: string[];
}

export interface IrrigationPlan {
  plan_id: string;
  area_id: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | string;
  suggested_time: string;
  water_amount_liters: number;
  reasoning_summary: string;
  data_evidence?: { device_id: string; value: number; unit: string }[];
  verification_result?: { message: string };
}

export interface AIForecast {
  station_id: string;
  prediction: string;
  confidence?: number;
  [key: string]: any;
}

export interface AlertEvent {
  id: string;
  type: string;
  message: string;
  severity: string;
  timestamp: number;
  [key: string]: any;
}

/** Agent-core Multi-Agent orchestrator event (real-time trace) */
export interface AgentEvent {
  session_id: string;
  agent_name: string;
  phase: 'ROUTING' | 'DISPATCHING' | 'ACTING' | 'VERIFYING' | 'NARRATIVE' | string;
  sequence: number;
  timestamp_iso: string;
  status: 'COMPLETED' | 'FAILED' | string;
  result_summary: string;
  llm_call?: {
    provider: string;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
  } | null;
  duration_ms: number;
}

/** Agent-core session state response */
export interface AgentSessionResponse {
  session_id: string;
  state: 'CREATED' | 'ROUTING' | 'DISPATCHING' | 'ACTING' | 'AWAITING_APPROVAL' | 'VERIFYING' | 'COMPLETED' | 'FAILED' | string;
  user_request: string;
  playbook?: string;
  action_plan_id?: string;
  verification_verdict?: string;
  narrative_text?: string;
  events_count: number;
}

