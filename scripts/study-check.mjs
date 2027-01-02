#!/usr/bin/env node
// zero-base-motivation-explainer 私有自包含内容验收与可恢复发布脚本（零外部依赖，仅用 Node.js 24+ 内置模块）
// Stage 1-P0：统一 validatePageQaReceipt、可信预检记录落盘、三方摘要冻结、独占锁、双向 realpath/联接防护、
// 持久化可恢复发布事务（PREPARED->BACKUP_VERIFIED->SWITCHING->VERIFYING->COMMITTED / ROLLING_BACK->ROLLED_BACK / RECOVERY_REQUIRED）、
// recoverStudyRelease 与生产 CLI 禁测试注入参数。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MASTERY_PRIORITY = Object.freeze({
  seenSolution: 5,
  hinted: 4,
  unseen: 3,
  unknown: 2,
  independent: 1,
  retained: 0,
});

const VALID_SCOPES = new Set(['structure', 'coverage', 'release']);
// Keep the optional card in all digest, PDF and recovery checks.
const REVIEW_CARD = /^0-上一天(?:\(D([1-9]\d*)\)|（D([1-9]\d*)）)知识点与公式速复习卡\.pdf$/i;
const DAILY_ROLE_PREFIXES = ['1-', '2-', '3-', '4-'];
const FORBIDDEN_TEST_PARAMS = [
  '_injectFailureAt',
  '_simulateCrashAfter',
  '_injectRollbackFailure',
  '_injectSwitchMode',
];
const TX_TERMINAL_STATES = new Set(['COMMITTED', 'ROLLED_BACK']);

function envelope({ ok = true, code = ok ? 'OK' : 'ERROR', data = null, warnings = [] } = {}) {
  return { ok: Boolean(ok), code: String(code), data: data ?? null, warnings };
}

function redactPathText(input) {
  return String(input ?? '')
    .replace(/\b[A-Za-z]:\\(?:[^\s"'<>|:*?]+\\)*[^\s"'<>|:*?]*/g, '[REDACTED_PATH]')
    .replace(/\b[A-Za-z]:\/(?:[^\s"'<>|:*?]+\/)*[^\s"'<>|:*?]*/g, '[REDACTED_PATH]');
}

function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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

function resolveStateDir(input = {}, opts = {}) {
  const raw = opts.stateDir || input.stateDir
    || path.join(os.homedir(), '.gemini', 'config', '.state', 'study-releases');
  return path.resolve(String(raw));
}

function targetKeyFor(targetDir) {
  const norm = path.resolve(String(targetDir)).toLowerCase();
  return sha256Text(`study-target:${norm}`).slice(0, 20);
}

function releaseRecordPath(stateDir, releaseId) {
  const safeId = String(releaseId).replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(stateDir, 'releases', `${safeId}.json`);
}

function txRecordPath(stateDir, targetDir) {
  return path.join(stateDir, 'tx', `${targetKeyFor(targetDir)}.json`);
}

function lockFilePath(stateDir, targetDir) {
  return path.join(stateDir, 'locks', `${targetKeyFor(targetDir)}.lock`);
}

function isSymlinkOrReparse(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

function inspectPathSafety(rawPath, label) {
  if (!rawPath || typeof rawPath !== 'string') {
    return { ok: false, reason: `${label}_missing` };
  }
  const resolved = path.resolve(rawPath);
  if (fs.existsSync(resolved)) {
    if (isSymlinkOrReparse(resolved)) {
      return { ok: false, reason: `${label}_is_symlink_or_junction` };
    }
    let real;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      return { ok: false, reason: `${label}_realpath_failed` };
    }
    if (path.resolve(real).toLowerCase() !== resolved.toLowerCase()) {
      return { ok: false, reason: `${label}_reparse_ancestor_detected` };
    }
    // 检查目录内直接子项是否存在符号链接/联接
    try {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(resolved)) {
          if (isSymlinkOrReparse(path.join(resolved, name))) {
            return { ok: false, reason: `${label}_contains_symlink`, entry: name };
          }
        }
      }
    } catch {
      return { ok: false, reason: `${label}_read_failed` };
    }
    return { ok: true, resolved, real };
  }
  // 路径尚不存在时，检查最近的已存在父目录是否为符号链接或被重定向
  let cursor = path.dirname(resolved);
  let tail = [path.basename(resolved)];
  while (cursor && cursor !== path.dirname(cursor) && !fs.existsSync(cursor)) {
    tail.unshift(path.basename(cursor));
    cursor = path.dirname(cursor);
  }
  if (fs.existsSync(cursor)) {
    if (isSymlinkOrReparse(cursor)) {
      return { ok: false, reason: `${label}_parent_is_symlink` };
    }
    try {
      const realCursor = fs.realpathSync(cursor);
      const effective = path.join(realCursor, ...tail);
      return { ok: true, resolved, real: effective };
    } catch {
      return { ok: false, reason: `${label}_parent_realpath_failed` };
    }
  }
  return { ok: true, resolved, real: resolved };
}

function pathsOverlap(pathA, pathB) {
  const a = path.resolve(pathA).toLowerCase();
  const b = path.resolve(pathB).toLowerCase();
  if (a === b) return true;
  const relAB = path.relative(a, b);
  if (relAB && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(b, a);
  if (relBA && !relBA.startsWith('..') && !path.isAbsolute(relBA)) return true;
  return false;
}

function computeDirManifest(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return { exists: false, files: [], manifestDigest: null };
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .sort((a, b) => a.name.localeCompare(b.name));
  const files = entries.map((e) => {
    const full = path.join(dir, e.name);
    const stat = fs.statSync(full);
    return {
      name: e.name,
      size: stat.size,
      sha256: sha256File(full),
    };
  });
  const payload = files.map((f) => `${f.name}:${f.sha256}`).join('\n');
  const manifestDigest = files.length > 0 ? sha256Text(payload) : null;
  return { exists: true, files, manifestDigest };
}

function copyDirectoryContents(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    fs.copyFileSync(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
  }
}

function clearDirectoryFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) fs.unlinkSync(path.join(dir, entry.name));
  }
}

function validatePdfFile(filePath, renderCheck = null) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 32) {
      return { valid: false, reason: 'empty_or_too_small', code: 'INVALID_PDF_FORMAT' };
    }
    const buf = fs.readFileSync(filePath);
    const header = buf.subarray(0, 8).toString('latin1');
    if (!header.startsWith('%PDF-')) {
      return { valid: false, reason: 'missing_pdf_header', code: 'INVALID_PDF_FORMAT' };
    }
    const text = buf.toString('latin1');
    const tail = buf.subarray(Math.max(0, buf.length - 1024)).toString('latin1');
    if (!tail.includes('%%EOF')) {
      return { valid: false, reason: 'missing_eof_marker', code: 'INVALID_PDF_FORMAT' };
    }
    // P1-02：兼容压缩对象流 /ObjStm，不将明文 /Type /Page 作为唯一必要条件
    const hasPlainPage = /\/Type\s*\/Page\b/.test(text);
    const hasObjStm = /\/Type\s*\/ObjStm\b/.test(text) && /endobj/.test(text);
    if (!hasPlainPage && !hasObjStm) {
      return { valid: false, reason: 'missing_page_object_or_objstm', code: 'INVALID_PDF_FORMAT' };
    }
    if (!/startxref/.test(text) || !/endobj/.test(text)) {
      return { valid: false, reason: 'missing_pdf_structure', code: 'INVALID_PDF_FORMAT' };
    }
    // P1-01：若提供了渲染/解析核验结果且失败，立即阻断
    if (renderCheck && typeof renderCheck === 'object') {
      if (renderCheck.ok === false || renderCheck.renderable === false) {
        return { valid: false, reason: renderCheck.reason || 'pdf_render_failed', code: 'PDF_RENDER_FAILED' };
      }
    }
    return { valid: true, reason: null, code: null, compressedObjStm: !hasPlainPage && hasObjStm };
  } catch (err) {
    return { valid: false, reason: err?.code || 'read_error', code: 'INVALID_PDF_FORMAT' };
  }
}

/**
 * P0-01：统一页检回执校验器，同时用于 page-qa.mjs 实扫输出与外部传入 pageQaReceipt。
 * 真实 page-qa.mjs 字段：ok, scan_id, count, expected, expected_mismatch, suspect_blank, pending, cache
 */
