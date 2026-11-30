'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { QuarantineDesk, loadRecords, assertInert } = require('./quarantine.cjs');

const records = loadRecords(require('node:path').join(__dirname, 'records'));

function desk(options = {}) {
  return new QuarantineDesk({ ...structuredClone(records), ...options });
}

test('接收保留介质、读取会话与逐文件来源', () => {
  const frame = desk();
  const result = frame.receive('stick-a', { at: 15 });
  assert.equal(result.items.length, 3);
  for (const item of result.items) {
    assert.deepEqual(item.source, {
      media: 'stick-a',
      device: 'lab-7',
      session: 'dock-5',
      purpose: 'quality',
      package: item.file.name,
      received_at: 15,
    });
  }
  assert.deepEqual(frame.identityReport(result.receipt), [
    {
      file: 'file-a', name: 'lot.csv', digest: 'hash-a', result: 'first-seen',
      previous: null, previous_digest: null, package: 'lot.csv',
    },
    {
      file: 'file-b', name: 'readme', digest: 'hash-b', result: 'first-seen',
      previous: null, previous_digest: null, package: 'readme',
    },
    {
      file: 'file-c', name: 'lot.csv', digest: 'hash-c', result: 'first-seen',
      previous: null, previous_digest: null, package: 'lot.csv',
    },
  ]);
});

test('扫描按摘要和会话关联，文件名和打包方式不参与', () => {
  const frame = desk();
  const { items } = frame.receive('stick-a', { at: 15 });
  const [a, b, c] = items.map((item) => frame.items.get(item.id));
  assert.equal(a.stage, 'ready');
  assert.equal(a.scan, 'scan-a');
  assert.deepEqual(a.block, null);
  // readme 与已扫描的 lot.csv 同名不成立，只有摘要决定关联；hash-b 在本会话没有扫描
  assert.equal(b.stage, 'quarantined');
  assert.equal(b.block.code, 'no-scan');
  // hash-c 的扫描只覆盖前段
  assert.equal(c.stage, 'quarantined');
  assert.equal(c.block.code, 'coverage-partial');
});

test('同名不同摘要不会自动共用扫描或来源', () => {
  const frame = desk();
  const { items } = frame.receive('stick-a', { at: 15 });
  const a = items.find((item) => item.file.digest === 'hash-a');
  const c = items.find((item) => item.file.digest === 'hash-c');
  assert.equal(a.file.name, c.file.name);
  assert.notEqual(a.file.digest, c.file.digest);
  assert.notEqual(a.scan, c.scan);
  assert.ok(!frame.candidates(frame.jobs.get('job-1'), 'hash-c').length);
});

test('人工确认独立完整证据后，只放开对应文件', () => {
  const frame = desk();
  const { items } = frame.receive('stick-a', { at: 15 });
  const c = items.find((item) => item.file.digest === 'hash-c');
  const outcome = frame.confirm({
    id: 'confirmation-c',
    digest: 'hash-c',
    coverage: 'whole',
    evidence: 'lab-register-9',
    at: 20,
  });
  assert.deepEqual(outcome.affected, [c.id]);
  assert.equal(frame.items.get(c.id).stage, 'ready');
  assert.equal(frame.items.get(c.id).confirmation, 'confirmation-c');
  // readme 不受影响
  const b = items.find((item) => item.file.digest === 'hash-b');
  assert.equal(frame.items.get(b.id).stage, 'quarantined');
});

test('没有独立证据、只有前段覆盖或时间未到的确认不作数', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  assert.throws(
    () => frame.confirm({ id: 'x', digest: 'hash-c', coverage: 'whole', at: 16 }),
    /独立登记证据/,
  );
  assert.throws(
    () => frame.confirm({ id: 'x', digest: 'hash-c', coverage: 'partial', evidence: 'e', at: 16 }),
    /范围无效/,
  );
  // 预登记的确认要等到确认时间才生效，且早于当前时间的现场确认会被拒绝
  const early = desk({
    now: 15,
    confirmations: [{
      id: 'later', digest: 'hash-c', coverage: 'whole', evidence: 'lab-9', at: 40,
    }],
  });
  early.receive('stick-a', { at: 15 });
  early.sync(30);
  assert.equal(early.items.get('item-3').stage, 'quarantined');
  early.sync(40);
  assert.equal(early.items.get('item-3').stage, 'ready');
  // 现场确认会把时钟推到确认时间，随后生效
  const later = desk();
  later.receive('stick-a', { at: 15 });
  later.confirm({ id: 'z', digest: 'hash-a', coverage: 'whole', evidence: 'e', at: 40 });
  assert.equal(later.now, 40);
  assert.equal(later.items.get('item-1').stage, 'ready');
});

