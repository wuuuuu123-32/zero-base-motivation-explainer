import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as studyCheck from './study-check.mjs';
import {
  indexStudySources,
  checkStudyPack,
  diffStudyVersions,
  replanByMastery,
  stageAndVerifyStudyRelease,
} from './study-check.mjs';

const CLI_PATH = path.resolve(import.meta.dirname, 'study-check.mjs');

function makeSyntheticPdf(title = 'Synthetic Page') {
  const safe = String(title).replace(/[()\\]/g, '');
  const content = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(content, 'utf8')} >> stream\n${content}\nendstream endobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function computeDirManifestDigest(dir) {
  const names = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const payload = names.map((name) => `${name}:${sha256File(path.join(dir, name))}`).join('\n');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

const DAILY_PDF_NAMES = [
  '1-今日计划.pdf',
  '2-讲义.pdf',
  '3-今日习题与作业.pdf',
  '4-今日作业详解与习题答案.pdf',
];

function writeDailyPdfPack(dir, tag = 'v1') {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of DAILY_PDF_NAMES) {
    fs.writeFileSync(path.join(dir, name), makeSyntheticPdf(`${name} ${tag}`));
  }
  return computeDirManifestDigest(dir);
}

function makeValidQaReceipt(digest, overrides = {}) {
  return {
    ok: true,
    scan_id: `scan-${Math.random().toString(36).slice(2, 10)}`,
    count: 4,
    expected: 4,
    expected_mismatch: false,
    suspect_blank: [],
    pending: [],
    candidateDigest: digest,
    ...overrides,
  };
}

test('空资料必须阻断并报 NO_INPUT_PROVIDED / not_checked（修复空输入误通过 Bug）', () => {
  const c = checkStudyPack({});
  assert.equal(c.ok, false);
  assert.equal(c.code, 'NO_INPUT_PROVIDED');
  assert.equal(c.data.status, 'not_checked');
  assert.equal(c.data.releaseBlocked, true);
  assert.equal(c.data.filesRead, 0);
  assert.equal(c.data.checkedSubParts, 0);
  assert.deepEqual(c.data.uncheckedAreas, ['lecture', 'exercises', 'solutions', 'figures']);

  assert.equal(indexStudySources({}).ok, false);
  assert.equal(indexStudySources({}).code, 'NO_INPUT_PROVIDED');
  assert.equal(diffStudyVersions({}).ok, false);
  assert.equal(diffStudyVersions({}).code, 'NO_INPUT_PROVIDED');
  assert.equal(replanByMastery({}).ok, false);
  assert.equal(replanByMastery({}).code, 'NO_INPUT_PROVIDED');
  assert.equal(stageAndVerifyStudyRelease({}).ok, false);
  assert.equal(stageAndVerifyStudyRelease({}).code, 'NO_INPUT_PROVIDED');
});

test('U4-01 同号异题禁止自动合并', () => {
  const r = indexStudySources({
    courseId: 'prob',
    sources: [
      { edition: 'ed1', sourceId: 's1', problemNo: '7', stem: '求 x>0 时概率密度' },
      { edition: 'ed2', sourceId: 's2', problemNo: '7', stem: '求 x≥0 时概率密度' },
    ],
  });
  assert.equal(r.data.automaticMerge, false);
  assert.equal(r.data.editionConflict, true);
});

