const parser = require('./parser.js');
const assert = require('assert');
let failed = 0;

function test(name, fn) {
  try {
    const res = fn(); // Execute logic, return value if no error
    console.log(`PASS: ${name}`);
  } catch (e) {
    console.log(`FAIL: ${name}: ${e.message}`);
    // Attempt to log snippet of result if possible before assertion fails
    failed++;
  }
}

// Case 1: Basic Headings & Dedup ID
const md1 = '## 安装\n## 安装';
test('Case 1', () => {
  const h = parser.extractHeadings(md1);
  assert.ok(h.length === 2, `Headings count`);
  assert.notEqual(h[0].id, h[1].id, `Unique ids`);
  const html = parser.parseMarkdown(md1);
  assert.ok(html.includes(`id="${h[0].id}"`), `HTML id 1`);
  assert.ok(html.includes(`id="${h[1].id}"`), `HTML id 2`);
});

// Case 2: Fenced Code Blocks Isolation
const md2 = '```bash\n# 这不是标题\n```';
test('Case 2', () => {
  const h = parser.extractHeadings(md2);
  assert.ok(h.length === 0, `No headings`);
  const html = parser.parseMarkdown(md2);
  assert.ok(!html.includes('<h1'), `No h1 tag`);
});

// Case 3: GFM Table & Task List
const md3 = '| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] done';
test('Case 3', () => {
  const html = parser.parseMarkdown(md3);
  assert.ok(html.includes('<table>'), `Has table`);
  assert.ok(html.includes('type="checkbox"'), `Has checkbox`);
});

// Case 4: External Link Security
const md4 = '[OpenAI](https://example.com)';
test('Case 4', () => {
  const html = parser.parseMarkdown(md4);
  assert.ok(html.match(/<a\b[^>]*target="_blank"[^>]*>/), `Target blank`);
  assert.ok(html.includes('rel="noopener noreferrer"'), `Rel attribute`);
});

// Case 5: XSS Protection
const md5 = '<script>alert(1)</script>\n<img src=x onerror="alert(1)">\n[xss](javascript:alert(1))';
test('Case 5', () => {
  const html = parser.parseMarkdown(md5);
  assert.ok(!html.includes('<script'), `No script`);
  assert.ok(!html.includes('onerror='), `No onerror`);
  assert.ok(!html.includes('javascript:'), `No javascript:`);
});

// Case 6: Empty Input Boundary
test('Case 6', () => {
  const h = parser.extractHeadings('');
  assert.ok(Array.isArray(h) && h.length === 0, `Empty headings`);
  const html = parser.parseMarkdown(null); // Assuming null handled or empty string
  if (typeof html !== 'string') throw new Error(`HTML not string`);
});

// Run all tests
const testFnList = [
  () => {
    const md1 = '## 安装\n## 安装';
    const h = parser.extractHeadings(md1);
    assert.ok(h.length === 2);
    assert.notEqual(h[0].id, h[1].id);
    const html = parser.parseMarkdown(md1);
    assert.ok(html.includes(`id="${h[0].id}"`));
    assert.ok(html.includes(`id="${h[1].id}"`));
  },
  () => {
    const md2 = '```bash\n# 这不是标题\n```';
    const h = parser.extractHeadings(md2);
    assert.ok(h.length === 0);
    const html = parser.parseMarkdown(md2);
    assert.ok(!html.includes('<h1'));
  },
  () => {
    const md3 = '| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] done';
    const html = parser.parseMarkdown(md3);
    assert.ok(html.includes('<table>'));
    assert.ok(html.includes('type="checkbox"'));
  },
  () => {
    const md4 = '[OpenAI](https://example.com)';
    const html = parser.parseMarkdown(md4);
    assert.ok(html.match(/<a\b[^>]*target="_blank"[^>]*>/));
    assert.ok(html.includes('rel="noopener noreferrer"'));
  },
  () => {
    const md5 = '<script>alert(1)</script>\n<img src=x onerror="alert(1)">\n[xss](javascript:alert(1))';
    const html = parser.parseMarkdown(md5);
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('onerror='));
    assert.ok(!html.includes('javascript:'));
  },
  () => {
    parser.extractHeadings('');
    const h = parser.parseMarkdown(null);
    if (typeof h !== 'string') throw new Error('HTML type');
  }
];

for (const fn of testFnList) {
  try {
    const res = fn();
    console.log(`PASS: ${fn.name}`);
  } catch (e) {
    console.log(`FAIL: ${fn.name}: ${e.message}`);
    failed++;
  }
}

if (failed > 0) process.exit(1);
else console.log('ALL PARSER TESTS PASSED');