test('首次接收获准摘要即可释放，响应顺序不越过用途限制', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const delivery = frame.release('job-1', 'hash-a', { at: 16 });
  assert.equal(delivery.status, 'pending');
  assert.equal(delivery.imported_at, 16);
  assert.deepEqual(delivery.source, {
    media: 'stick-a',
    device: 'lab-7',
    session: 'dock-5',
    purpose: 'quality',
    package: 'lot.csv',
    received_at: 15,
  });
  assert.throws(() => frame.release('job-1', 'hash-b', { at: 17 }), /未获准引用/);
  assert.throws(() => frame.release('job-1', 'hash-c', { at: 17 }), /覆盖前段/);
});

test('一份合格数据可被两份委托共用，各自只看自己的引用和结果', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const first = frame.release('job-1', 'hash-a', { at: 16 });
  const second = frame.release('job-2', 'hash-a', { at: 17 });
  assert.notEqual(first.id, second.id);
  assert.equal(first.result.digest, 'hash-a');
  assert.equal(second.result.digest, 'hash-a');
  assert.deepEqual(frame.references('job-2').map((entry) => entry.digest), ['hash-a']);
  assert.deepEqual(frame.references('job-1').map((entry) => entry.digest), ['hash-a', 'hash-c']);
  assert.throws(() => frame.release('job-2', 'hash-c', { at: 18 }), /未获准引用/);
  assert.deepEqual(frame.history('job-2').map((entry) => entry.id), [second.id]);
});

test('回执未回时查原交付，不通过重试重复入库', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const delivery = frame.release('job-1', 'hash-a', { at: 16 });
  assert.throws(() => frame.release('job-1', 'hash-a', { at: 17 }), /核对原交付/);
  const original = frame.checkDelivery(delivery.id);
  assert.equal(original.status, 'pending');
  assert.equal(frame.deliveries.size, 1);
  assert.equal(frame.audit().items.filter((item) => item.imported).length, 1);
});

test('回执确认后条目结案，重复回执被拒', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const delivery = frame.release('job-1', 'hash-a', { at: 16 });
  const acked = frame.receipt(delivery.id, { at: 20, accepted: true, note: '已核对' });
  assert.equal(acked.status, 'acknowledged');
  assert.equal(acked.ack_at, 20);
  assert.equal(frame.items.get(delivery.item.id).stage, 'closed');
  assert.throws(() => frame.receipt(delivery.id, { at: 21 }), /核对原交付/);
});

test('回执被拒保留原记录，重试仍不会重复交付', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const delivery = frame.release('job-1', 'hash-a', { at: 16 });
  frame.receipt(delivery.id, { at: 20, accepted: false, note: '内容不符' });
  assert.equal(frame.checkDelivery(delivery.id).status, 'rejected');
  assert.throws(() => frame.release('job-1', 'hash-a', { at: 21 }), /核对原交付/);
});

