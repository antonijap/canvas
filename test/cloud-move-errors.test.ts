// A failed move names its cause, its file, how much uploaded and when to retry; older hosts' per-minute refusals
// are waited out; duplicate ids and mislabelled assets are fixed on the way.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moveFailureText, retryOnMinuteLimit, waitText } from '../src/cloud-move-errors.ts';
import { cloudExtension, renameDuplicateIds } from '../src/cloud-files-move.ts';

test('a per-minute refusal names the limit, the file, the progress and the wait', () => {
    const text = moveFailureText({ name: 'Large', status: 429, code: 'quota', limit: 'minute', retryAfterSec: 40,
        message: 'Too many requests in one minute. Try again in 40 s.', progress: { blobs: 120, totalBlobs: 250, bytes: 80 * 1024 * 1024, totalBytes: 182 * 1024 * 1024 } });
    assert.equal(text, 'Could not move “Large”: The Cloud allows 120 requests a minute and this move went over it. Uploaded 120 of 250 media files (80 MB of 182 MB) before it stopped. Try again in 40 s. Your local file is kept.');
});

test("an older host's per-minute refusal without a retry time still says when", () => {
    const text = moveFailureText({ name: 'Large', status: 429, code: 'quota', message: 'Too many requests in one minute' });
    assert.match(text, /120 requests a minute/);
    assert.match(text, /Try again in a minute\./);
});

test('an hourly refusal keeps the host naming which limit and says when to retry', () => {
    const text = moveFailureText({ name: 'Small', status: 429, code: 'transfer_quota', limit: 'starts', retryAfterSec: 1500,
        message: 'Cloud file transfer limit reached for this hour (8 moves started). Try again in 25 min.' });
    assert.equal(text, 'Could not move “Small”: Cloud file transfer limit reached for this hour (8 moves started). Try again in 25 min. Your local file is kept.');
    assert.match(moveFailureText({ name: 'S', status: 429, code: 'transfer_quota', message: 'Cloud file transfer limit reached for this hour' }), /hourly file transfer limit.*Try again within the hour/);
});

test('a refusal about one asset keeps its name', () => {
    const text = moveFailureText({ name: 'Notes', code: 'invalid', message: 'Move refused: "media/brief.pdf" is not an image, video or font a Cloud can store. Remove it from the package and move again.' });
    assert.match(text, /^Could not move “Notes”: Move refused: "media\/brief\.pdf"/);
    assert.equal(waitText(30), '30 s');
    assert.equal(waitText(600), '10 min');
});

test('requests refused by the per-minute limit are sent again after its window, others are not', async () => {
    const waits: number[] = [];
    let calls = 0;
    const minute = Object.assign(new Error('Too many requests in one minute'), { status: 429, code: 'quota' });
    const result = await retryOnMinuteLimit(async () => { if (++calls < 3) throw minute; return 'ok'; },
        { sleep: async ms => { waits.push(ms); }, failure: e => e as any });
    assert.equal(result, 'ok');
    assert.equal(waits.length, 2);
    assert.ok(waits.every(ms => ms >= 60_000 && ms <= 61_500), 'without Retry-After it waits for the window');
    const hourly = Object.assign(new Error('Cloud file transfer limit reached for this hour'), { status: 429, code: 'transfer_quota' });
    calls = 0;
    await assert.rejects(retryOnMinuteLimit(async () => { calls++; throw hourly; }, { sleep: async () => {}, failure: e => e as any }), /this hour/);
    assert.equal(calls, 1, 'an hourly limit is not waited out');
    const timed = Object.assign(new Error('x'), { status: 429, code: 'quota', limit: 'minute', retryAfterSec: 5 });
    waits.length = 0; calls = 0;
    await retryOnMinuteLimit(async () => { if (++calls < 2) throw timed; return 1; }, { sleep: async ms => { waits.push(ms); }, failure: e => e as any });
    assert.deepEqual(waits, [5250], 'Retry-After decides the wait');
});

test('duplicate ids inside a component rename the overrides of its instances', () => {
    const doc: any = { children: [
        { type: 'frame', id: 'card', reusable: true, children: [{ type: 'text', id: 'semibold', content: 'A' }] },
        { type: 'frame', id: 'page', children: [{ type: 'text', id: 'semibold', content: 'B' },
            { type: 'ref', id: 'i1', ref: 'card', descendants: { semibold: { content: 'Override' } } }] },
    ] };
    const renamed = renameDuplicateIds(doc);
    assert.deepEqual([...renamed], [['semibold', 1]]);
    assert.equal(doc.children[0].children[0].id, 'semibold-2', 'the earlier layer is renamed');
    assert.equal(doc.children[1].children[0].id, 'semibold', 'the layer lookups find keeps its id');
    assert.deepEqual(doc.children[1].children[1].descendants, { 'semibold-2': { content: 'Override' } }, 'the override follows its layer');
    assert.equal(renameDuplicateIds({ children: [{ type: 'frame', id: 'a' }] } as any).size, 0);
});

test('assets are stored under the type their bytes say', () => {
    const otf = Buffer.concat([Buffer.from('OTTO'), Buffer.alloc(8)]);
    const ttf = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(8)]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    assert.equal(cloudExtension('media', '.otf', otf), 'otf');
    assert.equal(cloudExtension('media', '.otf', ttf), 'ttf');
    assert.equal(cloudExtension('media', '.png', jpeg), 'jpg');
    assert.equal(cloudExtension('fonts', '.ttf', ttf), 'ttf');
    assert.equal(cloudExtension('media', '.pdf', Buffer.from('%PDF-1.4')), null);
    assert.equal(cloudExtension('media', '.svg', Buffer.from('not an svg')), 'svg', 'unclear bytes keep their name for the Cloud to check');
    assert.equal(cloudExtension('shaders', '.wgsl', Buffer.from('fn shade() {}')), 'wgsl');
});
