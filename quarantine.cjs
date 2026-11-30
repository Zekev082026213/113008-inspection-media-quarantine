'use strict';

const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { readSource } = require('./inventory.cjs');

/**
 * 本地演练用的隔离读取台。
 *
 * 只有合成摘要和洁净性事实，没有可执行内容。关键约束：
 * - 扫描事实按摘要和读取会话关联，文件名、目录或打包方式不参与关联；
 * - 一件介质可以包含检测数据、现场诊断和来源不明文件，逐个文件判断；
 * - 释放（交付下游）与回执分开记录，回执只更新原交付；
 * - 留存空间按内容单位计算；未回执的交付、仍可被委托领取的条目保留可核内容；
 * - 回收只释放内容，条目、交付、来源和历史引用仍可核对。
 */

const PURPOSE_TYPES = {
  quality: new Set(['measurement']),
  diagnostic: new Set(['diagnostic']),
};

const INERT_FIELDS = new Set(['bytes', 'content', 'payload', 'base64', 'executable', 'code', 'script']);

function assertInert(record) {
  for (const field of Object.keys(record ?? {})) {
    if (INERT_FIELDS.has(field)) {
      throw new Error(`资料 ${record.id} 含可执行或原始内容字段 ${field}，演练只接受合成摘要`);
    }
  }
}

const SCAN_RANK = { whole: 0, partial: 1 };

function copy(value) {
  return structuredClone(value);
}

function text(value, label) {
  if (typeof value !== 'string' || !value) throw new Error(`${label} 必须是非空字符串`);
  return value;
}

