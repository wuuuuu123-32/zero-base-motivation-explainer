#!/usr/bin/env node
// zero-base-motivation-explainer 私有可重建学习索引与独立复习记录（零外部依赖，仅 Node.js 24+ 内置模块）
// Stage 4 (Unit F)：
// - 默认私有数据根 E:\agy-private\study（无 E 盘暂停新建返回 PRIVATE_DATA_ROOT_UNAVAILABLE）
// - 索引文件（可重建）与个人复习记录（不可丢）彻底分离存储
// - 定位时实时校验源文件存在性与 SHA-256，已删除/失效来源严禁引用正文
// - 无文字层/模糊图返回 UNVERIFIABLE_SOURCE，禁止臆测
// - 仅明确没懂/有证答错/主动要求记入待复习，单次求证不自动入库
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const DEFAULT_DATA_ROOT = 'E:\\agy-private\\study';
const ALLOWED_REVIEW_TRIGGERS = new Set(['explicit_not_understood', 'wrong_with_evidence', 'user_requested']);
const FORBIDDEN_TEST_PARAMS = ['_simulateCrashMidRebuild'];

function envelope({ ok = true, code = ok ? 'OK' : 'ERROR', data = null, warnings = [] } = {}) {
  return { ok: Boolean(ok), code: String(code), data: data ?? null, warnings };
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function safeId(raw) {
  return String(raw || '').trim().replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]/g, '_');
}

function resolveDataRoot(opts = {}, input = {}) {
  if (opts.dataRoot || input.dataRoot) {
    return { ok: true, root: path.resolve(String(opts.dataRoot || input.dataRoot)) };
  }
  const drive = path.parse(DEFAULT_DATA_ROOT).root;
  if (!fs.existsSync(drive)) {
    return { ok: false, code: 'PRIVATE_DATA_ROOT_UNAVAILABLE', reason: 'E 盘不可用，已暂停新建学习索引（不会写入意外位置）' };
  }
  return { ok: true, root: DEFAULT_DATA_ROOT };
}

function indexFileFor(root, courseId) {
  return path.join(root, 'index', `${safeId(courseId)}.index.json`);
}

