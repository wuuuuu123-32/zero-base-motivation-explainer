import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildStudyIndex,
  locateProblem,
  recordReviewItem,
  listReviewByChapter,
  updateReviewItem,
} from './study-index.mjs';

const CLI_PATH = path.resolve(import.meta.dirname, 'study-index.mjs');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-study-idx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourceDir = path.join(dir, 'day3-pack');
  const dataRoot = path.join(dir, 'private-study');
  fs.mkdirSync(sourceDir, { recursive: true });
  for (const name of ['1-今日计划.pdf', '2-讲义.pdf', '3-今日习题与作业.pdf', '4-今日作业详解与习题答案.pdf']) {
    fs.writeFileSync(path.join(sourceDir, name), `%PDF-1.4 content for ${name}\n%%EOF`, 'utf8');
  }
  return { dir, sourceDir, dataRoot, opts: { dataRoot } };
}

test('R2-11/R2-13/R2-14 跨天同题号精确定位、插页旧引用失效与不可核实来源', (t) => {
  const { sourceDir, opts } = setup(t);
  const b = buildStudyIndex({
    courseId: 'prob',
    sourceDir,
    sources: [
      { sourceId: 'plan', role: 'plan', relPath: '1-今日计划.pdf', pageCount: 1 },
      { sourceId: 'lec', role: 'lecture', relPath: '2-讲义.pdf', pageCount: 10 },
      { sourceId: 'ex', role: 'exercises', relPath: '3-今日习题与作业.pdf', pageCount: 5 },
      { sourceId: 'sol', role: 'solutions', relPath: '4-今日作业详解与习题答案.pdf', pageCount: 8 },
    ],
    locations: [
      { id: 'd2-9', sourceId: 'ex', day: 2, problemNo: '9', subPart: '9b', pdfPage: 2, printedPage: 12, excerpt: '第二天第九题' },
      { id: 'd3-9b-old', sourceId: 'ex', edition: 'v1', day: 3, problemNo: '9', subPart: '9b', pdfPage: 3, printedPage: 21, superseded: true, replacedById: 'd3-9b-new', excerpt: '旧页' },
      { id: 'd3-9b-new', sourceId: 'ex', edition: 'v2', day: 3, problemNo: '9', subPart: '9b', pdfPage: 4, printedPage: 22, excerpt: '第三天 9b 分情况讨论原题' },
      { id: 'd3-9b-sol', sourceId: 'sol', edition: 'v2', day: 3, problemNo: '9', subPart: '9b', pdfPage: 5, step: 'Step 2 分类边界', excerpt: 'x>=0 与 x<0 分开求' },
      { id: 'lec-case', sourceId: 'lec', edition: 'v2', day: 3, problemNo: 'concept', pdfPage: 6, excerpt: '分段函数讨论原则' },
      { id: 'd3-10-blur', sourceId: 'ex', edition: 'v2', day: 3, problemNo: '10', extractState: 'missing_text_layer', pdfPage: 5 },
    ],
    links: [
      { problemLocId: 'd3-9b-new', solutionLocId: 'd3-9b-sol', lectureLocId: 'lec-case', concept: '分段讨论' },
    ],
  }, opts);
  assert.equal(b.ok, true);

  // R2-11 + R2-13：准确回到第 3 天 9b 新版位置，并标出旧页码引用失效
  const hit = locateProblem({ courseId: 'prob', day: 3, problemNo: '9', subPart: '9b' }, opts);
  assert.equal(hit.ok, true);
  assert.equal(hit.data.problem.pdfPage, 4);
  assert.equal(hit.data.solution.pdfPage, 5);
  assert.equal(hit.data.lecture.pdfPage, 6);
  assert.equal(hit.data.staleReferencesInvalidated.length, 1);
  assert.equal(hit.data.staleReferencesInvalidated[0].oldPdfPage, 3);
  assert.equal(hit.data.staleReferencesInvalidated[0].invalidated, true);

  // R2-14：无文字层/图模糊必须标 UNVERIFIABLE_SOURCE，禁止臆测
  const blur = locateProblem({ courseId: 'prob', day: 3, problemNo: '10' }, opts);
  assert.equal(blur.ok, false);
  assert.equal(blur.code, 'UNVERIFIABLE_SOURCE');
  assert.equal(blur.data.verifiable, false);
});

