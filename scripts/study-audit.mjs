#!/usr/bin/env node
// Optional read-only audit helpers for study packs (zero external dependencies, Node 24+).
// Subcommands:
//   spoilers  --config <json>            (lock-exam leak & A/B pagebreak check; NEVER echoes locked text)
//   numbering --config <json>            (scoped cross-file numbering & mastery consistency check)
//   images    --files <md...> [--pdf-texts <json>]  (pre-render HTML/SVG/path + post-render text leak check)

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
}

function resolveMaybeRel(baseDir, p) {
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

// 1. Lock-exam spoiler audit (NEVER prints locked text or answers into report)
export function auditSpoilers(config, baseDir = process.cwd()) {
  const findings = [];
  const files = Array.isArray(config.preExamFiles) ? config.preExamFiles : [];
  const rules = Array.isArray(config.rules) ? config.rules : [];
  const pagebreaks = Array.isArray(config.requirePagebreaks) ? config.requirePagebreaks : [];
  let checkedFiles = 0;

  for (const relFile of files) {
    const abs = resolveMaybeRel(baseDir, relFile);
    if (!fs.existsSync(abs)) {
      findings.push({ severity: 'ERROR', rule: 'MISSING_FILE', file: relFile, line: 0, message: '待检前置文件不存在' });
      continue;
    }
    checkedFiles++;
    const lines = readText(abs).replace(/\r\n/g, '\n').split('\n');
    for (const r of rules) {
      const id = String(r.id || 'unnamed_rule');
      const severity = r.severity === 'REVIEW' ? 'REVIEW' : 'ERROR';
      const kind = r.kind || 'exact'; // exact | regex | combo
      if (kind === 'exact' && typeof r.pattern === 'string' && r.pattern.length > 0) {
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(r.pattern)) {
            findings.push({ severity, rule: id, kind, file: relFile, line: i + 1, message: r.note || '命中锁卷精确特征（已脱敏）' });
          }
        }
      } else if (kind === 'regex' && typeof r.pattern === 'string' && r.pattern.length > 0) {
        const re = new RegExp(r.pattern, r.flags || '');
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            findings.push({ severity, rule: id, kind, file: relFile, line: i + 1, message: r.note || '命中锁卷模式（已脱敏）' });
          }
        }
      } else if (kind === 'combo' && Array.isArray(r.allOf) && r.allOf.length > 0) {
        // Windowed combo check (e.g., problem param + answer appearing together in same file / window)
        const windowLines = Number.isInteger(r.windowLines) && r.windowLines > 0 ? r.windowLines : lines.length;
        for (let i = 0; i < lines.length; i++) {
          const end = Math.min(lines.length, i + windowLines);
          const slice = lines.slice(i, end).join('\n');
          if (r.allOf.every((term) => slice.includes(String(term)))) {
            findings.push({ severity, rule: id, kind, file: relFile, line: i + 1, message: r.note || '命中锁卷组合特征（已脱敏）' });
            if (windowLines >= lines.length) break;
          }
        }
      }
    }
  }

  for (const pb of pagebreaks) {
    const abs = resolveMaybeRel(baseDir, pb.file);
    if (!fs.existsSync(abs)) {
      findings.push({ severity: 'ERROR', rule: 'MISSING_FILE', file: pb.file, line: 0, message: '待检分页文件不存在' });
      continue;
    }
    const text = readText(abs).replace(/\r\n/g, '\n');
    const idx = text.indexOf(pb.before);
    if (idx === -1) {
      findings.push({ severity: 'REVIEW', rule: 'PAGEBREAK_ANCHOR_MISSING', file: pb.file, line: 0, message: `未找到分页锚点：${pb.label || '目标标记'}` });
      continue;
    }
    const prefix = text.slice(Math.max(0, idx - 200), idx);
    if (!prefix.includes('<!-- pagebreak -->')) {
      const line = text.slice(0, idx).split('\n').length;
      findings.push({ severity: 'ERROR', rule: 'PAGEBREAK_MISSING', file: pb.file, line, message: `目标段落前缺少 <!-- pagebreak -->（A/B 卷可能混页）` });
    }
  }

  const errors = findings.filter((f) => f.severity === 'ERROR').length;
  const reviews = findings.filter((f) => f.severity === 'REVIEW').length;
  return { ok: errors === 0, command: 'spoilers', summary: { checkedFiles, errors, reviews }, findings };
}

