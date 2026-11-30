import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {writeBoardCheckpoint,evictClosedPackages} from '../src/cloud-files-cache.ts';
import {FileStateStore} from '../src/cloud-files-store.ts';
import {stateFromFiles} from '../cloud/core/files/state.ts';
import {checkCloudMotionWrite, cloudFiles, cloudKey, fileEvents, fileInfo, fileSession, openCloudFile} from '../src/cloud-files.ts';
import {closeTunnel, setToken} from '../src/cloud.ts';
import {cloudFileHooks} from '../src/cloud-files-runtime.ts';
import {hostedUrl, resetCloudConfig, setCloudConfig} from '../src/cloud-config.ts';
import {writeJoined} from '../src/cloud-secrets.ts';
import {genkey, serve} from '../src/cloud-tunnel.ts';
import {CloudHost, newSecret} from '../cloud/adapters/mac/host.ts';
import { updatePage } from '../src/pages.ts';
import { FILES_PROTOCOL, LEGACY_FILES_PROTOCOL, UPDATE_PAGE_BACKGROUND_HOST, type Action } from '../cloud/protocol-files.ts';

import { memoryRoom } from '../cloud/core/files/memory.ts';
import { stateOf } from '../cloud/core/files/state.ts';
import { applyProtocol2Pages } from './fixtures/protocol-2-pages.ts';

test('a current client renames a legacy meta.pages list on an older host without losing pages', async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-old-colour-host-')));
    const cloud = 'http://127.0.0.1:9195', id = crypto.randomUUID();
    const pkg = path.join(home, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const author = { id: 'anna', name: 'Anna' };
    const pages = [{ id: 'first', name: 'First', boards: [] }, { id: 'second', name: 'Second', boards: [] }];
    const room = memoryRoom(id, { apply: applyProtocol2Pages });
    room.seed({ children: [] });
    const conn = { author, role: 'editor', protocol: LEGACY_FILES_PROTOCOL } as const;
    room.submit(conn, { type: 'actions', epoch: 1, actions: [{
        id: crypto.randomUUID(), epoch: 1, baseSeq: 0, at: new Date(0).toISOString(), ops: [{ k: 'meta', key: 'pages', value: { v: pages } }],
    }] });
    const sent: { type: string; protocol?: number; actions?: Action[] }[] = [];
    t.mock.method(os, 'homedir', () => home);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ files: [{ id, name: 'Design' }], role: 'editor' }));
    class LegacySocket extends EventTarget {
        readyState: number = WebSocket.OPEN;
        constructor() { super(); setImmediate(() => this.dispatchEvent(new Event('open'))); }
        send(text: string) {
            const message = JSON.parse(text);
            sent.push(message);
            if (message.type === 'actions') {
                room.submit(conn, message);
                return;
            }
            if (message.type !== 'hello' || message.protocol !== LEGACY_FILES_PROTOCOL) return;
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
                type: 'welcome', protocol: LEGACY_FILES_PROTOCOL, role: 'editor', me: author, epoch: 1, seq: room.meta().seq,
                known: [], limits: { opsPerMessage: 100, actionBytes: 1024 * 1024 },
            }) }));
        }
        close() { this.readyState = WebSocket.CLOSED; this.dispatchEvent(new Event('close')); }
    }
    t.mock.method(globalThis, 'WebSocket', function () { return new LegacySocket(); });
    t.after(() => {
        setCloudConfig({ clouds: [] });
        resetCloudConfig();
        fs.rmSync(home, { recursive: true, force: true });
    });
    const store = new FileStateStore(pkg, { cloud, file: id, name: 'Design', role: 'editor', author, state: stateOf(room.tree) });
    store.replica.epoch = 1;
    store.replica.seq = room.meta().seq;
    store.commit();
    store.materialize();
    store.close();
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@studio.test' }] });
    await openCloudFile(cloud, id);
    const session = fileSession(pkg)!;
    await new Promise<void>(resolve => setImmediate(resolve));
    await session.chain;
    assert.equal(fileInfo(pkg)?.pageBackgroundIssue, UPDATE_PAGE_BACKGROUND_HOST);
    assert.equal(sent[0].protocol, LEGACY_FILES_PROTOCOL);
    await assert.rejects(() => updatePage(pkg, 'first', { name: 'Must wait', background: '#123456' }, () => []),
        { message: UPDATE_PAGE_BACKGROUND_HOST });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pkg, 'widgets.json'), 'utf8')).pages, pages);
    await updatePage(pkg, 'first', { name: 'Renamed' }, () => []);
    await session.chain;
    assert.deepEqual(JSON.parse(room.materialize().widgets).pages, [{ ...pages[0], name: 'Renamed' }, pages[1]]);
    assert.deepEqual(sent.flatMap(m => m.actions ?? []).flatMap(a => a.ops.map(op => op.k)), ['meta']);
    assert.equal(room.tree.pages(), null);
});