export function validatePageQaReceipt(receipt, { manifestDigest = null, expectedPages = null, pageDigests = null } = {}) {
  if (!receipt || typeof receipt !== 'object') {
    return { ok: false, code: 'PAGE_QA_INVALID', reason: 'missing_or_non_object_receipt' };
  }
  const scanId = receipt.scan_id || receipt.scanId || '';
  const hasOk = receipt.ok === true;
  const count = receipt.count;
  const suspectBlank = Array.isArray(receipt.suspect_blank)
    ? receipt.suspect_blank
    : (Array.isArray(receipt.defects) ? receipt.defects : null);
  const pending = Array.isArray(receipt.pending) ? receipt.pending : null;

  if (!hasOk || typeof scanId !== 'string' || !scanId.trim()
      || !Number.isSafeInteger(count) || count < 1
      || !suspectBlank || !pending) {
    return {
      ok: false,
      code: 'PAGE_QA_INVALID',
      reason: 'missing_required_fields',
      scanId: scanId || null,
    };
  }

  // 版本/候选摘要绑定校验
  const receiptDigest = receipt.candidateDigest || null;
  if (manifestDigest) {
    if (!receiptDigest) {
      return { ok: false, code: 'PAGE_QA_STALE', reason: 'missing_candidate_digest', scanId };
    }
    if (receiptDigest !== manifestDigest) {
      return { ok: false, code: 'PAGE_QA_STALE', reason: 'candidate_digest_mismatch', scanId };
    }
  }

  // 完整性校验：应扫描页数与实扫页数一致
  if (receipt.expected_mismatch === true) {
    return { ok: false, code: 'PAGE_QA_INCOMPLETE', reason: 'expected_mismatch', scanId, count, expected: receipt.expected ?? null };
  }
  if (receipt.expected !== null && receipt.expected !== undefined) {
    if (!Number.isSafeInteger(receipt.expected) || receipt.expected !== count) {
      return { ok: false, code: 'PAGE_QA_INCOMPLETE', reason: 'expected_count_mismatch', scanId, count, expected: receipt.expected };
    }
  }
  if (expectedPages !== null && expectedPages !== undefined) {
    if (!Number.isSafeInteger(expectedPages) || expectedPages !== count) {
      return { ok: false, code: 'PAGE_QA_INCOMPLETE', reason: 'required_pages_mismatch', scanId, count, expected: expectedPages };
    }
  }

  // 人工批准绑定校验（P1-09）：任何过期批准直接判 PAGE_QA_STALE
  const approvals = Array.isArray(receipt.manualApprovals) ? receipt.manualApprovals : [];
  for (const ap of approvals) {
    if (!ap || typeof ap !== 'object') {
      return { ok: false, code: 'PAGE_QA_INVALID', reason: 'invalid_manual_approval', scanId };
    }
    if (manifestDigest && ap.candidateDigest !== manifestDigest) {
      return { ok: false, code: 'PAGE_QA_STALE', reason: 'manual_approval_candidate_mismatch', scanId, page: ap.page ?? null };
    }
    if (pageDigests && ap.file && Object.hasOwn(pageDigests, ap.file) && ap.pageDigest !== pageDigests[ap.file]) {
      return { ok: false, code: 'PAGE_QA_STALE', reason: 'manual_approval_page_digest_mismatch', scanId, file: ap.file };
    }
  }

  // 缺陷页校验：存在 suspect_blank / defects 时必须每条均有有效且版本匹配的人工批准
  if (suspectBlank.length > 0) {
    const unapproved = [];
    for (const def of suspectBlank) {
      const defPage = def?.page ?? null;
      const defFile = def?.file ?? null;
      const defDigest = def?.pageDigest || (pageDigests && defFile ? pageDigests[defFile] : null) || null;
      const matched = approvals.find((ap) => {
        const sameTarget = (defPage !== null && ap.page === defPage) || (defFile && ap.file === defFile);
        const sameCandidate = !manifestDigest || ap.candidateDigest === manifestDigest;
        const sameDigest = !defDigest || ap.pageDigest === defDigest;
        return sameTarget && sameCandidate && sameDigest && ap.approved === true;
      });
      if (!matched) {
        unapproved.push(def);
      }
    }
    if (unapproved.length > 0) {
      return {
        ok: false,
        code: 'PAGE_QA_DEFECTS',
        reason: 'unapproved_page_defects',
        scanId,
        defects: unapproved,
      };
    }
  }

  // 未审批 pending 页阻断
  if (pending.length > 0) {
    return {
      ok: false,
      code: 'PAGE_QA_INCOMPLETE',
      reason: 'unapproved_pending_pages',
      scanId,
      pending,
    };
  }

  return { ok: true, code: 'OK', reason: null, scanId, count };
}

function normalizeSubPartId(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '')
    .replace(/^([0-9]+)\.\(?([a-zA-Z0-9]+)\)?$/, '$1$2')
    .replace(/^([0-9]+)\(([a-zA-Z0-9]+)\)$/, '$1$2');
}

function parsePartList(rawList) {
  const entries = [];
  const duplicates = [];
  const blankIndices = [];
  const byNormId = new Map();
  const intraConflicts = [];
  if (!Array.isArray(rawList)) {
    return { entries, duplicates, blankIndices, byNormId, intraConflicts };
  }
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    const isObj = item && typeof item === 'object';
    const rawId = isObj ? (item.id ?? item.subPartId ?? '') : item;
    const normId = normalizeSubPartId(rawId);
    if (!normId) {
      blankIndices.push(i);
      continue;
    }
    const scopeKey = isObj && (item.chapter || item.section)
      ? `${item.courseId || ''}:${item.edition || ''}:${item.chapter || ''}:${item.section || ''}:${normId}`
      : null;
    const entry = {
      index: i,
      rawId: String(rawId),
      id: normId,
      scopeKey,
      courseId: isObj && item.courseId ? String(item.courseId) : null,
      edition: isObj && item.edition ? String(item.edition) : null,
      chapter: isObj && item.chapter ? String(item.chapter) : null,
      sourceId: isObj && item.sourceId ? String(item.sourceId) : null,
      stemFingerprint: isObj && item.stemFingerprint ? String(item.stemFingerprint) : null,
      body: isObj && Object.hasOwn(item, 'body') ? item.body : undefined,
      contentVerified: isObj ? item.contentVerified === true : false,
    };
    entries.push(entry);
    if (byNormId.has(normId)) {
      const prevList = byNormId.get(normId);
      const prev = prevList[0];
      const differentChapter = prev.chapter && entry.chapter && prev.chapter !== entry.chapter;
      const differentStem = prev.stemFingerprint && entry.stemFingerprint && prev.stemFingerprint !== entry.stemFingerprint;
      if (differentStem || differentChapter) {
        intraConflicts.push({
          id: normId,
          sources: [prev.sourceId, entry.sourceId].filter(Boolean),
          chapters: [prev.chapter, entry.chapter].filter(Boolean),
          fingerprints: [prev.stemFingerprint, entry.stemFingerprint].filter(Boolean),
        });
      }
      if (!duplicates.includes(normId)) duplicates.push(normId);
      prevList.push(entry);
    } else {
      byNormId.set(normId, [entry]);
    }
  }
  return { entries, duplicates, blankIndices, byNormId, intraConflicts };
}

function countActualDiskFilesOpened(files) {
  if (!Array.isArray(files) || files.length === 0) return 0;
  let opened = 0;
  for (const item of files) {
    const fp = typeof item === 'string' ? item : (item && typeof item.path === 'string' ? item.path : null);
    if (!fp) continue;
    try {
      const stat = fs.statSync(fp);
      if (stat.isFile() && stat.size > 0) {
        const fd = fs.openSync(fp, 'r');
        fs.closeSync(fd);
        opened += 1;
      }
    } catch {
      // 文件不可读不计入真实打开数
    }
  }
  return opened;
}

export function computeStemFingerprint(stem = '') {
  const normalized = String(stem ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\t \u00A0]+/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();
  return {
    normalized,
    hash: createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16),
  };
}

export function indexStudySources(input = {}) {
  const courseId = String(input.courseId || 'default-course');
  const items = Array.isArray(input.sources) ? input.sources.filter((x) => x && typeof x === 'object') : [];
  if (items.length === 0) {
    return envelope({
      ok: false,
      code: 'NO_INPUT_PROVIDED',
      data: {
        courseId,
        status: 'not_checked',
        indexedCount: 0,
        sources: [],
        editionConflict: false,
        automaticMerge: false,
        conflicts: [],
        reason: '未提供任何来源题目，无法完成版本对照索引',
      },
    });
  }

  const byProblemNo = new Map();
  const indexed = [];
  const conflicts = [];

  for (const item of items) {
    const edition = String(item.edition || 'default');
    const sourceId = String(item.sourceId || `${courseId}:${edition}`);
    const problemNo = String(item.problemNo || '');
    const fp = computeStemFingerprint(item.stem || '');
    const rec = {
      courseId,
      edition,
      sourceId,
      page: item.page ?? null,
      chapter: item.chapter || null,
      problemNo,
      stemNormalized: fp.normalized,
      stemFingerprint: fp.hash,
      figures: Array.isArray(item.figures) ? item.figures : [],
      manualStatus: item.manualStatus || 'pending',
    };
    indexed.push(rec);

    if (!byProblemNo.has(problemNo)) {
      byProblemNo.set(problemNo, []);
    }
    const group = byProblemNo.get(problemNo);
    const diff = group.find((g) => g.stemFingerprint !== fp.hash);
    if (diff) {
      conflicts.push({
        problemNo,
        editions: [diff.edition, edition],
        fingerprints: [diff.stemFingerprint, fp.hash],
        reason: 'same_number_different_stem',
      });
    }
    group.push(rec);
  }

  return envelope({
    ok: true,
    code: conflicts.length > 0 ? 'EDITION_CONFLICT' : 'OK',
    data: {
      courseId,
      indexedCount: indexed.length,
      sources: indexed,
      editionConflict: conflicts.length > 0,
      automaticMerge: false,
      conflicts,
    },
  });
}