test('U4-02 查表动作缺失定位', () => {
  const r = checkStudyPack({
    lecture: { text: '定义标准正态分布函数 Φ(z)。' },
    examples: [{ prompt: '求 Φ(1.25) 的数值', requiresNumericValue: true, calculatorAllowed: false }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.data.gap, 'tableLookup');
  assert.equal(r.data.anchorPresent, true);
  assert.equal(r.data.status, 'needsFix');
  assert.equal(r.data.filesRead, 1);
  assert.ok(r.data.uncheckedAreas.includes('solutions'));
});

test('U4-03 核心题型消失阻断覆盖旧版', () => {
  const r = diffStudyVersions({
    oldCoverage: [{ id: 'R1', retainedCore: true }],
    newCoverage: [],
  });
  assert.equal(r.ok, false);
  assert.equal(r.data.missing, 'R1');
  assert.equal(r.data.replaceOld, false);
});

test('U4-04/05 小问缺失、答案泄露与缺图阻断并汇报精确计数', () => {
  const r1 = checkStudyPack({
    exerciseSubParts: ['Q3a', 'Q3b'],
    solutionSubParts: ['Q3a'],
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.data.missing, 'Q3b');
  assert.equal(r1.data.checkedSubParts, 2);
  assert.equal(r1.data.filesRead, 2);
  assert.equal(r1.data.releaseBlocked, true);

  const r2 = checkStudyPack({
    exercisesText: '第 1 题 正确答案：B',
    figures: [{ ref: 'fig1.png', exists: false }],
  });
  assert.equal(r2.data.answerLeak, true);
  assert.equal(r2.data.missingFigure, true);
  assert.equal(r2.data.releaseBlocked, true);
});

test('U4-06/07 掌握度重排与渲染 4 文件检查', (t) => {
  const r = replanByMastery({
    items: [
      { id: 'Q1', masteryState: 'seenSolution' },
      { id: 'Q2' },
      { id: 'Q3', masteryState: 'retained' },
    ],
  });
  assert.equal(r.data.Q2, 'unknown');
  assert.equal(r.data.prioritizeQ1OverQ3, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cand = path.join(dir, 'day3');
  const backup = path.join(dir, 'day3-bak');
  fs.mkdirSync(cand, { recursive: true });
  fs.mkdirSync(backup, { recursive: true });
  for (const name of ['1-今日计划.md', '2-讲义.md', '3-今日习题与作业.md', '4-今日作业详解与习题答案.md']) {
    fs.writeFileSync(path.join(cand, name), '# ok\n', 'utf8');
    // 严格判据：空备份目录不可恢复，故为测试夹具写入旧版备份文件
    fs.writeFileSync(path.join(backup, name), '# old-v0\n', 'utf8');
  }
  const st = stageAndVerifyStudyRelease({
    candidateDir: cand,
    backupDir: backup,
    oldPageRefs: { 'sec-4': 5 },
    newPageRefs: { 'sec-4': 6 },
  });
  assert.equal(st.data.staleLinksDetected, true);
  assert.equal(st.data.dailyFiles, 4);
  assert.equal(st.data.priorVersionRecoverable, true);
});

test('CLI 非 TTY 且未传 --stdin 立即返回 NO_INPUT_PROVIDED 不挂起', () => {
  const res = spawnSync(process.execPath, [CLI_PATH, 'check'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.error, undefined);
  assert.equal(res.status, 1);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'NO_INPUT_PROVIDED');
});

// ======================== Stage 1 (Private B) 新增用例 ========================

test('B.1 两问六组矩阵（9a/9b）：空输入、缺答案字段、显式空、缺9b、齐题号、孤立9c', () => {
  // 1) 空输入
  const rEmpty = checkStudyPack({});
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.code, 'NO_INPUT_PROVIDED');
  assert.equal(rEmpty.data.status, 'not_checked');
  assert.equal(rEmpty.data.releaseBlocked, true);
  assert.equal(rEmpty.data.releaseEligible, false);

  // 2) R1-05 / R2-12：有题目但缺答案字段，不得判通过
  const rNoSol = checkStudyPack({ exerciseSubParts: ['9a', '9b'] });
  assert.equal(rNoSol.ok, false);
  assert.equal(rNoSol.code, 'SOLUTIONS_NOT_PROVIDED');
  assert.equal(rNoSol.data.checkedSubParts, 0);
  assert.equal(rNoSol.data.solutionInputState, 'not_provided');
  assert.equal(rNoSol.data.exerciseInputState, 'loaded');
  assert.equal(rNoSol.data.releaseBlocked, true);
  assert.equal(rNoSol.data.releaseEligible, false);

  // 3) 显式空数组：confirmed_empty
  const rEmptySol = checkStudyPack({ exerciseSubParts: ['9a', '9b'], solutionSubParts: [] });
  assert.equal(rEmptySol.ok, false);
  assert.equal(rEmptySol.code, 'RELEASE_BLOCKED');
  assert.equal(rEmptySol.data.checkedSubParts, 2);
  assert.equal(rEmptySol.data.solutionInputState, 'confirmed_empty');
  assert.deepEqual(rEmptySol.data.missingSubParts, ['9a', '9b']);
  assert.equal(rEmptySol.data.releaseBlocked, true);
  assert.equal(rEmptySol.data.releaseEligible, false);

  // 4) R1-17：只有 9a 答案，精确定位 9b
  const rOnly9a = checkStudyPack({ exerciseSubParts: ['9a', '9b'], solutionSubParts: ['9a'] });
  assert.equal(rOnly9a.ok, false);
  assert.equal(rOnly9a.code, 'RELEASE_BLOCKED');
  assert.equal(rOnly9a.data.checkedSubParts, 2);
  assert.equal(rOnly9a.data.missing, '9b');
  assert.deepEqual(rOnly9a.data.missingSubParts, ['9b']);
  assert.equal(rOnly9a.data.releaseEligible, false);

  // 5) R1-18：两问俱全但未给 scope 且仅题号数组（无真实文件、无内容验证）
  const rBothIds = checkStudyPack({ exerciseSubParts: ['9a', '9b'], solutionSubParts: ['9a', '9b'] });
  assert.equal(rBothIds.ok, true);
  assert.equal(rBothIds.code, 'OK');
  assert.equal(rBothIds.data.checkedSubParts, 2);
  assert.equal(rBothIds.data.releaseBlocked, false);
  assert.equal(rBothIds.data.releaseEligible, false);
  assert.equal(rBothIds.data.actualFilesOpened, 0);
  assert.deepEqual(rBothIds.data.contentVerifiedParts, []);
  assert.ok(rBothIds.data.providedLists.includes('exerciseSubParts'));
  assert.ok(rBothIds.data.providedLists.includes('solutionSubParts'));
  assert.equal(rBothIds.data.filesReadDeprecated, true);
  assert.match(String(rBothIds.data.coverageVsCorrectnessNote || ''), /覆盖|正确/);

  // 6) 多余孤立 9c
  const rOrphan = checkStudyPack({ exerciseSubParts: ['9a', '9b'], solutionSubParts: ['9a', '9b', '9c'] });
  assert.equal(rOrphan.ok, false);
  assert.equal(rOrphan.code, 'RELEASE_BLOCKED');
  assert.deepEqual(rOrphan.data.orphanSubParts, ['9c']);
  assert.ok(rOrphan.data.blockers.some((b) => b.type === 'orphanSolution' && b.id === '9c'));
  assert.equal(rOrphan.data.releaseEligible, false);
});

test('B.1 显式 scope 分层：structure / coverage / release / invalid', () => {
  // R1-06：只查题号重复，不因没答案拒查
  const rDupStruct = checkStudyPack({ scope: 'structure', exerciseSubParts: ['9a', '9a'] });
  assert.equal(rDupStruct.ok, false);
  assert.equal(rDupStruct.data.requestedScope, 'structure');
  assert.equal(rDupStruct.data.effectiveScope, 'structure');
  assert.equal(rDupStruct.data.scopeSatisfied, false);
  assert.deepEqual(rDupStruct.data.duplicateExerciseSubParts, ['9a']);
  assert.ok(rDupStruct.data.checkedAreas.includes('exercises_structure'));
  assert.ok(rDupStruct.data.uncheckedAreas.includes('solutions'));
  assert.equal(rDupStruct.data.releaseEligible, false);

  // structure 无重复 → scopeSatisfied: true, 但绝不可 releaseEligible: true
  const rOkStruct = checkStudyPack({ scope: 'structure', exerciseSubParts: ['9a', '9b'] });
  assert.equal(rOkStruct.ok, true);
  assert.equal(rOkStruct.data.scopeSatisfied, true);
  assert.equal(rOkStruct.data.releaseEligible, false);

  // release 仅凭题号数组（无磁盘文件、无讲义/配图/内容验证）必须阻断
  const rReleaseIds = checkStudyPack({
    scope: 'release',
    exerciseSubParts: ['9a', '9b'],
    solutionSubParts: ['9a', '9b'],
  });
  assert.equal(rReleaseIds.ok, false);
  assert.equal(rReleaseIds.data.code || rReleaseIds.code, 'RELEASE_BLOCKED');
  assert.equal(rReleaseIds.data.scopeSatisfied, false);
  assert.equal(rReleaseIds.data.releaseEligible, false);

  // 非法 scope
  const rInvalid = checkStudyPack({ scope: 'all_magic', exerciseSubParts: ['9a'] });
  assert.equal(rInvalid.ok, false);
  assert.equal(rInvalid.code, 'INVALID_SCOPE');

  // extract_failed 四态区分
  const rExtractFail = checkStudyPack({
    scope: 'coverage',
    exerciseSubParts: ['9a', '9b'],
    solutionExtractFailed: true,
  });
  assert.equal(rExtractFail.ok, false);
  assert.equal(rExtractFail.data.solutionInputState, 'extract_failed');
  assert.equal(rExtractFail.data.releaseEligible, false);
});

test('X-05 重复、孤立、空白答案正文不得被 Set 去重掩盖，且多来源同号冲突不混用', () => {
  const r = checkStudyPack({
    scope: 'coverage',
    exerciseSubParts: ['9a', '9(a)', '9b'],
    solutionSubParts: ['9a', '9b', '9c'],
    solutionEntries: [
      { id: '9a', body: 'x = 1 的完整推导步骤' },
      { id: '9b', body: '   \n\t  ' },
      { id: '9c', body: '多余的 9c 解答' },
    ],
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'RELEASE_BLOCKED');
  assert.ok(r.data.duplicateExerciseSubParts.includes('9a'));
  assert.ok(r.data.orphanSubParts.includes('9c'));
  assert.ok(r.data.emptySolutionSubParts.includes('9b'));
  assert.ok(r.data.blockers.some((b) => b.type === 'duplicateSubPart' && b.id === '9a'));
  assert.ok(r.data.blockers.some((b) => b.type === 'orphanSolution' && b.id === '9c'));
  assert.ok(r.data.blockers.some((b) => b.type === 'emptySolutionBody' && b.id === '9b'));

  // 不同来源 + 不同题干指纹出现同号 9a，不得混用
  const rConflict = checkStudyPack({
    scope: 'coverage',
    exerciseSubParts: [
      { id: '9a', sourceId: 'ed1', stemFingerprint: 'aaa111' },
    ],
    solutionSubParts: [
      { id: '9a', sourceId: 'ed2', stemFingerprint: 'bbb222' },
    ],
  });
  assert.equal(rConflict.ok, false);
  assert.ok(rConflict.data.blockers.some((b) => b.type === 'sourceStemConflict' && b.id === '9a'));
});

test('R1-19 公式或插图不可识别时标 manualReviewRequired 并阻断发布', () => {
  const r1 = checkStudyPack({
    scope: 'coverage',
    exerciseSubParts: ['9a'],
    solutionSubParts: ['9a'],
    figures: [{ ref: 'p1-eq.png', exists: true, readable: false }],
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.data.manualReviewRequired, true);
  assert.equal(r1.data.releaseBlocked, true);
  assert.equal(r1.data.releaseEligible, false);

  const r2 = checkStudyPack({
    scope: 'coverage',
    exerciseSubParts: ['9a'],
    solutionSubParts: ['9a'],
    unreadableFormulas: ['p1-eq1'],
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.data.manualReviewRequired, true);
  assert.equal(r2.data.releaseBlocked, true);
  assert.equal(r2.data.releaseEligible, false);
});

test('X-04/R1-20 四个TXT、改后缀假PDF、消失锚点、未重映移页与页检过期均阻断发布', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-x04-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 4 个 TXT + 消失锚点 + 无页检 + 不存在备份
  const txtCand = path.join(dir, 'txt-cand');
  fs.mkdirSync(txtCand, { recursive: true });
  for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(txtCand, `${i}.txt`), 'fake');
  const stTxt = stageAndVerifyStudyRelease({
    candidateDir: txtCand,
    oldPageRefs: { Q9: 2 },
    newPageRefs: {},
    backupDir: path.join(dir, 'absent-backup'),
  });
  assert.equal(stTxt.ok, false);
  assert.equal(stTxt.data.releaseEligible, false);
  assert.equal(stTxt.data.staleLinksDetected, true);
  assert.ok(stTxt.data.missingAnchors.includes('Q9'));
  assert.equal(stTxt.data.priorVersionRecoverable, false);
  assert.equal(stTxt.data.newPageQA, false);
  assert.ok(stTxt.data.blockers.some((b) => b.type === 'invalidFileType'));
  assert.ok(stTxt.data.blockers.some((b) => b.type === 'missingAnchor'));
  assert.ok(stTxt.data.blockers.some((b) => b.type === 'missingPageQA'));
  assert.ok(stTxt.data.blockers.some((b) => b.type === 'backupUnrecoverable'));

  // 空备份目录必须判定为不可恢复
  const emptyBak = path.join(dir, 'empty-backup');
  fs.mkdirSync(emptyBak, { recursive: true });
  const stEmptyBak = stageAndVerifyStudyRelease({
    candidateDir: txtCand,
    oldPageRefs: {},
    newPageRefs: {},
    backupDir: emptyBak,
  });
  assert.equal(stEmptyBak.data.priorVersionRecoverable, false);
  assert.ok(stEmptyBak.data.blockers.some((b) => b.type === 'backupUnrecoverable' && b.reason === 'backup_empty'));

  // 假 PDF（.txt 改后缀）必须拦截 INVALID_PDF_FORMAT
  const fakePdfCand = path.join(dir, 'fake-pdf');
  fs.mkdirSync(fakePdfCand, { recursive: true });
  for (const name of DAILY_PDF_NAMES) {
    fs.writeFileSync(path.join(fakePdfCand, name), 'not a real pdf');
  }
  const stFake = stageAndVerifyStudyRelease({
    candidateDir: fakePdfCand,
    isFirstRelease: true,
    oldPageRefs: {},
    newPageRefs: {},
    pageQaReceipt: makeValidQaReceipt(computeDirManifestDigest(fakePdfCand)),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir: path.join(dir, 'state') });
  assert.equal(stFake.ok, false);
  assert.equal(stFake.code, 'INVALID_PDF_FORMAT');
  assert.equal(stFake.data.releaseEligible, false);

  // 移页：未重映验证阻断，已重映且 verified 允许放行
  const validCand = path.join(dir, 'valid-pdf');
  const validDigest = writeDailyPdfPack(validCand, 'remap');
  const stUnmapped = stageAndVerifyStudyRelease({
    candidateDir: validCand,
    isFirstRelease: true,
    oldPageRefs: { Q9: 2 },
    newPageRefs: { Q9: 4 },
    pageQaReceipt: makeValidQaReceipt(validDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir: path.join(dir, 'state') });
  assert.equal(stUnmapped.ok, false);
  assert.equal(stUnmapped.data.staleLinksDetected, true);

  const stRemapped = stageAndVerifyStudyRelease({
    candidateDir: validCand,
    isFirstRelease: true,
    oldPageRefs: { Q9: 2 },
    newPageRefs: { Q9: 4 },
    remappedAnchors: { Q9: { oldPage: 2, newPage: 4, verified: true } },
    pageQaReceipt: makeValidQaReceipt(validDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir: path.join(dir, 'state') });
  assert.equal(stRemapped.ok, true);
  assert.equal(stRemapped.data.releaseEligible, true);
  assert.equal(stRemapped.data.staleLinksDetected, false);
  assert.equal(stRemapped.data.remappedLinks.length, 1);

  // 页检后改动候选文件 → 摘要不一致 → 页检失效阻断
  fs.writeFileSync(path.join(validCand, DAILY_PDF_NAMES[0]), makeSyntheticPdf('changed after qa'));
  const stStaleQa = stageAndVerifyStudyRelease({
    candidateDir: validCand,
    isFirstRelease: true,
    oldPageRefs: { Q9: 2 },
    newPageRefs: { Q9: 2 },
    pageQaReceipt: makeValidQaReceipt(validDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir: path.join(dir, 'state') });
  assert.equal(stStaleQa.ok, false);
  assert.equal(stStaleQa.data.pageQaStale, true);
  assert.equal(stStaleQa.data.releaseEligible, false);
});

test('X-06 首次发布合格样本：无旧版标 not_applicable 并成功发布', (t) => {
  assert.equal(typeof studyCheck.commitStudyRelease, 'function', '缺少 commitStudyRelease 导出');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-x06-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cand = path.join(dir, 'candidate');
  const target = path.join(dir, 'target-day3');
  const stateDir = path.join(dir, 'state');
  const digest = writeDailyPdfPack(cand, 'first-release');

  const staged = stageAndVerifyStudyRelease({
    candidateDir: cand,
    targetDir: target,
    isFirstRelease: true,
    oldPageRefs: {},
    newPageRefs: { Q9: 2 },
    pageQaReceipt: makeValidQaReceipt(digest, { scan_id: 'qa-x06' }),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(staged.ok, true);
  assert.equal(staged.data.releaseEligible, true);
  assert.equal(staged.data.priorVersionStatus, 'not_applicable');
  assert.equal(staged.data.priorVersionRecoverable, null);
  assert.equal(staged.data.newPageQA, true);
  assert.equal(staged.data.manifestDigest, digest);

  const committed = studyCheck.commitStudyRelease({
    candidateDir: cand,
    targetDir: target,
    releaseId: staged.data.releaseId,
  }, { stateDir });
  assert.equal(committed.ok, true);
  assert.equal(committed.data.committedFiles, 4);
  assert.equal(computeDirManifestDigest(target), digest);
});

test('X-07 覆盖中途失败自动回退：旧版 100% 完整无混版，候选保留', (t) => {
  assert.equal(typeof studyCheck.commitStudyRelease, 'function', '缺少 commitStudyRelease 导出');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-x07-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'live-day3');
  const backup = path.join(dir, 'backup-day3');
  const cand = path.join(dir, 'cand-v2');
  const stateDir = path.join(dir, 'state');

  const oldDigest = writeDailyPdfPack(target, 'old-v1');
  const oldHashes = Object.fromEntries(DAILY_PDF_NAMES.map((n) => [n, sha256File(path.join(target, n))]));
  writeDailyPdfPack(backup, 'old-v1');
  const newDigest = writeDailyPdfPack(cand, 'new-v2');

  const staged = stageAndVerifyStudyRelease({
    candidateDir: cand,
    targetDir: target,
    backupDir: backup,
    isFirstRelease: false,
    oldPageRefs: { Q9: 2 },
    newPageRefs: { Q9: 2 },
    pageQaReceipt: makeValidQaReceipt(newDigest, { scan_id: 'qa-x07' }),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(staged.ok, true);
  assert.equal(staged.data.releaseEligible, true);
  assert.equal(staged.data.priorVersionRecoverable, true);

  const failed = studyCheck.commitStudyRelease({
    candidateDir: cand,
    targetDir: target,
    backupDir: backup,
    releaseId: staged.data.releaseId,
    _injectFailureAt: 2,
  }, { stateDir, _allowTestHooks: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'COMMIT_FAILED_ROLLED_BACK');
  assert.equal(failed.data.rolledBack, true);
  assert.equal(failed.data.priorVersionIntact, true);
  assert.equal(failed.data.candidatePreserved, true);

  // 目标目录每份文件 SHA-256 严格等于旧版，无半套混版
  for (const name of DAILY_PDF_NAMES) {
    assert.equal(sha256File(path.join(target, name)), oldHashes[name], `回滚后 ${name} 摘要不一致`);
  }
  assert.equal(computeDirManifestDigest(target), oldDigest);
  // 候选目录完整保留
  assert.equal(computeDirManifestDigest(cand), newDigest);
});

// ======================== Stage 1-P0 关闭：B-R01..B-R16 专项回归 ========================

test('B-R01/R02/R03/R15 页检统一校验：缺陷页、漏页、缺字段、过期人工批准全部阻断', () => {
  const digest = 'a'.repeat(64);
  // B-R01 页检成功但有未批准缺陷
  const r01 = studyCheck.validatePageQaReceipt(makeValidQaReceipt(digest, {
    suspect_blank: [{ page: 2, file: 'p2.png', bytes: 100 }],
  }), { manifestDigest: digest });
  assert.equal(r01.ok, false);
  assert.equal(r01.code, 'PAGE_QA_DEFECTS');

  // B-R02 页检报告遗漏最后一页 / pending 未审批
  const r02 = studyCheck.validatePageQaReceipt(makeValidQaReceipt(digest, {
    count: 3, expected: 4, expected_mismatch: true,
  }), { manifestDigest: digest, expectedPages: 4 });
  assert.equal(r02.ok, false);
  assert.equal(r02.code, 'PAGE_QA_INCOMPLETE');

  const r02Pending = studyCheck.validatePageQaReceipt(makeValidQaReceipt(digest, {
    pending: [{ page: 4, file: 'p4.png' }],
  }), { manifestDigest: digest });
  assert.equal(r02Pending.ok, false);
  assert.equal(r02Pending.code, 'PAGE_QA_INCOMPLETE');

  // B-R03 缺关键字段
  const r03 = studyCheck.validatePageQaReceipt({ ok: true, scan_id: 's1' }, { manifestDigest: digest });
  assert.equal(r03.ok, false);
  assert.equal(r03.code, 'PAGE_QA_INVALID');

  // B-R15 旧页人工批准后候选内容变化（摘要不匹配）→ 原批准失效
  const r15 = studyCheck.validatePageQaReceipt(makeValidQaReceipt(digest, {
    suspect_blank: [{ page: 2, file: 'p2.png', pageDigest: 'p2-new' }],
    manualApprovals: [{ page: 2, file: 'p2.png', pageDigest: 'p2-old', candidateDigest: 'b'.repeat(64), approved: true }],
  }), { manifestDigest: digest, pageDigests: { 'p2.png': 'p2-new' } });
  assert.equal(r15.ok, false);
  assert.equal(r15.code, 'PAGE_QA_STALE');
});

test('B-R04/R05/R06/R07/R08 三方摘要冻结、防伪造stageResult、幂等防复用与独占锁', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-br-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'live');
  const backup = path.join(dir, 'bak');
  const cand = path.join(dir, 'cand');
  const stateDir = path.join(dir, 'state');

  writeDailyPdfPack(target, 'old');
  writeDailyPdfPack(backup, 'old');
  const newDigest = writeDailyPdfPack(cand, 'new');

  const stage = (releaseId) => stageAndVerifyStudyRelease({
    releaseId,
    candidateDir: cand,
    targetDir: target,
    backupDir: backup,
    oldPageRefs: { Q1: 1 },
    newPageRefs: { Q1: 1 },
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });

  // B-R06 伪造通过的 stageResult（未在可信 stateDir 落盘）必须拒提交
  const forged = studyCheck.commitStudyRelease({
    candidateDir: cand,
    targetDir: target,
    backupDir: backup,
    stageResult: { ok: true, data: { releaseEligible: true, releaseId: 'rel-forged', manifestDigest: newDigest } },
  }, { stateDir });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'UNTRUSTED_STAGE_RECORD');

  // B-R04 stage 后正式文件被用户修改 → 拒提交 TARGET_CHANGED（不覆盖）
  const s4 = stage('rel-br04');
  assert.equal(s4.ok, true);
  fs.writeFileSync(path.join(target, DAILY_PDF_NAMES[1]), makeSyntheticPdf('user-edited'));
  const c4 = studyCheck.commitStudyRelease({ releaseId: s4.data.releaseId }, { stateDir });
  assert.equal(c4.ok, false);
  assert.equal(c4.code, 'TARGET_CHANGED');
  // 恢复 target 一致供后续测试
  fs.copyFileSync(path.join(backup, DAILY_PDF_NAMES[1]), path.join(target, DAILY_PDF_NAMES[1]));

  // B-R05 stage 后备份被替换 → 拒提交 BACKUP_CHANGED
  const s5 = stage('rel-br05');
  assert.equal(s5.ok, true);
  fs.writeFileSync(path.join(backup, DAILY_PDF_NAMES[0]), makeSyntheticPdf('tampered-backup'));
  const c5 = studyCheck.commitStudyRelease({ releaseId: s5.data.releaseId }, { stateDir });
  assert.equal(c5.ok, false);
  assert.equal(c5.code, 'BACKUP_CHANGED');
  // 恢复 backup 一致
  fs.copyFileSync(path.join(target, DAILY_PDF_NAMES[0]), path.join(backup, DAILY_PDF_NAMES[0]));

  // B-R08 模拟并发锁占用 → 仅一个获得执行权
  const s8 = stage('rel-br08');
  assert.equal(s8.ok, true);
  const targetNorm = path.resolve(target).toLowerCase();
  const lockKey = createHash('sha256').update(`study-target:${targetNorm}`, 'utf8').digest('hex').slice(0, 20);
  const lockPath = path.join(stateDir, 'locks', `${lockKey}.lock`);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999 }), 'utf8');
  const c8Busy = studyCheck.commitStudyRelease({ releaseId: s8.data.releaseId }, { stateDir });
  assert.equal(c8Busy.ok, false);
  assert.equal(c8Busy.code, 'RELEASE_LOCK_BUSY');
  fs.unlinkSync(lockPath);

  // 正常提交（走同卷完整目录切换）
  const c8Ok = studyCheck.commitStudyRelease({ releaseId: s8.data.releaseId }, { stateDir });
  assert.equal(c8Ok.ok, true);
  assert.equal(c8Ok.data.txState, 'COMMITTED');
  assert.equal(computeDirManifestDigest(target), newDigest);

  // B-R07 已提交 releaseId 再次使用：同候选同目标幂等，换候选拒绝
  const c7Idem = studyCheck.commitStudyRelease({ releaseId: s8.data.releaseId }, { stateDir });
  assert.equal(c7Idem.ok, true);
  assert.equal(c7Idem.code, 'ALREADY_COMMITTED');
  assert.equal(c7Idem.data.writes, 0);

  const otherCand = path.join(dir, 'other-cand');
  writeDailyPdfPack(otherCand, 'other');
  const c7Reuse = studyCheck.commitStudyRelease({ releaseId: s8.data.releaseId, candidateDir: otherCand }, { stateDir });
  assert.equal(c7Reuse.ok, false);
  assert.equal(c7Reuse.code, 'RELEASE_ID_ALREADY_CONSUMED');
});

test('B-R09/B-R10 模拟替换第2份文件后退出→重启恢复一致；回滚再失败标 RECOVERY_REQUIRED', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-tx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'live');
  const backup = path.join(dir, 'bak');
  const cand = path.join(dir, 'cand');
  const stateDir = path.join(dir, 'state');

  const oldDigest = writeDailyPdfPack(target, 'old');
  writeDailyPdfPack(backup, 'old');
  const newDigest = writeDailyPdfPack(cand, 'new');

  const s9 = stageAndVerifyStudyRelease({
    releaseId: 'rel-br09',
    candidateDir: cand,
    targetDir: target,
    backupDir: backup,
    oldPageRefs: {},
    newPageRefs: {},
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(s9.ok, true);

  // B-R09 模拟写入 2 份文件后崩溃
  const crashed = studyCheck.commitStudyRelease({
    releaseId: s9.data.releaseId,
    _simulateCrashAfter: 2,
  }, { stateDir, _allowTestHooks: true });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.code, 'SIMULATED_CRASH');
  assert.notEqual(computeDirManifestDigest(target), oldDigest);

  // 崩溃未恢复前，禁止新发布
  const sNext = stageAndVerifyStudyRelease({
    releaseId: 'rel-blocked-by-tx',
    candidateDir: cand,
    targetDir: target,
    backupDir: backup,
    oldPageRefs: {},
    newPageRefs: {},
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  // target 已混版导致 backup 与 target 不匹配，同时测试 recover 前禁止 commit
  assert.equal(sNext.ok, false);

  // B-R10 回滚再次失败必须报 RECOVERY_REQUIRED 且 rolledBack:false
  const rbFail = studyCheck.recoverStudyRelease({
    targetDir: target,
    _injectRollbackFailure: true,
  }, { stateDir, _allowTestHooks: true });
  assert.equal(rbFail.ok, false);
  assert.equal(rbFail.code, 'RECOVERY_REQUIRED');
  assert.equal(rbFail.data.rolledBack, false);
  assert.equal(rbFail.data.candidatePreserved, true);

  // 真正恢复成功 → target 100% 回到 oldDigest
  const recovered = studyCheck.recoverStudyRelease({ targetDir: target }, { stateDir });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.code, 'RECOVERED_TO_PRIOR');
  assert.equal(recovered.data.priorVersionIntact, true);
  assert.equal(computeDirManifestDigest(target), oldDigest);
});

test('B-R11/R12/R13/R14/R16 + P1-10：首次绕过、不可渲染PDF、角色互换、联接路径与CLI禁测试参数', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-p1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'live');
  const cand = path.join(dir, 'cand');
  const stateDir = path.join(dir, 'state');

  writeDailyPdfPack(target, 'existing');
  const newDigest = writeDailyPdfPack(cand, 'new');

  // B-R11 目标已存在却声称 isFirstRelease:true → 必须阻断
  const r11 = stageAndVerifyStudyRelease({
    candidateDir: cand,
    targetDir: target,
    isFirstRelease: true,
    oldPageRefs: {},
    newPageRefs: {},
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(r11.ok, false);
  assert.equal(r11.code, 'TARGET_EXISTS_FOR_FIRST_RELEASE');

  // B-R12 PDF 有特征字符串但 renderChecks 失败 → 阻断 PDF_RENDER_FAILED
  const r12 = stageAndVerifyStudyRelease({
    candidateDir: cand,
    targetDir: path.join(dir, 'empty-t12'),
    isFirstRelease: true,
    oldPageRefs: {},
    newPageRefs: {},
    renderChecks: { [DAILY_PDF_NAMES[1]]: { ok: false, reason: 'corrupt_xref' } },
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(r12.ok, false);
  assert.equal(r12.code, 'PDF_RENDER_FAILED');

  // B-R13 习题与答案角色内容互换 → 阻断 ROLE_CONTENT_MISMATCH
  const r13 = stageAndVerifyStudyRelease({
    candidateDir: cand,
    targetDir: path.join(dir, 'empty-t13'),
    isFirstRelease: true,
    oldPageRefs: {},
    newPageRefs: {},
    roleTextMap: {
      [DAILY_PDF_NAMES[2]]: '第1题 正确答案：B',
      [DAILY_PDF_NAMES[3]]: '纯题目列表',
    },
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(r13.ok, false);
  assert.equal(r13.code, 'ROLE_CONTENT_MISMATCH');

  // B-R14 题号齐全但未验证内容 → contentVerifiedParts 为空且提示不能宣称正确
  const r14 = checkStudyPack({ scope: 'coverage', exerciseSubParts: ['9a', '9b'], solutionSubParts: ['9a', '9b'] });
  assert.deepEqual(r14.data.mappedParts, ['9a', '9b']);
  assert.deepEqual(r14.data.contentVerifiedParts, []);
  assert.equal(r14.data.releaseEligible, false);

  // B-R16 候选目录经目录联接指向正式目录 → 拒绝
  const junctionCand = path.join(dir, 'junction-to-live');
  fs.symlinkSync(target, junctionCand, 'junction');
  const r16 = stageAndVerifyStudyRelease({
    candidateDir: junctionCand,
    targetDir: target,
    oldPageRefs: {},
    newPageRefs: {},
    pageQaReceipt: makeValidQaReceipt(newDigest),
    coverageVerified: true,
    contentVerified: true,
  }, { stateDir });
  assert.equal(r16.ok, false);
  assert.equal(r16.code, 'UNSAFE_RELEASE_PATH');

  // P1-10 生产 CLI 严禁传入故障注入参数
  const cliRes = spawnSync(process.execPath, [CLI_PATH, 'commit', '--stdin'], {
    input: JSON.stringify({ releaseId: 'rel-x', _injectFailureAt: 2 }),
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(cliRes.status, 1);
  assert.equal(JSON.parse(cliRes.stdout.trim()).code, 'FORBIDDEN_TEST_PARAM');
});

test('daily-4pack accepts only one optional previous-day card and freezes it with core PDFs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidateDir = path.join(dir, 'candidate');
  const targetDir = path.join(dir, 'D6-12.31');
  const stateDir = path.join(dir, 'state');
  writeDailyPdfPack(candidateDir);
  const name = '0-上一天(D5)知识点与公式速复习卡.pdf';
  const card = path.join(candidateDir, name);
  const stage = (extra = {}) => stageAndVerifyStudyRelease({
    candidateDir, targetDir, isFirstRelease: true,
    oldPageRefs: {}, newPageRefs: { Q1: 1 },
    pageQaReceipt: makeValidQaReceipt(computeDirManifestDigest(candidateDir), { count: 5, expected: 5 }),
    coverageVerified: true, contentVerified: true, ...extra,
  }, { stateDir });
  fs.writeFileSync(card, makeSyntheticPdf('review'));
  const ok = stage();
  assert.equal(ok.ok, true, JSON.stringify(ok.data.blockers));
  assert.equal(ok.data.dailyFiles, 5);
  assert.equal(ok.data.reviewCard, name);
  assert.equal(ok.data.candidateManifest.find(f => f.name === name).role, 'review');
  assert.equal(stage({ roleTextMap: { '1-今日计划.pdf': '6.22 修正值 12' } }).code, 'ROLE_CONTENT_MISMATCH');
  assert.equal(stage({ roleTextMap: { '3-习题.pdf': '对照标准解答与自评表。答案：____' } }).ok, true);
  fs.writeFileSync(card, makeSyntheticPdf('edited'));
  assert.equal(studyCheck.commitStudyRelease({ releaseId: ok.data.releaseId, candidateDir, targetDir }, { stateDir }).ok, false);
  assert.equal(fs.existsSync(targetDir), false);
  fs.writeFileSync(card, 'not pdf');
  assert.equal(stage().code, 'INVALID_PDF_FORMAT');
  fs.writeFileSync(card, makeSyntheticPdf('review'));
  for (const bad of ['0-先看这页.pdf', '0-任意复习卡.pdf', name.replace('D5','D2')]) {
    const other = path.join(candidateDir, bad);
    fs.renameSync(card, other);
    assert.equal(stage().ok, false);
    fs.renameSync(other, card);
  }
  const duplicate = path.join(candidateDir, name.replace('(D5)', '（D5）'));
  fs.copyFileSync(card, duplicate);
  assert.equal(stage().ok, false);
  fs.unlinkSync(duplicate);
  fs.unlinkSync(path.join(candidateDir, DAILY_PDF_NAMES[1]));
  assert.equal(stage().ok, false);
  fs.copyFileSync(card, path.join(candidateDir, '1-重复.pdf'));
  assert.equal(stage().ok, false);
});