test('有限留存空间拒绝超额接收，已回执且无待领引用的条目可回收', () => {
  const extra = structuredClone(records);
  extra.intake.push({ id: 'stick-b', device: 'lab-8', session: 'dock-5', purpose: 'quality', files: ['file-d'] });
  extra.intake.push({ id: 'file-d', name: 'extra.csv', digest: 'hash-a', type: 'measurement', size_units: 2 });
  const room = new QuarantineDesk(extra);
  room.receive('stick-a', { at: 15 });
  assert.equal(room.retainedUnits(), 3);
  assert.equal(room.freeUnitsFor('dock-5'), 0);
  assert.throws(() => room.receive('stick-b', { at: 16 }), /留存空间不足/);

  const first = room.release('job-1', 'hash-a', { at: 17 });
  assert.equal(room.reclaimClosed({ at: 18 }).items.length, 0, '未回执的条目不能回收');
  room.receipt(first.id, { at: 20 });
  const held = room.reclaimClosed({ at: 21 });
  // 虽然本委托已回执，另一份委托仍可领取同一摘要，内容必须留下可核
  assert.deepEqual(held.items, []);
  assert.equal(held.kept[0].reason, 'claimable-reference');
  assert.equal(held.kept[0].job, 'job-2');

  // 两份委托都回执后才可回收
  const second = room.release('job-2', 'hash-a', { at: 22 });
  room.receipt(second.id, { at: 24 });
  const reclaimed = room.reclaimClosed({ at: 25 });
  assert.deepEqual(reclaimed.items, [first.item.id]);
  assert.equal(reclaimed.freed_units, 1);
  assert.equal(room.items.get(first.item.id).contentRetained, false);
  assert.equal(room.items.get(first.item.id).stage, 'reclaimed');

  // 历史交付仍可核对，引用仍指向原结果
  const history = room.history('job-1');
  assert.equal(history[0].id, first.id);
  assert.equal(history[0].status, 'acknowledged');
  assert.equal(history[0].result.digest, 'hash-a');
  assert.equal(history[0].item.stage, 'reclaimed');
  const refs = room.references('job-1');
  assert.equal(refs[0].status, 'acknowledged');
  assert.equal(refs[0].result.id, first.id);
  assert.equal(refs[1].status, 'coverage-partial');

  // 只腾出 1 单位，仍不够接收 2 单位的新介质
  assert.equal(room.retainedUnits(), 2);
  assert.throws(() => room.receive('stick-b', { at: 26 }), /留存空间不足/);

  // 未导入、没有交付的条目不会被回收；结案 hash-c 后才能继续腾空间
  room.confirm({ id: 'cc', digest: 'hash-c', coverage: 'whole', evidence: 'lab-9', at: 27 });
  const third = room.release('job-1', 'hash-c', { at: 28 });
  room.receipt(third.id, { at: 29 });
  assert.deepEqual(room.reclaimClosed({ at: 30 }).items, [third.item.id]);
  assert.equal(room.retainedUnits(), 1);
  const accepted = room.receive('stick-b', { at: 31 });
  assert.deepEqual(accepted.items.map((item) => item.file.digest), ['hash-a']);
});

test('回收已结案内容后可接收新介质，旧引用与历史交付仍可查', () => {
  const extra = structuredClone(records);
  extra.intake.push({ id: 'stick-b', device: 'lab-8', session: 'dock-5', purpose: 'quality', files: ['file-d'] });
  extra.intake.push({ id: 'file-d', name: 'extra.csv', digest: 'hash-a', type: 'measurement', size_units: 1 });
  // job-3 只引用 hash-a；其他委托仍引用同一摘要时必须保留可核内容
  extra.consumers.push({ id: 'job-3', purpose: 'quality', allowed: ['hash-a'] });
  extra.consumers = extra.consumers.filter((record) => !['job-1', 'job-2'].includes(record.id));
  const room = new QuarantineDesk(extra);
  room.receive('stick-a', { at: 15 });
  const delivery = room.release('job-3', 'hash-a', { at: 16 });
  room.receipt(delivery.id, { at: 20 });
  assert.deepEqual(room.reclaimClosed({ at: 21 }).items, [delivery.item.id]);
  assert.equal(room.freeUnitsFor('dock-5'), 1);
  const received = room.receive('stick-b', { at: 22 });
  assert.equal(received.session, 'dock-5');
  assert.equal(received.items[0].source.media, 'stick-b');
  // 旧交付、旧引用仍在
  assert.equal(room.checkDelivery(delivery.id).status, 'acknowledged');
  assert.equal(room.references('job-3')[0].delivery, delivery.id);
  assert.equal(room.references('job-3')[0].result.source.media, 'stick-a');
});