function reviewFileFor(root, courseId) {
  return path.join(root, 'review', `${safeId(courseId)}.review.json`);
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readJsonQuiet(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function resolveInsideSourceDir(sourceDir, relPath) {
  if (!sourceDir || !relPath || typeof relPath !== 'string' || path.isAbsolute(relPath)) return null;
  const base = path.resolve(sourceDir);
  const abs = path.resolve(base, relPath);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

export function buildStudyIndex(input = {}, opts = {}) {
  const rootInfo = resolveDataRoot(opts, input);
  if (!rootInfo.ok) return envelope({ ok: false, code: rootInfo.code, data: { reason: rootInfo.reason } });

  const courseId = String(input.courseId || '').trim();
  const sourceDir = input.sourceDir ? path.resolve(String(input.sourceDir)) : '';
  if (!courseId || !sourceDir || !fs.existsSync(sourceDir)) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { reason: '必须提供 courseId 和已授权的 sourceDir' } });
  }

  const rawSources = Array.isArray(input.sources) ? input.sources : [];
  const rawLocations = Array.isArray(input.locations) ? input.locations : [];
  const rawLinks = Array.isArray(input.links) ? input.links : [];

  const sources = [];
  for (const s of rawSources) {
    const abs = resolveInsideSourceDir(sourceDir, s.relPath);
    if (!abs || !fs.existsSync(abs)) {
      sources.push({
        sourceId: String(s.sourceId || s.relPath),
        edition: String(s.edition || 'v1'),
        role: String(s.role || 'unknown'),
        relPath: s.relPath,
        status: 'missing',
        sha256: null,
        pageCount: s.pageCount ?? null,
        extractMethod: s.extractMethod || 'unknown',
      });
      continue;
    }
    sources.push({
      sourceId: String(s.sourceId || s.relPath),
      edition: String(s.edition || 'v1'),
      role: String(s.role || 'unknown'),
      relPath: s.relPath,
      status: 'active',
      sha256: sha256File(abs),
      pageCount: s.pageCount ?? null,
      extractMethod: s.extractMethod || 'text',
    });
  }

  const allowTestHooks = opts._allowTestHooks === true;
  if (allowTestHooks && input._simulateCrashMidRebuild === true) {
    return envelope({
      ok: false,
      code: 'REBUILD_INTERRUPTED',
      data: { courseId, indexOverwritten: false, partialWritten: false, retryable: true },
    });
  }

  const payload = {
    schema: 'agy.study.index.v1',
    courseId,
    sourceDir,
    builtAt: new Date().toISOString(),
    sources,
    locations: rawLocations.map((loc) => ({
      id: String(loc.id || `${loc.day || 0}-${loc.problemNo || ''}-${loc.subPart || ''}`),
      sourceId: String(loc.sourceId || ''),
      edition: String(loc.edition || 'v1'),
      day: loc.day ?? null,
      chapter: loc.chapter || null,
      problemNo: String(loc.problemNo || ''),
      subPart: loc.subPart ? String(loc.subPart) : null,
      stemFingerprint: loc.stemFingerprint || null,
      figureRefs: Array.isArray(loc.figureRefs) ? loc.figureRefs : [],
      pdfPage: loc.pdfPage ?? null,
      printedPage: loc.printedPage ?? null,
      step: loc.step || null,
      excerpt: typeof loc.excerpt === 'string' ? loc.excerpt : null,
      extractState: loc.extractState || 'ok', // ok | unreadable | missing_text_layer
      superseded: Boolean(loc.superseded),
      replacedById: loc.replacedById || null,
    })),
    links: rawLinks.map((lk) => ({
      problemLocId: String(lk.problemLocId || ''),
      solutionLocId: lk.solutionLocId ? String(lk.solutionLocId) : null,
      lectureLocId: lk.lectureLocId ? String(lk.lectureLocId) : null,
      concept: lk.concept ? String(lk.concept) : null,
      stale: Boolean(lk.stale),
    })),
  };

  const idxPath = indexFileFor(rootInfo.root, courseId);
  writeJsonAtomic(idxPath, payload);
  return envelope({
    ok: true,
    code: 'OK',
    data: {
      courseId,
      indexPath: idxPath,
      sourceCount: sources.length,
      locationCount: payload.locations.length,
      linkCount: payload.links.length,
      reviewRecordsPreserved: true,
    },
  });
}

function checkLiveSourceStatus(sourceDir, src) {
  if (!src) return 'missing';
  if (src.status === 'missing' || !src.sha256) return 'deleted';
  const abs = resolveInsideSourceDir(sourceDir, src.relPath);
  if (!abs || !fs.existsSync(abs)) return 'deleted';
  try {
    const liveDigest = sha256File(abs);
    return liveDigest === src.sha256 ? 'valid' : 'stale';
  } catch {
    return 'deleted';
  }
}