export function checkStudyPack(input = {}) {
  const hasRequestedScope = input.scope !== undefined && input.scope !== null && input.scope !== '';
  const requestedScope = hasRequestedScope ? String(input.scope) : null;
  if (hasRequestedScope && !VALID_SCOPES.has(requestedScope)) {
    return envelope({
      ok: false,
      code: 'INVALID_SCOPE',
      data: {
        requestedScope,
        effectiveScope: null,
        scopeSatisfied: false,
        releaseEligible: false,
        releaseBlocked: true,
        status: 'invalid_scope',
        blockers: [{ type: 'invalidScope', scope: requestedScope }],
        reason: `不支持的检查范围：${requestedScope}，仅允许 structure / coverage / release`,
      },
    });
  }

  const hasLecture = Boolean(input.lecture && typeof input.lecture.text === 'string' && input.lecture.text.trim());
  const hasExamples = Array.isArray(input.examples) && input.examples.length > 0;
  const exArrProvided = Array.isArray(input.exerciseSubParts);
  const solArrProvided = Array.isArray(input.solutionSubParts);
  const solEntriesProvided = Array.isArray(input.solutionEntries);
  const hasExSub = exArrProvided && input.exerciseSubParts.length > 0;
  const hasSolSub = (solArrProvided && input.solutionSubParts.length > 0)
    || (solEntriesProvided && input.solutionEntries.length > 0);
  const hasExText = typeof input.exercisesText === 'string' && input.exercisesText.trim().length > 0;
  const hasFigs = Array.isArray(input.figures) && input.figures.length > 0;
  const unreadableFormulas = Array.isArray(input.unreadableFormulas)
    ? input.unreadableFormulas.map((x) => String(x)).filter(Boolean)
    : [];

  const exerciseInputState = input.exerciseExtractFailed
    ? 'extract_failed'
    : (exArrProvided ? (input.exerciseSubParts.length === 0 ? 'confirmed_empty' : 'loaded')
      : (hasExText ? 'loaded' : 'not_provided'));
  const solutionInputState = input.solutionExtractFailed
    ? 'extract_failed'
    : (solArrProvided
      ? (input.solutionSubParts.length === 0 ? 'confirmed_empty' : 'loaded')
      : (solEntriesProvided
        ? (input.solutionEntries.length === 0 ? 'confirmed_empty' : 'loaded')
        : 'not_provided'));

  const effectiveScope = requestedScope
    || ((exArrProvided || solArrProvided || solEntriesProvided || input.exerciseExtractFailed || input.solutionExtractFailed)
      ? 'coverage'
      : 'partial');

  const providedLists = [];
  if (exArrProvided) providedLists.push('exerciseSubParts');
  if (solArrProvided) providedLists.push('solutionSubParts');
  if (solEntriesProvided) providedLists.push('solutionEntries');
  if (hasExamples) providedLists.push('examples');
  if (hasFigs) providedLists.push('figures');
  if (unreadableFormulas.length > 0) providedLists.push('unreadableFormulas');

  const actualFilesOpened = countActualDiskFilesOpened(input.files);

  let filesRead = Number.isFinite(input.filesRead) && input.filesRead > 0 ? Number(input.filesRead) : 0;
  if (filesRead === 0) {
    if (hasLecture) filesRead += 1;
    if (hasExSub || hasExText) filesRead += 1;
    if (hasSolSub) filesRead += 1;
  }

  const anyInput = hasLecture || hasExamples || hasExSub || hasSolSub || hasExText || hasFigs
    || exArrProvided || solArrProvided || solEntriesProvided
    || unreadableFormulas.length > 0
    || Boolean(input.exerciseExtractFailed) || Boolean(input.solutionExtractFailed);

  if (!anyInput) {
    return envelope({
      ok: false,
      code: 'NO_INPUT_PROVIDED',
      data: {
        requestedScope,
        effectiveScope,
        scopeSatisfied: false,
        releaseEligible: false,
        status: 'not_checked',
        exerciseInputState,
        solutionInputState,
        filesRead: 0,
        filesReadDeprecated: true,
        filesReadSemantics: 'legacy_input_groups_not_disk_files',
        actualFilesOpened: 0,
        providedLists,
        checkedSubParts: 0,
        requiredParts: [],
        mappedParts: [],
        contentVerifiedParts: [],
        missingSubParts: [],
        orphanSubParts: [],
        duplicateExerciseSubParts: [],
        duplicateSolutionSubParts: [],
        emptySolutionSubParts: [],
        checkedAreas: [],
        uncheckedAreas: ['lecture', 'exercises', 'solutions', 'figures'],
        manualReviewRequired: false,
        releaseBlocked: true,
        blockers: [{ type: 'noInput' }],
        coverageVsCorrectnessNote: '未提供可核对材料，无法判断覆盖或推导正确性。',
        reason: '未提供任何可核对的学习资料，不能判为检查通过',
      },
    });
  }

  const checkedAreas = [];
  const uncheckedAreas = [];
  if (hasLecture && hasExamples) checkedAreas.push('lecture');
  else uncheckedAreas.push('lecture');
  if (exerciseInputState === 'loaded') {
    checkedAreas.push(effectiveScope === 'structure' ? 'exercises_structure' : 'exercises');
  } else {
    uncheckedAreas.push('exercises');
  }
  if (solutionInputState === 'loaded') checkedAreas.push('solutions');
  else uncheckedAreas.push('solutions');
  if (hasFigs) checkedAreas.push('figures');
  else uncheckedAreas.push('figures');

  const gaps = [];
  const blockers = [];

  if (exerciseInputState === 'extract_failed') blockers.push({ type: 'exerciseExtractFailed' });
  if (solutionInputState === 'extract_failed' && effectiveScope !== 'structure') blockers.push({ type: 'solutionExtractFailed' });

  let tableLookupGap = false;
  let anchorPresent = false;
  if (hasLecture && hasExamples) {
    const lectureText = String(input.lecture.text || '');
    const requiresPhiTable = input.examples.some((ex) => {
      const needNumeric = Boolean(ex.requiresNumericValue);
      const mentionsPhi = /Φ|标准正态|normal\s*cdf/i.test(String(ex.prompt || ex.text || ''));
      const noCalc = ex.calculatorAllowed === false || input.calculatorAllowed === false;
      return needNumeric && mentionsPhi && noCalc;
    });
    if (requiresPhiTable) {
      anchorPresent = /Φ|标准正态/.test(lectureText);
      const hasStandardize = /标准化|z\s*=/.test(lectureText);
      const hasTableDef = /表.*定义|左侧累计概率|查表/.test(lectureText);
      const hasRowCol = /行|列|小数点/.test(lectureText);
      const hasTail = /负值|右尾|1\s*-\s*Φ/.test(lectureText);
      if (!(hasStandardize && hasTableDef && hasRowCol && hasTail)) {
        tableLookupGap = true;
        gaps.push({
          type: 'tableLookup',
          anchorPresent,
          missingSteps: [
            !hasStandardize ? '标准化步骤' : null,
            !hasTableDef ? '表的定义' : null,
            !hasRowCol ? '行列查法' : null,
            !hasTail ? '负值或右尾处理' : null,
          ].filter(Boolean),
        });
      }
    }
  }

  const exParsed = parsePartList(input.exerciseSubParts);
  const solRawList = solArrProvided ? input.solutionSubParts : (solEntriesProvided ? input.solutionEntries : null);
  const solParsed = parsePartList(solRawList);
  const solEntryParsed = parsePartList(solEntriesProvided ? input.solutionEntries : null);

  for (const idx of exParsed.blankIndices) blockers.push({ type: 'blankSubPartId', side: 'exercise', index: idx });
  for (const id of exParsed.duplicates) blockers.push({ type: 'duplicateSubPart', side: 'exercise', id });
  for (const c of exParsed.intraConflicts) blockers.push({ type: 'sourceStemConflict', side: 'exercise', ...c });

  const emptySolutionSubParts = [];
  if (effectiveScope !== 'structure') {
    for (const idx of solParsed.blankIndices) blockers.push({ type: 'blankSubPartId', side: 'solution', index: idx });
    for (const id of solParsed.duplicates) blockers.push({ type: 'duplicateSubPart', side: 'solution', id });
    for (const c of solParsed.intraConflicts) blockers.push({ type: 'sourceStemConflict', side: 'solution', ...c });
    if (solEntriesProvided) {
      for (const entry of solEntryParsed.entries) {
        if (typeof entry.body !== 'string' || !entry.body.trim()) {
          if (!emptySolutionSubParts.includes(entry.id)) emptySolutionSubParts.push(entry.id);
          blockers.push({ type: 'emptySolutionBody', id: entry.id });
        }
      }
    }
  }

  const requiredParts = [...exParsed.byNormId.keys()];
  const mappedParts = [];
  const missingSubParts = [];
  const orphanSubParts = [];
  const checkedSubPartSet = new Set();
  const contentVerifiedSet = new Set(
    Array.isArray(input.contentVerifiedParts) ? input.contentVerifiedParts.map(normalizeSubPartId).filter(Boolean) : [],
  );

  if (solEntriesProvided) {
    for (const entry of solEntryParsed.entries) {
      if (entry.contentVerified && typeof entry.body === 'string' && entry.body.trim()) {
        contentVerifiedSet.add(entry.id);
      }
    }
  }

  let solutionsNotProvidedError = false;
  if (effectiveScope === 'structure') {
    // 仅查题号结构
  } else if (exArrProvided && solutionInputState === 'not_provided') {
    solutionsNotProvidedError = true;
    blockers.push({ type: 'solutionsNotProvided' });
  } else if (exArrProvided && (solArrProvided || solEntriesProvided) && (hasExSub || hasSolSub)) {
    for (const id of exParsed.byNormId.keys()) {
      checkedSubPartSet.add(id);
      if (!solParsed.byNormId.has(id)) {
        missingSubParts.push(id);
        blockers.push({ type: 'missingSolution', id });
      } else {
        const exEntry = exParsed.byNormId.get(id)[0];
        const solEntry = solParsed.byNormId.get(id)[0];
        if (exEntry.stemFingerprint && solEntry.stemFingerprint
            && exEntry.stemFingerprint !== solEntry.stemFingerprint) {
          blockers.push({
            type: 'sourceStemConflict',
            id,
            exerciseSource: exEntry.sourceId,
            solutionSource: solEntry.sourceId,
            exerciseStemFingerprint: exEntry.stemFingerprint,
            solutionStemFingerprint: solEntry.stemFingerprint,
          });
        } else if (!emptySolutionSubParts.includes(id)) {
          mappedParts.push(id);
        }
      }
    }
    for (const id of solParsed.byNormId.keys()) {
      checkedSubPartSet.add(id);
      if (!exParsed.byNormId.has(id)) {
        orphanSubParts.push(id);
        blockers.push({ type: 'orphanSolution', id });
      }
    }
  }

  const contentVerifiedParts = [...contentVerifiedSet].filter((id) => mappedParts.includes(id));

  let answerLeak = false;
  if (hasExText) {
    const exText = String(input.exercisesText || '');
    if (/(?:正确答案|参考答案|答案\s*[:：]\s*[A-D0-9]|【答案】)/i.test(exText)) {
      answerLeak = true;
      blockers.push({ type: 'answerLeak' });
    }
  }

  let missingFigure = false;
  let manualReviewRequired = false;
  if (hasFigs) {
    for (const fig of input.figures) {
      const exists = fig.exists !== undefined
        ? Boolean(fig.exists)
        : (fig.path ? fs.existsSync(String(fig.path)) : false);
      const ref = redactPathText(fig.ref || fig.path || 'unknown');
      if (!exists) {
        missingFigure = true;
        blockers.push({ type: 'missingFigure', ref });
      } else if (fig.readable === false) {
        manualReviewRequired = true;
        blockers.push({ type: 'unreadableFigure', ref, reason: 'formula_or_figure_unreadable' });
      }
    }
  }
  if (unreadableFormulas.length > 0) {
    manualReviewRequired = true;
    for (const ref of unreadableFormulas) {
      blockers.push({ type: 'unreadableFormula', ref: redactPathText(ref), reason: 'manual_review_required' });
    }
  }

  if (effectiveScope === 'release') {
    const missingPrereqs = [];
    if (actualFilesOpened === 0) missingPrereqs.push('actualFilesOpened');
    if (!(hasLecture && hasExamples)) missingPrereqs.push('lecture');
    if (!hasExSub) missingPrereqs.push('exerciseSubParts');
    if (!hasSolSub) missingPrereqs.push('solutionSubParts');
    if (!hasFigs) missingPrereqs.push('figures');
    if (requiredParts.length === 0 || contentVerifiedParts.length < requiredParts.length) {
      missingPrereqs.push('contentVerification');
    }
    if (missingPrereqs.length > 0) {
      blockers.push({ type: 'releasePrerequisiteMissing', missing: missingPrereqs });
    }
  }

  const releaseBlocked = blockers.length > 0;
  const scopeSatisfied = !releaseBlocked && gaps.length === 0
    && (effectiveScope !== 'structure' || exerciseInputState === 'loaded');
  const releaseEligible = effectiveScope === 'release'
    && scopeSatisfied
    && actualFilesOpened > 0
    && !manualReviewRequired
    && requiredParts.length > 0
    && contentVerifiedParts.length >= requiredParts.length;

  let code = 'OK';
  if (solutionsNotProvidedError && !blockers.some((b) => b.type !== 'solutionsNotProvided')) {
    code = 'SOLUTIONS_NOT_PROVIDED';
  } else if (exerciseInputState === 'extract_failed' || (solutionInputState === 'extract_failed' && effectiveScope !== 'structure')) {
    code = 'EXTRACT_FAILED';
  } else if (manualReviewRequired && !blockers.some((b) => !['unreadableFigure', 'unreadableFormula'].includes(b.type))) {
    code = 'MANUAL_REVIEW_REQUIRED';
  } else if (releaseBlocked) {
    code = 'RELEASE_BLOCKED';
  } else if (gaps.length > 0) {
    code = 'NEEDS_FIX';
  }

  const status = releaseBlocked ? 'blocked' : (gaps.length > 0 ? 'needsFix' : 'ok');
  const coverageVsCorrectnessNote = effectiveScope === 'structure'
    ? '本次仅检查题号结构与重复情况，未检查答案覆盖或推导正确性。'
    : (contentVerifiedParts.length < mappedParts.length || (mappedParts.length === 0 && requiredParts.length > 0)
      ? '题号覆盖仅表明编号已对齐，不等同于已核实推导步骤或最终答案正确性。'
      : '已核对题号覆盖及显式标记的正文验证项；未验证区域仍需人工复核。');

  return envelope({
    ok: !releaseBlocked && gaps.length === 0,
    code,
    data: {
      requestedScope,
      effectiveScope,
      scopeSatisfied,
      releaseEligible,
      status,
      exerciseInputState,
      solutionInputState,
      filesRead,
      filesReadDeprecated: true,
      filesReadSemantics: 'legacy_input_groups_not_disk_files',
      actualFilesOpened,
      providedLists,
      checkedSubParts: checkedSubPartSet.size,
      requiredParts,
      mappedParts,
      contentVerifiedParts,
      checkedAreas,
      uncheckedAreas,
      gap: tableLookupGap ? 'tableLookup' : (gaps[0]?.type || null),
      gaps,
      anchorPresent,
      missing: missingSubParts.length === 1 ? missingSubParts[0] : (missingSubParts.length ? missingSubParts : null),
      missingSubParts,
      orphanSubParts,
      duplicateExerciseSubParts: exParsed.duplicates,
      duplicateSolutionSubParts: effectiveScope === 'structure' ? [] : solParsed.duplicates,
      emptySolutionSubParts,
      answerLeak,
      missingFigure,
      manualReviewRequired,
      releaseBlocked,
      blockers,
      coverageVsCorrectnessNote,
    },
  });
}