test('重新接入不自动关联上次扫描，必须核实原文件或同名新版本', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const check = frame.reconnect('stick-a', { at: 30 });
  assert.equal(check.files.length, 3);
  assert.deepEqual(check.files.map((file) => file.proposal), [
    'same-content',
    'same-content',
    'same-content',
  ]);
  // 同一介质再次接入不会自动建条目，也不会自动关联上次扫描
  assert.throws(() => frame.receive('stick-a', { at: 31 }), /核实|同名/);
  const before = frame.items.size;
  const original = frame.resolveReconnect(check.receipt, 'hash-a', 'original', { at: 32 });
  assert.equal(original.id, 'item-1');
  assert.equal(frame.items.size, before);
  assert.equal(frame.items.get('item-1').identity.reread, check.receipt);
  assert.throws(
    () => frame.resolveReconnect(check.receipt, 'hash-a', 'new-version', { at: 33 }),
    /不能重复结论/,
  );
  // 本次核对里 lot.csv 有两份（hash-a、hash-c），必须按摘要指定
  assert.throws(
    () => frame.resolveReconnect(check.receipt, 'lot.csv', 'original', { at: 33 }),
    /同名文件/,
  );
  const readme = frame.resolveReconnect(check.receipt, 'readme', 'original', { at: 33 });
  assert.equal(readme.id, 'item-2');
  assert.equal(frame.items.get('item-2').stage, 'quarantined');
});

test('同名同摘要不能当新版本，同名不同摘要不能当原文件', () => {
  // 同名但摘要不同的新内容需要重新占用空间；先结算已回执的旧内容
  const room = new QuarantineDesk({
    ...structuredClone(records),
    consumers: records.consumers.filter((record) => record.id !== 'job-2'),
  });
  room.receive('stick-a', { at: 15 });
  const old = room.release('job-1', 'hash-a', { at: 16 });
  room.receipt(old.id, { at: 17 });
  assert.deepEqual(room.reclaimClosed({ at: 18 }).items, [old.item.id]);
  assert.equal(room.freeUnitsFor('dock-5'), 1);
  const changed = room.reconnect('stick-a', {
    at: 19,
    reading: [{ id: 'read-a', name: 'lot.csv', digest: 'hash-new', type: 'measurement', size_units: 1 }],
  });
  assert.equal(changed.files[0].proposal, 'different-content');
  assert.throws(
    () => room.resolveReconnect(changed.receipt, 'lot.csv', 'original', { at: 20 }),
    /摘要与原文件不同/,
  );
  const item = room.resolveReconnect(changed.receipt, 'lot.csv', 'new-version', { at: 21, note: '新批次' });
  assert.equal(item.identity.result, 'new-version');
  assert.equal(item.identity.previous, 'item-3');
  assert.equal(item.source.received_at, 21);
  assert.equal(item.file.digest, 'hash-new');
  assert.equal(item.file.name, 'lot.csv');
  // 新版本不继承旧版本的扫描结论
  assert.equal(item.scan, null);
  assert.equal(item.stage, 'quarantined');

  // 本次读到原内容：只能确认为原文件
  const same = room.reconnect('stick-a', {
    at: 22,
    reading: [{ id: 'read-a2', name: 'lot.csv', digest: 'hash-a', type: 'measurement', size_units: 1 }],
  });
  assert.equal(same.files[0].proposal, 'same-content');
  assert.throws(
    () => room.resolveReconnect(same.receipt, 'lot.csv', 'new-version', { at: 23 }),
    /不能作为新版本/,
  );
});

test('规则更新前未导入的留在隔离区，已导入的保留并交下游复核', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  frame.confirm({ id: 'cc', digest: 'hash-c', coverage: 'whole', evidence: 'e', at: 20 });
  const delivery = frame.release('job-1', 'hash-c', { at: 21 });
  const outcome = frame.applyChange('change', 60);
  assert.deepEqual(outcome.affected, ['hash-c']);
  assert.equal(frame.activePolicy, 'p2');

  const imported = frame.items.get(delivery.item.id);
  assert.equal(imported.imported, true);
  assert.equal(imported.review.code, 'rule-change');
  assert.equal(imported.review.open, true);
  assert.equal(frame.checkDelivery(delivery.id).review.code, 'rule-change');
  const refs = frame.references('job-1');
  assert.equal(refs.find((entry) => entry.digest === 'hash-c').status, 'review');

  // 尚未导入的同一摘要新条目被挡在隔离区
  const fresh = desk();
  const second = structuredClone(records);
  second.intake.push({ id: 'file-c2', name: 'recheck.csv', digest: 'hash-c', type: 'measurement', size_units: 1 });
  second.intake.find((record) => record.id === 'stick-a').files.push('file-c2');
  second.consumers.find((record) => record.id === 'limits').retained_units = 5;
  const later = new QuarantineDesk({ ...second, now: 60 });
  later.receive('stick-a', { at: 61 });
  const blocked = later.items.get('item-4');
  assert.equal(blocked.stage, 'quarantined');
  assert.equal(blocked.block.code, 'rule-change');
  const before = later.items.get('item-3');
  assert.equal(before.stage, 'quarantined');
  assert.equal(before.imported, false);
});

