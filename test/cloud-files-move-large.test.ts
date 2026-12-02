// Moving a large local file into a Mac Cloud: many media files and boards, fonts, duplicate layer ids, failed tries.
// The move goes through at once without meeting a request limit, failed tries leave the hourly budget alone, and
// every refusal names the file it is about.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, startServer, type Scratch } from '../qa/lib.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=', 'base64');
// The first bytes of an OpenType font with CFF outlines; the Cloud checks the signature only.
const OTF = Buffer.concat([Buffer.from('OTTO'), Buffer.alloc(60, 1)]);
// TrueType outlines saved under an .otf name, as many font downloads are.
const TTF_AS_OTF = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(60, 2)]);

let root: string, host: Scratch, client: Scratch, cloud: string;
const env = (dir: string, tunnels: string) => ({
    HOME: dir, CANVAS_HEADLESS: '1', CANVAS_CLOUD_HOST_PORT: '0',
    CANVAS_STATE_DIR: path.join(dir, 'state'), CANVAS_CLOUD_SECRETS_FILE: path.join(dir, 'secrets.json'),
    CANVAS_TUNNEL_BIN: path.join(ROOT, 'test/fixtures/fake-tunnel.sh'), CANVAS_FAKE_TUNNEL_DIR: tunnels,
    CANVAS_FAKE_TUNNEL_NODE: process.execPath, CANVAS_FAKE_TUNNEL_ANY_PORT: '1',
    // The real limit is far higher; 8 keeps the refund loop below short.
    CANVAS_CLOUD_HOURLY_MOVES: '8',
});
const call = async (base: string, route: string, body?: unknown) => {
    const response = await fetch(base + route, {
        method: body === undefined ? 'GET' : 'POST', headers: { 'x-canvas': '1', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, j: await response.json() as any };
};
/** The host's hourly transfer counts, by kind, summed over people. */
function usage(): Record<string, number> {
    const find = (dir: string): string | undefined => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isFile() && e.name === 'team.sqlite' && fs.existsSync(path.join(dir, 'files'))) return p;
            if (e.isDirectory()) { const f = find(p); if (f) return f; }
        }
    };
    const db = new DatabaseSync(find(path.join(root, 'host'))!, { readOnly: true });
    try {
        const out: Record<string, number> = {};
        for (const row of db.prepare('SELECT kind, SUM(used) AS used FROM file_transfer_usage GROUP BY kind').all() as { kind: string; used: number }[]) out[row.kind] = row.used;
        return out;
    } finally { db.close(); }
}
const move = (pkg: string) => call(client.base, '/api/cloud/files/move?file=' + encodeURIComponent(pkg), { cloud });

before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-move-large-')));
    const tunnels = path.join(root, 'tunnels');
    fs.mkdirSync(tunnels, { recursive: true });
    const hostDir = path.join(root, 'host'), clientDir = path.join(root, 'client');
    fs.mkdirSync(hostDir); fs.mkdirSync(clientDir);
    host = await startServer(hostDir, { ...env(hostDir, tunnels), CANVAS_COMMENT_NAME: 'Ben' });
    client = await startServer(clientDir, { ...env(clientDir, tunnels), CANVAS_COMMENT_NAME: 'Anna' });
    const started = await call(host.base, '/api/cloud/host/start', { name: 'Studio', label: 'Ben' });
    assert.equal(started.status, 200, JSON.stringify(started.j));
    cloud = started.j.url;
    const invite = await call(host.base, '/api/cloud/host/invite', { hostId: started.j.hostId, label: 'Anna', role: 'editor' });
    const joined = await call(client.base, '/api/cloud/join', { link: invite.j.link, device: 'Test Mac' });
    assert.equal(joined.status, 200, JSON.stringify(joined.j));
});
after(async () => {
    await host?.stop(); await client?.stop();
    fs.rmSync(root, { recursive: true, force: true });
});

function makePackage(name: string, doc: Record<string, unknown>, files: Record<string, Buffer> = {}) {
    const pkg = path.join(root, 'client', name + '.canvas');
    fs.mkdirSync(path.join(pkg, 'media'), { recursive: true });
    for (const [rel, bytes] of Object.entries(files)) fs.writeFileSync(path.join(pkg, rel), bytes);
    fs.writeFileSync(path.join(pkg, 'document.json'), JSON.stringify({ version: '2.21', ...doc }));
    return pkg;
}
const board = (id: string, x: number, children: unknown[] = []) => ({ type: 'frame', id, x, y: 0, width: 100, height: 100, children });

test('a move with 250 media files on 130 boards goes through at once, without meeting a request limit', async () => {
    const files: Record<string, Buffer> = {};
    const boards = [];
    for (let b = 0; b < 130; b++) {
        const children = [];
        for (let i = b * 2; i < Math.min(250, b * 2 + 2); i++) {
            // Distinct bytes after the image's end: every file is its own blob.
            files[`media/image-${i}.png`] = Buffer.concat([PNG, Buffer.from(`#${i}`)]);
            children.push({ type: 'rectangle', id: `r${i}`, x: 0, y: 0, width: 8, height: 8, fill: { type: 'image', url: `media/image-${i}.png` } });
        }
        boards.push(board(`b${b}`, b * 120, children));
    }
    const pkg = makePackage('Large', { children: boards }, files);
    const t0 = Date.now();
    const moved = await move(pkg);
    assert.equal(moved.status, 200, JSON.stringify(moved.j));
    assert.ok(Date.now() - t0 < 30_000, 'the move never waits for a limit window');
    assert.equal(fs.existsSync(pkg), false, 'the local package leaves');
    const doc = JSON.parse(fs.readFileSync(path.join(moved.j.file, 'document.json'), 'utf8'));
    assert.equal(doc.children.length, 130);
    assert.equal(fs.readdirSync(path.join(moved.j.file, 'media')).filter(f => f.endsWith('.png')).length, 250);
    const used = usage();
    assert.ok(used.requests < 300 && used.ops < 5_000 && used.blobs === 250, `well inside the hourly budget: ${JSON.stringify(used)}`);
});

