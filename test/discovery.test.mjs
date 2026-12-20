import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverModels } from '../discovery.mjs';
import Plugin from '../index.mjs';
import { ModelRunner } from '../models.mjs';

async function install(root, link, { id = link, source = join(root, '.sources', link.replaceAll('/', '-')), gguf = false, vision = 'none' } = {}) {
  const assembly = join(root, '.resolved', link.replaceAll('/', '-'));
  const weights = gguf ? 'target/model.gguf' : 'target/model.safetensors';
  const files = {};
  for (const name of ['config.json', 'target/config.json', weights, 'draft/config.json', 'draft/model.safetensors']) {
    const path = join(source, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, name.endsWith('.json') ? '{"max_position_embeddings":8192}' : 'weights');
    await mkdir(join(assembly, name, '..'), { recursive: true });
    await symlink(path, join(assembly, name));
    files[name] = { path, bytes: (await stat(path)).size };
  }
  await writeFile(join(assembly, 'model.json'), JSON.stringify({ version: 1, model: id, target_format: gguf ? 'gguf' : 'mlx-affine', vision_format: vision, files }));
  await mkdir(join(root, link, '..'), { recursive: true });
  await symlink(assembly, join(root, link));
  return source;
}

test('a GGUF path selection shares its named model and still accepts old requests', async testContext => {
  const root = await mkdtemp(join(tmpdir(), 'splash-discovery-'));
  try {
    const id = 'owner/qwen:Q4_K_M';
    const source = await install(root, id, { gguf: true });
    const path = join(source, 'target/model.gguf');
    await install(root, '.selections/hash', { id: path, source, gguf: true });
    const plugin = await Plugin({}, { modelsDir: root });
    const models = await plugin.provider.models();
    assert.deepEqual(Object.keys(models), [id]);
    assert.deepEqual(models[id].former, [path]);
    const loader = await plugin.auth.loader(async () => ({ type: 'api', key: 'local' }));
    const list = await loader.fetch('http://127.0.0.1:8000/v1/models');
    assert.deepEqual((await list.json()).data, [{ id, object: 'model', owned_by: 'splash' }]);
    testContext.mock.method(ModelRunner.prototype, 'request', (model, endpoint, init) => {
      assert.equal(model.id, id);
      assert.equal(endpoint, '/chat/completions');
      assert.deepEqual(JSON.parse(init.body), { model: id, messages: [] });
      assert.equal(new Headers(init.headers).has('content-length'), false);
      return new Response('ok');
    });
    const body = JSON.stringify({ model: path, messages: [] });
    const response = await loader.fetch('http://127.0.0.1:8000/v1/chat/completions', {
      method: 'POST', body, headers: { 'content-length': String(Buffer.byteLength(body)) },
    });
    assert.equal(await response.text(), 'ok');
    await rm(join(root, id));
    assert.deepEqual(Object.keys(await plugin.provider.models()), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('keeps named models (including named selections) and ignores standalone local paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'splash-discovery-'));
  try {
    const source = await install(root, 'owner/a');
    await install(root, 'owner/b', { source });
    await install(root, '.selections/named', { id: 'owner/c' });
    const path = join(source, 'target');
    await install(root, '.selections/vision', { id: path, source, vision: 'safetensors' });
    const other = join(root, 'other', 'target');
    await install(root, '.selections/other', { id: other, source: join(root, 'other') });
    assert.deepEqual((await discoverModels(root)).map(model => model.id).sort(), ['owner/a', 'owner/b', 'owner/c']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('refresh discovers installations, removes broken models and ignores old packages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'splash-discovery-'));
  try {
    const a = await install(root, 'owner/a');
    const plugin = await Plugin({}, { modelsDir: root });
    assert.deepEqual(Object.keys(await plugin.provider.models()), ['owner/a']);
    await install(root, 'owner/b');
    assert.deepEqual(Object.keys(await plugin.provider.models()), ['owner/a', 'owner/b']);
    await rm(join(a, 'target/model.safetensors'));
    assert.deepEqual((await discoverModels(root)).map(m => m.id), ['owner/b']);
    const models = await plugin.provider.models();
    assert.equal(models['owner/b'].limit.context, 8192);
    const loader = await plugin.auth.loader(async () => ({ type: 'api', key: 'local' }));
    const response = await loader.fetch('http://127.0.0.1:8000/v1/chat/completions', { method: 'POST', body: '{"model":"owner/missing"}' });
    assert.equal(response.status, 404);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('switch waits for previous response then terminates old process', async () => {
  const runner = new ModelRunner({ command: new URL('./server.mjs', import.meta.url).pathname, idleMs: 50 });
  const model = id => ({ id, args: [], limit: { context: 4096 } });
  try {
    const a = await runner.request(model('a'), '/chat/completions', {});
    const pid = Number(a.headers.get('x-pid'));
    let switched = false;
    const pending = runner.request(model('b'), '/chat/completions', {}).then(r => { switched = true; return r; });
    assert.equal(switched, false);
    assert.equal(await a.text(), 'firstlast');
    const b = await pending;
    assert.equal(b.headers.get('x-model'), 'b');
    assert.throws(() => process.kill(pid, 0));
    await b.body.cancel();
  } finally { await runner.runtime?.close(); }
});
