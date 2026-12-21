/**
 * Editing the text read from an uploaded Shop info / knowledge document.
 * The repository, embeddings and file storage are in-memory fakes.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { IngestionService } from '../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../src/knowledge/knowledge.repository';

interface Row {
  id: string;
  hotelId: string;
  type: string;
  title: string;
  externalKey: string;
  version: number;
  active: boolean;
  status: string;
  failureReason: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const HOTEL = 'shop-1';
const KEY = 'doc-shop-policies';
const MODEL = 'fake-embed';
const FILE = {
  storageKey: `kb/${HOTEL}/${KEY}/v1.txt`,
  kind: 'markdown',
  mimeType: 'text/plain',
  extension: 'txt',
  fileName: 'policies.txt',
  size: 64,
};
const READ_TEXT = 'Exchange within 7 days of delivery. COD is available all over India.';
const EDITED = `${READ_TEXT}\nDelivery takes 3 to 5 working days.`;

type Where = Record<string, unknown>;

/** Enough of Prisma's `where` for promoteSource: equality, gt, lt, in, not. */
function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([field, rule]) => {
    const value = row[field];
    if (rule && typeof rule === 'object' && !Array.isArray(rule)) {
      const ops = rule as Record<string, unknown>;
      if ('gt' in ops && !((value as number) > (ops.gt as number))) return false;
      if ('lt' in ops && !((value as number) < (ops.lt as number))) return false;
      if ('in' in ops && !(ops.in as unknown[]).includes(value)) return false;
      if ('not' in ops && value === ops.not) return false;
      return true;
    }
    return value === rule;
  });
}

/**
 * An in-memory stand-in for the KB Prisma client, so the real
 * KnowledgeRepository.promoteSource runs against it. Deleting a source
 * deletes its chunks, as the foreign key's ON DELETE CASCADE does.
 */
function fakeKbClient(
  rows: Row[],
  jobRows: { sourceId: string; status: string }[],
  chunks: Map<string, string[]>,
) {
  const sources = {
    findUnique: ({ where }: { where: Where }) =>
      Promise.resolve(rows.find((row) => matches({ ...row }, where)) ?? null),
    findFirst: ({ where }: { where: Where }) =>
      Promise.resolve(rows.find((row) => matches({ ...row }, where)) ?? null),
    findMany: ({ where }: { where: Where }) =>
      Promise.resolve(rows.filter((row) => matches({ ...row }, where))),
    update: ({ where, data }: { where: Where; data: Partial<Row> }) => {
      const row = rows.find((r) => matches({ ...r }, where))!;
      Object.assign(row, data);
      return Promise.resolve(row);
    },
    deleteMany: ({ where }: { where: Where }) => {
      const gone = rows.filter((row) => matches({ ...row }, where));
      for (const row of gone) {
        rows.splice(rows.indexOf(row), 1);
        chunks.delete(row.id);
      }
      return Promise.resolve({ count: gone.length });
    },
  };
  const jobs = {
    deleteMany: ({ where }: { where: Where }) => {
      const gone = jobRows.filter((job) => matches({ ...job }, where));
      for (const job of gone) jobRows.splice(jobRows.indexOf(job), 1);
      return Promise.resolve({ count: gone.length });
    },
  };
  const client = {
    knowledgeSource: sources,
    knowledgeIngestionJob: jobs,
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(client),
  };
  return client;
}