export function diffStudyVersions(input = {}) {
  const oldItems = Array.isArray(input.oldCoverage) ? input.oldCoverage : [];
  const newItems = Array.isArray(input.newCoverage) ? input.newCoverage : [];
  if (oldItems.length === 0 && newItems.length === 0) {
    return envelope({
      ok: false,
      code: 'NO_INPUT_PROVIDED',
      data: { status: 'not_checked', replaceOld: false, reason: '未提供新旧覆盖表，无法执行改版差异对比' },
    });
  }
  const confirmedRemovals = new Set((Array.isArray(input.confirmedRemovals) ? input.confirmedRemovals : []).map(String));

  const oldMap = new Map(oldItems.map((c) => [String(c.id), c]));
  const newMap = new Map(newItems.map((c) => [String(c.id), c]));

  const added = [];
  const removed = [];
  const missingCore = [];
  const moved = [];

  for (const [id, n] of newMap) {
    if (!oldMap.has(id)) {
      added.push(id);
    } else {
      const o = oldMap.get(id);
      if (o.anchor && n.anchor && o.anchor !== n.anchor) {
        moved.push({ id, from: o.anchor, to: n.anchor });
      }
    }
  }
  for (const [id, o] of oldMap) {
    if (!newMap.has(id)) {
      const intentional = confirmedRemovals.has(id);
      removed.push({ id, retainedCore: Boolean(o.retainedCore), intentional });
      if (o.retainedCore && !intentional) {
        missingCore.push(id);
      }
    }
  }

  const replaceOld = missingCore.length === 0;
  return envelope({
    ok: replaceOld,
    code: replaceOld ? 'OK' : 'CORE_COVERAGE_MISSING',
    data: {
      added,
      removed,
      moved,
      missing: missingCore.length === 1 ? missingCore[0] : (missingCore.length ? missingCore : null),
      missingCore,
      replaceOld,
    },
  });
}

export function replanByMastery(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  if (items.length === 0) {
    return envelope({
      ok: false,
      code: 'NO_INPUT_PROVIDED',
      data: { status: 'not_checked', ordered: [], reason: '未提供题目与掌握度记录，无法重排练习' },
    });
  }
  const normalized = items.map((it) => {
    const raw = it.masteryState;
    const state = raw && Object.prototype.hasOwnProperty.call(MASTERY_PRIORITY, raw) ? raw : 'unknown';
    return {
      id: String(it.id),
      masteryState: state,
      priorityScore: MASTERY_PRIORITY[state] + (it.examWeight ? Number(it.examWeight) : 0),
    };
  });

  const ordered = [...normalized].sort((a, b) => b.priorityScore - a.priorityScore || a.id.localeCompare(b.id));
  const masteryMap = {};
  for (const n of normalized) masteryMap[n.id] = n.masteryState;
  const idxQ1 = ordered.findIndex((x) => x.id === 'Q1');
  const idxQ3 = ordered.findIndex((x) => x.id === 'Q3');

  return envelope({
    ok: true,
    code: 'OK',
    data: {
      ...masteryMap,
      ordered,
      prioritizeQ1OverQ3: (idxQ1 !== -1 && idxQ3 !== -1) ? idxQ1 < idxQ3 : null,
    },
  });
}

