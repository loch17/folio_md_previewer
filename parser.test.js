/**
 * parser.test.js — Comprehensive unit tests for js/parser.js.
 */
const assert = require('assert');
const parser = require('./js/parser.js');

let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}: ${err.stack || err.message}`);
  }
}

test('1. Headings & deterministic deduplicated IDs (3x repeats + spaces)', () => {
  const md = '## Hello World\n## 安装\n## 安装\n## 安装';
  const headings = parser.extractHeadings(md);
  assert.strictEqual(headings.length, 4);
  assert.strictEqual(headings[0].id, 'hello-world');
  assert.strictEqual(headings[1].id, '安装');
  assert.strictEqual(headings[2].id, '安装-1');
  assert.strictEqual(headings[3].id, '安装-2');

  const html = parser.parseMarkdown(md);
  for (const h of headings) {
    assert.ok(html.includes(`id="${h.id}"`), `HTML missing id="${h.id}"`);
  }
});

test('2. YAML Frontmatter extraction & source-line offset', () => {
  const md = '---\ntitle: Demo\ntags:\n  - a\n  - b\n---\n\n# Heading One\n';
  const fm = parser.extractFrontmatter(md);
  assert.strictEqual(fm.meta.length, 2);
  assert.strictEqual(fm.meta[0].key, 'title');
  assert.strictEqual(fm.meta[0].value, 'Demo');
  assert.strictEqual(fm.meta[1].value, 'a, b');
  assert.strictEqual(fm.lineOffset, 6);

  const headings = parser.extractHeadings(md);
  assert.strictEqual(headings.length, 1);
  assert.strictEqual(headings[0].text, 'Heading One');

  const html = parser.parseMarkdown(md);
  assert.ok(html.includes('class="md-frontmatter"'));
  assert.ok(html.includes('data-source-line="8"'));
});

test('3. Fenced code block isolation (no heading/math bleed) & header', () => {
  const md = '```bash\n# Not a heading\n$HOME\n```\n\nInline `$not_math$` test.';
  assert.strictEqual(parser.extractHeadings(md).length, 0);
  const html = parser.parseMarkdown(md);
  assert.ok(!html.includes('<h1'));
  assert.ok(html.includes('class="code-block"'));
  assert.ok(html.includes('class="btn-copy-code"'));
  assert.ok(!html.includes('math-inline'), 'Dollar inside code must not become math');
});

test('4. Mermaid fenced block container rendering', () => {
  const md = '```mermaid\nflowchart LR\n  A-->B\n```';
  const html = parser.parseMarkdown(md);
  assert.ok(html.includes('class="mermaid-block"'));
  assert.ok(html.includes('data-mermaid-code='));
});

test('5. Math extraction & block unwrapping (KaTeX fallback in Node)', () => {
  const md = 'Inline $a^2 + b^2 = c^2$ here.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\nAfter';
  const html = parser.parseMarkdown(md);
  assert.ok(html.includes('class="math-inline"'));
  assert.ok(html.includes('class="math-block"'));
  assert.ok(!html.includes('<p><div class="math-block"'), 'Display math should unwrap <p>');
  assert.ok(html.includes('data-source-line="7"'), 'Multi-line math preserves source line offset');
});

test('6. GitHub Alerts (!NOTE / !WARNING) & interactive task list', () => {
  const md = '> [!WARNING]\n> Watch out!\n\n- [ ] Todo A\n- [x] Done B';
  const html = parser.parseMarkdown(md);
  assert.ok(html.includes('class="md-alert md-alert-warning"'));
  assert.ok(html.includes('Watch out!'));
  assert.ok(html.includes('class="md-task-checkbox"'));
  assert.ok(html.includes('data-task-index="0"'));
  assert.ok(html.includes('data-task-index="1"'));
  assert.ok(!html.includes('disabled'), 'Checkboxes must be interactive');
});

test('7. GFM tables & safe external links', () => {
  const md = '| A | B |\n|---|---|\n| 1 | 2 |\n\n[Anthropic](https://anthropic.com)';
  const html = parser.parseMarkdown(md);
  assert.ok(html.includes('<table'));
  assert.ok(/<a\b[^>]*target="_blank"[^>]*rel="noopener noreferrer"/.test(html));
});

test('8. Relative asset URL resolution in server mode', () => {
  assert.strictEqual(
    parser.resolveRelativeAssetUrl('docs/guide/intro.md', 'assets/pic.png'),
    'docs/guide/assets/pic.png'
  );
  assert.strictEqual(
    parser.resolveRelativeAssetUrl('docs/guide/intro.md', '../shared/logo.svg'),
    'docs/shared/logo.svg'
  );
  const html = parser.parseMarkdown('![alt](assets/pic.png)', {
    serverMode: true,
    docPath: 'notes/demo.md',
  });
  assert.ok(html.includes('/api/raw?path=notes%2Fassets%2Fpic.png'));
});

test('9. XSS protection & empty/null resilience', () => {
  const md = '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n[xss](javascript:alert(1))\n\n<iframe src="evil"></iframe>';
  const html = parser.parseMarkdown(md);
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('<iframe'));
  assert.ok(!html.includes('onerror='));
  assert.ok(!html.includes('javascript:'));

  assert.strictEqual(typeof parser.parseMarkdown(''), 'string');
  assert.strictEqual(typeof parser.parseMarkdown(null), 'string');
  assert.deepStrictEqual(parser.extractHeadings(''), []);
});

if (failed > 0) {
  process.exit(1);
}
console.log('ALL PARSER TESTS PASSED');
