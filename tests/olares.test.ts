import assert from 'node:assert/strict';
import test from 'node:test';
import { generateLocalImage, generateLocalVideo, testLocalVideoConnection } from '../server/providers/local-video.ts';
import { prepareLocalImageRequest } from '../server/providers/local-image-request.ts';
import { isOlaresRouter, listOlaresModels } from '../server/providers/olares.ts';

const provider = {
  id: 'test', name: 'Router', kind: 'local-video' as const, enabled: true,
  baseUrl: 'https://router.example.olares.cn/v1/', apiKey: 'test-only',
};
const catalog = { data: [
  { id: 'Olares/z', name: 'Z-Image-Turbo', creative: { media: 'image', operations: ['generate'] } },
  { id: 'Olares/flux', name: 'Flux.2 Dev', mode: 'image_generation' },
  { id: 'Olares/qwen', name: 'Qwen-Image 2.1', mode: 'image_generation' },
  { id: 'Olares/h3', name: 'MiniMax H3 Reference to Audio-Video', mode: 'video_generation' },
  { id: 'Olares/chat', mode: 'chat' },
] };
const options = { ...provider, prompt: 'Rain', aspectRatio: '9:16' };

test('only select HTTPS Router endpoints', () => {
  assert.ok(isOlaresRouter(provider.baseUrl));
  for (const url of ['http://localhost:8188', 'https://router.example.olares.cn.invalid', provider.baseUrl + 'other']) {
    assert.equal(isOlaresRouter(url), false);
  }
});

test('discover media scenes and test connection without probing ComfyUI', async t => {
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.pathname, '/v1/models');
    return Response.json(catalog);
  });
  assert.equal((await testLocalVideoConnection(provider)).modelCount, 4);
  const models = await listOlaresModels(provider);
  assert.deepEqual(models[0].supportedModes, ['text-to-image']);
  assert.equal(models[3].modality, 'video');
});

for (const scene of ['z', 'flux', 'qwen', 'h3']) {
  test('submit and download ' + scene, async t => {
    const video = scene === 'h3';
    const path = video ? '/v1/videos' : '/v1/generations';
    let dispatched = 0;
    const beforeDispatch = async () => { dispatched++; };
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
      calls.push(url.pathname);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('Authorization'), 'Bearer test-only');
      assert.equal(init.redirect, 'error');
      if (url.pathname === '/v1/models') return Response.json(catalog);
      if (url.pathname === path) {
        assert.equal(dispatched, 1);
        assert.equal(headers.get('Prefer'), 'respond-async');
        const body = JSON.parse(String(init.body));
        assert.equal(body.operation, video ? 'edit' : 'generate');
        assert.equal(body.output, undefined);
        const params = body.flowstudio.params;
        if (video) {
          assert.deepEqual(body.inputs.images, ['data:image/png;base64,YQ==']);
          assert.deepEqual(params, { prompt__138: 'Rain', aspect_ratio: '9:16 (Portrait Widescreen)',
            megapixels: '0.92', fps: 24, value__132: 5 });
        } else if (scene === 'qwen') {
          assert.deepEqual(params, { prompt: 'Rain', aspect_ratio: '9:16 (Portrait Widescreen)', megapixels: '0.92' });
        } else assert.deepEqual(params, { text: 'Rain', size: '720x1280' });
        return Response.json({ id: 'job', status: 'queued' }, { status: 202 });
      }
      if (url.pathname === path + '/job') return Response.json({ status: 'completed',
        outputs: video ? [] : [{ content_url: '/result' }] });
      return new Response('media', { headers: { 'Content-Type': video ? 'video/mp4' : 'image/png' } });
    });
    const model = 'Olares/' + scene;
    const image = Buffer.from('a');
    const result = video
      ? await generateLocalVideo({ ...options, model, image, referenceImages: [image], beforeDispatch })
      : await generateLocalImage(await prepareLocalImageRequest(provider, model, { ...options, beforeDispatch }, []));
    assert.equal(result.outputs[0].buffer.toString(), 'media');
    assert.deepEqual(calls, ['/v1/models', path, path + '/job', video ? path + '/job/content' : '/result']);
  });
}

test('reject foreign downloads, failed jobs and cancellation', async t => {
  const opts = { ...options, model: 'Olares/z' };
  const jobs = [
    { id: 'one', status: 'completed', outputs: [{ content_url: 'https://external.invalid/file' }] },
    { id: 'two', status: 'failed' },
  ];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.origin, new URL(provider.baseUrl).origin);
    return Response.json(url.pathname.endsWith('/models') ? catalog : jobs.shift());
  });
  await assert.rejects(generateLocalImage(opts), /origin/);
  await assert.rejects(generateLocalImage(opts), /failed/);
  await assert.rejects(generateLocalImage({ ...opts, signal: AbortSignal.abort() }), /abort/i);
});

test('route canvas models through the configured local provider', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ProviderService } = await import('../server/providers/store.ts');
  const dir = await mkdtemp(join(tmpdir(), 'olares-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const providerId = 'local-minimax-h3';
  await writeFile(config, JSON.stringify({ providers: [
    { ...provider, id: providerId, notes: 'engine=sglang' },
    { id: 'opendesign-account', kind: 'opendesign-account', enabled: false },
  ] }));
  const service = new ProviderService(config);
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname === '/v1/models') return Response.json(catalog);
    if (url.pathname === '/v1/generations' || url.pathname === '/v1/videos') {
      return Response.json({ status: 'completed', id: 'job', outputs: [{ content_url: url.pathname + '/file' }] });
    }
    assert.match(url.pathname, /^\/v1\/(videos|generations)\/file$/);
    return new Response('media', { headers: { 'Content-Type': url.pathname.includes('videos') ? 'video/mp4' : 'image/png' } });
  });
  const req = { requiredProviderId: providerId, prompt: 'Rain' };
  assert.equal((await service.generateImage({ ...req, model: 'Olares/z' })).predictionId, 'job');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  assert.equal((await service.generateVideo({ ...req, model: 'Olares/h3', image, mode: 'image-to-video' })).predictionId, 'job');
});