function setup() {
  const rows: Row[] = [];
  const jobRows: { sourceId: string; status: string }[] = [];
  const jobs: string[] = [];
  const chunks = new Map<string, string[]>();
  const files = new Map<string, Buffer>([[FILE.storageKey, Buffer.from(READ_TEXT)]]);
  const fileReads: string[] = [];
  const removedFiles: string[] = [];
  let ids = 0;

  const realRepo = new KnowledgeRepository();
  Object.assign(realRepo, { client: fakeKbClient(rows, jobRows, chunks) });

  const latest = (hotelId: string, key: string) =>
    rows
      .filter((row) => row.hotelId === hotelId && row.externalKey === key)
      .sort((a, b) => b.version - a.version)[0] ?? null;

  const repo = {
    findLatestSource: async (hotelId: string, key: string) => latest(hotelId, key),
    findSource: async (id: string) => rows.find((row) => row.id === id) ?? null,
    createSource: async (
      data: Omit<Row, 'id' | 'active' | 'status' | 'failureReason' | 'createdAt' | 'updatedAt'>,
    ) => {
      const row: Row = {
        ...data,
        id: `src-${++ids}`,
        active: false,
        status: 'processing',
        failureReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      rows.push(row);
      return row;
    },
    enqueueJob: async (sourceId: string) => {
      jobs.push(sourceId);
      jobRows.push({ sourceId, status: 'done' });
    },
    deleteChunks: async (sourceId: string) => {
      chunks.delete(sourceId);
    },
    insertChunks: async (list: { sourceId: string; content: string }[]) => {
      for (const chunk of list) {
        chunks.set(chunk.sourceId, [...(chunks.get(chunk.sourceId) ?? []), chunk.content]);
      }
    },
    updateSourceMetadata: async (id: string, metadata: Record<string, unknown>) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.metadata = metadata;
    },
    promoteSource: (input: { hotelId: string; externalKey: string; sourceId: string }) =>
      realRepo.promoteSource(input),
  };
  const embeddings = {
    provider: 'fake',
    model: MODEL,
    embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
  };
  const storage = {
    put: async (key: string, bytes: Buffer) => {
      files.set(key, bytes);
    },
    stream: async (key: string) => {
      fileReads.push(key);
      const bytes = files.get(key);
      return bytes ? Readable.from([bytes]) : null;
    },
    remove: (key: string) => {
      removedFiles.push(key);
      files.delete(key);
      return Promise.resolve();
    },
  };

  const service = new IngestionService(
    repo as never,
    embeddings as never,
    undefined,
    undefined,
    storage,
  );
  return { service, rows, jobs, jobRows, chunks, fileReads, removedFiles, files };
}

/** An uploaded text file that the worker has read and made live as v1. */
async function uploaded() {
  const world = setup();
  const queued = await world.service.enqueueDocument({
    hotelId: HOTEL,
    type: 'policies',
    externalKey: KEY,
    title: 'Shop policies',
    bytes: Buffer.from(READ_TEXT),
    file: { kind: 'markdown', mimeType: 'text/plain', extension: 'txt' } as never,
    fileName: 'policies.txt',
    replace: false,
  });
  assert.equal(await world.service.processSource(queued.sourceId), 'active');
  return world;
}

const edit = (body = EDITED) => ({
  hotelId: HOTEL,
  externalKey: KEY,
  type: 'policies' as const,
  title: 'Shop policies',
  body,
  editedBy: 'user-1',
});

void test('editing a document saves a new version that keeps the file', async () => {
  const { service, rows, jobs } = await uploaded();
  const result = await service.editDocumentText(edit());

  assert.equal(result.status, 'queued');
  assert.equal(result.version, 2);
  const v2 = rows.find((row) => row.id === result.sourceId)!;
  assert.equal(v2.metadata.body, EDITED);
  assert.equal(v2.metadata.textEdited, true);
  assert.equal(v2.metadata.editedBy, 'user-1');
  assert.equal((v2.metadata.file as { storageKey: string }).storageKey, FILE.storageKey);
  assert.deepEqual(jobs.slice(-1), [result.sourceId]);
});

void test('the edited version is answered from the edited text, not the file', async () => {
  const { service, rows, chunks, fileReads } = await uploaded();
  const readsBefore = fileReads.length;
  const result = await service.editDocumentText(edit());

  assert.equal(await service.processSource(result.sourceId), 'active');
  assert.equal(fileReads.length, readsBefore, 'the file is not read again');
  assert.match((chunks.get(result.sourceId) ?? []).join('\n'), /3 to 5 working days/);
  assert.deepEqual(
    rows.map((row) => row.version),
    [2],
    'the old version is deleted once the new one is live',
  );
});

void test('saving the same text again changes nothing', async () => {
  const { service } = await uploaded();
  const first = await service.editDocumentText(edit());
  await service.processSource(first.sourceId);

  const again = await service.editDocumentText(edit());
  assert.equal(again.status, 'reused');
  assert.equal(again.version, first.version);
});

void test('a double click while it is processing returns the same version', async () => {
  const { service, jobs } = await uploaded();
  const first = await service.editDocumentText(edit());
  const second = await service.editDocumentText(edit());

  assert.equal(second.sourceId, first.sourceId);
  assert.equal(jobs.filter((id) => id === first.sourceId).length, 1);
});

void test('different text while a version is processing is refused', async () => {
  const { service } = await uploaded();
  await service.editDocumentText(edit());
  await assert.rejects(
    service.editDocumentText(edit(`${EDITED}\nOpen on Sundays.`)),
    /still being read/,
  );
});

void test('written text and removed or missing sources cannot be edited here', async () => {
  const { service, rows } = setup();
  const written = await service.enqueue({
    hotelId: HOTEL,
    type: 'faq',
    externalKey: KEY,
    title: 'Shop policies',
    body: READ_TEXT,
  });
  await service.processSource(written.sourceId);
  await assert.rejects(service.editDocumentText(edit()), /written text/);

  rows[0].status = 'removed';
  await assert.rejects(service.editDocumentText(edit()), /not found/i);
  await assert.rejects(
    service.editDocumentText({ ...edit(), externalKey: 'doc-other' }),
    /not found/i,
  );
});

