import { compatibleFetch } from './compatible.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import type { LocalVideoGenerationOptions, LocalGenerationResult } from './local-video.ts';

type Connection = Pick<ProviderConfig, 'baseUrl' | 'apiKey'>;
type Media = 'image' | 'video';
interface Scene {
  id: string;
  name?: string;
  mode?: string;
  creative?: { media?: string; operations?: string[] };
  flowstudio?: { parameters?: { key: string }[] };
}

export function isOlaresRouter(baseUrl?: string): boolean {
  if (!baseUrl || !URL.canParse(baseUrl)) return false;
  const url = new URL(baseUrl);
  return url.protocol === 'https:' && /^router\.[a-z0-9.-]+\.olares\.(cn|com)$/.test(url.hostname)
    && !url.username && !url.password && !url.search && !url.hash && /^\/(v1\/?)?$/.test(url.pathname);
}

async function request(conn: Connection, path: string, signal: AbortSignal, body?: object) {
  if (!isOlaresRouter(conn.baseUrl)) throw new Error('Invalid Olares Router URL');
  const base = new URL(conn.baseUrl!);
  const url = new URL(path, base.origin + '/v1/');
  if (url.origin !== base.origin || url.username || url.password) throw new Error('Unexpected Olares output origin');
  const headers = new Headers();
  if (conn.apiKey) headers.set('Authorization', 'Bearer ' + conn.apiKey);
  if (body) {
    headers.set('Content-Type', 'application/json');
    headers.set('Prefer', 'respond-async');
  }
  const response = await compatibleFetch(url, {
    method: body ? 'POST' : 'GET', headers, signal, redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`Olares Router returned HTTP ${response.status}`);
  return response;
}

function deadline(signal: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function mediaOf(scene: Scene) {
  return scene.creative?.media ?? scene.mode?.replace(/_generation$/, '');
}

async function scenes(conn: Connection, signal?: AbortSignal): Promise<Scene[]> {
  const result = await request(conn, 'models', deadline(signal, 10000));
  const { data } = await result.json() as { data: Scene[] };
  if (!Array.isArray(data)) throw new Error('Invalid Olares catalog');
  return data.filter(s => s.id?.startsWith('Olares/') && ['image', 'video'].includes(mediaOf(s) ?? ''));
}

function profile(scene: Scene) {
  const keys = new Set(scene.flowstudio?.parameters?.map(p => p.key));
  const name = scene.name ?? '';
  if (keys.has('prompt__138') || /minimax.*h3.*ref/i.test(name)) return 'h3';
  if (keys.has('text') && keys.has('size') || /flux\.?2|z-image/i.test(name)) return 'size';
  if (keys.has('aspect_ratio') && keys.has('megapixels') || /qwen.image/i.test(name)) return 'qwen';
  return 'generic';
}

export async function listOlaresModels(provider: ProviderConfig, signal?: AbortSignal): Promise<ModelDescriptor[]> {
  return (await scenes(provider, signal)).map(scene => {
    const video = mediaOf(scene) === 'video';
    const name = scene.name || scene.id;
    const operations = scene.creative?.operations;
    const supportedModes = video
      ? profile(scene) === 'h3' ? ['reference-to-video', 'image-to-video']
        : ['text-to-video', 'image-to-video', 'first-last-frame']
      : [...(!operations?.length || operations.includes('generate') ? ['text-to-image'] : []),
        ...(operations?.includes('edit') ? ['image-to-image'] : [])];
    return {
      id: scene.id, name, displayName: name, providerId: provider.id, providerKind: 'local-video',
      modality: video ? 'video' : 'image', costTier: 'budget-10x',
      categories: ['LOCAL', ...supportedModes.map(mode => mode.toUpperCase())], supportedModes,
      supportsReferenceImages: supportedModes.some(mode => mode === 'image-to-image' || mode === 'reference-to-video'),
      defaultParams: video ? { duration: 5, resolution: '720p' } : undefined,
    };
  });
}

export async function olaresCatalog(provider: ProviderConfig, signal: AbortSignal | undefined, reportFailure: (error: unknown) => void) {
  try {
    return await listOlaresModels(provider, signal);
  } catch (error) {
    signal?.throwIfAborted();
    reportFailure(error);
    return [];
  }
}

export async function probeOlares(provider: ProviderConfig, startedAt: number, signal?: AbortSignal) {
  const models = await listOlaresModels(provider, signal);
  return { ok: true, message: 'Connected to Olares Router', modelCount: models.length, latencyMs: Date.now() - startedAt };
}

const ratios: Record<string, [string, string]> = {
  '1:1': ['Square', '1024x1024'], '9:16': ['Portrait Widescreen', '720x1280'],
  '16:9': ['Widescreen', '1280x720'], '4:3': ['Standard', '1024x768'],
  '3:4': ['Portrait Standard', '768x1024'], '3:2': ['Photo', '1152x768'],
  '2:3': ['Portrait Photo', '768x1152'], '21:9': ['Ultrawide', '1920x816'],
};

function payload(opts: LocalVideoGenerationOptions, media: Media, scene: Scene, images: string[]) {
  const { prompt, model, seed } = opts;
  const ratio = opts.aspectRatio || (media === 'image' ? '1:1' : '16:9');
  if (!Object.hasOwn(ratios, ratio)) throw new Error('Unsupported Olares aspect ratio');
  const [label, size] = ratios[ratio];
  const aspect = ratio + ' (' + label + ')';
  const base = { model, prompt, seed: Number.isFinite(seed) ? seed : undefined,
    inputs: images.length ? { images } : undefined };
  const kind = profile(scene);
  if (media === 'image') {
    const operation = images.length ? 'edit' : 'generate';
    const operations = scene.creative?.operations;
    if (operations?.length && !operations.includes(operation)) throw new Error('Unsupported Olares image operation');
    if (images.length) return { ...base, operation };
    if (kind === 'size') return { ...base, operation, flowstudio: { params: { text: prompt, size } } };
    if (kind === 'qwen') return { ...base, operation, flowstudio: { params: { prompt, aspect_ratio: aspect, megapixels: '0.92' } } };
    return { ...base, operation, output: { aspect_ratio: ratio } };
  }
  const seconds = Math.round(opts.duration ?? 5);
  const resolution = opts.resolution ?? '720p';
  if (kind === 'h3') {
    if (!images.length || images.length > 3) throw new Error('Olares H3 requires one to three images');
    if (!(seconds >= 2 && seconds <= 15)) throw new Error('Olares H3 requires 2 to 15 seconds');
    if (!['480p', '720p'].includes(resolution)) throw new Error('Unsupported Olares H3 resolution');
    return { ...base, operation: 'edit', flowstudio: { params: {
      prompt__138: prompt, aspect_ratio: aspect, megapixels: resolution === '720p' ? '0.92' : '0.41',
      fps: 24, value__132: seconds,
    } } };
  }
  return { ...base, seconds, resolution, ...(images.length ? { operation: 'first_last_frame' } : { aspect_ratio: ratio }) };
}

interface Job {
  id?: string;
  status?: string;
  outputs?: { content_url?: string; url?: string }[];
}
type ResolveImage = (image: string | Buffer, filename: string, signal?: AbortSignal) =>
  Promise<{ buffer: Buffer; mimeType: string }>;

export async function generateOlares(opts: LocalVideoGenerationOptions, media: Media, resolve: ResolveImage): Promise<LocalGenerationResult> {
  const signal = deadline(opts.signal, 30 * 60_000);
  signal.throwIfAborted();
  const scene = (await scenes(opts, signal)).find(s => s.id === opts.model && mediaOf(s) === media);
  if (!scene) throw new Error('Olares scene is unavailable');
  const images: string[] = [];
  for (const input of new Set([opts.image, opts.lastImage, ...opts.referenceImages ?? []])) {
    if (!input) continue;
    const { buffer, mimeType } = await resolve(input, 'reference.png', signal);
    if (!mimeType.startsWith('image/') || !buffer.length) throw new Error('Invalid Olares reference image');
    images.push(`data:${mimeType};base64,${buffer.toString('base64')}`);
  }
  const body = payload(opts, media, scene, images);
  const path = media === 'video' ? 'videos' : 'generations';
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  let job = await (await request(opts, path, signal, body)).json() as Job;
  const id = job.id;
  if (!id || !/^[\w-]+$/.test(id)) throw new Error('Invalid Olares job ID');
  const jobPath = path + '/' + id;
  while (!['completed', 'succeeded', 'done'].includes(job.status ?? '')) {
    if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(job.status ?? '')) {
      throw new Error(`Olares job ${id} ${job.status}`);
    }
    await opts.onProgress?.('Waiting for Olares Router');
    await delay(5000, undefined, { signal });
    job = await (await request(opts, jobPath, signal)).json() as Job;
  }
  const output = job.outputs?.find(item => item.content_url || item.url);
  const pathToMedia = output?.content_url || output?.url || (media === 'video' ? jobPath + '/content' : '');
  if (!pathToMedia) throw new Error('Missing Olares output');
  const result = await request(opts, pathToMedia, signal);
  const mimeType = result.headers.get('content-type')?.split(';')[0] ?? '';
  if (!mimeType.startsWith(media + '/')) throw new Error('Unexpected Olares output type');
  const buffer = Buffer.from(await result.arrayBuffer());
  if (!buffer.length) throw new Error('Empty Olares output');
  return { predictionId: id, outputs: [{ buffer, mimeType }] };
}
