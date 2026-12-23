import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const opened = [];
const exports = {};
const source = readFileSync(new URL('../src/components/DirectoryProfile.tsx', import.meta.url), 'utf8');
runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
  exports, require: (name) => name === '../router' ? { openMeeting: (id) => opened.push(id) } : require(name),
});
const { DirectoryProfile, profileDiff, profileGroups } = exports;
const plain = (value) => JSON.parse(JSON.stringify(value));
function nodes(node) {
  if (!node || typeof node !== 'object') return [];
  return [node, ...React.Children.toArray(node.props?.children).flatMap(nodes)];
}
test('only changed fields are sent; clear is retained and unknown existing fields are preserved', () => {
  const before = { hobbies: '散歩', interests: '読書', futureField: '保持' };
  assert.deepEqual(plain(profileDiff(before, { ...before, hobbies: '' })), { hobbies: '' });
  assert.deepEqual(plain(profileDiff(before, before)), {});
  assert.deepEqual(plain(profileDiff({}, { hobbies: '', department: '営業' })), { department: '営業' });
  assert.deepEqual(plain(profileDiff(before, { interests: '読書' })), {});
});
test('specified profile fields are available for both kinds', () => {
  const keys = (kind) => profileGroups[kind].flatMap(([, fields]) => Object.keys(fields)).sort();
  assert.deepEqual(plain(keys('person')), 'hobbies interests personality communicationStyle preferences department phone mobile facebook line linkedin x website otherContacts'.split(' ').sort());
  assert.deepEqual(plain(keys('company')), 'legalName industry business website postalCode address phone representative founded employees capital corporateNumber fiscalYearEnd facebook linkedin'.split(' ').sort());
});
test('untrusted values render as text and sources link directly to the meeting', () => {
  const data = { profile: { hobbies: '<img src=x onerror=alert(1)>', website: 'javascript:alert(1)', preferences: '' }, profileMeta: {
    hobbies: { source: 'ai', locked: false, meetingId: 'meeting-1', updatedAt: '2026-12-12T00:00:00Z' },
    preferences: { source: 'user', locked: true, meetingId: null, updatedAt: '2026-12-12T00:00:00Z' },
  } };
  const html = renderToStaticMarkup(React.createElement(DirectoryProfile, { kind: 'person', data }));
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('手動・AI 上書き不可'));
  assert.ok(html.includes('AI・AI 更新可'));
  assert.ok(html.includes('（クリア済み）'));
  const button = nodes(DirectoryProfile({ kind: 'person', data })).find((n) => n.type === 'button');
  button.props.onClick();
  assert.deepEqual(opened, ['meeting-1']);
});
test('editing one field retains the others and shows the manual lock explanation', () => {
  const before = { hobbies: '散歩', interests: '読書' };
  let draft;
  const tree = DirectoryProfile({ kind: 'person', data: { profile: before }, draft: before, onChange: (value) => { draft = value; } });
  const input = nodes(tree).find((n) => n.type === 'textarea' && n.props.value === '散歩');
  input.props.onChange({ target: { value: '' } });
  assert.deepEqual(plain(draft), { hobbies: '', interests: '読書' });
  assert.deepEqual(plain(profileDiff(before, draft)), { hobbies: '' });
  assert.ok(renderToStaticMarkup(tree).includes('以後 AI が上書きしません'));
});

for (const kind of ['company', 'person']) for (const scenario of ['clear', 'new', 'unchanged', 'conflict']) {
  test(`${kind} detail save: ${scenario}`, async () => {
    const field = kind === 'company' ? 'industry' : 'hobbies';
    const value = scenario === 'new' ? '新しい情報' : '';
    const record = {
      id: 'id-1', name: '既存名', domains: ['example.test'], emails: ['person@example.test'], title: '部長',
      companyId: null, note: '既存メモ', profile: { hobbies: '散歩', industry: '卸売' }, people: 0, meetings: 0,
    };
    if (scenario === 'new') delete record.profile[field];
    const draft = scenario === 'unchanged' ? record.profile : { ...record.profile, [field]: value };
    const editedName = scenario === 'unchanged' ? '新しい名前' : record.name;
    const states = [
      { [kind]: record, people: [], meetings: [] }, null, 0,
      ...(kind === 'company' ? [editedName, 'example.test', record.note, draft, null, null]
        : [editedName, 'person@example.test', record.title, record.note, draft, null, null]),
    ];
    let index = 0;
    const calls = [];
    const writes = [];
    const messages = [];
    const update = async (...args) => {
      calls.push(args);
      if (scenario === 'conflict') throw new Error('409 profile conflict');
    };
    const module = {};
    const code = readFileSync(new URL('../src/screens/Directory.tsx', import.meta.url), 'utf8') + '\nexport { CompanyPage, PersonPage };';
    runInNewContext(ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
      exports: module,
      require: (name) => name === 'react' ? {
        useState: () => [states[index++], (value) => writes.push(value)], useEffect: () => {}, useCallback: (fn) => fn, useMemo: (fn) => fn(),
      } : name === '../api' ? { api: { dir: {
        updateCompany: update, updatePerson: update,
      } }, errorMessage: String }
        : name === '../components/DirPicker' ? { DirPicker: () => null, companyItem: (c) => c }
        : name === '../components/DirectoryList' ? { DirectoryList: () => null }
        : name === '../components/DirectoryProfile' ? exports
        : name === '../components/Toast' ? { toast: (message) => messages.push(message) }
        : name === '../router' ? { href: () => '#', navigate: () => {} }
        : name === '../components/askConfirm' ? {} : require(name),
    });
    const tree = module[kind === 'company' ? 'CompanyPage' : 'PersonPage']({ id: 'id-1' });
    const save = nodes(tree).find((n) => n.type === 'button' && n.props.children === '保存');
    assert.equal(save.props.disabled, false);
    await save.props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(plain(calls), [['id-1', scenario === 'unchanged' ? { name: editedName } : {
      profile: { [field]: value }, profile_before: { [field]: record.profile[field] ?? '' },
    }]]);
    if (scenario === 'conflict') {
      assert.deepEqual(writes, [], 'failure must not reset drafts or reload');
      assert.ok(messages[0].includes('409'));
      assert.ok(messages[0].includes('入力は保持'));
      assert.ok(messages[0].includes('再読み込み'));
    }
  });
}

test('all person and company profile inputs enforce the 2000 character limit', () => {
  for (const kind of ['person', 'company']) {
    const tree = DirectoryProfile({ kind, draft: {}, onChange: () => {} });
    const inputs = nodes(tree).filter((n) => n.type === 'textarea');
    assert.equal(inputs.length, profileGroups[kind].flatMap(([, fields]) => Object.keys(fields)).length);
    assert.ok(inputs.every((n) => n.props.maxLength === 2000));
    assert.ok(renderToStaticMarkup(tree).includes('2000文字'));
  }
});
