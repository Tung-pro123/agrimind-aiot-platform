/**
 * PR38 (GS06) Strict Unicode boundary-aware zone scope resolver for NestJS.
 * Mirrors Smurf/services/agent-core/api/rag_v2.py so SQL filtering (BEFORE LIMIT 10)
 * and local fallback when agent-core is unavailable follow identical rules.
 */

export interface ZoneCatalogEntry {
  zone_id: string;
  zone_name: string;
  farm_id: string;
  farm_name: string;
  crop_name?: string | null;
  stage?: string | null;
  soil_min?: number | null;
  soil_max?: number | null;
}

export type ZoneScopeStatus =
  | 'SINGLE_ZONE'
  | 'MULTI_ZONE_COMPARE'
  | 'AMBIGUOUS_ZONE'
  | 'UNKNOWN_ZONE'
  | 'ZONE_CONFLICT'
  | 'AMBIGUOUS_DUPLICATE_ZONE_NAME'
  | 'NO_ZONES';

export interface ResolvedZoneScope {
  status: ZoneScopeStatus;
  needsClarification: boolean;
  targetZoneIds: string[];
  targetZoneLabels: string[];
  ambiguousZones: string[];
  unknownMentions: string[];
  clarificationMessage: string | null;
}

const WORD_CHAR = '[\\p{L}\\p{N}_]';

const ZONE_STOPWORDS = new Set([
  'này', 'nào', 'đó', 'kia', 'vực', 'trồng', 'khác', 'đang', 'cần', 'có', 'ở', 'của',
  'và', 'với', 'hay', 'hoặc', 'là', 'thế', 'ra', 'sao', 'như', 'tại', 'trong', 'ngoài',
  'đất', 'vườn', 'canh', 'nông', 'mình', 'tôi', 'bạn', 'trên', 'dưới', 'đây', 'ấy',
  'để', 'cho', 'về', 'từ', 'khi', 'nếu', 'vì', 'do', 'bị', 'được', 'không', 'chưa', 'đã', 'sẽ',
]);

const COMPARE_MARKERS = [
  'so sánh',
  'khác nhau',
  'khác gì',
  'giữa ',
  'cả hai khu',
  'tất cả các khu',
  'các khu',
  'mỗi khu',
  'từng khu',
];