function resolvePageQaScript() {
  const installed = path.join(os.homedir(), '.gemini', 'config', 'scripts', 'page-qa.mjs');
  if (fs.existsSync(installed)) return installed;
  return null;
}

function verifyBackupMatchesTarget(backupDir, targetDir) {
  if (!backupDir || !fs.existsSync(String(backupDir))) return { ok: false, reason: 'backup_missing', manifest: null };
  const backupStat = fs.statSync(String(backupDir));
  if (!backupStat.isDirectory()) return { ok: false, reason: 'backup_not_directory', manifest: null };
  const backupManifest = computeDirManifest(String(backupDir));
  if (backupManifest.files.length === 0) return { ok: false, reason: 'backup_empty', manifest: null };
  if (targetDir && fs.existsSync(String(targetDir))) {
    const targetManifest = computeDirManifest(String(targetDir));
    if (targetManifest.files.length > 0) {
      const bakMap = new Map(backupManifest.files.map((f) => [f.name, f.sha256]));
      for (const tf of targetManifest.files) {
        if (!bakMap.has(tf.name) || bakMap.get(tf.name) !== tf.sha256) {
          return { ok: false, reason: 'backup_mismatch_with_target', file: tf.name, manifest: backupManifest };
        }
      }
    }
  }
  return { ok: true, reason: null, manifest: backupManifest };
}

function checkRoleContentConsistency(roleTextMap) {
  if (!roleTextMap || typeof roleTextMap !== 'object') return [];
  const issues = [];
  for (const [file, text] of Object.entries(roleTextMap)) {
    if (typeof text !== 'string') continue;
    if (/^[13]-/.test(file) && /(?<![无选])答案(?:是|为|[:：])[^_＿，。；]|(?:修正值|勘误值|正确选项)(?:为|是|[:：])?[-+A-H0-9√×]/.test(text.replace(/\s+/g, ''))) {
      issues.push({ file, reason: 'answers_before_solution' });
    }
    if (file.startsWith('3-')) {
      if (/(?:正确答案|参考答案|【答案】|标准解答|零跳步标准解答)/i.test(text.replace(/标准解答与自评表/g, ''))) {
        issues.push({ file, reason: 'exercise_file_contains_answers' });
      }
    } else if (file.startsWith('4-')) {
      if (!/(?:答案|解答|推导|步骤|解析)/i.test(text)) {
        issues.push({ file, reason: 'solution_file_missing_solution_markers' });
      }
    }
  }
  return issues;
}