test('a raced older peer holds a compound colour edit and its later rename in order', async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-colour-order-')));
    const cloud = 'http://127.0.0.1:9195', id = crypto.randomUUID();
    const pkg = path.join(home, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const author = { id: 'anna', name: 'Anna' };
    const room = memoryRoom(id);
    room.seed({ children: [] }, { pages: [{ id: 'first', name: 'First', boards: [] }] });
    const store = new FileStateStore(pkg, { cloud, file: id, name: 'Design', role: 'editor', author, state: stateOf(room.tree) });
    store.materialize();
    store.close();
    t.mock.method(os, 'homedir', () => home);
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@studio.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(home, { recursive: true, force: true }); });
    const session = fileSession(pkg, false, true)!;
    const sent: Action[] = [];
    session.ws = { readyState: WebSocket.OPEN, send: (text: string) => {
        const message = JSON.parse(text);
        if (message.type === 'actions') sent.push(...message.actions);
    }, close() {} } as unknown as WebSocket;
    const { receive } = await import('../src/cloud-files.ts');
    const conn = { author, role: 'editor', protocol: FILES_PROTOCOL } as const;
    for (const msg of room.hello(conn, session.store.replica.hello(id, FILES_PROTOCOL))) await receive(session, msg);
    await updatePage(pkg, 'first', { name: 'Colour name', background: '#123456' }, () => []);
    await updatePage(pkg, 'first', { name: 'Later name' }, () => []);
    await session.chain;
    const [paint, rename] = session.store.replica.pending.map(p => p.action);
    assert.deepEqual(sent.map(a => a.id), [paint.id]);
    const submit = (action: Action, legacyPeer = false) => room.submit({ ...conn, legacyPeer }, { type: 'actions', epoch: 1, actions: [action] });
    for (const msg of submit(paint, true).replies) await receive(session, msg);
    assert.equal(fileInfo(pkg)?.waitingForHost, 'Edits are waiting for someone to update Canvas');
    assert.deepEqual(sent.map(a => a.id), [paint.id]);
    await receive(session, { type: 'file.protocol', legacyPeer: false });
    assert.deepEqual(sent.map(a => a.id), [paint.id, paint.id]);
    await receive(session, { type: 'applied', actions: submit(paint).applied });
    assert.deepEqual(sent.map(a => a.id), [paint.id, paint.id, rename.id]);
    await receive(session, { type: 'applied', actions: submit(rename).applied });
    assert.equal(fileInfo(pkg)?.pending, 0);
    assert.deepEqual(JSON.parse(room.materialize().widgets).pages, [{ id: 'first', name: 'Later name', boards: [], background: '#123456' }]);
});