export function locateProblem(input = {}, opts = {}) {
  const rootInfo = resolveDataRoot(opts, input);
  if (!rootInfo.ok) return envelope({ ok: false, code: rootInfo.code, data: { reason: rootInfo.reason } });

  const courseId = String(input.courseId || '').trim();
  const idx = readJsonQuiet(indexFileFor(rootInfo.root, courseId));
  if (!idx) {
    return envelope({ ok: false, code: 'INDEX_NOT_FOUND', data: { courseId, rebuildRequired: true } });
  }
  const sourceDir = input.sourceDir ? path.resolve(String(input.sourceDir)) : idx.sourceDir;
  const srcById = new Map(idx.sources.map((s) => [s.sourceId, s]));
  const srcStatus = new Map();
  for (const s of idx.sources) srcStatus.set(s.sourceId, checkLiveSourceStatus(sourceDir, s));

  const day = input.day !== undefined && input.day !== null ? Number(input.day) : null;
  const problemNo = input.problemNo !== undefined ? String(input.problemNo) : '';
  const subPart = input.subPart ? String(input.subPart) : null;

  const matches = idx.locations.filter((loc) => {
    if (day !== null && Number(loc.day) !== day) return false;
    if (problemNo && String(loc.problemNo) !== problemNo) return false;
    if (subPart && String(loc.subPart || '') !== subPart) return false;
    return true;
  });

  if (matches.length === 0) {
    return envelope({ ok: false, code: 'LOCATION_NOT_FOUND', data: { courseId, day, problemNo, subPart } });
  }

  // 分离旧引用与当前有效引用（R2-13）
  const activeMatches = matches.filter((m) => !m.superseded);
  const supersededMatches = matches.filter((m) => m.superseded);
  const primary = activeMatches[0] || matches[0];
  const primaryStatus = srcStatus.get(primary.sourceId) || 'deleted';

  // X-18：已删除或失效来源严禁展示/引用原内容
  if (primaryStatus === 'deleted' || primaryStatus === 'stale') {
    return envelope({
      ok: false,
      code: primaryStatus === 'deleted' ? 'SOURCE_DELETED' : 'SOURCE_STALE',
      data: {
        courseId,
        sourceId: primary.sourceId,
        sourceStatus: primaryStatus,
        rebuildRequired: true,
        quotedContent: null,
        invalidatedSources: [...srcStatus.entries()].filter(([, st]) => st !== 'valid').map(([id, st]) => ({ sourceId: id, status: st })),
      },
    });
  }

  // R2-14：无文字层或图模糊标不可核实，严禁臆测
  if (primary.extractState === 'unreadable' || primary.extractState === 'missing_text_layer') {
    return envelope({
      ok: false,
      code: 'UNVERIFIABLE_SOURCE',
      data: {
        courseId,
        locationId: primary.id,
        extractState: primary.extractState,
        verifiable: false,
        pdfPage: primary.pdfPage,
        printedPage: primary.printedPage,
        reason: '无文字层或图像模糊，无法核实内容，禁止臆测',
      },
    });
  }

  const link = idx.links.find((l) => l.problemLocId === primary.id) || null;
  const locById = new Map(idx.locations.map((l) => [l.id, l]));
  const pickValidLoc = (id) => {
    if (!id) return null;
    const loc = locById.get(id);
    if (!loc) return null;
    const st = srcStatus.get(loc.sourceId) || 'deleted';
    if (st !== 'valid') return { id: loc.id, status: st, rebuildRequired: true };
    return {
      id: loc.id,
      edition: loc.edition,
      pdfPage: loc.pdfPage,
      printedPage: loc.printedPage,
      step: loc.step,
      excerpt: loc.excerpt,
      extractState: loc.extractState,
      status: 'valid',
    };
  };

  return envelope({
    ok: true,
    code: 'OK',
    data: {
      courseId,
      day: primary.day,
      problemNo: primary.problemNo,
      subPart: primary.subPart,
      edition: primary.edition,
      problem: pickValidLoc(primary.id),
      solution: pickValidLoc(link?.solutionLocId),
      lecture: pickValidLoc(link?.lectureLocId),
      concept: link?.concept || null,
      staleReferencesInvalidated: supersededMatches.map((m) => ({
        id: m.id,
        edition: m.edition,
        oldPdfPage: m.pdfPage,
        replacedById: m.replacedById,
        invalidated: true,
      })),
      verifiable: true,
      rebuildRequired: [...srcStatus.values()].some((st) => st !== 'valid'),
    },
  });
}

export function recordReviewItem(input = {}, opts = {}) {
  const rootInfo = resolveDataRoot(opts, input);
  if (!rootInfo.ok) return envelope({ ok: false, code: rootInfo.code, data: { reason: rootInfo.reason } });

  const courseId = String(input.courseId || '').trim();
  const triggerType = String(input.triggerType || '').trim();
  if (!courseId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { reason: 'courseId required' } });

  // R2-15：只把明确没懂/有证答错/用户主动要求纳入待复习；单次主动求证不入库
  if (!ALLOWED_REVIEW_TRIGGERS.has(triggerType)) {
    return envelope({
      ok: true,
      code: 'NOT_ADDED_TO_REVIEW',
      data: { added: false, triggerType, reason: '仅明确没懂、答错有证据或用户要求记录时纳入待复习' },
    });
  }

  const rPath = reviewFileFor(rootInfo.root, courseId);
  const store = readJsonQuiet(rPath) || { schema: 'agy.study.review.v1', courseId, items: [] };
  const item = {
    reviewId: input.reviewId || `RV-${randomUUID().slice(0, 8)}`,
    chapter: String(input.chapter || '未分章'),
    problemNo: input.problemNo ? String(input.problemNo) : null,
    subPart: input.subPart ? String(input.subPart) : null,
    blocker: String(input.blocker || ''),
    methodExplained: String(input.methodExplained || ''),
    triggerType,
    status: 'to_review', // to_review | mastered | removed
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.items.push(item);
  writeJsonAtomic(rPath, store);
  return envelope({ ok: true, code: 'OK', data: { added: true, item, reviewPath: rPath } });
}