test('duplicate layer ids are renamed during the move and references keep their layer', async () => {
    const semibold = (n: number) => ({ type: 'text', id: 'semibold', name: `Weight ${n}`, x: 0, y: n * 20, content: `Semibold ${n}` });
    const pkg = makePackage('Weights', { children: [
        board('weights', 0, [semibold(1), semibold(2), semibold(3)]),
        { ...board('tag', 200, [semibold(4), { type: 'text', id: 'label', x: 0, y: 0, content: 'Tag' }]), reusable: true },
        board('more', 400, [semibold(5), semibold(6), { type: 'ref', id: 'tag-1', ref: 'tag', x: 0, y: 0, descendants: { label: { content: 'Sale' } } }]),
    ] });
    const moved = await move(pkg);
    assert.equal(moved.status, 200, JSON.stringify(moved.j));
    assert.match(moved.j.notice, /semibold/, 'the notice names the renamed id');
    const doc = JSON.parse(fs.readFileSync(path.join(moved.j.file, 'document.json'), 'utf8'));
    const ids: string[] = [];
    const walk = (n: any) => { ids.push(n.id); (n.children ?? []).forEach(walk); };
    doc.children.forEach(walk);
    assert.equal(new Set(ids).size, ids.length, 'every id is unique in the Cloud');
    assert.equal(ids.filter(id => id === 'semibold').length, 1, 'one layer keeps the id');
    assert.equal(ids.filter(id => id.startsWith('semibold')).length, 6, 'all six layers arrive');
    const instance = doc.children[2].children[2];
    assert.equal(instance.ref, 'tag');
    assert.deepEqual(instance.descendants, { label: { content: 'Sale' } });
});

test('fonts in the media folder upload, an .otf holding TrueType included', async () => {
    const pkg = makePackage('Fonts', {
        fonts: [{ family: 'Brand', file: 'media/Brand Semi Bold.otf' }, { family: 'Body', file: 'media/Body.otf' }],
        children: [board('fonts', 0, [{ type: 'text', id: 't', x: 0, y: 0, content: 'Aa', fontFamily: 'Brand' }])],
    }, { 'media/Brand Semi Bold.otf': OTF, 'media/Body.otf': TTF_AS_OTF });
    const moved = await move(pkg);
    assert.equal(moved.status, 200, JSON.stringify(moved.j));
    const doc = JSON.parse(fs.readFileSync(path.join(moved.j.file, 'document.json'), 'utf8'));
    for (const font of doc.fonts) {
        const bytes = fs.readFileSync(path.join(moved.j.file, font.file));
        assert.ok(bytes.length === 64, `${font.family} arrives at ${font.file}`);
    }
});

test('a file the Cloud cannot store is named in the refusal and the local file stays', async () => {
    const pkg = makePackage('Notes', { children: [board('n', 0)] }, { 'media/brief.pdf': Buffer.from('%PDF-1.4 hello') });
    const moved = await move(pkg);
    assert.notEqual(moved.status, 200);
    assert.match(moved.j.error, /media\/brief\.pdf/, moved.j.error);
    assert.match(moved.j.moveError, /Notes/, 'the toast names the file being moved');
    assert.ok(fs.existsSync(pkg), 'the local file is kept');
    fs.rmSync(pkg, { recursive: true });
});

// Deeper than a Cloud keeps: the host refuses the import after the move started.
const deepDoc = () => {
    let deep: any = { type: 'frame', id: 'd0', x: 0, y: 0, width: 10, height: 10, children: [] };
    const top = deep;
    for (let i = 1; i < 300; i++) { const next = { type: 'frame', id: `d${i}`, x: 0, y: 0, width: 10, height: 10, children: [] }; deep.children.push(next); deep = next; }
    return top;
};
test('failed moves do not use up the hourly move budget, but their requests and ops stay counted', async () => {
    const top = deepDoc();
    const before = usage();
    for (let attempt = 0; attempt < 9; attempt++) {
        const pkg = makePackage(`Deep ${attempt}`, { children: [top] });
        const failed = await move(pkg);
        assert.notEqual(failed.status, 200, 'the host refuses the deep file');
        assert.doesNotMatch(failed.j.error, /hour/, `attempt ${attempt + 1} fails on the file, not the hourly limit: ${failed.j.error}`);
        fs.rmSync(pkg, { recursive: true });
    }
    const failed = usage();
    assert.equal(failed.starts, before.starts, 'failed moves give their starts back');
    assert.ok(failed.requests > before.requests + 9, 'their requests, the cleanup included, stay counted');
    assert.ok(failed.ops > before.ops, 'their ops stay counted');
    const moved = await move(makePackage('Small', { children: [board('s', 0)] }));
    assert.equal(moved.status, 200, JSON.stringify(moved.j));
});

test('starting and discarding imports in a loop stops being refunded after a few an hour', async () => {
    const top = deepDoc();
    // 4 moves went through before and 9 failed ones were refunded; refunds stop at 16 an hour, so after 7 more the
    // starts count again and the 8-an-hour limit is reached.
    assert.equal(usage().starts, 4);
    let last: any;
    for (let attempt = 0; attempt < 20; attempt++) {
        const pkg = makePackage(`Loop ${attempt}`, { children: [top] });
        last = await move(pkg);
        fs.rmSync(pkg, { recursive: true });
    }
    assert.equal(usage().starts, 8, JSON.stringify(usage()));
    assert.match(last.j.error, /8 moves started/);
});
