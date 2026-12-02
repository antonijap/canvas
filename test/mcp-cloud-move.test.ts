// An agent moves a file to a Cloud and back through MCP (move_to_cloud, move_to_local): the same verified moves as
// Home, with no prompt. A failed move names the file and keeps the source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PLAYGROUND } from '../qa/playground.ts';
import { ROOT, startServer } from '../qa/lib.ts';

test('MCP moves a local file into a Cloud and back to Local Files', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-mcp-move-')));
    const tunnels = path.join(root, 'tunnels'), home = path.join(root, 'home');
    fs.mkdirSync(tunnels, { recursive: true }); fs.mkdirSync(home);
    const host = await startServer(home, {
        HOME: home, CANVAS_HEADLESS: '1', CANVAS_CLOUD_HOST_PORT: '0', CANVAS_COMMENT_NAME: 'Anna',
        CANVAS_STATE_DIR: path.join(home, 'state'), CANVAS_CLOUD_SECRETS_FILE: path.join(home, 'secrets.json'),
        CANVAS_TUNNEL_BIN: path.join(ROOT, 'test/fixtures/fake-tunnel.sh'), CANVAS_FAKE_TUNNEL_DIR: tunnels,
        CANVAS_FAKE_TUNNEL_NODE: process.execPath, CANVAS_FAKE_TUNNEL_ANY_PORT: '1',
    });
    let mcp: Client | undefined;
    try {
        const started = await (await fetch(host.base + '/api/cloud/host/start', {
            method: 'POST', headers: { 'x-canvas': '1', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Studio', label: 'Anna' }),
        })).json() as { url: string };
        const cloud = started.url;
        const { version } = await (await fetch(host.base + '/health')).json() as { version: string };
        mcp = new Client({ name: 'test', version: '0' });
        await mcp.connect(new StdioClientTransport({
            command: process.execPath, args: [path.join(ROOT, 'mcp/server.ts')], stderr: 'pipe',
            env: { ...(process.env as Record<string, string>), HOME: home, CANVAS_PORT: new URL(host.base).port, CANVAS_MCP_NO_SPAWN: '1', CANVAS_MCP_NO_APP: '1', CANVAS_MCP_WANT_VERSION: version },
        }));
        const call = async (name: string, args: Record<string, unknown>) => {
            const r: any = await mcp!.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
            const text = r.content?.[0]?.text ?? '';
            return { error: r.isError === true, text, j: r.isError ? undefined : JSON.parse(text) };
        };

        const local = path.join(home, 'Design.canvas');
        fs.cpSync(PLAYGROUND, local, { recursive: true });

        const refused = await call('move_to_cloud', { file: local, cloud: 'https://nowhere.example.com' });
        assert.ok(refused.error, refused.text);
        assert.ok(fs.existsSync(local), 'a failed move keeps the source');

        const up = await call('move_to_cloud', { file: local, cloud });
        assert.ok(!up.error, up.text);
        const moved = up.j.data ?? up.j;
        assert.equal(moved.moved, true, up.text);
        assert.match(moved.file, /cloud-files/);
        assert.equal(fs.existsSync(local), false, 'the local package leaves');
        const listed = await call('list_cloud_files', { cloud });
        assert.deepEqual(listed.j.data.files.map((f: { name: string }) => f.name), ['Design']);

        const down = await call('move_to_local', { cloudFile: moved.file });
        assert.ok(!down.error, down.text);
        const back = path.join(home, 'Documents', 'Canvas', 'Design.canvas');
        assert.equal(fs.realpathSync(down.j.file), fs.realpathSync(back), down.text);
        assert.ok(fs.existsSync(path.join(back, 'document.json')), 'the local package is complete');
        const after = await call('list_cloud_files', { cloud });
        assert.deepEqual(after.j.data.files, [], 'the file left the Cloud');
    } finally {
        await mcp?.close().catch(() => {});
        await host.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