export function stageAndVerifyStudyRelease(input = {}, opts = {}) {
  const hasCandidate = Boolean(input.candidateDir && fs.existsSync(String(input.candidateDir)));
  const hasPages = Boolean(input.pagesDir && fs.existsSync(String(input.pagesDir)));
  const hasRefs = Boolean(input.oldPageRefs || input.newPageRefs);
  if (!hasCandidate && !hasPages && !hasRefs) {
    return envelope({
      ok: false,
      code: 'NO_INPUT_PROVIDED',
      data: {
        status: 'not_checked',
        releaseEligible: false,
        reason: '未提供候选目录、渲染页目录或页码映射，无法核验发布状态',
      },
    });
  }

  const deliveryType = input.deliveryType === 'custom' ? 'custom' : 'daily-4pack';
  const blockers = [];

  // P1-06：双向路径包含与重解析点校验
  let candSafe = null;
  let targetSafe = null;
  let backupSafe = null;
  let layoutErrorCode = null;
  if (input.candidateDir) {
    candSafe = inspectPathSafety(String(input.candidateDir), 'candidate');
    if (!candSafe.ok) {
      layoutErrorCode = 'UNSAFE_RELEASE_PATH';
      blockers.push({ type: 'unsafePath', reason: candSafe.reason, entry: candSafe.entry || null });
    }
  }
  if (input.targetDir) {
    targetSafe = inspectPathSafety(String(input.targetDir), 'target');
    if (!targetSafe.ok) {
      layoutErrorCode = 'UNSAFE_RELEASE_PATH';
      blockers.push({ type: 'unsafePath', reason: targetSafe.reason, entry: targetSafe.entry || null });
    }
  }
  if (input.backupDir) {
    backupSafe = inspectPathSafety(String(input.backupDir), 'backup');
    if (!backupSafe.ok && fs.existsSync(String(input.backupDir))) {
      layoutErrorCode = 'UNSAFE_RELEASE_PATH';
      blockers.push({ type: 'unsafePath', reason: backupSafe.reason, entry: backupSafe.entry || null });
    }
  }
  if (candSafe?.ok && targetSafe?.ok && pathsOverlap(candSafe.real, targetSafe.real)) {
    layoutErrorCode = 'INVALID_RELEASE_LAYOUT';
    blockers.push({ type: 'pathOverlap', pair: 'candidate_target' });
  }
  if (backupSafe?.ok && targetSafe?.ok && pathsOverlap(backupSafe.real, targetSafe.real)) {
    layoutErrorCode = 'INVALID_RELEASE_LAYOUT';
    blockers.push({ type: 'pathOverlap', pair: 'backup_target' });
  }

  // 1) 新旧锚点并集比对
  const oldRefs = input.oldPageRefs || {};
  const newRefs = input.newPageRefs || {};
  const remappedAnchors = input.remappedAnchors || {};
  const staleLinks = [];
  const missingAnchors = [];
  const remappedLinks = [];
  const unionAnchors = new Set([...Object.keys(oldRefs), ...Object.keys(newRefs)]);
  for (const anchor of unionAnchors) {
    const inOld = Object.prototype.hasOwnProperty.call(oldRefs, anchor);
    const inNew = Object.prototype.hasOwnProperty.call(newRefs, anchor);
    if (inOld && !inNew) {
      missingAnchors.push(anchor);
      blockers.push({ type: 'missingAnchor', anchor, oldPage: Number(oldRefs[anchor]) });
    } else if (inOld && inNew && Number(newRefs[anchor]) !== Number(oldRefs[anchor])) {
      const oldPage = Number(oldRefs[anchor]);
      const newPage = Number(newRefs[anchor]);
      const remap = remappedAnchors[anchor];
      if (remap && remap.verified === true && Number(remap.oldPage) === oldPage && Number(remap.newPage) === newPage) {
        remappedLinks.push({ anchor, oldPage, newPage, verified: true });
      } else {
        staleLinks.push({ anchor, oldPage, newPage });
        blockers.push({ type: 'staleLink', anchor, oldPage, newPage });
      }
    }
  }
  const staleLinksDetected = staleLinks.length > 0 || missingAnchors.length > 0;

  // 2) 候选文件清单、角色与真实 PDF 校验（含 P1-01/02/03）
  let dailyFiles = null;
  let dailyOk = true;
  let reviewCard = null;
  let manifestDigest = null;
  let candidateManifest = [];
  let hasInvalidPdfFormat = false;
  let hasPdfRenderFailed = false;
  let hasInvalidFileType = false;
  let hasRoleMismatch = false;
  if (hasCandidate && candSafe?.ok !== false) {
    const candDir = candSafe ? candSafe.real : String(input.candidateDir);
    const manifest = computeDirManifest(candDir);
    manifestDigest = manifest.manifestDigest;
    dailyFiles = manifest.files.length;
    if (deliveryType === 'daily-4pack') {
      const cards = manifest.files.filter(f => REVIEW_CARD.test(f.name));
      const coreFiles = dailyFiles - cards.length;
      dailyOk = coreFiles === 4 && cards.length <= 1;
      if (!dailyOk) blockers.push({ type: 'invalidDailyFileCount', count: dailyFiles, coreFiles, reviewCards: cards.length, expected: 4 });
      if (cards.length === 1) {
        reviewCard = cards[0].name;
        const match = REVIEW_CARD.exec(reviewCard);
        const day = [input.targetDir, candDir].filter(Boolean)
          .map(dir => /^D([1-9]\d*)(?:-|$)/.exec(path.basename(dir))).find(Boolean);
        if (day && Number(match[1] || match[2]) !== Number(day[1]) - 1) {
          hasRoleMismatch = true;
          blockers.push({ type: 'reviewCardDayMismatch', file: reviewCard });
        }
      }
      const presentRoles = new Set();
      for (const f of manifest.files) {
        const ext = path.extname(f.name).toLowerCase();
        const rolePrefix = DAILY_ROLE_PREFIXES.find((p) => f.name.startsWith(p)) || null;
        if (rolePrefix) presentRoles.add(rolePrefix);
        let validPdf = false;
        let pdfReason = null;
        if (ext !== '.pdf') {
          hasInvalidFileType = true;
          blockers.push({ type: 'invalidFileType', file: f.name, actualExt: ext || '(none)', expectedExt: '.pdf' });
        } else {
          const rc = input.renderChecks && typeof input.renderChecks === 'object' ? input.renderChecks[f.name] : null;
          const check = validatePdfFile(path.join(candDir, f.name), rc);
          validPdf = check.valid;
          pdfReason = check.reason;
          if (!validPdf) {
            if (check.code === 'PDF_RENDER_FAILED') hasPdfRenderFailed = true;
            else hasInvalidPdfFormat = true;
            blockers.push({ type: check.code === 'PDF_RENDER_FAILED' ? 'pdfRenderFailed' : 'invalidPdfFormat', file: f.name, reason: pdfReason });
          }
        }
        candidateManifest.push({ ...f, role: f.name === reviewCard ? 'review' : rolePrefix, validPdf, pdfReason });
      }
      if (coreFiles === 4 && !hasInvalidFileType && presentRoles.size < 4) {
        const missingRoles = DAILY_ROLE_PREFIXES.filter((p) => !presentRoles.has(p));
        blockers.push({ type: 'missingRoleFiles', missingRoles });
      }
      const roleIssues = checkRoleContentConsistency(input.roleTextMap);
      if (roleIssues.length > 0) {
        hasRoleMismatch = true;
        for (const ri of roleIssues) blockers.push({ type: 'roleContentMismatch', ...ri });
      }
    } else {
      candidateManifest = manifest.files.map((f) => ({ ...f, role: null, validPdf: null }));
    }
  }

  // 3) P0-01：统一页检校验（page-qa.mjs 实扫 + 外部 pageQaReceipt）
  let newPageQA = false;
  let pageQaStale = false;
  let pageQaCode = null;
  let scanId = null;
  if (hasPages) {
    const qaScript = input.pageQaScript || resolvePageQaScript();
    if (qaScript && fs.existsSync(qaScript)) {
      try {
        const args = [qaScript, String(input.pagesDir), 'scan'];
        if (Number.isSafeInteger(input.expectedPages) && input.expectedPages > 0) {
          args.push('--expected', String(input.expectedPages));
        }
        const out = execFileSync(process.execPath, args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const parsed = JSON.parse(out);
        if (parsed && manifestDigest && !parsed.candidateDigest) {
          parsed.candidateDigest = manifestDigest;
        }
        const qaRes = validatePageQaReceipt(parsed, {
          manifestDigest,
          expectedPages: input.expectedPages ?? null,
          pageDigests: input.pageDigests ?? null,
        });
        scanId = qaRes.scanId || null;
        if (qaRes.ok) {
          newPageQA = true;
        } else {
          pageQaCode = qaRes.code;
          if (qaRes.code === 'PAGE_QA_STALE') pageQaStale = true;
          blockers.push({ type: 'pageQaFailed', code: qaRes.code, reason: qaRes.reason });
        }
      } catch (err) {
        pageQaCode = 'PAGE_QA_INVALID';
        let parsed = null;
        try { parsed = err?.stdout ? JSON.parse(String(err.stdout)) : null; } catch {}
        if (parsed) {
          const qaRes = validatePageQaReceipt(parsed, {
            manifestDigest,
            expectedPages: input.expectedPages ?? null,
          });
          pageQaCode = qaRes.code;
          scanId = qaRes.scanId || null;
          blockers.push({ type: 'pageQaFailed', code: qaRes.code, reason: qaRes.reason });
        } else {
          blockers.push({ type: 'pageQaFailed', code: 'PAGE_QA_INVALID', reason: 'scan_execution_failed' });
        }
      }
    }
  } else if (input.pageQaReceipt !== undefined) {
    const qaRes = validatePageQaReceipt(input.pageQaReceipt, {
      manifestDigest,
      expectedPages: input.expectedPages ?? null,
      pageDigests: input.pageDigests ?? null,
    });
    scanId = qaRes.scanId || null;
    if (qaRes.ok) {
      newPageQA = true;
    } else {
      pageQaCode = qaRes.code;
      if (qaRes.code === 'PAGE_QA_STALE') pageQaStale = true;
      blockers.push({ type: 'pageQaFailed', code: qaRes.code, reason: qaRes.reason, defects: qaRes.defects || undefined, pending: qaRes.pending || undefined });
    }
  }
  if (!newPageQA && !pageQaCode) {
    pageQaCode = 'PAGE_QA_MISSING';
    blockers.push({ type: 'missingPageQA' });
  }

  // 4) 覆盖与内容验证标志
  if (input.coverageVerified !== true) blockers.push({ type: 'coverageUnverified' });
  if (input.contentVerified !== true) blockers.push({ type: 'contentUnverified' });

  // 5) P1-07：真实目标盘面判定首次发布 vs 覆盖备份校验
  const targetManifest = targetSafe?.ok ? computeDirManifest(targetSafe.real) : { exists: false, files: [], manifestDigest: null };
  const targetHasExisting = targetManifest.files.length > 0;
  let targetExistsForFirstRelease = false;
  let priorVersionStatus = 'unknown';
  let priorVersionRecoverable = null;
  let backupManifestDigest = null;

  if (input.isFirstRelease === true && targetHasExisting) {
    // 禁止用 isFirstRelease=true 绕过已有旧版的备份要求
    targetExistsForFirstRelease = true;
    priorVersionStatus = 'unrecoverable';
    priorVersionRecoverable = false;
    blockers.push({ type: 'targetExistsForFirstRelease' });
  } else if (!targetHasExisting && (input.isFirstRelease === true || !input.backupDir)) {
    priorVersionStatus = 'not_applicable';
    priorVersionRecoverable = null;
  } else if (input.backupDir) {
    const bakCheck = verifyBackupMatchesTarget(backupSafe?.ok ? backupSafe.real : input.backupDir, targetSafe?.ok ? targetSafe.real : input.targetDir);
    priorVersionRecoverable = bakCheck.ok;
    priorVersionStatus = bakCheck.ok ? 'verified' : 'unrecoverable';
    backupManifestDigest = bakCheck.manifest?.manifestDigest || null;
    if (!bakCheck.ok) {
      blockers.push({ type: 'backupUnrecoverable', reason: bakCheck.reason, file: bakCheck.file || null });
    }
  } else {
    priorVersionRecoverable = false;
    priorVersionStatus = 'unrecoverable';
    blockers.push({ type: 'backupUnrecoverable', reason: 'backup_not_provided' });
  }

  const releaseEligible = blockers.length === 0;
  let code = 'OK';
  if (layoutErrorCode) code = layoutErrorCode;
  else if (targetExistsForFirstRelease) code = 'TARGET_EXISTS_FOR_FIRST_RELEASE';
  else if (hasPdfRenderFailed) code = 'PDF_RENDER_FAILED';
  else if (hasInvalidPdfFormat) code = 'INVALID_PDF_FORMAT';
  else if (hasInvalidFileType) code = 'INVALID_FILE_TYPE';
  else if (!dailyOk) code = 'DAILY_FILE_COUNT_INVALID';
  else if (hasRoleMismatch) code = 'ROLE_CONTENT_MISMATCH';
  else if (staleLinksDetected) code = 'STALE_LINKS_DETECTED';
  else if (pageQaCode && !newPageQA) code = pageQaCode;
  else if (priorVersionRecoverable === false) code = 'BACKUP_UNRECOVERABLE';
  else if (!releaseEligible) code = 'RELEASE_BLOCKED';

  const releaseId = input.releaseId || `rel-${randomUUID().slice(0, 8)}`;
  const stateDir = resolveStateDir(input, opts);

  // P0-02 + P0-04：放行时冻结三方摘要并落盘可信预检记录
  let stageRecordSaved = false;
  if (releaseEligible && candSafe?.ok) {
    const rec = {
      schema: 'agy.study.stage.v1',
      releaseId,
      deliveryType,
      releaseEligible: true,
      createdAt: new Date().toISOString(),
      candidateDir: candSafe.real,
      targetDir: targetSafe ? targetSafe.real : null,
      backupDir: backupSafe?.ok ? backupSafe.real : null,
      isFirstRelease: !targetHasExisting,
      candidateManifestDigest: manifestDigest,
      targetManifestDigest: targetHasExisting ? targetManifest.manifestDigest : null,
      backupManifestDigest: targetHasExisting ? backupManifestDigest : null,
      scanId,
      txState: 'PREPARED',
      consumed: false,
    };
    const recPath = releaseRecordPath(stateDir, releaseId);
    writeJsonAtomic(recPath, rec);
    stageRecordSaved = true;
  }

  return envelope({
    ok: releaseEligible,
    code,
    data: {
      releaseId,
      deliveryType,
      releaseEligible,
      releaseMode: 'recoverable',
      stageRecordSaved,
      staleLinksDetected,
      staleLinks,
      missingAnchors,
      remappedLinks,
      newPageQA,
      pageQaStale,
      scanId,
      dailyFiles,
      reviewCard,
      manifestDigest,
      candidateManifestDigest: manifestDigest,
      targetManifestDigest: targetHasExisting ? targetManifest.manifestDigest : null,
      backupManifestDigest,
      candidateManifest,
      priorVersionStatus,
      priorVersionRecoverable,
      blockers,
    },
  });
}

function acquireReleaseLock(stateDir, targetDir, releaseId) {
  const lockPath = lockFilePath(stateDir, targetDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, releaseId, acquiredAt: new Date().toISOString() }), 'utf8');
    fs.closeSync(fd);
    return { ok: true, lockPath };
  } catch (err) {
    if (err?.code === 'EEXIST') return { ok: false, lockPath, reason: 'lock_busy' };
    throw err;
  }
}

