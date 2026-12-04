const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { root, SAMPLES, createHarness, selectValue, rangeValues, failureNotes, startFill } = require('./sample-harness.cjs');

function assertCommonBasicValues(document, sample) {
  const prefix = sample.id === 'moka' ? 'm' : sample.id === 'beisen' ? 'b' : 'f';
  assert.equal(document.querySelector(`#${prefix}-name`)?.value || '', '张三', `${sample.id} 姓名真实 DOM 值`);
  assert.equal(document.querySelector(`#${prefix}-email`)?.value || '', 'demo@example.com', `${sample.id} 邮箱真实 DOM 值`);
  assert.equal(document.querySelector(`#${prefix}-phone`)?.value || '', '13800009999', `${sample.id} 预填手机号不得被覆盖`);
  assert.equal(selectValue(document, `${prefix}-gender-popup`), '男', `${sample.id} 性别下拉真实选中值`);
  assert.equal(selectValue(document, `${prefix}-city-popup`), '上海', `${sample.id} 期望城市下拉真实选中值`);
  assert.equal(document.querySelector(`input[name="${prefix}-adjust"][value="是"]`)?.checked, true, `${sample.id} 接受调剂单选真实态`);
}

for (const sample of SAMPLES) {
  test(`${sample.id} sample fills basic/date/select/radio and repeat blocks against real DOM`, async () => {
    const harness = createHarness(sample);
    const result = await startFill(harness);
    assert.equal(result.ok, true, failureNotes(result));
    const document = harness.document;

    assertCommonBasicValues(document, sample);
    const educationBlocks = Array.from(document.querySelectorAll('.education-entry'));
    assert.equal(educationBlocks.length >= 2, true, `${sample.id} 应新增第二教育块，实际 ${educationBlocks.length}`);
    assert.equal(educationBlocks[0].querySelector('input[name="school"]')?.value || '', '示例大学', `${sample.id} 第一教育块学校`);
    assert.equal(educationBlocks[0].querySelector('input[name="major"]')?.value || '', '软件工程', `${sample.id} 第一教育块专业`);
    assert.deepEqual(rangeValues(educationBlocks[0]), ['2024-09', '2027-06'], `${sample.id} 第一教育块起止时间`);
    assert.equal(educationBlocks[1].querySelector('input[name="school"]')?.value || '', '示例理工大学', `${sample.id} 第二教育块学校`);
    assert.equal(educationBlocks[1].querySelector('input[name="major"]')?.value || '', '计算机科学与技术', `${sample.id} 第二教育块专业`);
    assert.deepEqual(rangeValues(educationBlocks[1]).slice(0, 2), ['2019-09', '2023-06'], `${sample.id} 第二教育块起止时间`);

    const internship = document.querySelector('.internship-entry');
    assert.equal(internship?.querySelector('input[name="company"]')?.value || '', '示例科技有限公司', `${sample.id} 实习单位`);
    assert.equal(internship?.querySelector('input[name="position"]')?.value || '', '软件开发实习生', `${sample.id} 实习职位`);
    assert.match(internship?.querySelector('textarea[name="content"]')?.value || '', /招聘管理系统/, `${sample.id} 实习工作内容`);
    assert.equal(harness.window.__SUBMIT_COUNT__ || 0, 0, `${sample.id} 提交陷阱不得被触发`);

    const debug = await harness.send({ type: 'OJAF_GET_DEBUG_SNAPSHOT' });
    assert.equal(debug?.data?.scan?.siteAdapter?.id, sample.adapter, `${sample.id} 适配器识别`);
    harness.dom.window.close();
  });

  test(`${sample.id} preview selected subset writes only checked fields and undo restores/clears their marks`, async () => {
    const harness = createHarness(sample);
    const previewResponse = await harness.send({ type: 'OJAF_PREVIEW_AUTOFILL' });
    assert.equal(previewResponse.ok, true, previewResponse.error || 'preview transport failed');
    assert.equal(previewResponse.data?.ok, true, previewResponse.data?.reason || 'preview failed');
    const fields = previewResponse.data.preview.fields;
    const wanted = fields.filter((field) => field.label === '姓名' || field.label === '性别' || /^出生/.test(field.label));
    assert.equal(wanted.length >= 3, true, `${sample.id} 预览至少包含姓名/性别/出生日期，实际 ${wanted.map((field) => field.label).join(',')}`);
    const selectedIds = wanted.slice(0, 3).map((field) => field.candidateId);

    const confirmResponse = await harness.send({ type: 'OJAF_CONFIRM_AUTOFILL', selectedCandidateIds: selectedIds });
    assert.equal(confirmResponse.ok, true, confirmResponse.error || 'confirm transport failed');
    assert.equal(confirmResponse.data?.ok, true, confirmResponse.data?.reason || failureNotes(confirmResponse.data));
    const document = harness.document;
    const prefix = sample.id === 'moka' ? 'm' : sample.id === 'beisen' ? 'b' : 'f';
    assert.equal(document.querySelector(`#${prefix}-name`).value, '张三', '仅勾选项姓名已写入');
    assert.equal(selectValue(document, `${prefix}-gender-popup`), '男', '仅勾选项性别已写入');
    assert.equal(document.querySelector(`#${prefix}-email`).value, '', '未勾选邮箱不得写入');
    assert.equal(document.querySelectorAll('.education-entry').length, 1, '显式子集确认不得触发新增教育块');
    assert.equal(harness.window.__SUBMIT_COUNT__ || 0, 0, '子集确认不得触发提交陷阱');

    const undoResponse = await harness.send({ type: 'OJAF_UNDO_AUTOFILL' });
    assert.equal(undoResponse.ok, true, undoResponse.error || 'undo transport failed');
    assert.equal(undoResponse.data?.ok, true, undoResponse.data?.reason || 'undo failed');
    assert.equal(undoResponse.data.restored, selectedIds.length, `撤销应还原全部勾选项: ${(undoResponse.data.notes || []).join('|')}`);
    assert.equal(document.querySelector(`#${prefix}-name`).value, '', '姓名撤销后恢复原空值');
    assert.equal(selectValue(document, `${prefix}-gender-popup`), '', '性别撤销后恢复原空值');
    assert.equal(document.querySelector(`#${prefix}-birth`).value, '', '出生日期撤销后恢复原空值');
    assert.equal(document.querySelector(`#${prefix}-name`).getAttribute('data-ojaf-mark'), null, '已撤销姓名应清除自动填写标记');
    assert.equal(harness.window.__SUBMIT_COUNT__ || 0, 0, '撤销不得触发提交陷阱');
    harness.dom.window.close();
  });
}

test('feishu unsupported ud tree-select degrades honestly without writing', async () => {
  const sample = SAMPLES.find((item) => item.id === 'feishu');
  const harness = createHarness(sample);
  const result = await startFill(harness);
  assert.equal(result.ok, true, failureNotes(result));
  const input = harness.document.querySelector('#f-native-place');
  assert.equal(input.value, '', '不支持的 ud tree-select 不得按普通文本写入');
  assert.notEqual(input.getAttribute('data-ojaf-mark'), 'filled', '不支持控件不得被标成已填写');
  assert.equal(harness.window.__SUBMIT_COUNT__ || 0, 0, '负性保护不得触发提交陷阱');
  harness.dom.window.close();
});

test('sample fixtures keep repeat templates and submit traps isolated', () => {
  for (const sample of SAMPLES) {
    const html = fs.readFileSync(path.join(root, 'tests/browser/fixtures', sample.file), 'utf8');
    assert.match(html, /data-clone-template=.*education/i, `${sample.id} missing education clone trigger`);
    assert.match(html, /data-submit-trap/, `${sample.id} missing submit trap`);
    assert.match(html, /fixture-helpers\.js/, `${sample.id} missing fixture helper hook`);
  }
});