// 2. Scoped cross-file numbering & mastery consistency audit
const DEPRECATED_CONTEXT_RE = /(?:不再|已取消|已废止|停用|旧版|弃用|不再混用|不再使用)/;

export function auditNumbering(config, baseDir = process.cwd()) {
  const findings = [];
  const files = Array.isArray(config.files) ? config.files : [];
  const scopes = Array.isArray(config.scopes) ? config.scopes : [];
  let checkedFiles = 0;

  for (const relFile of files) {
    const abs = resolveMaybeRel(baseDir, relFile);
    if (!fs.existsSync(abs)) {
      findings.push({ severity: 'ERROR', rule: 'MISSING_FILE', file: relFile, line: 0, message: '待检编号文件不存在' });
      continue;
    }
    checkedFiles++;
    const lines = readText(abs).replace(/\r\n/g, '\n').split('\n');

    for (const sc of scopes) {
      const scopeId = String(sc.id || 'default');
      const deprecated = Array.isArray(sc.deprecatedIds) ? sc.deprecatedIds : [];
      const prefixRe = sc.scopePrefix ? new RegExp(sc.scopePrefix) : null;
      const excludePrefixRe = sc.excludePrefix ? new RegExp(sc.excludePrefix) : null;

      // Deprecated IDs still referenced outside explanatory sentences
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (DEPRECATED_CONTEXT_RE.test(ln)) continue;
        if (excludePrefixRe && excludePrefixRe.test(ln)) continue;
        if (prefixRe && !prefixRe.test(ln)) continue;
        for (const dep of deprecated) {
          if (ln.includes(dep)) {
            findings.push({
              severity: 'ERROR',
              rule: 'DEPRECATED_ID_ACTIVE',
              scope: scopeId,
              file: relFile,
              line: i + 1,
              message: `作用域 [${scopeId}] 检测到已废止编号「${dep}」仍被当作正式条目引用`,
            });
          }
        }
      }

      // Canonical ID -> allowed keyword mapping conflicts (when scoped line names ID + wrong object)
      const conflicts = Array.isArray(sc.forbiddenPairs) ? sc.forbiddenPairs : [];
      for (const fp of conflicts) {
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i];
          if (DEPRECATED_CONTEXT_RE.test(ln)) continue;
          if (excludePrefixRe && excludePrefixRe.test(ln)) continue;
          if (prefixRe && !prefixRe.test(ln)) continue;
          if (ln.includes(fp.id) && ln.includes(fp.wrongLabel)) {
            findings.push({
              severity: 'ERROR',
              rule: 'ID_MEANING_CONFLICT',
              scope: scopeId,
              file: relFile,
              line: i + 1,
              message: `作用域 [${scopeId}] 编号「${fp.id}」与错误对象/掌握标签「${fp.wrongLabel}」同处一行`,
            });
          }
        }
      }
    }

    // Mastery contradictions across configured topic keywords (e.g. must-memorize vs skip)
    const masteryChecks = Array.isArray(config.masteryChecks) ? config.masteryChecks : [];
    for (const mc of masteryChecks) {
      mc._seen = mc._seen || [];
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln.includes(mc.topic)) continue;
        const must = (mc.mustTerms || []).find((t) => ln.includes(t));
        const skip = (mc.skipTerms || []).find((t) => ln.includes(t));
        if (must) mc._seen.push({ kind: 'must', term: must, file: relFile, line: i + 1 });
        if (skip) mc._seen.push({ kind: 'skip', term: skip, file: relFile, line: i + 1 });
      }
    }
  }

  for (const mc of Array.isArray(config.masteryChecks) ? config.masteryChecks : []) {
    const seen = mc._seen || [];
    const musts = seen.filter((x) => x.kind === 'must');
    const skips = seen.filter((x) => x.kind === 'skip');
    if (musts.length > 0 && skips.length > 0) {
      findings.push({
        severity: 'ERROR',
        rule: 'MASTERY_CONFLICT',
        scope: 'mastery',
        file: skips[0].file,
        line: skips[0].line,
        message: `「${mc.topic}」在 ${musts[0].file}:${musts[0].line} 标为「${musts[0].term}」，却在 ${skips[0].file}:${skips[0].line} 标为「${skips[0].term}」`,
      });
    }
    delete mc._seen;
  }

  const errors = findings.filter((f) => f.severity === 'ERROR').length;
  const reviews = findings.filter((f) => f.severity === 'REVIEW').length;
  return { ok: errors === 0, command: 'numbering', summary: { checkedFiles, errors, reviews }, findings };
}

