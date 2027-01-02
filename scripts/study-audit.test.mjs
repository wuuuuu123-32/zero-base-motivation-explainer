import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditSpoilers, auditNumbering, auditImages } from './study-audit.mjs';

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'study-audit-test-'));
}

function write(dir, rel, text) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, 'utf8');
  return full;
}

test('spoilers: catches secret parameter+answer & missing A/B pagebreak without echoing locked text', () => {
  const d = mkTmp();
  try {
    write(d, '98.md', '已知电子动质量 m=5/4 m0 则速度 3/5 c\n');
    write(d, 'D8.md', '三角形循环 A(p0,V0)->B(3p0,V0)->C(3p0,4V0)->A\n');
    write(d, 'D10.md', '## Set A\n题1\n## Set B\n题2\n');
    write(d, 'D10_gap.md', '<!-- pagebreak -->\nA卷最后一题\n## Set B\n题2\n');
    write(d, 'D10_ok.md', '## Set A\n题1\n<!-- pagebreak -->\n\n## Set B\n题2\n');

    const res = auditSpoilers({
      preExamFiles: ['98.md', 'D8.md'],
      rules: [
        { id: 'lock_rel', kind: 'combo', allOf: ['5/4 m0', '3/5 c'], windowLines: 2, severity: 'ERROR' },
        { id: 'lock_rect', kind: 'exact', pattern: '母题 5-3', severity: 'ERROR' },
      ],
      requirePagebreaks: [
        { file: 'D10.md', before: '## Set B', label: 'Set B' },
        { file: 'D10_gap.md', before: '## Set B', label: 'Set B' },
        { file: 'D10_ok.md', before: '## Set B', label: 'Set B' },
      ],
    }, d);

    assert.equal(res.ok, false);
    assert.equal(res.summary.errors, 3); // lock_rel + PAGEBREAK_MISSING + PAGEBREAK_NOT_ADJACENT
    const dumped = JSON.stringify(res);
    assert.equal(dumped.includes('5/4 m0'), false, 'must NOT echo locked pattern in report');
    assert.equal(dumped.includes('3/5 c'), false, 'must NOT echo locked answer in report');
    assert.ok(res.findings.some((f) => f.file === 'D10.md' && f.rule === 'PAGEBREAK_MISSING'));
    assert.ok(res.findings.some((f) => f.file === 'D10_gap.md' && f.rule === 'PAGEBREAK_NOT_ADJACENT'));
    assert.ok(!res.findings.some((f) => f.file === 'D10_ok.md'));
    assert.ok(!res.findings.some((f) => f.file === 'D8.md')); // rewritten triangle loop allowed
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('numbering: catches deprecated IDs & mastery conflicts, allows scoped ① and explanatory notes', () => {
  const d = mkTmp();
  try {
    write(d, '00.md', '官方推导① 压强公式\n官方推导⑥薄膜干涉、⑦势阱\n拓展① X射线衍射\n注意：不再使用⑧⑨\n');
    write(d, 'card_ok.md', '谐振子零点能 不必背\n');
    write(d, 'card_bad.md', '官方推导⑧ 普朗克极限必考\n官方推导① 卡诺效率\n官方推导⑦ 薄膜干涉\n普朗克公式 必背\n');
    write(d, 'D9.md', '普朗克公式 不必背\n');

    const res = auditNumbering({
      files: ['00.md', 'card_ok.md', 'card_bad.md', 'D9.md'],
      scopes: [
        {
          id: 'official-deriv',
          scopePrefix: '官方推导',
          excludePrefix: '拓展',
          deprecatedIds: ['⑧', '⑨'],
          forbiddenPairs: [{ id: '⑦', wrongLabel: '薄膜干涉' }],
        },
      ],
      masteryChecks: [
        { topic: '谐振子零点能', mustTerms: ['必背'], skipTerms: ['不必背'] },
        { topic: '普朗克公式', mustTerms: ['必背'], skipTerms: ['不必背'] },
      ],
    }, d);

    assert.equal(res.ok, false);
    assert.ok(res.findings.some((f) => f.file === 'card_bad.md' && f.rule === 'DEPRECATED_ID_ACTIVE'));
    assert.ok(res.findings.some((f) => f.file === 'card_bad.md' && f.rule === 'ID_MEANING_CONFLICT'));
    assert.ok(res.findings.some((f) => f.file === 'card_bad.md' && f.rule === 'ID_DUPLICATE_OBJECT'));
    assert.ok(res.findings.some((f) => f.rule === 'MASTERY_CONFLICT' && f.message.includes('普朗克公式')));
    assert.ok(!res.findings.some((f) => f.message.includes('谐振子零点能'))); // lone 不必背 must NOT self-conflict with 必背
    assert.ok(!res.findings.some((f) => f.file === '00.md')); // ⑥薄膜干涉、⑦势阱 must NOT false-positive
    assert.ok(!res.findings.some((f) => f.file === 'card_ok.md'));
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('images: allows wrapped single/multi-line raw-html & SVG, catches bare HTML, missing png, and PDF text leaks', () => {
  const d = mkTmp();
  try {
    const imgPath = write(d, 'fig.png', 'fake');
    const url = 'file:///' + imgPath.replace(/\\/g, '/');
    const missUrl = 'file:///' + path.join(d, 'missing.png').replace(/\\/g, '/');
    write(d, 'good.md', [
      '<!-- raw-html-start -->',
      `<div class="hw-fig"><img src="${url}"></div>`,
      `<img src='./fig.png'>`,
      `<img src="data:image/png;base64,AAAA">`,
      `<img src="https://example.com/a.png">`,
      '<!-- raw-html-end -->',
      `<!-- raw-html-start --><div class="hw-fig"><img src="${url}"></div><!-- raw-html-end -->`,
      '<svg width="10" height="10"><circle cx="5" cy="5" r="2"/></svg>',
    ].join('\n'));
    write(d, 'bad.md', [
      `<div class="hw-fig"><img src="${url}"></div>`,
      '<!-- raw-html-start -->',
      `<img src="${missUrl}">`,
      `<img src='./definitely-missing-p0.png'>`,
      '<!-- raw-html-end -->',
    ].join('\n'));

    const res = auditImages({
      files: ['good.md', 'bad.md'],
      pdfTexts: {
        'good.pdf': '正常正文公式与图注',
        'bad.pdf': '某处漏出 <img src="x"> 以及 [[FIG:7_1]] 和 <!-- expect: a.pdf | k -->',
      },
    }, d);

    assert.equal(res.ok, false);
    assert.ok(!res.findings.some((f) => f.file === 'good.md' || f.file === 'good.pdf'));
    assert.ok(res.findings.some((f) => f.file === 'bad.md' && f.rule === 'UNWRAPPED_HTML_IMAGE'));
    assert.equal(res.findings.filter((f) => f.file === 'bad.md' && f.rule === 'MISSING_IMAGE_FILE').length, 2);
    assert.ok(res.findings.some((f) => f.file === 'bad.pdf' && f.rule === 'LEAK_IMG_TAG'));
    assert.ok(res.findings.some((f) => f.file === 'bad.pdf' && f.rule === 'LEAK_FIG_PLACEHOLDER'));
    assert.ok(res.findings.some((f) => f.file === 'bad.pdf' && f.rule === 'LEAK_EXPECT_COMMENT'));
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