export function listReviewByChapter(input = {}, opts = {}) {
  const rootInfo = resolveDataRoot(opts, input);
  if (!rootInfo.ok) return envelope({ ok: false, code: rootInfo.code, data: { reason: rootInfo.reason } });

  const courseId = String(input.courseId || '').trim();
  const store = readJsonQuiet(reviewFileFor(rootInfo.root, courseId));
  if (!store) return envelope({ ok: true, code: 'OK', data: { courseId, total: 0, byChapter: {} } });

  const pending = store.items.filter((x) => x.status === 'to_review');
  const byChapter = {};
  for (const item of pending) {
    if (!byChapter[item.chapter]) byChapter[item.chapter] = [];
    byChapter[item.chapter].push(item);
  }
  return envelope({ ok: true, code: 'OK', data: { courseId, total: pending.length, byChapter } });
}

export function updateReviewItem(input = {}, opts = {}) {
  const rootInfo = resolveDataRoot(opts, input);
  if (!rootInfo.ok) return envelope({ ok: false, code: rootInfo.code, data: { reason: rootInfo.reason } });

  const courseId = String(input.courseId || '').trim();
  const reviewId = String(input.reviewId || '').trim();
  const rPath = reviewFileFor(rootInfo.root, courseId);
  const store = readJsonQuiet(rPath);
  if (!store) return envelope({ ok: false, code: 'NOT_FOUND', data: { courseId, reviewId } });
  const item = store.items.find((x) => x.reviewId === reviewId);
  if (!item) return envelope({ ok: false, code: 'NOT_FOUND', data: { courseId, reviewId } });
  if (['to_review', 'mastered', 'removed'].includes(input.status)) item.status = input.status;
  if (input.blocker !== undefined) item.blocker = String(input.blocker);
  if (input.methodExplained !== undefined) item.methodExplained = String(input.methodExplained);
  item.updatedAt = new Date().toISOString();
  writeJsonAtomic(rPath, store);
  return envelope({ ok: true, code: 'OK', data: { item } });
}

function readStdinIfRequested(explicitStdin) {
  if (!explicitStdin) return {};
  const raw = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
  return raw ? JSON.parse(raw) : {};
}

export function runCli(argv = process.argv.slice(2)) {
  const action = argv[0];
  const explicitStdin = argv.includes('--stdin');
  const payload = readStdinIfRequested(explicitStdin);
  for (const k of FORBIDDEN_TEST_PARAMS) {
    if (payload && typeof payload === 'object' && Object.hasOwn(payload, k)) {
      return envelope({ ok: false, code: 'FORBIDDEN_TEST_PARAM', data: { param: k } });
    }
  }
  switch (action) {
    case 'build': return buildStudyIndex(payload);
    case 'locate': return locateProblem(payload);
    case 'review-add': return recordReviewItem(payload);
    case 'review-list': return listReviewByChapter(payload);
    case 'review-update': return updateReviewItem(payload);
    default:
      return envelope({
        ok: false,
        code: 'INVALID_INPUT',
        data: { usage: 'node study-index.mjs <build|locate|review-add|review-list|review-update> [--stdin]' },
      });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const res = runCli();
    process.stdout.write(JSON.stringify(res) + '\n');
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    process.stdout.write(JSON.stringify(envelope({
      ok: false,
      code: 'INTERNAL_ERROR',
      data: { error: err?.message || String(err) },
    })) + '\n');
    process.exitCode = 1;
  }
}
