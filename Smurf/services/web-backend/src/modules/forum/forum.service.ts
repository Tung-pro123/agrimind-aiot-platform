import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DbService } from '../db/db.service';
import { KafkaService } from '../kafka/kafka.service';
import { EventsGateway } from '../websocket/events.gateway';
import { ROLE_LABELS, Sessions, type RoleCode, type SessionUser } from '../../session';

export const FORUM_CATEGORIES = [
  'Tưới tiêu & Độ ẩm',
  'Sâu bệnh',
  'Dinh dưỡng & pH',
  'Thời tiết',
  'Kỹ thuật giống',
  'Thiết bị IoT',
] as const;

const VALID_CATEGORIES = new Set<string>(FORUM_CATEGORIES);

interface PostRow {
  id: number;
  author_id: number;
  author_name: string;
  author_role: string;
  title: string;
  content: string;
  category: string;
  crop_name: string;
  status: 'OPEN' | 'EXPERT_ANSWERED' | 'RESOLVED';
  accepted_comment_id: number | null;
  telemetry_snapshot_json: string | null;
  crop_snapshot_json: string | null;
  images_json: string | null;
  like_count: number;
  comment_count: number;
  created_at: number;
  updated_at: number;
}

interface CommentRow {
  id: number;
  post_id: number;
  parent_id: number | null;
  author_id: number;
  author_name: string;
  author_role: string;
  is_expert_reply: number;
  content: string;
  like_count: number;
  created_at: number;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function detectImageType(buf: Buffer): { ext: string; mime: string } | null {
  if (!buf || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

@Injectable()
export class ForumService implements OnModuleDestroy {
  private readonly logger = new Logger(ForumService.name);
  private readonly dir: string;
  private readonly uploadDir: string;
  private readonly cropDir: string;
  private readonly agentCoreUrl: string;
  private readonly db: DatabaseSync;

  constructor(
    private readonly kafkaService: KafkaService,
    private readonly dbService: DbService,
    private readonly eventsGateway: EventsGateway,
    private readonly sessions: Sessions,
  ) {
    this.dir = process.env.FORUM_DIR || join(homedir(), '.agrimind', 'forum');
    this.uploadDir = join(this.dir, 'uploads');
    this.cropDir = process.env.CROP_DIR || join(homedir(), '.agrimind', 'profiles');
    this.agentCoreUrl = (process.env.AGENT_CORE_URL || 'http://localhost:8100').replace(/\/+$/, '');

    mkdirSync(this.uploadDir, { recursive: true });
    this.db = new DatabaseSync(join(this.dir, 'forum.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS forum_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        author_id INTEGER NOT NULL,
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL,
        crop_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'OPEN',
        accepted_comment_id INTEGER,
        telemetry_snapshot_json TEXT,
        crop_snapshot_json TEXT,
        images_json TEXT NOT NULL DEFAULT '[]',
        like_count INTEGER NOT NULL DEFAULT 0,
        comment_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS forum_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER NOT NULL,
        parent_id INTEGER,
        author_id INTEGER NOT NULL,
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL,
        is_expert_reply INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        like_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS forum_likes (
        user_id INTEGER NOT NULL,
        target_type TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, target_type, target_id)
      );
      CREATE TABLE IF NOT EXISTS forum_bookmarks (
        user_id INTEGER NOT NULL,
        post_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, post_id)
      );
      CREATE INDEX IF NOT EXISTS idx_forum_posts_status_created ON forum_posts(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_forum_comments_post ON forum_comments(post_id, created_at ASC);
    `);

    this.seedSamplePosts();
  }

  onModuleDestroy() {
    this.db.close();
  }

  private seedSamplePosts() {
    const countRow = this.db.prepare('SELECT COUNT(*) as total FROM forum_posts').get() as unknown as { total: number };
    if (Number(countRow?.total ?? 0) > 0) return;

    const now = Date.now();
    const hour = 3600 * 1000;

    // Sample 1: RESOLVED with Expert answer + IoT snapshot
    const p1 = this.db.prepare(
      `INSERT INTO forum_posts
       (author_id, author_name, author_role, title, content, category, crop_name, status, telemetry_snapshot_json, crop_snapshot_json, images_json, like_count, comment_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'RESOLVED', ?, ?, '[]', 6, 1, ?, ?)`,
    ).run(
      0,
      'Anh Hùng (Khu trồng mẫu)',
      'USER',
      '[Minh họa] Cà chua ra hoa độ ẩm đất 42% có nên tưới bổ sung ngay không?',
      'Cà chua khu A nhà mình đang giai đoạn ra hoa, sáng nay kiểm tra cảm biến SOIL_01 báo độ ẩm đất 42%, nhiệt độ không khí 30,5°C và bồn nước còn 85%. Xin hỏi chuyên gia mình nên tưới lượng bao nhiêu và vào khung giờ nào để tránh rụng hoa?',
      'Tưới tiêu & Độ ẩm',
      'Cà chua',
      JSON.stringify({
        captured_at: now - 5 * hour,
        devices: {
          SOIL_01: { soil_moisture: 42.0, temperature: 28.1 },
          WEATHER_01: { temperature: 30.5, humidity: 68.0 },
          PH_01: { ph: 6.5 },
          TANK_01: { level: 85.0 },
        },
      }),
      JSON.stringify({ name: 'Cà chua', stage: 'Ra hoa', soil: [45, 65], temperature: [20, 32], humidity: [55, 80] }),
      now - 5 * hour,
      now - 4 * hour,
    );
    const c1 = this.db.prepare(
      `INSERT INTO forum_comments
       (post_id, parent_id, author_id, author_name, author_role, is_expert_reply, content, like_count, created_at)
       VALUES (?, NULL, 0, 'KS. Lê Minh Khoa (Chuyên gia)', 'EXPERT', 1, ?, 5, ?)`,
    ).run(
      Number(p1.lastInsertRowid),
      'Với cà chua giai đoạn ra hoa, khoảng độ ẩm đất phù hợp là 45–65%. Mức 42% đang hơi thấp hơn ngưỡng dưới nhưng chưa rơi vào khô hạn nặng, pH nước 6.5 đang rất tốt. Bạn nên tưới nhỏ giọt bổ sung khoảng 350–450 L vào cuối chiều mát (16:30–17:30) hoặc sáng sớm để tránh sốc nhiệt rụng hoa, và theo dõi SOIL_01 tăng về quanh 55% thì dừng.',
      now - 4 * hour,
    );
    this.db.prepare('UPDATE forum_posts SET accepted_comment_id = ? WHERE id = ?').run(
      Number(c1.lastInsertRowid),
      Number(p1.lastInsertRowid),
    );

    // Sample 2: EXPERT_ANSWERED about Nha đam excess moisture
    const p2 = this.db.prepare(
      `INSERT INTO forum_posts
       (author_id, author_name, author_role, title, content, category, crop_name, status, telemetry_snapshot_json, crop_snapshot_json, images_json, like_count, comment_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'EXPERT_ANSWERED', ?, ?, '[]', 4, 1, ?, ?)`,
    ).run(
      0,
      'Chị Mai (Nhà nông mẫu)',
      'USER',
      '[Minh họa] Chuyển sang trồng Nha đam nhưng đất luôn ẩm trên 42%, có nguy cơ thối rễ không?',
      'Mình mới chuyển một luống sang Nha đam nhưng tưới theo lịch cũ làm độ ẩm đất duy trì quanh 42–45%, ẩm không khí 68%. Hệ thống AgriMind báo thừa ẩm đất. Nhờ chuyên gia tư vấn cách hạ ẩm an toàn.',
      'Tưới tiêu & Độ ẩm',
      'Nha đam',
      JSON.stringify({
        captured_at: now - 3 * hour,
        devices: {
          SOIL_01: { soil_moisture: 44.2, temperature: 27.9 },
          WEATHER_01: { temperature: 30.2, humidity: 68.5 },
          PH_01: { ph: 6.6 },
        },
      }),
      JSON.stringify({ name: 'Nha đam', stage: 'Sinh trưởng', soil: [20, 40], temperature: [20, 35], humidity: [35, 65] }),
      now - 3 * hour,
      now - 2 * hour,
    );
    this.db.prepare(
      `INSERT INTO forum_comments
       (post_id, parent_id, author_id, author_name, author_role, is_expert_reply, content, like_count, created_at)
       VALUES (?, NULL, 0, 'KS. Lê Minh Khoa (Chuyên gia)', 'EXPERT', 1, ?, 3, ?)`,
    ).run(
      Number(p2.lastInsertRowid),
      'Cảnh báo thừa ẩm cho Nha đam là chính xác: Nha đam thuộc nhóm chịu hạn, khoảng ẩm đất tối ưu chỉ 20–40%. Bạn nên ngưng tưới hoàn toàn 2–3 ngày, xới nhẹ lớp đất mặt và kiểm tra rãnh thoát nước. Chỉ tưới lại khi SOIL_01 hạ xuống dưới 25% và không tưới đọng vào bẹ lá.',
      now - 2 * hour,
    );

    // Sample 3: OPEN waiting for Expert reply
    this.db.prepare(
      `INSERT INTO forum_posts
       (author_id, author_name, author_role, title, content, category, crop_name, status, telemetry_snapshot_json, crop_snapshot_json, images_json, like_count, comment_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, '[]', 2, 0, ?, ?)`,
    ).run(
      0,
      'Anh Nam (Kỹ thuật mẫu)',
      'TECHNICIAN',
      '[Minh họa] Bơm PUMP_01 báo công suất 850W nhưng lưu lượng 0 L/phút cần kiểm tra bộ phận nào trước?',
      'Hôm nay chạy thử bơm khu A thấy đồng hồ điện nhảy 850W nhưng cảm biến lưu lượng báo 0 L/phút và có cảnh báo PUMP_FAULT. Mình nên ưu tiên kiểm tra van một chiều, lọc rác đầu hút hay phao bồn nước trước ạ?',
      'Thiết bị IoT',
      'Toàn khu A',
      JSON.stringify({
        captured_at: now - 45 * 60 * 1000,
        devices: {
          PUMP_01: { power: 850, flow_rate: 0, status: 'ON' },
          TANK_01: { level: 78.5 },
        },
      }),
      null,
      now - 45 * 60 * 1000,
      now - 45 * 60 * 1000,
    );
  }

  private captureLiveFarmSnapshot() {
    const memoryMap = this.kafkaService.getLatestTelemetryMap();
    const dbStates = this.dbService.getLatestDeviceStates();
    const expected = ['SOIL_01', 'WEATHER_01', 'PUMP_01', 'PH_01', 'TANK_01', 'SUN_01'];
    const devices: Record<string, Record<string, unknown>> = {};

    for (const code of expected) {
      const mem = memoryMap.get(code);
      const stored = dbStates[code];
      const live = mem || stored;
      if (!live) continue;
      if (code === 'SOIL_01') {
        devices[code] = { soil_moisture: live.soil_moisture, temperature: live.temperature };
      } else if (code === 'WEATHER_01') {
        devices[code] = {
          temperature: live.temperature,
          humidity: live.humidity,
          rainfall: live.rainfall,
          wind_speed: live.wind_speed,
        };
      } else if (code === 'PUMP_01') {
        devices[code] = { flow_rate: live.flow_rate, power: live.power, status: live.status };
      } else if (code === 'PH_01') {
        devices[code] = { ph: live.ph };
      } else if (code === 'TANK_01') {
        devices[code] = { level: live.level };
      } else if (code === 'SUN_01') {
        devices[code] = { lux: live.lux };
      }
    }

    let cropProfile: Record<string, unknown> | null = null;
    const cropPath = join(this.cropDir, 'zone-a.json');
    if (existsSync(cropPath)) {
      try {
        cropProfile = JSON.parse(readFileSync(cropPath, 'utf8'));
      } catch {
        cropProfile = null;
      }
    }

    return {
      telemetrySnapshot: Object.keys(devices).length ? { captured_at: Date.now(), devices } : null,
      cropSnapshot: cropProfile,
    };
  }

  private formatPost(row: PostRow, userId: number) {
    const liked = Boolean(
      this.db.prepare("SELECT 1 FROM forum_likes WHERE user_id = ? AND target_type = 'POST' AND target_id = ?").get(
        userId,
        row.id,
      ),
    );
    const bookmarked = Boolean(
      this.db.prepare('SELECT 1 FROM forum_bookmarks WHERE user_id = ? AND post_id = ?').get(userId, row.id),
    );
    const role = (row.author_role as RoleCode) || 'USER';
    return {
      id: Number(row.id),
      authorId: Number(row.author_id),
      authorName: row.author_name,
      authorRole: role,
      authorRoleLabel: ROLE_LABELS[role] ?? 'Người dùng',
      title: row.title,
      content: row.content,
      category: row.category,
      cropName: row.crop_name,
      status: row.status,
      acceptedCommentId: row.accepted_comment_id ? Number(row.accepted_comment_id) : null,
      telemetrySnapshot: parseJson<Record<string, unknown> | null>(row.telemetry_snapshot_json, null),
      cropSnapshot: parseJson<Record<string, unknown> | null>(row.crop_snapshot_json, null),
      images: parseJson<string[]>(row.images_json, []),
      likeCount: Number(row.like_count),
      commentCount: Number(row.comment_count),
      likedByMe: liked,
      bookmarkedByMe: bookmarked,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private formatComment(row: CommentRow, userId: number, acceptedCommentId: number | null) {
    const liked = Boolean(
      this.db.prepare("SELECT 1 FROM forum_likes WHERE user_id = ? AND target_type = 'COMMENT' AND target_id = ?").get(
        userId,
        row.id,
      ),
    );
    const role = (row.author_role as RoleCode) || 'USER';
    return {
      id: Number(row.id),
      postId: Number(row.post_id),
      parentId: row.parent_id ? Number(row.parent_id) : null,
      authorId: Number(row.author_id),
      authorName: row.author_name,
      authorRole: role,
      authorRoleLabel: ROLE_LABELS[role] ?? 'Người dùng',
      isExpertReply: Boolean(row.is_expert_reply),
      isAccepted: acceptedCommentId === Number(row.id),
      content: row.content,
      likeCount: Number(row.like_count),
      likedByMe: liked,
      createdAt: Number(row.created_at),
    };
  }

  listPosts(
    user: SessionUser,
    query: {
      q?: string;
      category?: string;
      crop?: string;
      status?: string;
      mine?: string;
      saved?: string;
      sort?: string;
    },
  ) {
    const conditions: string[] = [];
    const params: any[] = [];

    if (query.q?.trim()) {
      const like = `%${query.q.trim()}%`;
      conditions.push('(p.title LIKE ? OR p.content LIKE ? OR p.crop_name LIKE ?)');
      params.push(like, like, like);
    }
    if (query.category && query.category !== 'ALL') {
      conditions.push('p.category = ?');
      params.push(query.category);
    }
    if (query.crop?.trim()) {
      conditions.push('p.crop_name LIKE ?');
      params.push(`%${query.crop.trim()}%`);
    }
    if (query.status && ['OPEN', 'EXPERT_ANSWERED', 'RESOLVED'].includes(query.status)) {
      conditions.push('p.status = ?');
      params.push(query.status);
    }
    if (query.mine === '1') {
      conditions.push('p.author_id = ?');
      params.push(user.id);
    }
    if (query.saved === '1') {
      conditions.push('EXISTS (SELECT 1 FROM forum_bookmarks b WHERE b.post_id = p.id AND b.user_id = ?)');
      params.push(user.id);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const orderBy =
      query.sort === 'popular'
        ? 'ORDER BY (p.like_count * 2 + p.comment_count) DESC, p.created_at DESC'
        : 'ORDER BY p.created_at DESC';

    const rows = this.db
      .prepare(`SELECT p.* FROM forum_posts p ${where} ${orderBy} LIMIT 100`)
      .all(...params) as unknown as PostRow[];

    const statRows = this.db
      .prepare('SELECT status, COUNT(*) as total FROM forum_posts GROUP BY status')
      .all() as unknown as { status: string; total: number }[];
    const stats = { total: 0, open: 0, expertAnswered: 0, resolved: 0 };
    for (const s of statRows) {
      const n = Number(s.total);
      stats.total += n;
      if (s.status === 'OPEN') stats.open = n;
      if (s.status === 'EXPERT_ANSWERED') stats.expertAnswered = n;
      if (s.status === 'RESOLVED') stats.resolved = n;
    }

    return {
      total: rows.length,
      stats,
      categories: [...FORUM_CATEGORIES],
      experts: this.sessions.listExperts(),
      data: rows.map(r => this.formatPost(r, user.id)),
    };
  }

  getPostDetail(postId: number, user: SessionUser) {
    const row = this.db.prepare('SELECT * FROM forum_posts WHERE id = ?').get(postId) as unknown as PostRow | undefined;
    if (!row) throw new NotFoundException('Không tìm thấy bài viết.');

    const commentRows = this.db
      .prepare(
        `SELECT * FROM forum_comments
         WHERE post_id = ?
         ORDER BY
           CASE WHEN id = ? THEN 0 ELSE 1 END,
           is_expert_reply DESC,
           created_at ASC`,
      )
      .all(postId, row.accepted_comment_id ?? -1) as unknown as CommentRow[];

    return {
      post: this.formatPost(row, user.id),
      comments: commentRows.map(c => this.formatComment(c, user.id, row.accepted_comment_id ? Number(row.accepted_comment_id) : null)),
    };
  }

  createPost(
    user: SessionUser,
    body: {
      title?: unknown;
      content?: unknown;
      category?: unknown;
      cropName?: unknown;
      attachTelemetry?: unknown;
      images?: unknown;
    },
  ) {
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const content = typeof body?.content === 'string' ? body.content.trim() : '';
    const category = typeof body?.category === 'string' && VALID_CATEGORIES.has(body.category)
      ? body.category
      : FORUM_CATEGORIES[0];
    const cropName = typeof body?.cropName === 'string' ? body.cropName.trim().slice(0, 60) : '';

    if (title.length < 5 || title.length > 180) {
      throw new BadRequestException('Tiêu đề câu hỏi cần dài từ 5 đến 180 ký tự.');
    }
    if (content.length < 10 || content.length > 5000) {
      throw new BadRequestException('Nội dung câu hỏi cần dài từ 10 đến 5000 ký tự.');
    }

    const images = Array.isArray(body?.images)
      ? body.images
          .filter((u): u is string => typeof u === 'string' && /^\/api\/v1\/forum\/uploads\/[a-f0-9-]+\.(jpg|png|webp)$/.test(u))
          .slice(0, 3)
      : [];

    let telemetrySnapshotJson: string | null = null;
    let cropSnapshotJson: string | null = null;
    if (body?.attachTelemetry) {
      const snap = this.captureLiveFarmSnapshot();
      telemetrySnapshotJson = snap.telemetrySnapshot ? JSON.stringify(snap.telemetrySnapshot) : null;
      cropSnapshotJson = snap.cropSnapshot ? JSON.stringify(snap.cropSnapshot) : null;
    }

    const now = Date.now();
    const res = this.db.prepare(
      `INSERT INTO forum_posts
       (author_id, author_name, author_role, title, content, category, crop_name, status, telemetry_snapshot_json, crop_snapshot_json, images_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?)`,
    ).run(
      user.id,
      user.name,
      user.role,
      title,
      content,
      category,
      cropName,
      telemetrySnapshotJson,
      cropSnapshotJson,
      JSON.stringify(images),
      now,
      now,
    );

    const created = this.db.prepare('SELECT * FROM forum_posts WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as PostRow;
    const formatted = this.formatPost(created, user.id);
    this.eventsGateway.broadcast('FORUM_POST_CREATED', formatted);
    return formatted;
  }

  deletePost(postId: number, user: SessionUser) {
    const row = this.db.prepare('SELECT id, author_id FROM forum_posts WHERE id = ?').get(postId) as unknown as
      | { id: number; author_id: number }
      | undefined;
    if (!row) throw new NotFoundException('Không tìm thấy bài viết.');
    if (Number(row.author_id) !== user.id && user.role !== 'ADMIN') {
      throw new ForbiddenException('Bạn chỉ có thể xóa bài viết do chính mình đăng.');
    }
    this.db.prepare("DELETE FROM forum_likes WHERE target_type = 'POST' AND target_id = ?").run(postId);
    this.db.prepare(
      "DELETE FROM forum_likes WHERE target_type = 'COMMENT' AND target_id IN (SELECT id FROM forum_comments WHERE post_id = ?)",
    ).run(postId);
    this.db.prepare('DELETE FROM forum_bookmarks WHERE post_id = ?').run(postId);
    this.db.prepare('DELETE FROM forum_comments WHERE post_id = ?').run(postId);
    this.db.prepare('DELETE FROM forum_posts WHERE id = ?').run(postId);
    this.eventsGateway.broadcast('FORUM_POST_DELETED', { id: postId });
    return { deleted: true, id: postId };
  }

  addComment(postId: number, user: SessionUser, body: { content?: unknown; parentId?: unknown }) {
    const post = this.db.prepare('SELECT * FROM forum_posts WHERE id = ?').get(postId) as unknown as PostRow | undefined;
    if (!post) throw new NotFoundException('Không tìm thấy bài viết.');

    const content = typeof body?.content === 'string' ? body.content.trim() : '';
    if (content.length < 2 || content.length > 4000) {
      throw new BadRequestException('Nội dung bình luận cần dài từ 2 đến 4000 ký tự.');
    }

    let parentId: number | null = null;
    if (body?.parentId != null) {
      const candidate = Number(body.parentId);
      if (Number.isInteger(candidate) && candidate > 0) {
        const parentExists = this.db.prepare('SELECT id FROM forum_comments WHERE id = ? AND post_id = ?').get(candidate, postId);
        if (parentExists) parentId = candidate;
      }
    }

    const isExpert = user.role === 'EXPERT' ? 1 : 0;
    const now = Date.now();
    const res = this.db.prepare(
      `INSERT INTO forum_comments (post_id, parent_id, author_id, author_name, author_role, is_expert_reply, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(postId, parentId, user.id, user.name, user.role, isExpert, content, now);

    const nextStatus = isExpert && post.status === 'OPEN' ? 'EXPERT_ANSWERED' : post.status;
    this.db.prepare(
      'UPDATE forum_posts SET comment_count = comment_count + 1, status = ?, updated_at = ? WHERE id = ?',
    ).run(nextStatus, now, postId);

    const commentRow = this.db.prepare('SELECT * FROM forum_comments WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as CommentRow;
    const formatted = this.formatComment(commentRow, user.id, post.accepted_comment_id ? Number(post.accepted_comment_id) : null);

    this.eventsGateway.broadcast('FORUM_COMMENT_CREATED', { postId, status: nextStatus, comment: formatted });

    // Automatically index verified Expert replies into RAG Knowledge Base
    if (isExpert) {
      void this.syncSinglePostToRag(postId);
    }

    return formatted;
  }

  acceptAnswer(postId: number, commentId: number, user: SessionUser) {
    const post = this.db.prepare('SELECT * FROM forum_posts WHERE id = ?').get(postId) as unknown as PostRow | undefined;
    if (!post) throw new NotFoundException('Không tìm thấy bài viết.');
    if (Number(post.author_id) !== user.id && user.role !== 'EXPERT' && user.role !== 'ADMIN') {
      throw new ForbiddenException('Chỉ tác giả câu hỏi hoặc chuyên gia mới có thể đánh dấu giải pháp.');
    }

    const comment = this.db
      .prepare('SELECT id FROM forum_comments WHERE id = ? AND post_id = ?')
      .get(commentId, postId);
    if (!comment) throw new NotFoundException('Không tìm thấy bình luận cần đánh dấu.');

    const now = Date.now();
    this.db.prepare(
      "UPDATE forum_posts SET accepted_comment_id = ?, status = 'RESOLVED', updated_at = ? WHERE id = ?",
    ).run(commentId, now, postId);

    this.eventsGateway.broadcast('FORUM_POST_UPDATED', { id: postId, status: 'RESOLVED', acceptedCommentId: commentId });
    void this.syncSinglePostToRag(postId);

    return { postId, acceptedCommentId: commentId, status: 'RESOLVED' };
  }

  toggleLike(user: SessionUser, body: { targetType?: unknown; targetId?: unknown }) {
    const targetType = body?.targetType === 'COMMENT' ? 'COMMENT' : body?.targetType === 'POST' ? 'POST' : null;
    const targetId = Number(body?.targetId);
    if (!targetType || !Number.isInteger(targetId) || targetId <= 0) {
      throw new BadRequestException('Tham số lượt thích không hợp lệ.');
    }

    const table = targetType === 'POST' ? 'forum_posts' : 'forum_comments';
    const targetExists = this.db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(targetId);
    if (!targetExists) throw new NotFoundException('Không tìm thấy nội dung.');

    const existing = this.db
      .prepare('SELECT 1 FROM forum_likes WHERE user_id = ? AND target_type = ? AND target_id = ?')
      .get(user.id, targetType, targetId);

    let liked: boolean;
    if (existing) {
      this.db.prepare('DELETE FROM forum_likes WHERE user_id = ? AND target_type = ? AND target_id = ?').run(
        user.id,
        targetType,
        targetId,
      );
      this.db.prepare(`UPDATE ${table} SET like_count = MAX(0, like_count - 1) WHERE id = ?`).run(targetId);
      liked = false;
    } else {
      this.db.prepare('INSERT INTO forum_likes (user_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)').run(
        user.id,
        targetType,
        targetId,
        Date.now(),
      );
      this.db.prepare(`UPDATE ${table} SET like_count = like_count + 1 WHERE id = ?`).run(targetId);
      liked = true;
    }

    const updated = this.db.prepare(`SELECT like_count FROM ${table} WHERE id = ?`).get(targetId) as unknown as { like_count: number };
    return { targetType, targetId, liked, likeCount: Number(updated?.like_count ?? 0) };
  }

  toggleBookmark(user: SessionUser, postId: number) {
    if (!Number.isInteger(postId) || postId <= 0) {
      throw new BadRequestException('Mã bài viết không hợp lệ.');
    }
    const exists = this.db.prepare('SELECT id FROM forum_posts WHERE id = ?').get(postId);
    if (!exists) throw new NotFoundException('Không tìm thấy bài viết.');

    const existing = this.db.prepare('SELECT 1 FROM forum_bookmarks WHERE user_id = ? AND post_id = ?').get(user.id, postId);
    if (existing) {
      this.db.prepare('DELETE FROM forum_bookmarks WHERE user_id = ? AND post_id = ?').run(user.id, postId);
      return { postId, bookmarked: false };
    }
    this.db.prepare('INSERT INTO forum_bookmarks (user_id, post_id, created_at) VALUES (?, ?, ?)').run(
      user.id,
      postId,
      Date.now(),
    );
    return { postId, bookmarked: true };
  }

  saveUploadedImage(rawBuffer: Buffer) {
    if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
      throw new BadRequestException('Không nhận được dữ liệu ảnh.');
    }
    if (rawBuffer.length > 5 * 1024 * 1024) {
      throw new BadRequestException('Ảnh vượt quá giới hạn 5 MB.');
    }
    const detected = detectImageType(rawBuffer);
    if (!detected) {
      throw new BadRequestException('Chỉ hỗ trợ ảnh định dạng JPEG, PNG hoặc WebP.');
    }
    const filename = `${randomUUID()}.${detected.ext}`;
    writeFileSync(join(this.uploadDir, filename), rawBuffer);
    return { filename, mime: detected.mime, url: `/api/v1/forum/uploads/${filename}` };
  }

  readUploadedImage(filename: string) {
    if (!/^[a-f0-9-]+\.(jpg|png|webp)$/.test(filename)) {
      throw new NotFoundException('Không tìm thấy ảnh.');
    }
    const fullPath = join(this.uploadDir, filename);
    if (!existsSync(fullPath)) throw new NotFoundException('Không tìm thấy ảnh.');
    const ext = filename.split('.').pop();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return { buffer: readFileSync(fullPath), mime };
  }

  /** Export all Expert-answered or Resolved posts in RAG-ingestible payload format. */
  getVerifiedPostsForRag() {
    const posts = this.db
      .prepare("SELECT * FROM forum_posts WHERE status IN ('EXPERT_ANSWERED', 'RESOLVED') ORDER BY updated_at DESC LIMIT 200")
      .all() as unknown as PostRow[];
    return posts.map(p => this.buildRagPostPayload(p)).filter(Boolean);
  }

  private buildRagPostPayload(post: PostRow) {
    const comments = this.db
      .prepare(
        `SELECT * FROM forum_comments
         WHERE post_id = ? AND (is_expert_reply = 1 OR id = ?)
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at ASC`,
      )
      .all(post.id, post.accepted_comment_id ?? -1, post.accepted_comment_id ?? -1) as unknown as CommentRow[];

    if (!comments.length) return null;

    const lines: string[] = [
      `## Giải đáp Chuyên gia: ${post.title}`,
      `Chủ đề: ${post.category}${post.crop_name ? ` | Cây trồng: ${post.crop_name}` : ''} | Trạng thái: ${post.status === 'RESOLVED' ? 'Đã giải quyết' : 'Chuyên gia đã trả lời'}.`,
    ];

    for (const c of comments) {
      const badge = post.accepted_comment_id === c.id ? ' (Giải pháp được chọn)' : '';
      lines.push(`Khuyến nghị từ ${c.author_name}${badge}: ${c.content}`);
    }

    lines.push('', `## Câu hỏi gốc & bối cảnh IoT`, post.content);

    const telemetry = parseJson<{ devices?: Record<string, Record<string, unknown>> } | null>(
      post.telemetry_snapshot_json,
      null,
    );
    if (telemetry?.devices) {
      const summary: string[] = [];
      for (const [dev, vals] of Object.entries(telemetry.devices)) {
        const pairs = Object.entries(vals)
          .filter(([, v]) => v !== null && v !== undefined)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ');
        if (pairs) summary.push(`${dev} (${pairs})`);
      }
      if (summary.length) lines.push(`Số đo cảm biến lúc hỏi: ${summary.join(' · ')}.`);
    }

    return {
      post_id: Number(post.id),
      title: post.title,
      category: post.category,
      crop_name: post.crop_name || 'Chung',
      status: post.status,
      source_url: `/community/${post.id}`,
      content: lines.join('\n'),
      updated_at: Number(post.updated_at),
    };
  }

  async syncSinglePostToRag(postId: number) {
    const post = this.db.prepare('SELECT * FROM forum_posts WHERE id = ?').get(postId) as unknown as PostRow | undefined;
    if (!post) return false;
    const payload = this.buildRagPostPayload(post);
    if (!payload) return false;
    try {
      const res = await fetch(`${this.agentCoreUrl}/api/v1/rag/ingest/forum`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ posts: [payload] }),
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      this.logger.warn(`Could not sync forum post #${postId} to agent-core RAG`);
      return false;
    }
  }
}