function releaseLockSafe(lockPath) {
  try { if (lockPath && fs.existsSync(lockPath)) fs.unlinkSync(lockPath); } catch {}
}

function restoreTargetFromBackup(backupDir, targetDir, expectedTargetDigest, { injectRollbackFailure = false } = {}) {
  if (injectRollbackFailure) {
    throw new Error('Simulated rollback failure');
  }
  const bakCheck = verifyBackupMatchesTarget(backupDir, null);
  if (!bakCheck.ok) {
    throw new Error(`Backup unavailable for rollback: ${bakCheck.reason}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const bakNames = new Set(bakCheck.manifest.files.map((f) => f.name));
  // 移除新引入的不在备份内的文件
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (entry.isFile() && !bakNames.has(entry.name)) {
      fs.unlinkSync(path.join(targetDir, entry.name));
    }
  }
  for (const f of bakCheck.manifest.files) {
    const src = path.join(backupDir, f.name);
    const dst = path.join(targetDir, f.name);
    const tmp = path.join(targetDir, `.${f.name}.rollback.tmp`);
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  }
  const restored = computeDirManifest(targetDir);
  if (expectedTargetDigest && restored.manifestDigest !== expectedTargetDigest) {
    throw new Error('Restored target digest mismatch');
  }
  return restored;
}

export function commitStudyRelease(input = {}, opts = {}) {
  const allowTestHooks = opts._allowTestHooks === true;
  const injectAt = allowTestHooks && Number.isInteger(input._injectFailureAt) && input._injectFailureAt > 0
    ? input._injectFailureAt
    : null;
  const simulateCrashAfter = allowTestHooks && Number.isInteger(input._simulateCrashAfter) && input._simulateCrashAfter > 0
    ? input._simulateCrashAfter
    : null;
  const injectRollbackFailure = allowTestHooks && input._injectRollbackFailure === true;
  const forceFileCopyFallback = allowTestHooks && input._injectSwitchMode === 'file_copy';

  const stateDir = resolveStateDir(input, opts);
  const releaseId = input.releaseId || input.stageResult?.data?.releaseId || '';
  if (!releaseId || typeof releaseId !== 'string') {
    return envelope({
      ok: false,
      code: 'UNTRUSTED_STAGE_RECORD',
      data: { committed: false, reason: 'missing_release_id' },
    });
  }

  // P0-04：绝不信任调用方传入的 stageResult，必须从可信本地状态读取原始预检记录
  const recPath = releaseRecordPath(stateDir, releaseId);
  const rec = readJsonQuiet(recPath);
  if (!rec || rec.schema !== 'agy.study.stage.v1' || rec.releaseEligible !== true || rec.releaseId !== releaseId) {
    return envelope({
      ok: false,
      code: 'UNTRUSTED_STAGE_RECORD',
      data: { committed: false, releaseId, reason: 'stage_record_not_found_or_invalid' },
    });
  }

  const candidateDirRaw = input.candidateDir || rec.candidateDir;
  const targetDirRaw = input.targetDir || rec.targetDir;
  const backupDirRaw = input.backupDir !== undefined ? input.backupDir : rec.backupDir;

  // P1-06：提交前再次做 realpath 联接与双向包含检查
  const candSafe = inspectPathSafety(String(candidateDirRaw || ''), 'candidate');
  const targetSafe = inspectPathSafety(String(targetDirRaw || ''), 'target');
  const backupSafe = backupDirRaw ? inspectPathSafety(String(backupDirRaw), 'backup') : null;
  if (!candSafe.ok || !targetSafe.ok || (backupDirRaw && !backupSafe.ok)) {
    return envelope({
      ok: false,
      code: 'UNSAFE_RELEASE_PATH',
      data: { committed: false, releaseId, reason: candSafe.reason || targetSafe.reason || backupSafe?.reason },
    });
  }
  if (pathsOverlap(candSafe.real, targetSafe.real) || (backupSafe && pathsOverlap(backupSafe.real, targetSafe.real))) {
    return envelope({
      ok: false,
      code: 'INVALID_RELEASE_LAYOUT',
      data: { committed: false, releaseId, reason: 'path_overlap_detected' },
    });
  }

  // 验证调用参数与预检记录一致
  if (path.resolve(candSafe.real).toLowerCase() !== path.resolve(rec.candidateDir).toLowerCase()) {
    return envelope({
      ok: false,
      code: rec.consumed ? 'RELEASE_ID_ALREADY_CONSUMED' : 'UNTRUSTED_STAGE_RECORD',
      data: { committed: false, releaseId, reason: 'candidate_dir_mismatch' },
    });
  }
  if (rec.targetDir && path.resolve(targetSafe.real).toLowerCase() !== path.resolve(rec.targetDir).toLowerCase()) {
    return envelope({
      ok: false,
      code: rec.consumed ? 'RELEASE_ID_ALREADY_CONSUMED' : 'UNTRUSTED_STAGE_RECORD',
      data: { committed: false, releaseId, reason: 'target_dir_mismatch' },
    });
  }

  // B-R07：幂等与防复用
  if (rec.txState === 'COMMITTED' || rec.consumed === true) {
    const liveCand = computeDirManifest(candSafe.real);
    const liveTarget = computeDirManifest(targetSafe.real);
    if (rec.txState === 'COMMITTED'
        && liveCand.manifestDigest === rec.candidateManifestDigest
        && liveTarget.manifestDigest === rec.candidateManifestDigest) {
      return envelope({
        ok: true,
        code: 'ALREADY_COMMITTED',
        data: {
          committed: true,
          idempotent: true,
          releaseId,
          writes: 0,
          manifestDigest: rec.candidateManifestDigest,
        },
      });
    }
    return envelope({
      ok: false,
      code: 'RELEASE_ID_ALREADY_CONSUMED',
      data: { committed: false, releaseId },
    });
  }

  // B-R08：原子获取目标独占锁
  const lock = acquireReleaseLock(stateDir, targetSafe.real, releaseId);
  if (!lock.ok) {
    return envelope({
      ok: false,
      code: 'RELEASE_LOCK_BUSY',
      data: { committed: false, releaseId },
    });
  }

  const txPath = txRecordPath(stateDir, targetSafe.real);
  let tx = null;
  let tempFiles = [];
  let writtenFiles = [];
  let stagingDir = null;
  let oldSwapDir = null;
  let isOverwrite = false;

  try {
    // 若存在未终结事务（如上次崩溃），恢复完成前禁止任何新发布
    const existingTx = readJsonQuiet(txPath);
    if (existingTx && !TX_TERMINAL_STATES.has(existingTx.state)) {
      return envelope({
        ok: false,
        code: 'RECOVERY_REQUIRED',
        data: { committed: false, releaseId, pendingTxReleaseId: existingTx.releaseId, pendingTxState: existingTx.state },
      });
    }

    // P0-02：持锁后重算三方摘要，任一变化立即中止，严禁自动重备份
    const candManifest = computeDirManifest(candSafe.real);
    if (candManifest.manifestDigest !== rec.candidateManifestDigest) {
      return envelope({
        ok: false,
        code: 'CANDIDATE_CHANGED',
        data: { committed: false, releaseId, expected: rec.candidateManifestDigest, actual: candManifest.manifestDigest },
      });
    }
    const targetManifest = computeDirManifest(targetSafe.real);
    const liveTargetDigest = targetManifest.files.length > 0 ? targetManifest.manifestDigest : null;
    if (liveTargetDigest !== rec.targetManifestDigest) {
      return envelope({
        ok: false,
        code: 'TARGET_CHANGED',
        data: { committed: false, releaseId, expected: rec.targetManifestDigest, actual: liveTargetDigest },
      });
    }

    isOverwrite = targetManifest.files.length > 0;
    if (isOverwrite) {
      if (!backupSafe) {
        return envelope({
          ok: false,
          code: 'BACKUP_UNRECOVERABLE',
          data: { committed: false, releaseId, reason: 'backup_missing' },
        });
      }
      const bakManifest = computeDirManifest(backupSafe.real);
      const liveBakDigest = bakManifest.files.length > 0 ? bakManifest.manifestDigest : null;
      if (liveBakDigest !== rec.backupManifestDigest) {
        return envelope({
          ok: false,
          code: 'BACKUP_CHANGED',
          data: { committed: false, releaseId, expected: rec.backupManifestDigest, actual: liveBakDigest },
        });
      }
    }

    // P0-03：持久化发布事务状态机
    tx = {
      schema: 'agy.study.tx.v1',
      releaseId,
      state: 'PREPARED',
      isOverwrite,
      candidateDir: candSafe.real,
      targetDir: targetSafe.real,
      backupDir: backupSafe ? backupSafe.real : null,
      candidateManifestDigest: rec.candidateManifestDigest,
      targetManifestDigest: rec.targetManifestDigest,
      backupManifestDigest: rec.backupManifestDigest,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(txPath, tx);

    tx.state = 'BACKUP_VERIFIED';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);

    tx.state = 'SWITCHING';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);

    // 若未注入文件级故障，优先同卷完整目录切换；否则走可恢复逐文件替换
    const useDirSwap = !forceFileCopyFallback && injectAt === null && simulateCrashAfter === null;
    if (useDirSwap) {
      const parentDir = path.dirname(targetSafe.real);
      fs.mkdirSync(parentDir, { recursive: true });
      stagingDir = path.join(parentDir, `.staging-${releaseId}`);
      oldSwapDir = path.join(parentDir, `.old-${releaseId}`);
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      if (fs.existsSync(oldSwapDir)) fs.rmSync(oldSwapDir, { recursive: true, force: true });
      copyDirectoryContents(candSafe.real, stagingDir);
      const stagedManifest = computeDirManifest(stagingDir);
      if (stagedManifest.manifestDigest !== rec.candidateManifestDigest) {
        throw new Error('Staging directory digest mismatch');
      }
      if (fs.existsSync(targetSafe.real)) {
        fs.renameSync(targetSafe.real, oldSwapDir);
      }
      fs.renameSync(stagingDir, targetSafe.real);
      stagingDir = null;
      if (oldSwapDir && fs.existsSync(oldSwapDir)) {
        fs.rmSync(oldSwapDir, { recursive: true, force: true });
        oldSwapDir = null;
      }
      writtenFiles = candManifest.files.map((f) => f.name);
    } else {
      fs.mkdirSync(targetSafe.real, { recursive: true });
      let idx = 0;
      for (const f of candManifest.files) {
        idx += 1;
        if (injectAt !== null && idx === injectAt) {
          const err = new Error(`Simulated file busy failure at file #${idx}: ${f.name}`);
          err.code = 'EBUSY';
          throw err;
        }
        const src = path.join(candSafe.real, f.name);
        const tmp = path.join(targetSafe.real, `.${f.name}.${releaseId}.tmp`);
        const dst = path.join(targetSafe.real, f.name);
        tempFiles.push(tmp);
        fs.copyFileSync(src, tmp);
        if (sha256File(tmp) !== f.sha256) {
          throw new Error(`Temp copy digest mismatch for ${f.name}`);
        }
        fs.renameSync(tmp, dst);
        writtenFiles.push(f.name);
        if (simulateCrashAfter !== null && idx === simulateCrashAfter) {
          // B-R09：模拟进程中途退出，保留 SWITCHING 事务日志与锁外现场，交由 recoverStudyRelease 恢复
          return envelope({
            ok: false,
            code: 'SIMULATED_CRASH',
            data: { committed: false, releaseId, txState: 'SWITCHING', writtenFilesCount: idx },
          });
        }
      }
    }

    tx.state = 'VERIFYING';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);

    const finalManifest = computeDirManifest(targetSafe.real);
    if (finalManifest.manifestDigest !== rec.candidateManifestDigest) {
      throw new Error('Final target manifest digest mismatch');
    }

    tx.state = 'COMMITTED';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);
    writeJsonAtomic(recPath, { ...rec, txState: 'COMMITTED', consumed: true, committedAt: tx.updatedAt });

    return envelope({
      ok: true,
      code: 'OK',
      data: {
        committed: true,
        releaseId,
        releaseMode: 'recoverable',
        txState: 'COMMITTED',
        committedFiles: candManifest.files.length,
        manifestDigest: finalManifest.manifestDigest,
        isFirstRelease: !isOverwrite,
      },
    });
  } catch (err) {
    for (const tmp of tempFiles) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    if (stagingDir && fs.existsSync(stagingDir)) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
    if (tx) {
      tx.state = 'ROLLING_BACK';
      tx.updatedAt = new Date().toISOString();
      tx.error = err?.message || String(err);
      writeJsonAtomic(txPath, tx);
    }

    let rolledBack = false;
    let priorVersionIntact = false;
    try {
      if (oldSwapDir && fs.existsSync(oldSwapDir) && !fs.existsSync(targetSafe.real)) {
        fs.renameSync(oldSwapDir, targetSafe.real);
        oldSwapDir = null;
      }
      if (isOverwrite) {
        restoreTargetFromBackup(backupSafe.real, targetSafe.real, rec.targetManifestDigest, { injectRollbackFailure });
        priorVersionIntact = true;
        rolledBack = true;
      } else {
        if (injectRollbackFailure) throw new Error('Simulated rollback failure');
        for (const name of writtenFiles) {
          const p = path.join(targetSafe.real, name);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
        priorVersionIntact = true;
        rolledBack = true;
      }
      if (tx) {
        tx.state = 'ROLLED_BACK';
        tx.updatedAt = new Date().toISOString();
        writeJsonAtomic(txPath, tx);
      }
      writeJsonAtomic(recPath, { ...rec, txState: 'ROLLED_BACK', consumed: true });
    } catch (rbErr) {
      rolledBack = false;
      priorVersionIntact = false;
      if (tx) {
        tx.state = 'RECOVERY_REQUIRED';
        tx.updatedAt = new Date().toISOString();
        tx.rollbackError = rbErr?.message || String(rbErr);
        writeJsonAtomic(txPath, tx);
      }
    }

    const candidatePreserved = fs.existsSync(candSafe.real)
      && computeDirManifest(candSafe.real).manifestDigest === rec.candidateManifestDigest;

    return envelope({
      ok: false,
      code: rolledBack ? 'COMMIT_FAILED_ROLLED_BACK' : 'RECOVERY_REQUIRED',
      data: {
        committed: false,
        releaseId,
        txState: tx?.state || 'UNKNOWN',
        rolledBack,
        priorVersionIntact,
        candidatePreserved,
        error: err?.message || String(err),
      },
    });
  } finally {
    releaseLockSafe(lock.lockPath);
  }
}