test('扫描报告缺覆盖时未导入的留在隔离区，已导入的交下游复核且不回收', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const check = frame.confirm({ id: 'cc', digest: 'hash-c', coverage: 'whole', evidence: 'e', at: 20 });
  const delivery = frame.release('job-1', 'hash-c', { at: 21 });
  frame.reportCoverageGap('hash-c', { at: 22, reason: '报告缺后段' });
  assert.equal(frame.items.get(delivery.item.id).review.code, 'coverage-gap');
  assert.equal(frame.checkDelivery(delivery.id).review.code, 'coverage-gap');
  assert.equal(frame.retainedUnits(), 3);
  assert.deepEqual(frame.reclaimClosed({ at: 23 }).items, []);
  assert.throws(() => frame.release('job-2', 'hash-c', { at: 24 }), /未获准/);
  const itemView = frame.itemView(frame.items.get(check.items[0].id));
  assert.equal(itemView.content_retained, true);
});

test('复核完成后恢复可办理，未导入的条目可重新释放', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  frame.reportCoverageGap('hash-a', { at: 16 });
  assert.throws(() => frame.release('job-1', 'hash-a', { at: 17 }), /缺少覆盖/);
  const outcome = frame.resolveReview('item-1', { at: 18, note: '已补扫' });
  assert.equal(outcome.length, 1);
  assert.equal(outcome[0].stage, 'ready');
  assert.equal(outcome[0].review_resolution, '已补扫');
  assert.equal(frame.items.get('item-1').block, null);
  const delivery = frame.release('job-1', 'hash-a', { at: 19 });
  assert.equal(delivery.status, 'pending');
});

test('下游回执未回时不能回收，也不能把同名新文件当成原文件', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const first = frame.release('job-1', 'hash-a', { at: 16 });
  frame.reclaimClosed({ at: 17 });
  assert.equal(frame.items.get(first.item.id).contentRetained, true);

  const changed = structuredClone(records);
  changed.intake = changed.intake.map((record) => (
    record.id === 'file-a' ? { ...record, digest: 'hash-new' } : record
  ));
  changed.checks.push({
    id: 'scan-new', session: 'dock-5', policy: 'p1', digest: 'hash-new', coverage: 'whole', status: 'clear',
  });
  const other = new QuarantineDesk(changed);
  other.receive('stick-a', { at: 15 });
  const check = other.reconnect('stick-a', { at: 16 });
  assert.throws(
    () => other.resolveReconnect(check.receipt, 'readme', 'new-version', { at: 17 }),
    /不能作为新版本/,
  );
});

test('资料不含可执行内容', () => {
  const dirty = structuredClone(records);
  dirty.intake[1] = { ...dirty.intake[1], payload: 'PAYLOAD' };
  assert.throws(() => new QuarantineDesk(dirty), /可执行或原始内容/);
  assert.throws(
    () => assertInert({ id: 'sample', content: 'x' }),
    /可执行或原始内容/,
  );
});

test('演练全程可审计，事件保留时间顺序', () => {
  const frame = desk();
  frame.receive('stick-a', { at: 15 });
  const delivery = frame.release('job-1', 'hash-a', { at: 16 });
  frame.receipt(delivery.id, { at: 20 });
  frame.reclaimClosed({ at: 21 });
  const audit = frame.audit();
  assert.deepEqual(audit.events.map((event) => event.type), ['receive', 'release', 'receipt', 'reclaim']);
  assert.equal(audit.deliveries.length, 1);
  const item = audit.items.find((entry) => entry.id === delivery.item.id);
  // job-2 仍可领取同摘要，因此内容暂不回收，但条目已回执结案
  assert.equal(item.stage, 'closed');
  assert.equal(item.content_retained, true);
  assert.equal(item.file.digest, 'hash-a');
  assert.equal(item.source.media, 'stick-a');
  assert.deepEqual(audit.items.find((entry) => entry.id === 'item-2').block.code, 'no-scan');
  assert.equal(audit.changes[0].applied, false);
  assert.equal(audit.recheck && Object.keys(audit.recheck).length, 0);
});