function integer(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} 必须是非负整数`);
  return value;
}

function loadRecords(directory) {
  const records = {};
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.json')).sort()) {
    records[name.slice(0, -5)] = readSource(join(directory, name));
  }
  if (!Array.isArray(records.intake) || !Array.isArray(records.checks) || !Array.isArray(records.consumers)) {
    throw new Error('资料目录需要 intake.json、checks.json 和 consumers.json');
  }
  return records;
}

class QuarantineDesk {
  constructor({
    intake = [], checks = [], consumers = [], confirmations = [], now = 0,
  } = {}) {
    this.now = integer(now, 'now');
    this.events = [];
    this.media = new Map();
    this.fileTypes = new Map();
    this.scans = new Map();
    this.changes = new Map();
    this.jobs = new Map();
    this.limits = new Map();
    this.archivedDeliveries = new Map();
    this.confirmations = new Map();
    this.items = new Map();
    this.receipts = new Map();
    this.deliveries = new Map();
    this.deliveryByKey = new Map();
    this.recheck = new Map();
    this.itemSeq = 0;
    this.deliverySeq = 0;
    this.receiptSeq = 0;
    this.activePolicy = null;

    for (const record of intake) {
      const id = text(record?.id, 'intake 编号');
      assertInert(record);
      if (Array.isArray(record.files)) {
        if (this.media.has(id)) throw new Error(`重复的介质编号 ${id}`);
        this.media.set(id, { ...record });
      } else {
        if (this.fileTypes.has(id)) throw new Error(`重复的文件编号 ${id}`);
        text(record.name, `${id} 的文件名`);
        text(record.digest, `${id} 的摘要`);
        text(record.type, `${id} 的文件类型`);
        integer(record.size_units ?? 1, `${id} 的大小`);
        this.fileTypes.set(id, { size_units: 1, ...record });
      }
    }
    for (const media of this.media.values()) {
      media.session = text(media.session, `${media.id} 的读取会话`);
      media.purpose = text(media.purpose, `${media.id} 的用途`);
      if (!Array.isArray(media.files) || media.files.length === 0) {
        throw new Error(`${media.id} 没有文件清单`);
      }
      for (const fileId of media.files) {
        if (!this.fileTypes.has(fileId)) throw new Error(`${media.id} 引用了未登记文件 ${fileId}`);
      }
    }

    for (const record of checks) {
      const id = text(record?.id, 'checks 编号');
      assertInert(record);
      if (Array.isArray(record.requires_recheck)) {
        integer(record.at, `${id} 的生效时间`);
        text(record.active, `${id} 的新政策`);
        this.changes.set(id, { ...record, applied: false, appliedAt: null });
      } else {
        text(record.session, `${id} 的读取会话`);
        text(record.policy, `${id} 的政策`);
        text(record.digest, `${id} 的摘要`);
        if (!['whole', 'partial'].includes(record.coverage)) {
          throw new Error(`${id} 的扫描范围无效`);
        }
        text(record.status, `${id} 的扫描状态`);
        if (this.scans.has(id)) throw new Error(`重复的扫描编号 ${id}`);
        this.scans.set(id, { ...record });
      }
    }
    this.activePolicy = this.scans.size > 0 ? [...this.scans.values()][0].policy : null;

    for (const record of consumers) {
      const id = text(record?.id, 'consumers 编号');
      assertInert(record);
      if (Array.isArray(record.allowed) && record.purpose) {
        for (const digest of record.allowed) text(digest, `${id} 的引用摘要`);
        this.jobs.set(id, { ...record, allowed: [...record.allowed] });
      } else if (record.dock !== undefined) {
        integer(record.retained_units, `${id} 的留存单位`);
        this.limits.set(record.dock, record.retained_units);
      } else if (record.job && record.digest) {
        this.archivedDeliveries.set(id, {
          id,
          jobId: record.job,
          digest: record.digest,
          status: 'acknowledged',
          archived: true,
          created_at: null,
          imported_at: integer(record.imported_at, `${id} 的导入时间`),
          ack_at: integer(record.imported_at, `${id} 的导入时间`),
          ack: { accepted: true, at: record.imported_at, note: '历史登记' },
          itemId: null,
          source: null,
          review: null,
        });
      } else {
        throw new Error(`无法识别 consumers 记录 ${id}`);
      }
    }

    for (const record of confirmations) this.addConfirmation(record);
    this.sync();
  }

  log(type, detail) {
    this.events.push({ type, at: this.now, ...detail });
  }

  sync(at) {
    if (at !== undefined) {
      integer(at, '操作时间');
      if (at > this.now) this.now = at;
    }
    for (const change of this.changes.values()) {
      if (!change.applied && this.now >= change.at) this.applyChange(change.id, change.at);
    }
    this.refresh();
  }

  limitFor(session) {
    return this.limits.get(session) ?? Number.POSITIVE_INFINITY;
  }

  retainedUnits(session = null) {
    let total = 0;
    for (const item of this.items.values()) {
      if (item.contentRetained && (session === null || item.source.session === session)) {
        total += item.file.size_units;
      }
    }
    return total;
  }

  /**
   * 扫描事实缺失或报告缺覆盖时，内容仍占着隔离区的可核位置，但不计入可释放内容。
   * 这样既保留可核内容，又不让它冒充足额空间接收新介质。
   */
  heldUnits(session = null) {
    let total = 0;
    for (const item of this.items.values()) {
      if (item.contentRetained
        && item.block?.code !== 'reclaimed'
        && (session === null || item.source.session === session)) {
        total += item.file.size_units;
      }
    }
    return total;
  }

  freeUnitsFor(session) {
    return this.limitFor(session) - this.heldUnits(session);
  }

  selectScan(digest, session) {
    const matches = [...this.scans.values()]
      .filter((scan) => scan.digest === digest && scan.session === session)
      .sort((left, right) => SCAN_RANK[left.coverage] - SCAN_RANK[right.coverage]);
    return matches[0] ?? null;
  }

  confirmationFor(digest, mediaId) {
    return [...this.confirmations.values()]
      .filter((entry) => entry.digest === digest
        && (entry.media === undefined || entry.media === mediaId)
        && entry.coverage === 'whole'
        && entry.evidence
        && entry.at <= this.now)
      .sort((left, right) => right.at - left.at)[0] ?? null;
  }

  evaluate(item) {
    const scan = this.selectScan(item.file.digest, item.source.session);
    const confirmation = this.confirmationFor(item.file.digest, item.source.media);
    const rule = this.recheck.get(item.file.digest);
    let block = null;
    if (rule) {
      block = { code: rule.code, detail: rule.detail, change: rule.changeId ?? null };
    } else if (!scan) {
      block = { code: 'no-scan', detail: '本读取会话没有该摘要的扫描事实' };
    } else if (scan.status !== 'clear') {
      block = { code: 'scan-status', detail: `扫描状态为 ${scan.status}`, scan: scan.id };
    } else if (scan.coverage !== 'whole' && !confirmation) {
      block = {
        code: 'coverage-partial',
        detail: '扫描只覆盖前段，需完整扫描或完整内容的独立登记确认',
        scan: scan.id,
      };
    }
    item.scan = scan?.id ?? null;
    item.confirmation = confirmation?.id ?? null;
    item.block = item.contentRetained ? block : {
      code: 'reclaimed',
      detail: '内容已回收，仅保留记录',
    };
    item.stage = this.stageOf(item);
    return item;
  }

  stageOf(item) {
    if (!item.contentRetained) return 'reclaimed';
    if (!item.imported) return item.block ? 'quarantined' : 'ready';
    if (item.deliveries.some((id) => this.deliveries.get(id).status === 'rejected')) {
      return 'rejected';
    }
    if (item.deliveries.some((id) => this.deliveries.get(id).status === 'pending')) {
      return 'awaiting-receipt';
    }
    if (item.deliveries.length > 0) return 'closed';
    return 'imported';
  }

  refresh() {
    for (const item of this.items.values()) this.evaluate(item);
  }

  itemView(item) {
    return copy({
      id: item.id,
      source: item.source,
      purpose: item.purpose,
      file: item.file,
      stage: item.stage,
      block: item.block,
      scan: item.scan,
      confirmation: item.confirmation,
      imported: item.imported,
      imported_at: item.importedAt,
      content_retained: item.contentRetained,
      reclaimed_at: item.reclaimedAt,
      deliveries: item.deliveries.map((id) => this.deliveries.get(id)?.id ?? id),
      review: item.review,
      identity: item.identity,
    });
  }

  deliveryView(delivery) {
    const item = delivery.itemId ? this.items.get(delivery.itemId) : null;
    return copy({
      id: delivery.id,
      job: delivery.jobId,
      digest: delivery.digest,
      status: delivery.status,
      archived: delivery.archived ?? false,
      source: delivery.source,
      created_at: delivery.created_at,
      imported_at: delivery.imported_at,
      ack_at: delivery.ack_at,
      ack: delivery.ack,
      item: item ? {
        id: item.id,
        stage: item.stage,
        name: item.file.name,
        digest: item.file.digest,
        type: item.file.type,
        content_retained: item.contentRetained,
        review: item.review,
      } : null,
      result: copy(delivery.result ?? (item ? {
        name: item.file.name,
        digest: item.file.digest,
        type: item.file.type,
        source: item.source,
      } : { name: delivery.name ?? null, digest: delivery.digest, source: delivery.source })),
      review: delivery.review,
    });
  }

  /**
   * 同名文件按摘要找同内容条目；没有同内容时退回最近一次同名条目，
   * 用来提示“同名但内容不同”，绝不把后者当作同一份内容。
   */
  identityMatch(mediaId, name, digest) {
    const sameName = [...this.items.values()]
      .filter((entry) => entry.source.media === mediaId && entry.file.name === name);
    const sameContent = sameName.filter((entry) => entry.file.digest === digest).at(-1) ?? null;
    return { previous: sameContent ?? sameName.at(-1) ?? null, sameContent };
  }

  checkSpace(media, files) {
    const needed = files.reduce((sum, file) => sum + file.size_units, 0);
    const free = this.freeUnitsFor(media.session);
    if (needed > free) {
      const error = new Error(
        `留存空间不足：本次需要 ${needed} 单位，可用 ${free} 单位；请先回收已结案条目的内容`,
      );
      error.details = { needed, free, retained: this.retainedUnits(media.session) };
      error.code = 'no-space';
      throw error;
    }
  }

  newItem(media, file, packageName, identity) {
    const item = {
      id: `item-${++this.itemSeq}`,
      source: {
        media: media.id,
        device: media.device,
        session: media.session,
        purpose: media.purpose,
        package: packageName,
        received_at: this.now,
      },
      purpose: media.purpose,
      file: {
        id: file.id,
        name: file.name,
        digest: file.digest,
        type: file.type,
        size_units: file.size_units,
      },
      contentRetained: true,
      reclaimedAt: null,
      reclaimReason: null,
      imported: false,
      importedAt: null,
      deliveries: [],
      review: null,
      identity,
      block: null,
      stage: 'held',
      scan: null,
      confirmation: null,
    };
    this.items.set(item.id, item);
    this.evaluate(item);
    return item;
  }

  receive(mediaId, { at } = {}) {
    this.sync(at);
    const media = this.media.get(mediaId);
    if (!media) throw new Error(`没有介质 ${mediaId}`);
    if (!this.activePolicy) throw new Error('没有适用的扫描政策，不能释放隔离内容');
    const files = media.files.map((fileId) => this.fileTypes.get(fileId));
    // 只有上一批里没有该文件名时才是真正的新文件。
    // 同名同摘要也只能视为原文件内容再次到达，必须经重新接入核实，不能直接再收一批。
    const names = new Set(this.items.values()
      .filter((entry) => entry.source.media === mediaId)
      .map((entry) => entry.file.name));
    const repeated = files
      .map((file) => ({ file, previous: this.identityMatch(mediaId, file.name, file.digest) }))
      .filter(({ file, previous }) => previous.previous);
    if (repeated.length > 0) {
      const error = new Error(
        `${repeated[0].file.name} 已在该介质登记过；重新接入要核实是原文件还是同名新版本，不能自动关联`,
      );
      error.code = 'identity-conflict';
      error.details = repeated.map(({ file, previous }) => ({
        name: file.name,
        digest: file.digest,
        previous: previous.previous.id,
        previous_digest: previous.previous.file.digest,
      }));
      throw error;
    }
    this.checkSpace(media, files);

    const receiptId = `receive-${++this.receiptSeq}`;
    const identities = [];
    const itemIds = [];
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const packageName = media.package?.[index] ?? file.name;
      const identity = {
        result: 'first-seen',
        previous: null,
        previous_digest: null,
        package: packageName,
      };
      const item = this.newItem(media, file, packageName, identity);
      identities.push({ file: file.id, name: file.name, digest: file.digest, ...identity });
      itemIds.push(item.id);
    }

    this.receipts.set(receiptId, {
      id: receiptId,
      kind: 'intake',
      media: mediaId,
      session: media.session,
      device: media.device,
      purpose: media.purpose,
      at: this.now,
      items: itemIds,
      identities,
    });
    this.log('receive', { receipt: receiptId, media: mediaId, items: itemIds });
    return {
      receipt: receiptId,
      media: mediaId,
      session: media.session,
      items: itemIds.map((id) => this.itemView(this.items.get(id))),
      identities,
      retained_units: this.retainedUnits(),
      free_units: this.freeUnitsFor(media.session),
    };
  }

  /**
   * 重新接入同一介质：只核对身份，不自动建条目、不自动关联上次扫描。
   * 同名文件必须给出“原文件”或“新版本”的核实结论后，才按该结论继续办理。
   */
  /**
   * 重新接入同一介质：只登记本次读到的内容并核对身份，不自动建条目、不自动关联上次扫描。
   * `reading` 可给出本次实际读到的文件（默认用登记清单），因此同名文件内容变了也能如实核对。
   */
  reconnect(mediaId, { at, reading } = {}) {
    this.sync(at);
    const media = this.media.get(mediaId);
    if (!media) throw new Error(`没有介质 ${mediaId}`);
    const observed = reading ?? media.files.map((fileId, index) => ({
      ...this.fileTypes.get(fileId),
      package: media.package?.[index] ?? this.fileTypes.get(fileId).name,
    }));
    if (!Array.isArray(observed) || observed.length === 0) throw new Error(`${mediaId} 没有可核对的读取范围`);
    const receiptId = `reconnect-${++this.receiptSeq}`;
    const files = observed.map((entry) => {
      const file = {
        id: text(entry.id ?? `read-${entry.name}`, '读取文件编号'),
        name: text(entry.name, '读取文件名'),
        digest: text(entry.digest, '读取摘要'),
        type: text(entry.type ?? 'unknown', '读取文件类型'),
        size_units: integer(entry.size_units ?? 1, '读取文件大小'),
      };
      assertInert(entry);
      const packageName = entry.package ?? file.name;
      const { previous, sameContent } = this.identityMatch(mediaId, file.name, file.digest);
      let proposal = 'new-file';
      if (previous) proposal = sameContent ? 'same-content' : 'different-content';
      return {
        file,
        name: file.name,
        digest: file.digest,
        package: packageName,
        previous: previous?.id ?? null,
        previous_digest: previous?.file.digest ?? null,
        same_content_entry: sameContent?.id ?? null,
        proposal,
        decision: null,
      };
    });
    this.receipts.set(receiptId, {
      id: receiptId,
      kind: 'reconnect',
      media: mediaId,
      session: media.session,
      at: this.now,
      files,
      items: [],
      identities: [],
    });
    this.log('reconnect', { receipt: receiptId, media: mediaId });
    return copy({ receipt: receiptId, media: mediaId, files, note: '需分别核实原文件或同名新版本' });
  }

  /**
   * 对重新接入的核对结果作结论：
   * - original：确认为原文件内容，仅记录再次核对，不再占用内容空间；
   * - new-version：确认为同名新版本，单独登记并保留上一版本作为历史。
   * 选择器可用文件名、摘要或本次读取编号；同名文件有多份时必须用摘要或编号。
   */
  resolveReconnect(receiptId, selector, decision, { at, note = null } = {}) {
    this.sync(at);
    const receipt = this.receipts.get(receiptId);
    if (!receipt || receipt.kind !== 'reconnect') throw new Error(`没有重新接入核对 ${receiptId}`);
    if (!['original', 'new-version'].includes(decision)) {
      throw new Error('核实结论只能是 original 或 new-version');
    }
    const matches = receipt.files.filter((file) => file.name === selector
      || file.digest === selector
      || file.file.id === selector);
    if (matches.length === 0) throw new Error(`核对 ${receiptId} 没有 ${selector}`);
    if (matches.length > 1) {
      throw new Error(`${selector} 在本次核对中有 ${matches.length} 份同名文件，请用摘要或读取编号指定`);
    }
    const [entry] = matches;
    if (entry.decision) throw new Error(`${entry.name} 已核实为 ${entry.decision}，不能重复结论`);
    const media = this.media.get(receipt.media);
    const file = entry.file;
    const { previous, sameContent } = this.identityMatch(receipt.media, entry.name, file.digest);
    const sameDigest = Boolean(sameContent);

    if (decision === 'original') {
      if (!sameDigest) {
        throw new Error(`${entry.name} 摘要与原文件不同，不能确认为原文件；应作为同名新版本单独登记`);
      }
      entry.decision = 'original';
      sameContent.identity = { ...sameContent.identity, reread: receiptId, reread_at: this.now };
      this.log('reconnect-original', { receipt: receiptId, media: receipt.media, item: sameContent.id, note });
      return this.itemView(sameContent);
    }

    if (sameDigest) {
      throw new Error(`${entry.name} 摘要与原文件相同，不能作为新版本；应确认为原文件`);
    }
    this.checkSpace(media, [file]);
    const identity = {
      result: 'new-version',
      previous: previous?.id ?? null,
      previous_digest: previous?.file.digest ?? null,
      package: entry.package,
      verified_by: receiptId,
      note,
    };
    const item = this.newItem(media, file, entry.package, identity);
    entry.decision = 'new-version';
    entry.item = item.id;
    this.log('reconnect-new-version', {
      receipt: receiptId,
      media: receipt.media,
      item: item.id,
      previous: previous?.id ?? null,
      note,
    });
    return this.itemView(item);
  }

  identityReport(receiptId) {
    const receipt = this.receipts.get(receiptId);
    if (!receipt) throw new Error(`没有接收记录 ${receiptId}`);
    return copy(receipt.files ?? receipt.identities);
  }

  addConfirmation(record) {
    const id = text(record?.id, '确认编号');
    assertInert(record);
    if (this.confirmations.has(id)) throw new Error(`重复的确认编号 ${id}`);
    text(record.digest, `${id} 的摘要`);
    if (record.coverage !== 'whole') {
      throw new Error(`${id} 的确认范围无效：只有独立完整覆盖的证据可以补足前段扫描`);
    }
    if (typeof record.evidence !== 'string' || !record.evidence) {
      throw new Error(`${id} 缺少独立登记证据`);
    }
    if (record.media !== undefined) text(record.media, `${id} 的介质`);
    const at = integer(record.at ?? this.now, `${id} 的确认时间`);
    const entry = {
      id,
      digest: record.digest,
      media: record.media,
      coverage: record.coverage,
      evidence: record.evidence,
      at,
      note: record.note ?? null,
      applied: false,
    };
    this.confirmations.set(id, entry);
    return entry;
  }

  confirm(record) {
    this.sync(record?.at);
    const entry = this.addConfirmation(record);
    const affected = [...this.items.values()]
      .filter((item) => item.file.digest === entry.digest
        && (entry.media === undefined || item.source.media === entry.media))
      .map((item) => item.id);
    entry.applied = true;
    this.refresh();
    this.log('confirm', { confirmation: entry.id, digest: entry.digest, affected });
    return { confirmation: entry.id, affected, items: affected.map((id) => this.itemView(this.items.get(id))) };
  }

  typeAllowed(job, item) {
    const types = PURPOSE_TYPES[job.purpose];
    return item.purpose === job.purpose && Boolean(types && types.has(item.file.type));
  }

  candidates(job, digest) {
    return [...this.items.values()].filter((item) => item.file.digest === digest
      && item.contentRetained
      && !item.block
      && !item.review?.open
      && this.typeAllowed(job, item));
  }

  reasonFor(job, digest) {
    const sameDigest = [...this.items.values()].filter((item) => item.file.digest === digest);
    if (sameDigest.length === 0) {
      return { code: 'not-received', detail: '隔离区没有该摘要的可核内容' };
    }
    const visible = sameDigest.filter((item) => this.typeAllowed(job, item));
    if (visible.length === 0) {
      return { code: 'purpose-type', detail: '文件用途或类型不符合本次用途' };
    }
    const review = visible.find((item) => item.review?.open);
    if (review) return { code: 'review', detail: review.review.detail, item: review.id };
    const blocked = visible.find((item) => item.block && item.contentRetained);
    if (blocked) return { ...blocked.block, item: blocked.id };
    if (visible.every((item) => !item.contentRetained)) {
      return { code: 'content-reclaimed', detail: '内容已回收，仅保留历史记录和引用' };
    }
    return { code: 'unavailable', detail: '没有可释放的条目' };
  }

  release(jobId, digest, { at } = {}) {
    this.sync(at);
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`没有下游委托 ${jobId}`);
    if (!job.allowed.includes(digest)) {
      throw new Error(`${jobId} 未获准引用 ${digest}`);
    }
    const key = `${jobId}\u0000${digest}`;
    if (this.deliveryByKey.has(key)) {
      const existing = this.deliveryByKey.get(key);
      throw new Error(
        `已有交付 ${existing.id}（${existing.status}），请核对原交付，不能通过重试重复入库`,
      );
    }
    const reviewItem = [...this.items.values()].find((item) => item.file.digest === digest
      && item.review?.open
      && this.typeAllowed(job, item));
    if (reviewItem) {
      const error = new Error(`不能释放 ${digest}：${reviewItem.review.detail}`);
      error.details = { code: 'review', item: reviewItem.id, detail: reviewItem.review.detail };
      throw error;
    }
    const item = this.candidates(job, digest)
      .sort((left, right) => left.id.localeCompare(right.id, 'en', { numeric: true }))[0];
    if (!item) {
      const reason = this.reasonFor(job, digest);
      const error = new Error(`不能释放 ${digest}：${reason.detail}`);
      error.details = reason;
      throw error;
    }

    const delivery = {
      id: `delivery-${++this.deliverySeq}`,
      jobId,
      digest,
      itemId: item.id,
      name: item.file.name,
      status: 'pending',
      source: copy(item.source),
      identity: copy(item.identity),
      created_at: this.now,
      imported_at: this.now,
      ack_at: null,
      ack: null,
      review: item.review?.open ? copy(item.review) : null,
      archived: false,
    };
    delivery.result = {
      name: item.file.name,
      digest: item.file.digest,
      type: item.file.type,
      source: copy(item.source),
      identity: copy(item.identity),
      scan: item.scan,
      confirmation: item.confirmation,
    };
    this.deliveries.set(delivery.id, delivery);
    this.deliveryByKey.set(key, delivery);
    item.deliveries.push(delivery.id);
    if (!item.imported) {
      item.imported = true;
      item.importedAt = this.now;
    }
    this.refresh();
    this.log('release', {
      delivery: delivery.id, job: jobId, digest, item: item.id, content_retained: item.contentRetained,
    });
    return this.deliveryView(delivery);
  }

  claim(jobId, digest, options) {
    return this.release(jobId, digest, options);
  }

  receipt(deliveryId, { at, accepted = true, note = null } = {}) {
    this.sync(at);
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery) throw new Error(`没有交付 ${deliveryId}`);
    if (delivery.status !== 'pending') {
      throw new Error(`交付 ${deliveryId} 已是 ${delivery.status}，请核对原交付`);
    }
    delivery.status = accepted ? 'acknowledged' : 'rejected';
    delivery.ack = { accepted, at: this.now, note };
    delivery.ack_at = this.now;
    if (accepted && delivery.itemId) {
      const item = this.items.get(delivery.itemId);
      item.closedAt = item.deliveries.every((id) => this.deliveries.get(id).status === 'acknowledged')
        ? this.now : item.closedAt ?? null;
    }
    this.refresh();
    this.log('receipt', { delivery: deliveryId, accepted, job: delivery.jobId, digest: delivery.digest });
    return this.deliveryView(delivery);
  }

  checkDelivery(deliveryId) {
    const delivery = this.deliveries.get(deliveryId) ?? this.archivedDeliveries.get(deliveryId);
    if (!delivery) throw new Error(`没有交付 ${deliveryId}`);
    return this.deliveryView(delivery);
  }

  history(jobId) {
    const live = [...this.deliveries.values()]
      .filter((delivery) => delivery.jobId === jobId)
      .map((delivery) => this.deliveryView(delivery));
    const archived = [...this.archivedDeliveries.values()]
      .filter((delivery) => delivery.jobId === jobId)
      .map((delivery) => this.deliveryView(delivery));
    return [...archived, ...live]
      .sort((left, right) => (left.created_at ?? left.imported_at) - (right.created_at ?? right.imported_at));
  }

  references(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`没有下游委托 ${jobId}`);
    const all = [...this.archivedDeliveries.values(), ...this.deliveries.values()]
      .filter((delivery) => delivery.jobId === jobId);
    return job.allowed.map((digest) => {
      const existing = all
        .filter((delivery) => delivery.digest === digest)
        .sort((left, right) => (left.created_at ?? left.imported_at)
          - (right.created_at ?? right.imported_at))
        .at(-1) ?? null;
      const review = this.recheck.get(digest);
      const hasOpenReview = [...this.items.values()].some((item) => item.file.digest === digest
        && item.review?.open
        && this.typeAllowed(job, item));
      if (review && review.code === 'rule-change' && hasOpenReview) {
        const base = existing ? this.deliveryView(existing) : null;
        return {
          digest,
          status: 'review',
          delivery: existing?.id ?? null,
          detail: `${review.detail}；已导入记录保留并交下游复核`,
          result: base,
        };
      }
      if (existing) {
        return {
          digest,
          status: existing.status,
          delivery: existing.id,
          detail: existing.status === 'acknowledged'
            ? '回执已确认，请核对原交付，不重复领取'
            : '本委托已有交付，回执前不得重复领取',
          result: this.deliveryView(existing),
        };
      }
      const available = this.candidates(job, digest).length > 0;
      if (available) return { digest, status: 'claimable', delivery: null, detail: '可领取' };
      const reason = this.reasonFor(job, digest);
      return {
        digest,
        status: reason.code,
        delivery: null,
        detail: reason.detail,
        result: null,
      };
    });
  }

  viewForJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`没有下游委托 ${jobId}`);
    return {
      job: jobId,
      purpose: job.purpose,
      references: this.references(jobId),
      results: this.history(jobId),
    };
  }

  /**
   * 是否还有委托能领取该摘要：引用获准、用途类型相符，且本委托尚无交付。
   * 只要还有这样的引用，内容就不能回收。
   */
  hasOutstandingReference(item) {
    for (const job of this.jobs.values()) {
      if (!job.allowed.includes(item.file.digest) || !this.typeAllowed(job, item)) continue;
      const delivered = [...this.deliveries.values()]
        .some((delivery) => delivery.jobId === job.id && delivery.digest === item.file.digest);
      if (!delivered) return job.id;
    }
    return null;
  }

  reclaimClosed({ at } = {}) {
    this.sync(at);
    const reclaimed = [];
    const kept = [];
    let freedUnits = 0;
    for (const item of this.items.values()) {
      if (!item.contentRetained) continue;
      const delivered = item.deliveries.length > 0;
      const closed = delivered
        && item.deliveries.every((id) => this.deliveries.get(id).status === 'acknowledged');
      if (!closed) continue;
      const outstanding = this.hasOutstandingReference(item);
      if (outstanding) {
        kept.push({ item: item.id, reason: 'claimable-reference', job: outstanding });
        continue;
      }
      item.contentRetained = false;
      item.reclaimedAt = this.now;
      item.reclaimReason = 'closed';
      reclaimed.push(item.id);
      freedUnits += item.file.size_units;
      this.evaluate(item);
    }
    this.log('reclaim', { items: reclaimed, freed_units: freedUnits, kept });
    return {
      items: reclaimed,
      kept,
      freed_units: freedUnits,
      retained_units: this.retainedUnits(),
      held_units: this.heldUnits(),
    };
  }

  markAffected(digest, { code, detail, changeId = null }) {
    this.recheck.set(digest, { code, detail, changeId });
    for (const item of this.items.values()) {
      if (item.file.digest !== digest) continue;
      if (item.imported) {
        item.review = {
          code,
          detail,
          change: changeId,
          at: this.now,
          open: true,
        };
        for (const deliveryId of item.deliveries) {
          const delivery = this.deliveries.get(deliveryId);
          if (delivery && delivery.status !== 'rejected') {
            delivery.review = { ...item.review };
          }
        }
      }
    }
    this.refresh();
  }

  applyChange(changeId, at) {
    const change = this.changes.get(changeId);
    if (!change) throw new Error(`没有规则更新 ${changeId}`);
    if (change.applied) return copy({ change: changeId, applied: true, already: true });
    if (at !== undefined) {
      integer(at, '规则生效时间');
      if (at > this.now) this.now = at;
    }
    change.applied = true;
    change.appliedAt = this.now;
    this.activePolicy = change.active;
    const affected = [];
    for (const digest of change.requires_recheck) {
      this.markAffected(digest, {
        code: 'rule-change',
        detail: `规则 ${changeId} 要求按 ${change.active} 复核`,
        changeId,
      });
      affected.push(digest);
    }
    this.log('rule-change', { change: changeId, active: change.active, affected });
    return copy({ change: changeId, active: change.active, affected, already: false });
  }

  reportCoverageGap(digest, { at, reason = '扫描报告缺少覆盖' } = {}) {
    this.sync(at);
    this.markAffected(text(digest, '摘要'), { code: 'coverage-gap', detail: reason });
    this.log('coverage-gap', { digest, reason });
    return this.referencesSummary(digest);
  }

  referencesSummary(digest) {
    return [...this.items.values()]
      .filter((item) => item.file.digest === digest)
      .map((item) => this.itemView(item));
  }

  /**
   * 撤销针对某摘要的规则/覆盖标记，不改动任何已导入记录或交付。
   * 适用于标记本身有误、或受影响内容全部还在隔离区的情形。
   */
  clearRecheck(digest, { at, note = null } = {}) {
    this.sync(at);
    if (!this.recheck.has(digest)) throw new Error(`摘要 ${digest} 没有待复核的规则标记`);
    this.recheck.delete(digest);
    this.refresh();
    this.log('clear-recheck', { digest, note });
    return this.referencesSummary(digest);
  }

  /**
   * 复核结论解除规则阻断。给了条目编号时只解除该条目并记下结论；
   * 未导入的条目没有复核标记，可按摘要直接解除。
   */
  resolveReview(itemId, { at, note = null } = {}) {
    this.sync(at);
    let digest = null;
    if (typeof itemId === 'string' && this.items.has(itemId)) {
      const item = this.items.get(itemId);
      if (item.review) {
        item.review = { ...item.review, open: false, resolved_at: this.now, resolution: note };
      }
      digest = item.file.digest;
    } else {
      digest = text(itemId, '待复核摘要');
    }
    if (!this.recheck.has(digest)) throw new Error(`摘要 ${digest} 没有待复核的规则标记`);
    this.recheck.delete(digest);
    const deliveryIds = typeof itemId === 'string' && this.items.has(itemId)
      ? this.items.get(itemId).deliveries : [];
    for (const deliveryId of deliveryIds) {
      const delivery = this.deliveries.get(deliveryId);
      if (delivery?.review) {
        delivery.review = {
          ...delivery.review,
          open: false,
          resolved_at: this.now,
          resolution: note,
        };
      }
    }
    this.refresh();
    const resolved = typeof itemId === 'string' && this.items.has(itemId)
      ? this.items.get(itemId) : null;
    if (resolved) resolved.resolution = note;
    this.log('resolve-review', { item: itemId, digest, note });
    return this.referencesSummary(digest).map((entry) => ({
      ...entry,
      review_resolution: entry.id === resolved?.id ? note : null,
    }));
  }

  audit() {
    return {
      now: this.now,
      active_policy: this.activePolicy,
      retained_units: this.retainedUnits(),
      events: copy(this.events),
      items: [...this.items.values()].map((item) => this.itemView(item)),
      deliveries: [...this.deliveries.values()].map((delivery) => this.deliveryView(delivery)),
      archived_deliveries: [...this.archivedDeliveries.values()].map((delivery) => this.deliveryView(delivery)),
      recheck: Object.fromEntries(this.recheck),
      changes: [...this.changes.values()].map((change) => copy(change)),
    };
  }
}

module.exports = { QuarantineDesk, loadRecords, PURPOSE_TYPES, copy, assertInert };