void test('replacing the file afterwards reads the new file, dropping the edit', async () => {
  const { service, rows, chunks, fileReads } = await uploaded();
  const edited = await service.editDocumentText(edit());
  await service.processSource(edited.sourceId);

  const replaced = await service.enqueueDocument({
    hotelId: HOTEL,
    type: 'policies',
    externalKey: KEY,
    title: 'Shop policies',
    bytes: Buffer.from('Exchange within 10 days of delivery. No COD.'),
    file: { kind: 'markdown', mimeType: 'text/plain', extension: 'txt' } as never,
    fileName: 'policies-2026.txt',
    replace: true,
  });
  const v3 = rows.find((row) => row.id === replaced.sourceId)!;
  assert.equal(v3.metadata.body, undefined);
  assert.equal(v3.metadata.textEdited, undefined);

  const readsBefore = fileReads.length;
  await service.processSource(replaced.sourceId);
  assert.equal(fileReads.length, readsBefore + 1);
  assert.match((chunks.get(replaced.sourceId) ?? []).join('\n'), /10 days/);
});

void test('once a new version is live, older versions, their passages and jobs are deleted', async () => {
  const { service, rows, chunks, jobRows, removedFiles, files } = await uploaded();
  const v1 = rows[0].id;
  const edited = await service.editDocumentText(edit());
  assert.equal(rows.length, 2, 'the old version answers until the new one is ready');

  await service.processSource(edited.sourceId);
  assert.deepEqual(
    rows.map((row) => [row.version, row.status]),
    [[2, 'active']],
  );
  assert.equal(chunks.has(v1), false);
  assert.equal(
    jobRows.some((job) => job.sourceId === v1),
    false,
  );
  // The edited version still uses the original file.
  assert.deepEqual(removedFiles, []);
  assert.equal(files.has(FILE.storageKey), true);
});

void test('replacing the file deletes the old file once nothing uses it', async () => {
  const { service, rows, removedFiles, files } = await uploaded();
  const edited = await service.editDocumentText(edit());
  await service.processSource(edited.sourceId);

  const replaced = await service.enqueueDocument({
    hotelId: HOTEL,
    type: 'policies',
    externalKey: KEY,
    title: 'Shop policies',
    bytes: Buffer.from('Exchange within 10 days of delivery. No COD.'),
    file: { kind: 'markdown', mimeType: 'text/plain', extension: 'txt' } as never,
    fileName: 'policies-2026.txt',
    replace: true,
  });
  await service.processSource(replaced.sourceId);

  assert.deepEqual(
    rows.map((row) => row.version),
    [3],
  );
  assert.deepEqual(removedFiles, [FILE.storageKey]);
  assert.equal(files.has(`kb/${HOTEL}/${KEY}/v3.txt`), true);
});

void test('a version that finishes after a newer one is deleted, and the newer one is kept', async () => {
  const { service, rows } = await uploaded();
  const first = await service.editDocumentText(edit());
  // Let the second edit through as if the first had already been read.
  rows.find((row) => row.id === first.sourceId)!.status = 'failed';
  const second = await service.editDocumentText(edit(`${EDITED}\nOpen on Sundays.`));
  rows.find((row) => row.id === first.sourceId)!.status = 'processing';

  await service.processSource(second.sourceId);
  assert.equal(
    rows.some((row) => row.id === first.sourceId),
    false,
    'the older edit was deleted when the newer went live',
  );
  assert.equal(await service.processSource(first.sourceId), 'gone');
  assert.deepEqual(
    rows.map((row) => [row.version, row.status]),
    [[3, 'active']],
  );
});

void test('an older version finishing late never replaces a newer one still on its way', async () => {
  const { service, rows } = await uploaded();
  const first = await service.editDocumentText(edit());
  rows.find((row) => row.id === first.sourceId)!.status = 'failed';
  const second = await service.editDocumentText(edit(`${EDITED}\nOpen on Sundays.`));
  rows.find((row) => row.id === first.sourceId)!.status = 'processing';

  // v2 finishes first while v3 is still processing: v2 is dropped, v1 keeps answering.
  assert.equal(await service.processSource(first.sourceId), 'superseded');
  assert.deepEqual(
    rows.map((row) => [row.version, row.status]),
    [
      [1, 'active'],
      [3, 'processing'],
    ],
  );
  await service.processSource(second.sourceId);
  assert.deepEqual(
    rows.map((row) => [row.version, row.status]),
    [[3, 'active']],
  );
});
