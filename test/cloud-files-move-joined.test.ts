// A second Mac that joined a Cloud moves a local file into it: the host lists the file and the local package is gone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PLAYGROUND } from '../qa/playground.ts';
import { ROOT, startServer } from '../qa/lib.ts';

test('a joined editor moves a local file to the Cloud and the local package leaves', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-move-joined-')));
    const tunnels = path.join(root, 'tunnels');
    fs.mkdirSync(tunnels, { recursive: true });
    const env = (dir: string) => ({
        HOME: dir, CANVAS_HEADLESS: '1', CANVAS_CLOUD_HOST_PORT: '0',
        CANVAS_STATE_DIR: path.join(dir, 'state'), CANVAS_CLOUD_SECRETS_FILE: path.join(dir, 'secrets.json'),
        CANVAS_TUNNEL_BIN: path.join(ROOT, 'test/fixtures/fake-tunnel.sh'), CANVAS_FAKE_TUNNEL_DIR: tunnels,
        CANVAS_FAKE_TUNNEL_NODE: process.execPath, CANVAS_FAKE_TUNNEL_ANY_PORT: '1',
    });
    const hostDir = path.join(root, 'host'), clientDir = path.join(root, 'client');
    fs.mkdirSync(hostDir); fs.mkdirSync(clientDir);
    const host = await startServer(hostDir, { ...env(hostDir), CANVAS_COMMENT_NAME: 'Ben' });
    const client = await startServer(clientDir, { ...env(clientDir), CANVAS_COMMENT_NAME: 'Anna' });
    const call = async (base: string, route: string, body?: unknown) => {
        const response = await fetch(base + route, {
            method: body === undefined ? 'GET' : 'POST', headers: { 'x-canvas': '1', 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, j: await response.json() as any };
    };
    try {
        const started = await call(host.base, '/api/cloud/host/start', { name: 'Studio', label: 'Ben' });
        assert.equal(started.status, 200, JSON.stringify(started.j));
        const cloud = started.j.url;
        const invite = await call(host.base, '/api/cloud/host/invite', { hostId: started.j.hostId, label: 'Anna', role: 'editor' });
        assert.equal(invite.status, 200, JSON.stringify(invite.j));
        const joined = await call(client.base, '/api/cloud/join', { link: invite.j.link, device: 'Test Mac' });
        assert.equal(joined.status, 200, JSON.stringify(joined.j));
        const status = await call(client.base, '/api/cloud/status?fresh=1&url=' + encodeURIComponent(cloud));
        assert.equal(status.j.status, 'connected', JSON.stringify(status.j));
        assert.equal(status.j.role, 'editor');

        const local = path.join(clientDir, 'Design.canvas');
        fs.cpSync(PLAYGROUND, local, { recursive: true });
        const moved = await call(client.base, '/api/cloud/files/move?file=' + encodeURIComponent(local), { cloud });
        assert.equal(moved.status, 200, JSON.stringify(moved.j));
        assert.ok(typeof moved.j.file === 'string' && moved.j.file.includes('cloud-files'), JSON.stringify(moved.j));
        assert.equal(fs.existsSync(local), false, 'the local package leaves at once');
        const listed = await call(host.base, '/api/cloud/files?cloud=' + encodeURIComponent(cloud));
        assert.deepEqual(listed.j.files.map((f: { name: string }) => f.name), ['Design'], 'the host lists the moved file');

        // A batch of files in one sitting: 8 moves an hour used to stop it at the ninth.
        for (let i = 1; i <= 12; i++) {
            const pkg = path.join(clientDir, `Batch ${i}.canvas`);
            fs.cpSync(PLAYGROUND, pkg, { recursive: true });
            const r = await call(client.base, '/api/cloud/files/move?file=' + encodeURIComponent(pkg), { cloud });
            assert.equal(r.status, 200, `move ${i}: ${JSON.stringify(r.j)}`);
        }
        const all = await call(host.base, '/api/cloud/files?cloud=' + encodeURIComponent(cloud));
        assert.equal(all.j.files.length, 13);
    } finally {
        await host.stop(); await client.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