test('R2-15 仅明确没懂入待复习；删索引不丢原稿和复习记录', (t) => {
  const { sourceDir, dataRoot, opts } = setup(t);
  buildStudyIndex({
    courseId: 'prob',
    sourceDir,
    sources: [{ sourceId: 'ex', role: 'exercises', relPath: '3-今日习题与作业.pdf' }],
    locations: [{ id: 'p1', sourceId: 'ex', day: 3, problemNo: '9', subPart: '9b', pdfPage: 4, excerpt: '9b' }],
  }, opts);

  const ask = recordReviewItem({ courseId: 'prob', chapter: '第3章', triggerType: 'asked_once_curiosity', blocker: '只是确认一下' }, opts);
  assert.equal(ask.data.added, false);
  assert.equal(ask.code, 'NOT_ADDED_TO_REVIEW');

  const stuck = recordReviewItem({ courseId: 'prob', chapter: '第3章', problemNo: '9', subPart: '9b', triggerType: 'explicit_not_understood', blocker: '不懂为何分情况' }, opts);
  assert.equal(stuck.data.added, true);

  const list1 = listReviewByChapter({ courseId: 'prob' }, opts);
  assert.equal(list1.data.total, 1);
  assert.equal(list1.data.byChapter['第3章'].length, 1);

  // 删除派生索引目录 → 原目录仍 4 份且复习记录完好
  fs.rmSync(path.join(dataRoot, 'index'), { recursive: true, force: true });
  assert.equal(fs.readdirSync(sourceDir).length, 4);
  const listAfter = listReviewByChapter({ courseId: 'prob' }, opts);
  assert.equal(listAfter.data.total, 1);

  // 标记已掌握后待复习归零
  updateReviewItem({ courseId: 'prob', reviewId: stuck.data.item.reviewId, status: 'mastered' }, opts);
  assert.equal(listReviewByChapter({ courseId: 'prob' }, opts).data.total, 0);
});

test('X-18 来源已删除不可引用；重建中途崩溃不破坏旧索引且可重试；CLI 禁测试参数', (t) => {
  const { sourceDir, opts } = setup(t);
  const spec = {
    courseId: 'prob',
    sourceDir,
    sources: [{ sourceId: 'ex', role: 'exercises', relPath: '3-今日习题与作业.pdf' }],
    locations: [{ id: 'p1', sourceId: 'ex', day: 3, problemNo: '9', subPart: '9b', pdfPage: 4, excerpt: '敏感原文不得在删后返回' }],
  };
  assert.equal(buildStudyIndex(spec, opts).ok, true);

  // 重建中途模拟崩溃 → 不破坏原索引，可安全重试
  const crash = buildStudyIndex({ ...spec, _simulateCrashMidRebuild: true }, { ...opts, _allowTestHooks: true });
  assert.equal(crash.ok, false);
  assert.equal(crash.code, 'REBUILD_INTERRUPTED');
  assert.equal(crash.data.indexOverwritten, false);
  assert.equal(crash.data.retryable, true);
  assert.equal(locateProblem({ courseId: 'prob', day: 3, problemNo: '9', subPart: '9b' }, opts).ok, true);

  // 删除源文件 → 严禁引用失效来源内容
  fs.unlinkSync(path.join(sourceDir, '3-今日习题与作业.pdf'));
  const deleted = locateProblem({ courseId: 'prob', day: 3, problemNo: '9', subPart: '9b' }, opts);
  assert.equal(deleted.ok, false);
  assert.equal(deleted.code, 'SOURCE_DELETED');
  assert.equal(deleted.data.quotedContent, null);
  assert.equal(deleted.data.rebuildRequired, true);

  // CLI 拒绝测试参数
  const cliRes = spawnSync(process.execPath, [CLI_PATH, 'build', '--stdin'], {
    input: JSON.stringify({ _simulateCrashMidRebuild: true }),
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(cliRes.status, 1);
  assert.equal(JSON.parse(cliRes.stdout.trim()).code, 'FORBIDDEN_TEST_PARAM');
});