// 3. PDF / Markdown image integrity pre/post audit
const POST_LEAK_PATTERNS = [
  { rule: 'LEAK_IMG_TAG', re: /<img\b/i, msg: 'PDF 文本中残留原始 <img 标签（疑似被转义）' },
  { rule: 'LEAK_FIGURE_TAG', re: /<\/?figure\b/i, msg: 'PDF 文本中残留原始 <figure> 标签' },
  { rule: 'LEAK_RAW_HTML_MARKER', re: /<!--\s*raw-html-(?:start|end)\s*-->/i, msg: 'PDF 文本中残留 raw-html 注释标记' },
  { rule: 'LEAK_FIG_PLACEHOLDER', re: /\[\[FIG:/i, msg: 'PDF 文本中残留未替换的 [[FIG: 占位符' },
  { rule: 'LEAK_EXPECT_COMMENT', re: /<!--\s*expect:/i, msg: 'PDF 文本中残留内部 expect 检查注释' },
];

export function auditImages({ files = [], pdfTexts = {} } = {}, baseDir = process.cwd()) {
  const findings = [];
  let checkedMd = 0;
  let checkedPdfs = 0;

  for (const relFile of files) {
    const abs = resolveMaybeRel(baseDir, relFile);
    if (!fs.existsSync(abs)) {
      findings.push({ severity: 'ERROR', rule: 'MISSING_FILE', file: relFile, line: 0, message: '待检 Markdown 文件不存在' });
      continue;
    }
    checkedMd++;
    const lines = readText(abs).replace(/\r\n/g, '\n').split('\n');
    let inRaw = false;
    let inCode = false;
    let inSvg = false;
    let rawStartLine = 0;

    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const trimmed = ln.trim();
      if (trimmed.startsWith('```')) {
        inCode = !inCode;
        continue;
      }
      if (inCode) continue;

      if (trimmed.startsWith('<!-- raw-html-start -->')) {
        if (!trimmed.includes('<!-- raw-html-end -->')) {
          inRaw = true;
          rawStartLine = i + 1;
        }
        // Check local file:/// image paths inside single-line raw-html
        checkImgPaths(ln, relFile, i + 1, findings);
        continue;
      }
      if (inRaw) {
        if (trimmed === '<!-- raw-html-end -->' || trimmed.includes('<!-- raw-html-end -->')) {
          inRaw = false;
          continue;
        }
        checkImgPaths(ln, relFile, i + 1, findings);
        continue;
      }

      if (trimmed.startsWith('<svg')) {
        if (!ln.includes('</svg>')) inSvg = true;
        continue;
      }
      if (inSvg) {
        if (ln.includes('</svg>')) inSvg = false;
        continue;
      }

      // Outside raw-html and code: bare <div>/<img/<figure risks escaping!
      if (/<(?:div|figure|img)\b/i.test(ln)) {
        findings.push({
          severity: 'ERROR',
          rule: 'UNWRAPPED_HTML_IMAGE',
          file: relFile,
          line: i + 1,
          message: '检测到未包裹在 <!-- raw-html-start/end --> 中的 HTML 图块（md2pdf 可能将其转义为文本）',
        });
      }
      if (/\[\[FIG:/i.test(ln)) {
        findings.push({
          severity: 'ERROR',
          rule: 'UNRESOLVED_FIG_PLACEHOLDER',
          file: relFile,
          line: i + 1,
          message: '存在未替换的 [[FIG: 占位符',
        });
      }
    }

    if (inRaw) {
      findings.push({ severity: 'ERROR', rule: 'UNCLOSED_RAW_HTML', file: relFile, line: rawStartLine, message: 'raw-html-start 缺少对应的 raw-html-end' });
    }
    if (inSvg) {
      findings.push({ severity: 'ERROR', rule: 'UNCLOSED_SVG', file: relFile, line: 0, message: '存在未闭合的 <svg> 标签' });
    }
  }

  for (const [pdfLabel, text] of Object.entries(pdfTexts || {})) {
    checkedPdfs++;
    const content = String(text ?? '');
    for (const pat of POST_LEAK_PATTERNS) {
      if (pat.re.test(content)) {
        findings.push({ severity: 'ERROR', rule: pat.rule, file: pdfLabel, line: 0, message: pat.msg });
      }
    }
  }

  const errors = findings.filter((f) => f.severity === 'ERROR').length;
  return {
    ok: errors === 0,
    command: 'images',
    summary: { checkedMd, checkedPdfs, errors, reviews: 0 },
    note: '本检查不替代人工/视觉 QA（SVG 矢量对象计数不同，且图注与画面语义须看图确认）。',
    findings,
  };
}

function checkImgPaths(line, file, lineNo, findings) {
  const re = /<img\b[^>]*?\bsrc="([^"]+)"/gi;
  let m;
  while ((m = re.exec(line)) !== null) {
    const src = m[1];
    if (src.startsWith('file:///')) {
      const localPath = decodeURIComponent(src.slice('file:///'.length)).replace(/\//g, path.sep);
      if (!fs.existsSync(localPath)) {
        findings.push({ severity: 'ERROR', rule: 'MISSING_IMAGE_FILE', file, line: lineNo, message: `本地配图不存在：${path.basename(localPath)}` });
      }
    }
  }
}

function parseCli(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    return { help: true };
  }
  const out = { cmd, files: [], config: null, pdfTexts: null };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') out.config = argv[++i];
    else if (a === '--pdf-texts') out.pdfTexts = argv[++i];
    else if (a === '--files') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out.files.push(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const args = parseCli(process.argv.slice(2));
    if (args.help) {
      console.log('Usage: node study-audit.mjs <spoilers|numbering|images> [--config <json>] [--files <md...>] [--pdf-texts <json>]');
      process.exit(0);
    }
    let res;
    if (args.cmd === 'spoilers') {
      if (!args.config) throw new Error('spoilers requires --config <json>');
      const cfg = JSON.parse(readText(args.config));
      res = auditSpoilers(cfg, path.dirname(path.resolve(args.config)));
    } else if (args.cmd === 'numbering') {
      if (!args.config) throw new Error('numbering requires --config <json>');
      const cfg = JSON.parse(readText(args.config));
      res = auditNumbering(cfg, path.dirname(path.resolve(args.config)));
    } else if (args.cmd === 'images') {
      const pdfTexts = args.pdfTexts ? JSON.parse(readText(args.pdfTexts)) : {};
      res = auditImages({ files: args.files, pdfTexts }, process.cwd());
    } else {
      throw new Error(`Unknown subcommand: ${args.cmd}`);
    }
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(2);
  }
}