export function recoverStudyRelease(input = {}, opts = {}) {
  const allowTestHooks = opts._allowTestHooks === true;
  const injectRollbackFailure = allowTestHooks && input._injectRollbackFailure === true;
  const stateDir = resolveStateDir(input, opts);
  const targetDir = input.targetDir ? path.resolve(String(input.targetDir)) : null;
  if (!targetDir) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { reason: 'targetDir_required' } });
  }
  const lock = acquireReleaseLock(stateDir, targetDir, 'recover');
  if (!lock.ok) {
    return envelope({ ok: false, code: 'RELEASE_LOCK_BUSY', data: { recovered: false } });
  }
  const txPath = txRecordPath(stateDir, targetDir);
  try {
    const tx = readJsonQuiet(txPath);
    if (!tx) {
      return envelope({ ok: true, code: 'NO_PENDING_TX', data: { recovered: false, txState: null } });
    }
    if (TX_TERMINAL_STATES.has(tx.state)) {
      return envelope({ ok: true, code: 'NO_PENDING_TX', data: { recovered: false, txState: tx.state } });
    }
    if (tx.isOverwrite) {
      restoreTargetFromBackup(tx.backupDir, tx.targetDir, tx.targetManifestDigest, { injectRollbackFailure });
    } else {
      if (injectRollbackFailure) throw new Error('Simulated rollback failure');
      clearDirectoryFiles(tx.targetDir);
    }
    tx.state = 'ROLLED_BACK';
    tx.recoveredAt = new Date().toISOString();
    tx.updatedAt = tx.recoveredAt;
    writeJsonAtomic(txPath, tx);
    return envelope({
      ok: true,
      code: 'RECOVERED_TO_PRIOR',
      data: {
        recovered: true,
        rolledBack: true,
        priorVersionIntact: true,
        releaseId: tx.releaseId,
        txState: 'ROLLED_BACK',
      },
    });
  } catch (err) {
    const tx = readJsonQuiet(txPath);
    if (tx) {
      tx.state = 'RECOVERY_REQUIRED';
      tx.updatedAt = new Date().toISOString();
      tx.rollbackError = err?.message || String(err);
      writeJsonAtomic(txPath, tx);
    }
    const candidatePreserved = Boolean(tx?.candidateDir && fs.existsSync(tx.candidateDir));
    return envelope({
      ok: false,
      code: 'RECOVERY_REQUIRED',
      data: {
        recovered: false,
        rolledBack: false,
        priorVersionIntact: false,
        candidatePreserved,
        error: err?.message || String(err),
      },
    });
  } finally {
    releaseLockSafe(lock.lockPath);
  }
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
  // P1-10：生产 CLI 严禁传入任何故障注入测试参数
  for (const key of FORBIDDEN_TEST_PARAMS) {
    if (payload && typeof payload === 'object' && Object.hasOwn(payload, key)) {
      return envelope({
        ok: false,
        code: 'FORBIDDEN_TEST_PARAM',
        data: { param: key, reason: '生产 CLI 禁止故障注入参数' },
      });
    }
  }
  switch (action) {
    case 'index': return indexStudySources(payload);
    case 'check': return checkStudyPack(payload);
    case 'diff': return diffStudyVersions(payload);
    case 'replan': return replanByMastery(payload);
    case 'stage': return stageAndVerifyStudyRelease(payload);
    case 'commit': return commitStudyRelease(payload);
    case 'recover': return recoverStudyRelease(payload);
    default:
      return envelope({
        ok: false,
        code: 'INVALID_INPUT',
        data: { usage: 'node study-check.mjs <index|check|diff|replan|stage|commit|recover> [--stdin]' },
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