test('a configured Cloud opens its local replica when the host is unreachable', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-offline-open-')));
  const cloud = 'http://127.0.0.1:9191';
  const id = crypto.randomUUID();
  const pkg = path.join(dir, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
  const oldHome = process.env.HOME;
  process.env.HOME = dir;
  const get = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Host unreachable'); });
  setCloudConfig({ clouds: [{ url: cloud, devEmail: 'editor@example.test' }] });
  try {
    const store = new FileStateStore(pkg, {
      cloud, file: id, name: 'Design', role: 'editor', author: { id: 'editor', name: 'Editor' },
      state: stateFromFiles({ children: [] }),
    });
    store.materialize();
    store.close();
    const opened = await openCloudFile(cloud, id);
    assert.equal(opened.file, pkg);
    assert.equal(opened.name, 'Design');
    assert.ok(get.mock.calls.length <= 1, 'background sync can attempt to reconnect');
    setCloudConfig({ clouds: [] });
    await assert.rejects(() => openCloudFile(cloud, id), /Cloud is not added/);
  } finally {
    setCloudConfig({ clouds: [] });
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    resetCloudConfig();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reopening a Cloud replica keeps a verified view and rebuilds changed bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-replica-view-'));
  const pkg = path.join(dir, 'copy.canvas');
  const doc = path.join(pkg, 'document.json');
  const view = new FileStateStore(pkg, {
    cloud: 'mac://studio', file: crypto.randomUUID(), name: 'Design', role: 'editor',
    author: { id: 'editor', name: 'Editor' }, state: stateFromFiles({ children: [] }),
  });
  try {
    view.materialize();
    const bytes = fs.readFileSync(doc, 'utf8');
    const inode = fs.statSync(doc).ino;
    view.restoreView();
    assert.equal(fs.statSync(doc).ino, inode);
    fs.writeFileSync(doc, bytes.replace('2.21', '2.22'));
    view.restoreView();
    assert.equal(fs.readFileSync(doc, 'utf8'), bytes);
    view.commit(); // a crash between the durable commit and materialize clears the old hash
    view.restoreView();
    assert.ok(view.db.prepare('SELECT view_hash FROM meta').get()?.view_hash);
  } finally {
    view.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('board checkpoints verify hashes and reuse unchanged objects',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'canvas-boards-'));
 try{const children=[{id:'Board',type:'frame',children:[]}];const a=writeBoardCheckpoint(dir,children),b=writeBoardCheckpoint(dir,children);assert.deepEqual(a,b);assert.equal(fs.readdirSync(dir).length,1);fs.writeFileSync(path.join(dir,a[0].sha256+'.json.gz'),'broken');assert.throws(()=>writeBoardCheckpoint(dir,children),/hash|invalid|incorrect/i);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('eviction preserves open packages and every pending action',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'canvas-evict-'));
 try{const cloud=path.join(dir,'a'.repeat(16));fs.mkdirSync(cloud);const packages=Array.from({length:3},()=>path.join(cloud,crypto.randomUUID()+'.canvas'));
 for(const [i,p]of packages.entries()){const s=new FileStateStore(p,{cloud:'mac://studio',file:path.basename(p,'.canvas'),name:'Design',role:'editor',author:{id:'anna',name:'Anna'},state:stateFromFiles({children:[{id:'Board',type:'frame',children:[]}]})});if(i===1)s.propose([{k:'set',id:'Board',props:{name:{v:'Waiting'}}}]);s.materialize();s.close();}
 evictClosedPackages(dir,new Set([packages[2]]),0);assert.equal(fs.existsSync(packages[0]),false);assert.equal(fs.existsSync(packages[1]),true);assert.equal(fs.existsSync(packages[2]),true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('move imports legacy media names and leaves derived posters out',async()=>{
 const {prepareMove}=await import('../src/cloud-files-move.ts');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'canvas-move-legacy-')),old=process.env.HOME;process.env.HOME=dir;
 try{const source=path.join(dir,'Design.canvas'),dest=path.join(dir,'Cloud.canvas');fs.mkdirSync(path.join(source,'media','posters'),{recursive:true});const bytes=Buffer.from([137,80,78,71]);fs.writeFileSync(path.join(source,'media','My image.png'),bytes);fs.writeFileSync(path.join(source,'media','posters','derived.png'),bytes);fs.writeFileSync(path.join(source,'document.json'),JSON.stringify({version:'2.21',children:[{id:'B',type:'frame',fill:{type:'image',url:'media/My image.png'},children:[]}]}));
 const out=await prepareMove(source,async(name,doc,envelope,blobs)=>{fs.mkdirSync(dest);fs.writeFileSync(path.join(dest,'document.json'),JSON.stringify(doc));fs.writeFileSync(path.join(dest,'widgets.json'),JSON.stringify(envelope));for(const b of blobs){fs.mkdirSync(path.dirname(path.join(dest,b.op.path)),{recursive:true});fs.writeFileSync(path.join(dest,b.op.path),b.bytes);}return{id:crypto.randomUUID(),file:dest,name,cloud:'mac://studio',role:'editor'};});
 assert.equal(out.verified,true);assert.equal(fs.existsSync(source),false);const text=fs.readFileSync(path.join(dest,'document.json'),'utf8');assert.doesNotMatch(text,/My image/);assert.match(text,/media\/[a-f0-9]{64}\.png/);assert.equal(fs.existsSync(path.join(dest,'media','posters')),false);
 }finally{if(old===undefined)delete process.env.HOME;else process.env.HOME=old;fs.rmSync(dir,{recursive:true,force:true});}
});

test('board objects are collected by durable references and count toward eviction',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'canvas-board-gc-')),root=path.join(dir,'packages'),cache=path.join(dir,'boards'),cloud='a'.repeat(16),pkg=path.join(root,cloud,crypto.randomUUID()+'.canvas');
 const s=new FileStateStore(pkg,{cloud:'mac://studio',file:path.basename(pkg,'.canvas'),name:'Design',role:'editor',author:{id:'anna',name:'Anna'},state:stateFromFiles({children:[{id:'Board',type:'frame',name:'First',children:[]}]})});
 try{const boardDir=path.join(cache,cloud,'boards');s.checkpoint(boardDir);const old=fs.readdirSync(boardDir)[0];const a=s.propose([{k:'set',id:'Board',props:{name:{v:'Second'}}}]);assert.ok(!('reject'in a));s.replica.confirm([{...a,first:1,last:1,by:s.meta.author}]);s.commit();s.checkpoint(boardDir);s.close();
 evictClosedPackages(root,new Set([pkg]),Number.MAX_SAFE_INTEGER,cache);assert.equal(fs.existsSync(path.join(boardDir,old)),false);assert.equal(fs.readdirSync(boardDir).length,1);
 const packageBytes=(p:string):number=>fs.readdirSync(p,{withFileTypes:true}).reduce((n,e)=>n+(e.isDirectory()?packageBytes(path.join(p,e.name)):fs.statSync(path.join(p,e.name)).size),0);
 evictClosedPackages(root,new Set(),packageBytes(pkg),cache);assert.equal(fs.existsSync(pkg),false);assert.equal(fs.readdirSync(boardDir).length,0);
 }finally{try{s.close();}catch{}fs.rmSync(dir,{recursive:true,force:true});}
});

test('cache eviction keeps permanently rejected comment drafts',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'canvas-rejected-cache-')),pkg=path.join(dir,'a'.repeat(16),crypto.randomUUID()+'.canvas');
 const s=new FileStateStore(pkg,{cloud:'mac://studio',file:path.basename(pkg,'.canvas'),name:'Design',role:'editor',author:{id:'anna',name:'Anna'},state:stateFromFiles({children:[]})});
 try{s.db.exec('CREATE TABLE comments_state(id INTEGER PRIMARY KEY,json TEXT NOT NULL)');s.db.prepare('INSERT INTO comments_state VALUES(1,?)').run(JSON.stringify({commentsPending:[],commentsRejected:[{envelope:{opId:'draft',op:{body:'Keep this draft'}},code:'invalid',message:'Retry'}]}));s.close();evictClosedPackages(dir,new Set(),0,path.join(dir,'boards'));assert.equal(fs.existsSync(pkg),true);
 }finally{try{s.close();}catch{}fs.rmSync(dir,{recursive:true,force:true});}
});