function normWs(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function boundaryContains(haystackNormLower: string, needleNormLower: string): boolean {
  if (!needleNormLower) return false;
  const pat = new RegExp(
    `(?<!${WORD_CHAR})(?<!${WORD_CHAR}-)${escapeRe(needleNormLower)}(?!${WORD_CHAR})(?!-${WORD_CHAR})`,
    'u',
  );
  return pat.test(haystackNormLower);
}

function zoneNameAliases(zoneName: string): string[] {
  const zn = normWs(zoneName).toLowerCase();
  const aliases = [zn];
  if (zn.startsWith('khu vực ')) {
    aliases.push('khu ' + zn.slice('khu vực '.length).trim());
  } else if (zn.startsWith('khu ')) {
    aliases.push('khu vực ' + zn.slice('khu '.length).trim());
  }
  return aliases;
}

function extractUnknownZoneMentions(qLow: string, catalog: ZoneCatalogEntry[]): string[] {
  const knownAliases = new Set<string>();
  const knownSuffixes = new Set<string>();
  for (const z of catalog) {
    for (const alias of zoneNameAliases(z.zone_name)) {
      knownAliases.add(alias);
      knownSuffixes.add(alias);
      if (alias.startsWith('khu vực ')) {
        knownSuffixes.add(alias.slice('khu vực '.length).trim());
      } else if (alias.startsWith('khu ')) {
        knownSuffixes.add(alias.slice('khu '.length).trim());
      }
    }
  }

  let masked = qLow;
  const sortedAliases = Array.from(knownAliases).sort((a, b) => b.length - a.length);
  for (const alias of sortedAliases) {
    const pat = new RegExp(
      `(?<!${WORD_CHAR})(?<!${WORD_CHAR}-)${escapeRe(alias)}(?!${WORD_CHAR})(?!-${WORD_CHAR})`,
      'gu',
    );
    masked = masked.replace(pat, ' ');
  }

  const unknowns: string[] = [];
  const mentionRe = new RegExp(`(?<!${WORD_CHAR})khu(?:\\s+vực)?\\s+([\\p{L}\\p{N}_-]+)`, 'gu');
  for (const match of masked.matchAll(mentionRe)) {
    const tok = (match[1] || '').replace(/^-+|-+$/g, '').toLowerCase();
    if (!tok || ZONE_STOPWORDS.has(tok)) continue;
    const candidate = `khu ${tok}`;
    if (!knownAliases.has(candidate) && !knownSuffixes.has(tok)) {
      const label = normWs(match[0]);
      if (!unknowns.includes(label)) unknowns.push(label);
    }
  }
  return unknowns;
}

export function resolveZoneScope(
  question: string,
  catalog: ZoneCatalogEntry[],
  selectedZoneId: string | null,
): ResolvedZoneScope {
  const qNorm = normWs(question);
  const qLow = qNorm.toLowerCase();
  const isCompare = COMPARE_MARKERS.some(m => qLow.includes(m));

  const matchedZones: ZoneCatalogEntry[] = [];
  const matchedNamesLow = new Set<string>();
  for (const z of [...catalog].sort((a, b) => b.zone_name.length - a.zone_name.length)) {
    if (zoneNameAliases(z.zone_name).some(alias => boundaryContains(qLow, alias))) {
      matchedZones.push(z);
      matchedNamesLow.add(normWs(z.zone_name).toLowerCase());
    }
  }

  // Narrow duplicate zone names across farms if user explicitly named the farm
  let resolvedMatches = matchedZones;
  if (resolvedMatches.length > 1 && matchedNamesLow.size === 1) {
    const farmNarrowed = resolvedMatches.filter(
      z => z.farm_name && boundaryContains(qLow, normWs(z.farm_name).toLowerCase()),
    );
    if (farmNarrowed.length === 1) {
      resolvedMatches = farmNarrowed;
    }
  }

  // Detect explicit unknown zone mentions (e.g. "Khu A20")
  const unknownMentions = extractUnknownZoneMentions(qLow, catalog);
  if (unknownMentions.length > 0) {
    const avail =
      catalog.map(z => (z.farm_name ? `${z.zone_name} (${z.farm_name})` : z.zone_name)).join(', ') ||
      'chưa có khu nào';
    return {
      status: 'UNKNOWN_ZONE',
      needsClarification: true,
      targetZoneIds: [],
      targetZoneLabels: [],
      ambiguousZones: catalog.map(z => z.zone_name),
      unknownMentions,
      clarificationMessage:
        `Không tìm thấy khu "${unknownMentions.join(', ')}" trong tài khoản của bạn. ` +
        `Các khu hiện có: ${avail}. Vui lòng chọn hoặc nêu đúng tên khu bạn muốn kiểm tra.`,
    };
  }

  // Explicit zoneId selected by UI/caller
  if (selectedZoneId) {
    const sel = catalog.find(z => z.zone_id === selectedZoneId);
    if (!sel) {
      const avail = catalog.map(z => z.zone_name).join(', ') || 'chưa có khu nào';
      return {
        status: 'UNKNOWN_ZONE',
        needsClarification: true,
        targetZoneIds: [],
        targetZoneLabels: [],
        ambiguousZones: catalog.map(z => z.zone_name),
        unknownMentions: [selectedZoneId],
        clarificationMessage:
          `Không tìm thấy khu đã chọn (zone_id=${selectedZoneId}) trong phạm vi tài khoản của bạn. ` +
          `Các khu hợp lệ: ${avail}.`,
      };
    }
    if (isCompare && resolvedMatches.length >= 2) {
      return {
        status: 'MULTI_ZONE_COMPARE',
        needsClarification: false,
        targetZoneIds: Array.from(new Set(resolvedMatches.map(z => z.zone_id))),
        targetZoneLabels: Array.from(new Set(resolvedMatches.map(z => z.zone_name))),
        ambiguousZones: [],
        unknownMentions: [],
        clarificationMessage: null,
      };
    }
    const conflicting = resolvedMatches.filter(
      z => z.zone_id !== sel.zone_id && normWs(z.zone_name).toLowerCase() !== normWs(sel.zone_name).toLowerCase(),
    );
    if (conflicting.length > 0) {
      const otherNames = Array.from(new Set(conflicting.map(z => z.zone_name))).join(', ');
      return {
        status: 'ZONE_CONFLICT',
        needsClarification: true,
        targetZoneIds: [],
        targetZoneLabels: [],
        ambiguousZones: Array.from(new Set([sel.zone_name, ...conflicting.map(z => z.zone_name)])),
        unknownMentions: [],
        clarificationMessage:
          `Cần làm rõ khu trồng trước khi kết luận: Bạn đang chọn "${sel.zone_name}" trên giao diện ` +
          `nhưng câu hỏi lại nhắc tới "${otherNames}". Vui lòng chọn đúng khu hoặc xác nhận bạn muốn hỏi khu nào ` +
          `(hoặc dùng câu hỏi so sánh để xem cả hai khu tách biệt).`,
      };
    }
    return {
      status: 'SINGLE_ZONE',
      needsClarification: false,
      targetZoneIds: [sel.zone_id],
      targetZoneLabels: [sel.zone_name],
      ambiguousZones: [],
      unknownMentions: [],
      clarificationMessage: null,
    };
  }

  // No zoneId selected -> resolve from question text
  if (resolvedMatches.length === 1) {
    return {
      status: 'SINGLE_ZONE',
      needsClarification: false,
      targetZoneIds: [resolvedMatches[0].zone_id],
      targetZoneLabels: [resolvedMatches[0].zone_name],
      ambiguousZones: [],
      unknownMentions: [],
      clarificationMessage: null,
    };
  }

  if (resolvedMatches.length > 1) {
    if (matchedNamesLow.size === 1 && !isCompare) {
      const labels = resolvedMatches.map(z =>
        z.farm_name ? `${z.zone_name} (${z.farm_name})` : `${z.zone_name} (${z.zone_id})`,
      );
      return {
        status: 'AMBIGUOUS_DUPLICATE_ZONE_NAME',
        needsClarification: true,
        targetZoneIds: [],
        targetZoneLabels: [],
        ambiguousZones: labels,
        unknownMentions: [],
        clarificationMessage:
          `Cần làm rõ khu trồng trước khi kết luận: Tài khoản của bạn có ${resolvedMatches.length} khu cùng tên ` +
          `"${resolvedMatches[0].zone_name}": ${labels.join(', ')}. Vui lòng chọn cụ thể trang trại và khu muốn hỏi.`,
      };
    }
    return {
      status: 'MULTI_ZONE_COMPARE',
      needsClarification: false,
      targetZoneIds: Array.from(new Set(resolvedMatches.map(z => z.zone_id))),
      targetZoneLabels: Array.from(new Set(resolvedMatches.map(z => z.zone_name))),
      ambiguousZones: [],
      unknownMentions: [],
      clarificationMessage: null,
    };
  }

  if (catalog.length === 0) {
    return {
      status: 'NO_ZONES',
      needsClarification: false,
      targetZoneIds: [],
      targetZoneLabels: [],
      ambiguousZones: [],
      unknownMentions: [],
      clarificationMessage: null,
    };
  }

  if (catalog.length === 1) {
    return {
      status: 'SINGLE_ZONE',
      needsClarification: false,
      targetZoneIds: [catalog[0].zone_id],
      targetZoneLabels: [catalog[0].zone_name],
      ambiguousZones: [],
      unknownMentions: [],
      clarificationMessage: null,
    };
  }

  if (isCompare) {
    return {
      status: 'MULTI_ZONE_COMPARE',
      needsClarification: false,
      targetZoneIds: catalog.map(z => z.zone_id),
      targetZoneLabels: catalog.map(z => z.zone_name),
      ambiguousZones: [],
      unknownMentions: [],
      clarificationMessage: null,
    };
  }

  const labels = catalog.map(z => (z.farm_name ? `${z.zone_name} (${z.farm_name})` : z.zone_name));
  return {
    status: 'AMBIGUOUS_ZONE',
    needsClarification: true,
    targetZoneIds: [],
    targetZoneLabels: [],
    ambiguousZones: catalog.map(z => z.zone_name),
    unknownMentions: [],
    clarificationMessage:
      `Cần làm rõ khu trồng trước khi kết luận: Không gian của bạn hiện có ${catalog.length} khu ` +
      `(${labels.join(', ')}) với dữ liệu/ngưỡng riêng. Vui lòng nêu rõ tên khu bạn muốn hỏi; ` +
      `tóm tắt từng khu bên dưới (AgriMind chỉ khuyến nghị kiểm tra, không tự điều khiển tưới):`,
  };
}