for (const scenario of ['missing file', 'old host', 'role downgrade', 'forbidden'] as const) {
  test(`cached open revalidates Cloud access: ${scenario}`, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-cache-check-')));
    const cloud = 'http://127.0.0.1:9192', id = crypto.randomUUID();
    const pkg = path.join(dir, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const oldHome = process.env.HOME;
    process.env.HOME = dir;
    let missing = scenario === 'missing file';
    const role = scenario === 'role downgrade' ? 'viewer' : 'editor';
    const socket = t.mock.method(globalThis, 'WebSocket', function () {
      return { addEventListener() {}, close() {} };
    });
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname === '/v1/me') return Response.json({ role });
      if (pathname === '/v1/files') {
        if (scenario === 'forbidden') return Response.json({}, { status: 403 });
        return Response.json({ files: missing ? [] : [{ id, name: 'Restored' }], role: scenario === 'old host' ? undefined : role });
      }
      if (missing || scenario === 'old host') return Response.json({}, { status: 404 });
      return Response.json({ id, name: 'Restored' });
    });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    let removed = 0, notifiedRole: string | undefined;
    fileEvents.removed = () => { removed++; };
    fileEvents.view = file => { notifiedRole = fileSession(file)?.store.meta.role; };
    try {
      const store = new FileStateStore(pkg, {
        cloud, file: id, name: 'Cached', role: 'editor', author: { id: 'anna', name: 'Anna' },
        state: stateFromFiles({ children: [{ id: 'Board', type: 'frame' }] }),
      });
      if (missing || scenario === 'forbidden') store.propose([{ k: 'set', id: 'Board', props: { name: { v: 'Draft' } } }]);
      store.materialize();
      store.close();
      if (missing || scenario === 'forbidden') {
        await assert.rejects(() => openCloudFile(cloud, id), {
          status: missing ? 404 : 403,
        });
        assert.equal(removed, 1);
        const recovered = path.join(dir, 'Documents', 'Canvas Recovered');
        assert.match(fs.readFileSync(path.join(recovered, fs.readdirSync(recovered)[0], 'unsent-actions.json'), 'utf8'), /Draft/);
        if (scenario === 'forbidden') {
          assert.equal(socket.mock.calls.length, 0);
          assert.equal(fs.existsSync(pkg), false);
          await assert.rejects(() => openCloudFile(cloud, id), /membership was removed/);
          return;
        }
        await assert.rejects(() => openCloudFile(cloud, id), { status: 404 });
        assert.equal(fs.readdirSync(recovered).length, 1);
        missing = false;
        await openCloudFile(cloud, id);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(fileSession(pkg)?.store.meta.name, 'Restored');
      } else {
        assert.equal((await openCloudFile(cloud, id)).role, role);
        assert.equal(removed, 0);
        if (role === 'viewer') {
          assert.equal(notifiedRole, 'viewer');
          const assertEdit = cloudFileHooks.assertEdit;
          assert.ok(assertEdit);
          assert.throws(() => assertEdit(path.join(pkg, 'document.json')), /read only/);
        }
      }
      assert.equal(socket.mock.calls.length, 1);
    } finally {
      delete fileEvents.removed;
      delete fileEvents.view;
      setCloudConfig({ clouds: [] });
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      resetCloudConfig();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const signingOut of [false, true]) {
  test(signingOut ? 'sign-out during hosted connect keeps the cache' : 'a Mac host 401 clears cached files and recovers drafts once', async (t) => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-hosted-cache-')));
    const bin = path.resolve(import.meta.dirname, 'fixtures/fake-tunnel.sh');
    const env = {
      CANVAS_TUNNEL_BIN: bin, CANVAS_FAKE_TUNNEL_DIR: home,
      CANVAS_FAKE_TUNNEL_NODE: process.execPath, CANVAS_FAKE_TUNNEL_ANY_PORT: '1',
      CANVAS_CLOUD_SECRETS_FILE: path.join(home, 'secrets.json'),
    };
    const oldEnv = new Map(Object.keys(env).map(name => [name, process.env[name]]));
    Object.assign(process.env, env);
    t.mock.method(os, 'homedir', () => home);
    const host = new CloudHost({ dir: path.join(home, 'host'), port: 0 });
    let tunnel: Awaited<ReturnType<typeof serve>> | undefined;
    try {
      const port = await host.start();
      host.ownerDevice('Anna');
      const { code } = host.invite('Ben');
      const token = newSecret('ccd');
      const joined = await fetch(`http://127.0.0.1:${port}/v1/join`, {
        method: 'POST', headers: { authorization: `Bearer ${code}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token, device: 'Test Mac' }),
      });
      assert.equal(joined.status, 200);
      const { me } = await joined.json() as { me: { id: string } };
      const hostKey = await genkey(bin, 'server');
      tunnel = await serve(bin, hostKey.key, null, port);
      const cloud = hostedUrl(host.hostId()), id = crypto.randomUUID();
      assert.ok(await writeJoined(host.hostId(), { token, addr: tunnel.addr, key: (await genkey(bin, 'client')).key, memberKey: hostKey.public }));
      setCloudConfig({ clouds: [{ url: cloud }] });
      const cache = path.join(home, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud));
      const boards = path.join(home, 'Library', 'Caches', 'Canvas', 'cloud', cloudKey(cloud));
      const pkg = path.join(cache, id + '.canvas');
      for (const file of [id, crypto.randomUUID()]) {
        const store = new FileStateStore(path.join(cache, file + '.canvas'), {
          cloud, file, name: 'Design', role: 'editor', author: { id: me.id, name: 'Ben' },
          state: stateFromFiles({ children: [{ id: 'Board', type: 'frame' }] }),
        });
        if (file === id) store.propose([{ k: 'set', id: 'Board', props: { name: { v: 'Draft' } } }]);
        store.materialize();
        store.close();
      }
      assert.ok(host.remove(me.id));
      const fetchHost = globalThis.fetch;
      let refusal: { status: number; code: string } | undefined;
      const requests = t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
        const answer = await fetchHost(input, init);
        refusal = { status: answer.status, code: (await answer.clone().json() as { code: string }).code };
        if (signingOut) setToken(cloud, null);
        return answer;
      });
      if (signingOut) {
        assert.equal((await openCloudFile(cloud, id)).file, pkg);
        assert.deepEqual(refusal, { status: 401, code: 'unauthenticated' });
        assert.ok(fs.existsSync(pkg));
        assert.ok(fs.existsSync(boards));
        assert.equal(fileSession(pkg)?.store.replica.pending.length, 1);
        assert.ok(!fs.existsSync(path.join(home, 'Documents', 'Canvas Recovered')));
      } else {
        const opened = openCloudFile(cloud, id);
        await assert.rejects(opened, { status: 403, code: 'removed' });
        assert.deepEqual(refusal, { status: 401, code: 'unauthenticated' });
        assert.ok(!fs.existsSync(cache));
        assert.ok(!fs.existsSync(boards));
        await assert.rejects(() => cloudFiles(cloud), { status: 403, code: 'removed' });
        const recovered = path.join(home, 'Documents', 'Canvas Recovered');
        const copies = fs.readdirSync(recovered);
        assert.equal(copies.length, 1);
        assert.match(fs.readFileSync(path.join(recovered, copies[0], 'unsent-actions.json'), 'utf8'), /Draft/);
      }
      assert.equal(requests.mock.calls.length, 1);
    } finally {
      setCloudConfig({ clouds: [] });
      resetCloudConfig();
      closeTunnel(host.hostId());
      tunnel?.helper.stop();
      await host.stop();
      for (const [name, value] of oldEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

for (const scenario of ['sign-out during file listing', 'socket closes during import'] as const) {
  test(scenario, async (t) => {
    const originalHome = process.env.HOME;
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-cache-race-')));
    process.env.HOME = home;
    const cloud = 'http://127.0.0.1:9193', id = crypto.randomUUID();
    const pkg = path.join(home, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const signingOut = scenario === 'sign-out during file listing';
    const listed = Response.json({ files: signingOut ? [{ id, name: 'Design' }] : [], role: 'editor' });
    let started!: () => void;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    let finishList!: (response: Response) => void;
    const firstList = new Promise<Response>(resolve => { finishList = resolve; });
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      started();
      if (signingOut && requests++ === 0) return firstList;
      return listed.clone();
    });
    const sockets: EventTarget[] = [];
    t.mock.method(globalThis, 'WebSocket', function () {
      const socket = Object.assign(new EventTarget(), { close() { socket.dispatchEvent(new Event('close')); } });
      sockets.push(socket);
      return socket;
    });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'editor@example.test' }] });
    try {
      const store = new FileStateStore(pkg, {
        cloud, file: id, name: 'Design', role: 'editor', author: { id: 'editor', name: 'Editor' },
        state: stateFromFiles({ children: [] }),
      });
      store.materialize();
      store.close();
      const session = fileSession(pkg, !signingOut)!;
      await requestStarted;
      if (signingOut) {
        setToken(cloud, null);
        finishList(Response.json({}, { status: 403 }));
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(fs.existsSync(pkg), true);
        setToken(cloud, 'test-token');
        assert.equal((await openCloudFile(cloud, id)).file, pkg);
      } else {
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(sockets.length, 1);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        sockets[0].dispatchEvent(new Event('close'));
        t.mock.timers.tick(500);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(session.stopped, false);
        assert.equal(sockets.length, 2);
        sockets[1].dispatchEvent(new Event('close'));
        t.mock.timers.tick(500);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(sockets.length, 2, 'the second retry waits longer');
        t.mock.timers.tick(500);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(sockets.length, 3);
        sockets[2].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
          type: 'welcome', protocol: 2, role: 'editor', me: { id: 'editor', name: 'Editor' },
          epoch: 1, seq: 0, known: [], limits: { opsPerMessage: 1000, actionBytes: 100_000 },
        }) }));
        await session.chain;
        assert.equal(session.status, 'connected');
        sockets[2].dispatchEvent(new Event('close'));
        t.mock.timers.tick(500);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(sockets.length, 4, 'a welcome resets the retry delay');
      }
    } finally {
      setToken(cloud, null);
      setCloudConfig({ clouds: [] });
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      resetCloudConfig();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

test('a legacy host leaves ordinary edits enabled and refuses whiteboard inserts before queuing', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-legacy-host-'));
    t.mock.method(os, 'homedir', () => dir);
    const cloud = 'http://127.0.0.1:9193', id = crypto.randomUUID();
    const pkg = path.join(dir, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const store = new FileStateStore(pkg, { cloud, file: id, name: 'Board', role: 'editor', author: { id: 'anna', name: 'Anna' },
        state: stateFromFiles({ children: [{ id: 'board', type: 'frame', children: [] }] }) });
    store.materialize();
    store.close();
    const { deliverOps } = await import('../src/cloud-files-ops.ts');
    const { receive } = await import('../src/cloud-files.ts');
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(dir, { recursive: true, force: true }); });
    const session = fileSession(pkg)!;
    const welcome = { type: 'welcome', protocol: 2, role: 'editor', me: { id: 'anna', name: 'Anna' },
        epoch: 1, seq: 0, known: [], limits: { opsPerMessage: 100, actionBytes: 1024 } };
    await receive(session, welcome);
    const file = path.join(pkg, 'document.json');
    const ops = [{ k: 'insert', parent: 'board', after: null, node: { id: 'note', type: 'sticky', color: 'yellow' } }] as const;
    assert.throws(() => deliverOps(file, [...ops]), /Update Canvas on the host/);
    assert.equal(session.store.replica.pending.length, 0);
    assert.equal(session.store.replica.view().node('note'), null);
    const { runStructure, serverClipboard, setServerClipboard } = await import('../src/structure.ts');
    const { topSeq } = await import('../src/history.ts');
    const paste = { kind: 'canvas/nodes' as const, v: 1 as const, source: '/tmp/Another.canvas/document.json', at: Date.now(),
        nodes: [ops[0].node], detached: [ops[0].node] };
    const before = fs.readFileSync(file, 'utf8'), history = topSeq(file);
    setServerClipboard(paste);
    t.after(() => setServerClipboard(null));
    await assert.rejects(runStructure(file, { op: 'paste', fromServer: true, place: { parent: 'board' } }, { source: 'user' }), /Update Canvas on the host/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(topSeq(file), history);
    assert.equal(serverClipboard(), paste);
    deliverOps(file, [{ k: 'set', id: 'board', props: { name: { v: 'Updated' } } }]);
    assert.equal(session.store.replica.pending.length, 1);
    await receive(session, { ...welcome, capabilities: ['whiteboard'] });
    deliverOps(file, [...ops]);
    assert.equal(session.store.replica.view().node('note')?.type, 'sticky');
    deliverOps(file, [{ k: 'set', id: 'board', props: { name: { v: 'After sticky' } } }]);
    const ids = session.store.replica.pending.map(p => p.action.id);
    await receive(session, welcome);
    const { fileInfo } = await import('../src/cloud-files.ts');
    assert.match(fileInfo(file)?.waitingForHost ?? '', /waiting for the Cloud host to update/);
    assert.equal(session.store.replica.outgoing(100, a => !a.ops.some(op => op.k === 'insert')).length, 1);
    assert.deepEqual(session.store.replica.pending.map(p => p.action.id), ids);
    await receive(session, { ...welcome, capabilities: ['whiteboard'] });
    assert.equal(fileInfo(file)?.waitingForHost, undefined);
    assert.deepEqual(session.store.replica.pending.map(p => p.action.id), ids);

    const motion = [{ id: 'fade', on: 'boardHover', tracks: [{ prop: 'opacity', to: 0.5 }] }];
    deliverOps(file, [{ k: 'set', id: 'board', props: { motion: { v: motion } } }]);
    const actionId = session.store.replica.pending.at(-1)!.action.id;
    const previousNotice = fileEvents.update;
    const notices: { file: string; message: string }[] = [];
    fileEvents.update = (file, message) => notices.push({ file, message });
    t.after(() => { fileEvents.update = previousNotice; });
    const agent = assert.rejects(checkCloudMotionWrite(file, actionId), { code: 'update_host', message: /older Canvas and must be updated/ });
    await receive(session, { type: 'reject', id: actionId, code: 'invalid', message: 'set on "board": "motion" is not a frame property' });
    await agent;
    assert.equal(notices.length, 1);
    assert.equal(notices[0].file, fs.realpathSync(file));
    assert.match(notices[0].message, /older Canvas and must be updated/);
    assert.equal(fileInfo(file)?.refused.at(-1)?.id, actionId);
    assert.deepEqual(session.store.replica.pending.map(p => p.action.id), ids);

    session.status = 'offline';
    deliverOps(file, [{ k: 'set', id: 'board', props: { motion: { v: motion } } }]);
    const offlineAction = session.store.replica.pending.at(-1)!.action.id;
    assert.deepEqual(await checkCloudMotionWrite(file, offlineAction), { actionId: offlineAction, status: 'pending' });
});

test('nested asset edits require support from the live file host', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-legacy-assets-')));
    const cloud = 'http://127.0.0.1:9197', id = crypto.randomUUID();
    const pkg = path.join(dir, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    t.mock.method(os, 'homedir', () => dir);
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(dir, { recursive: true, force: true }); });
    const store = new FileStateStore(pkg, { cloud, file: id, name: 'Board', role: 'editor', author: { id: 'anna', name: 'Anna' },
        state: stateFromFiles({ children: [] }) });
    store.close();
    const session = fileSession(pkg, false, true)!;
    const { receive } = await import('../src/cloud-files.ts');
    const { deliverOps } = await import('../src/cloud-files-ops.ts');
    const op = { k: 'blob', path: 'media/nested/fixture.png', sha256: 'a'.repeat(64), bytes: 8, type: 'image/png' } as const;
    const deliver = () => deliverOps(path.join(pkg, 'document.json'), [op]);
    assert.throws(deliver, { status: 426, message: 'Update Canvas on the Mac that hosts this Cloud to use these assets.' });
    assert.equal(session.store.replica.pending.length, 0);
    await receive(session, { type: 'welcome', protocol: 2, capabilities: ['extended-blob-paths'], role: 'editor',
        me: { id: 'anna', name: 'Anna' }, epoch: 1, seq: 0, known: [], limits: { opsPerMessage: 100, actionBytes: 1024 } });
    deliver();
    assert.equal(session.store.replica.pending.length, 1);
});

test('blob downloads skip unknown asset paths and return a notice', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-future-assets-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const {downloadBlobs} = await import('../src/cloud-files.ts');
    const blob = { sha256: 'a'.repeat(64), bytes: 8, type: 'image/png' };
    const notice = await downloadBlobs('http://127.0.0.1:9198', crypto.randomUUID(), dir, { 'future/fixture.av1': blob }, () => false);
    assert.match(notice ?? '', /1 unsupported asset/i);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('cache assets are installed relative to their verified parent', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-future-assets-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bytes = Buffer.from('fixture');
    const blob = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, type: 'image/png' };
    const {downloadBlobs} = await import('../src/cloud-files.ts');
    t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
    const cloud = 'http://127.0.0.1:9198';
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); });
    const rename = fs.renameSync;
    const cwd = process.cwd();
    const calls = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => rename(from, to));
    const open = fs.openSync;
    const opens = t.mock.method(fs, 'openSync', (file: fs.PathLike, flags: string | number, mode?: number) => open(file, flags, mode));
    await downloadBlobs(cloud, crypto.randomUUID(), dir, { 'media/nested/fixture.png': blob }, () => false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'media/nested/fixture.png')), bytes);
    assert.match(String(calls.mock.calls[0].arguments[1]), /^fixture\.png$/);
    assert.equal(process.cwd(), cwd);
    if (process.platform === 'darwin') {
        const temporary = opens.mock.calls.find(call => String(call.arguments[0]).includes('.asset-'));
        assert.ok(Number(temporary?.arguments[1]) & 0x20000000);
    }
});

for (const fixture of ['extended assets', 'page colours']) test(`moving ${fixture} to a basic transfer host explains why before import`, async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-legacy-move-assets-')));
    const source = path.join(dir, 'Design.canvas'), cloud = 'http://127.0.0.1:9199';
    fs.mkdirSync(path.join(source, 'media', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'document.json'), JSON.stringify({ version: '2.21', children: [] }));
    if (fixture === 'extended assets') fs.writeFileSync(path.join(source, 'media', 'nested', 'fixture.png'), 'image fixture');
    else fs.writeFileSync(path.join(source, 'widgets.json'), JSON.stringify({ widgets: [],
        pages: [{ id: 'first', name: 'First', boards: [], background: '#123456' }] }));
    t.mock.method(os, 'homedir', () => dir);
    const request = t.mock.method(globalThis, 'fetch', async (input: string) => {
        if (new URL(input).pathname === '/v1/info') return Response.json({ capabilities: ['files', 'file-transfer-v1'] });
        return Response.json({ message: 'Unexpected import request' }, { status: 400 });
    });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(dir, { recursive: true, force: true }); });
    const { handleCloudFiles } = await import('../src/cloud-files.ts');
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ cloud }))]), { method: 'POST', headers: { 'x-canvas': '1' } });
    let status = 0, reply: any;
    const res = { writeHead: (code: number) => { status = code; }, end: (body: string) => { reply = JSON.parse(body); } };
    const url = new URL('http://127.0.0.1/api/cloud/files/move?file=' + encodeURIComponent(source));
    await handleCloudFiles(req as unknown as IncomingMessage, res as unknown as ServerResponse, url);
    assert.equal(status, 426, JSON.stringify(reply));
    if (fixture === 'extended assets') assert.match(reply.error, /Update Canvas on the Mac that hosts this Cloud/);
    else assert.deepEqual(reply, { code: 'update_move_host', error: "This Cloud's host needs to update Canvas to keep page colours" });
    assert.equal(request.mock.calls.length, 1);
    assert.equal(fs.existsSync(source), true);
});

test('a comment snapshot and cache removal preserve the only copy of local votes', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-recover-votes-'));
    t.mock.method(os, 'homedir', () => dir);
    const cloud = 'http://127.0.0.1:9194', id = crypto.randomUUID();
    const pkg = path.join(dir, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const store = new FileStateStore(pkg, { cloud, file: id, name: 'Board', role: 'editor', author: { id: 'anna', name: 'Anna' },
        state: stateFromFiles({ children: [{ id: 'board', type: 'frame' }] }) });
    store.materialize();
    store.db.exec('CREATE TABLE comments_state(id INTEGER PRIMARY KEY, json TEXT NOT NULL)');
    const queued = { doc: id, opId: crypto.randomUUID(), at: new Date().toISOString(), op: { kind: 'vote.cast', vote: crypto.randomUUID(),
        ballot: crypto.randomUUID(), layer: 'board' } };
    store.db.prepare('INSERT INTO comments_state VALUES(1,?)').run(JSON.stringify({ comments: [], commentsSeq: 0, commentsPending: [queued] }));
    store.close();
    const { emptyComments, readCommentsFile } = await import('../src/comments-file.ts');
    const { clearLegacyFileVote, fileVoteState, receive } = await import('../src/cloud-files.ts');
    const votes = [{ id: crypto.randomUUID(), host: { id: 'another-mac', name: 'Anna' }, scope: { page: 'page' },
        on: 'anything', perPerson: 3, hidden: true, anonymous: false, state: 'ended', ballots: [] }] as import('../cloud/protocol.ts').Vote[];
    const clear = { ...votes[0], id: crypto.randomUUID() };
    fs.writeFileSync(path.join(pkg, 'comments.json'), JSON.stringify({ ...emptyComments(), doc: id, votes: [...votes, clear], voteConclusions: [votes[0].id], outbox: [queued] }));
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(dir, { recursive: true, force: true }); });
    await receive(fileSession(pkg)!, { type: 'comments.snapshot', threads: [], seq: 0 });
    assert.equal(readCommentsFile(pkg)?.votes, undefined);
    assert.deepEqual(fileVoteState(pkg)?.outbox, []);
    assert.deepEqual(fileVoteState(pkg)?.votes, [...votes, clear]);
    assert.equal(clearLegacyFileVote(pkg, clear.id), true);
    assert.deepEqual(fileVoteState(pkg)?.votes, votes);
    setCloudConfig({ clouds: [] });
    assert.equal(fs.existsSync(pkg), false);
    const recovered = path.join(dir, 'Documents', 'Canvas Recovered');
    const copy = readCommentsFile(path.join(recovered, fs.readdirSync(recovered)[0]));
    assert.deepEqual(copy?.votes, votes);
    assert.deepEqual(copy?.voteConclusions, [votes[0].id]);
});

test('moving a whiteboard to a legacy host leaves the local file intact', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-legacy-move-'));
    const cloud = 'http://127.0.0.1:9195', source = path.join(dir, 'Board.canvas');
    fs.mkdirSync(source);
    const document = JSON.stringify({ version: '2.21', children: [{ id: 'note', type: 'sticky', color: 'yellow' }] });
    fs.writeFileSync(path.join(source, 'document.json'), document);
    const request = t.mock.method(globalThis, 'fetch', async (input: string) => {
        assert.equal(new URL(input).pathname, '/v1/info');
        return Response.json({ protocol: 1, capabilities: ['files'] });
    });
    t.mock.method(os, 'homedir', () => dir);
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(dir, { recursive: true, force: true }); });
    const { handleCloudFiles } = await import('../src/cloud-files.ts');
    const { Readable } = await import('node:stream');
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ cloud }))]), { method: 'POST', headers: { 'x-canvas': '1' } });
    let status = 0, reply: any;
    const res = { writeHead: (code: number) => { status = code; }, end: (body: string) => { reply = JSON.parse(body); } };
    const url = new URL('http://127.0.0.1/api/cloud/files/move?file=' + encodeURIComponent(source));
    await handleCloudFiles(req as unknown as import('node:http').IncomingMessage, res as unknown as import('node:http').ServerResponse, url);
    assert.equal(status, 426, JSON.stringify(reply));
    assert.match(reply.error, /Update Canvas on the host/);
    assert.equal(request.mock.calls.length, 1);
    assert.equal(fs.readFileSync(path.join(source, 'document.json'), 'utf8'), document);
});

test('a background vote conclusion does not reopen a closed Cloud cache', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-closed-vote-'));
    t.mock.method(os, 'homedir', () => dir);
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
    const cloud = 'http://127.0.0.1:9196', id = crypto.randomUUID(), vote = crypto.randomUUID();
    const pkg = path.join(dir, 'Library', 'Application Support', 'Canvas', 'cloud-files', cloudKey(cloud), id + '.canvas');
    const store = new FileStateStore(pkg, { cloud, file: id, name: 'Board', role: 'editor', author: { id: 'anna', name: 'Anna' },
        state: stateFromFiles({ children: [{ id: 'board', type: 'frame' }] }) });
    store.materialize();
    store.close();
    const { emptyComments, writeCommentsFile } = await import('../src/comments-file.ts');
    const { fileInfo } = await import('../src/cloud-files.ts');
    const { syncVoteConclusions } = await import('../src/votes.ts');
    writeCommentsFile(pkg, { ...emptyComments(), doc: id, voteConclusions: [vote], cloudVotes: [{
        id: vote, state: 'ended', scope: { page: 'page-1' }, on: 'anything', hidden: true, anonymous: false, perPerson: 1, ballots: [],
    }] });
    setCloudConfig({ clouds: [{ url: cloud, devEmail: 'anna@example.test' }] });
    t.after(() => { setCloudConfig({ clouds: [] }); resetCloudConfig(); fs.rmSync(dir, { recursive: true, force: true }); });
    await syncVoteConclusions(pkg, { changed: () => assert.fail('A closed file changed'), place: async () => assert.fail('A closed file was edited') });
    assert.equal(fileInfo(pkg, false), null);
});

test("an invalid Cloud message releases the comments batch for retry", async () => {
  const { receive } = await import("../src/cloud-files.ts");
  const pending = { doc: crypto.randomUUID(), opId: crypto.randomUUID(), at: new Date().toISOString(),
    op: { kind: "vote.end" as const, vote: crypto.randomUUID() } };
  const s = { stopped: false, commentsPending: [pending], commentsInFlight: new Set([pending.opId]),
    store: { receive: () => "hello", meta: { role: "owner" } } };
  await receive(s as unknown as Parameters<typeof receive>[0], { type: "error", code: "invalid", message: "Try again" }).catch(() => {});
  assert.deepEqual([...s.commentsInFlight], []);
  assert.deepEqual(s.commentsPending, [pending]);
});
