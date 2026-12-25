import {
  createCipheriv,
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import { AccessBlockedError, UnreachableError } from './errors.js';
import type { HttpClient } from './goodreads-http.js';

export const WAF_TOKEN_COOKIE = 'aws-waf-token';

const WAF_SCRIPT_SRC_PATTERN = /<script[^>]+src=["']([^"']*\/challenge\.js)["']/i;
const GOKU_PROPS_PATTERN = /window\.gokuProps\s*=\s*(\{[\s\S]*?\});/;
const API_VERSION_PATTERN = /apiVersion['"]?\s*:\s*function\(\)\s*\{\s*return\s*['"](\d+)['"]/;
const BANDWIDTH_SIZES_PATTERN =
  /networkBandwidthSizes['"]?\s*:\s*function\(\)\s*\{\s*return\s*['"]([\d,]+)['"]/;
const DEFAULT_BANDWIDTH_SIZES = [1024, 10240, 102400, 1048576, 10485760];
// Public constant shipped in the AWS WAF challenge.js, not a secret.
const FINGERPRINT_KEY = Buffer.from(
  '6f71a512b1e035eaab53d8be73120d3fb68a0ca346b9560aab3e5cdf753d5e98',
  'hex',
);
const SOLUTION_TIME_LIMIT_MS = 10_000;
// Must match the user agent sent by impit-http-client.ts.
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const SCRYPT_CHALLENGE_TYPE = 'h72f957df656e80ba55f5d8ce2e8c7ccb59687dba3bfb273d54b08a261b2f3002';
const HASH_CHALLENGE_TYPE = 'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f';
const BANDWIDTH_CHALLENGE_TYPE =
  'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25';
const GPU_VENDOR = 'Google Inc. (Intel)';
const GPU_MODEL =
  'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const GPU_EXTENSIONS = [
  'ANGLE_instanced_arrays',
  'EXT_blend_minmax',
  'EXT_clip_control',
  'EXT_color_buffer_half_float',
  'EXT_depth_clamp',
  'EXT_disjoint_timer_query',
  'EXT_float_blend',
  'EXT_frag_depth',
  'EXT_polygon_offset_clamp',
  'EXT_shader_texture_lod',
  'EXT_texture_compression_bptc',
  'EXT_texture_compression_rgtc',
  'EXT_texture_filter_anisotropic',
  'EXT_texture_mirror_clamp_to_edge',
  'EXT_sRGB',
  'KHR_parallel_shader_compile',
  'OES_element_index_uint',
  'OES_fbo_render_mipmap',
  'OES_standard_derivatives',
  'OES_texture_float',
  'OES_texture_float_linear',
  'OES_texture_half_float',
  'OES_texture_half_float_linear',
  'OES_vertex_array_object',
  'WEBGL_blend_func_extended',
  'WEBGL_color_buffer_float',
  'WEBGL_compressed_texture_s3tc',
  'WEBGL_compressed_texture_s3tc_srgb',
  'WEBGL_debug_renderer_info',
  'WEBGL_debug_shaders',
  'WEBGL_depth_texture',
  'WEBGL_draw_buffers',
  'WEBGL_lose_context',
  'WEBGL_multi_draw',
  'WEBGL_polygon_mode',
];
const PLUGINS = [
  { name: 'PDF Viewer', str: 'PDF Viewer ' },
  { name: 'Chrome PDF Viewer', str: 'Chrome PDF Viewer ' },
  { name: 'Chromium PDF Viewer', str: 'Chromium PDF Viewer ' },
  { name: 'Microsoft Edge PDF Viewer', str: 'Microsoft Edge PDF Viewer ' },
  { name: 'WebKit built-in PDF', str: 'WebKit built-in PDF ' },
];

type ProofOfWorkKind = 'scrypt' | 'hash';
type WafChallengeKind = ProofOfWorkKind | 'bandwidth';

const CHALLENGE_KINDS: Record<string, WafChallengeKind> = {
  [SCRYPT_CHALLENGE_TYPE]: 'scrypt',
  [HASH_CHALLENGE_TYPE]: 'hash',
  [BANDWIDTH_CHALLENGE_TYPE]: 'bandwidth',
};

type WafChallengePage = {
  challengeScriptUrl: string;
  endpoint: string;
  gokuProps: Record<string, unknown>;
};

type WafChallengeScript = {
  apiVersion: string;
  bandwidthSizes: number[];
};

type WafChallengeInputs = {
  challenge: { input: string; region?: string };
  challengeType: string;
  difficulty: number;
};

type WafVerifyRequest = {
  url: string;
  contentType: string;
  body: string;
};

const createWafError = (reason: string): AccessBlockedError =>
  new AccessBlockedError(`AWS WAF challenge: ${reason}`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isWafTokenHostname = (hostname: string): boolean =>
  hostname === 'token.awswaf.com' || hostname.endsWith('.token.awswaf.com');

const resolveWafScriptUrl = (src: string): string | null => {
  try {
    const url = new URL(src, 'https://www.goodreads.com/');
    if (url.protocol !== 'https:' || !isWafTokenHostname(url.hostname)) return null;
    if (!url.pathname.endsWith('/challenge.js')) return null;
    return url.toString();
  } catch {
    return null;
  }
};

export const isAwsWafChallengePage = (html: string): boolean =>
  WAF_SCRIPT_SRC_PATTERN.test(html) && GOKU_PROPS_PATTERN.test(html);

const parseWafChallengePage = (html: string): WafChallengePage | null => {
  const scriptSrc = WAF_SCRIPT_SRC_PATTERN.exec(html)?.[1];
  if (scriptSrc === undefined) return null;
  const challengeScriptUrl = resolveWafScriptUrl(scriptSrc);
  if (challengeScriptUrl === null) return null;

  const gokuPropsText = GOKU_PROPS_PATTERN.exec(html)?.[1];
  if (gokuPropsText === undefined) return null;
  let gokuProps: unknown;
  try {
    gokuProps = JSON.parse(gokuPropsText);
  } catch {
    return null;
  }
  if (!isRecord(gokuProps)) return null;

  const challengeUrl = new URL(challengeScriptUrl);
  const endpoint = `${challengeUrl.origin}${challengeUrl.pathname.slice(0, -'/challenge.js'.length)}`;
  return { challengeScriptUrl, endpoint, gokuProps };
};

const parseChallengeScript = (content: string): WafChallengeScript | null => {
  const apiVersion = API_VERSION_PATTERN.exec(content)?.[1];
  if (apiVersion === undefined) return null;

  const sizesText = BANDWIDTH_SIZES_PATTERN.exec(content)?.[1];
  const parsedSizes =
    sizesText === undefined
      ? []
      : sizesText
          .split(',')
          .map((value) => Number(value))
          .filter((value) => Number.isFinite(value) && value > 0);
  return {
    apiVersion,
    bandwidthSizes: parsedSizes.length > 0 ? parsedSizes : DEFAULT_BANDWIDTH_SIZES,
  };
};

const parseChallengeInputs = (value: unknown): WafChallengeInputs | null => {
  if (!isRecord(value) || !isRecord(value.challenge)) return null;
  const { input, region } = value.challenge;
  if (typeof input !== 'string' || input.length === 0) return null;
  if (region !== undefined && typeof region !== 'string') return null;
  if (typeof value.challenge_type !== 'string' || value.challenge_type.length === 0) return null;
  if (
    typeof value.difficulty !== 'number' ||
    !Number.isInteger(value.difficulty) ||
    value.difficulty < 1
  ) {
    return null;
  }
  return {
    challenge: region === undefined ? { input } : { input, region },
    challengeType: value.challenge_type,
    difficulty: value.difficulty,
  };
};

const fetchWafText = async (
  client: HttpClient,
  url: string,
  init?: Parameters<HttpClient['fetch']>[1],
): Promise<string | null> => {
  let response: Awaited<ReturnType<HttpClient['fetch']>>;
  try {
    response = await client.fetch(url, init);
  } catch {
    throw new UnreachableError();
  }
  if (!response.ok) return null;
  try {
    return await response.text();
  } catch {
    throw new UnreachableError();
  }
};

const crc32 = (text: string): string => {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, '0');
};

const encryptFingerprint = (fingerprintText: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', FINGERPRINT_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(fingerprintText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}::${Buffer.concat([ciphertext, tag]).toString('hex')}`;
};

const createFingerprint = (
  userAgent: string,
  { location, referrer }: { location: string; referrer: string },
): { checksum: string; present: string } => {
  const start = Date.now();
  const elapsed = randomInt(3, 16);
  const histogramBins = Array.from({ length: 256 }, (_value, index) =>
    index === 0 || index === 255 ? randomInt(14473, 16574) : randomInt(0, 41),
  );
  const fingerprint = {
    metrics: {
      fp2: 1,
      browser: 0,
      capabilities: 1,
      gpu: 7,
      dnt: 0,
      math: 0,
      screen: 0,
      navigator: 0,
      auto: 1,
      stealth: 0,
      subtle: 0,
      canvas: 5,
      formdetector: 1,
      be: 0,
    },
    start,
    flashVersion: null,
    plugins: PLUGINS,
    dupedPlugins: [
      'PDF Viewer Chrome PDF Viewer Chromium PDF Viewer ',
      'Microsoft Edge PDF Viewer WebKit built-in PDF ||1920-1080-1032-24-*-*-*',
    ],
    screenInfo: '1920-1080-1032-24-*-*-*',
    referrer,
    userAgent,
    location,
    webDriver: false,
    capabilities: {
      css: {
        textShadow: 1,
        WebkitTextStroke: 1,
        boxShadow: 1,
        borderRadius: 1,
        borderImage: 1,
        opacity: 1,
        transform: 1,
        transition: 1,
      },
      js: {
        audio: true,
        geolocation: false,
        localStorage: 'supported',
        touch: false,
        video: true,
        webWorker: true,
      },
      elapsed,
    },
    gpu: {
      vendor: GPU_VENDOR,
      model: GPU_MODEL,
      extensions: GPU_EXTENSIONS,
    },
    dnt: null,
    math: {
      tan: '-1.4214488238747245',
      sin: '0.8178819121159085',
      cos: '-0.5753861119575491',
    },
    automation: {
      wd: { properties: { document: [], window: [], navigator: [] } },
      phantom: { properties: { window: [] } },
    },
    stealth: { t1: 0, t2: 0, i: 1, mte: 0, mtd: false },
    crypto: {
      crypto: 1,
      subtle: 1,
      encrypt: true,
      decrypt: true,
      wrapKey: true,
      unwrapKey: true,
      sign: true,
      verify: true,
      digest: true,
      deriveBits: true,
      deriveKey: true,
      getRandomValues: true,
      randomUUID: true,
    },
    canvas: {
      hash: randomInt(645172295, 735192296),
      emailHash: null,
      histogramBins,
    },
    formDetected: false,
    numForms: 0,
    numFormElements: 0,
    be: { si: false },
    end: start + elapsed,
    errors: [],
    version: '2.4.0',
    id: randomUUID(),
  };
  const serialized = JSON.stringify(fingerprint);
  const checksum = crc32(serialized);
  return {
    checksum,
    present: encryptFingerprint(`${checksum}#${serialized}`),
  };
};

const matchesDifficulty = (digest: Buffer, difficulty: number): boolean => {
  const fullBytes = Math.floor(difficulty / 8);
  const remainingBits = difficulty % 8;
  for (let index = 0; index < fullBytes; index += 1) {
    if (digest[index] !== 0) return false;
  }
  if (remainingBits === 0) return true;
  const nextByte = digest[fullBytes];
  if (nextByte === undefined) return false;
  const mask = (0xff << (8 - remainingBits)) & 0xff;
  return (nextByte & mask) === 0;
};

const PROOF_OF_WORK_DIGESTS: Record<ProofOfWorkKind, (text: string, checksum: string) => Buffer> = {
  hash: (text) => createHash('sha256').update(text).digest(),
  scrypt: (text, checksum) => scryptSync(text, checksum, 16, { N: 128, r: 8, p: 1 }),
};

const solveProofOfWork = (
  kind: ProofOfWorkKind,
  { challenge, difficulty }: WafChallengeInputs,
  checksum: string,
): string => {
  const createDigest = PROOF_OF_WORK_DIGESTS[kind];
  const prefix = `${challenge.input}${checksum}`;
  const deadline = Date.now() + SOLUTION_TIME_LIMIT_MS;
  for (let counter = 1; Date.now() < deadline; counter += 1) {
    if (matchesDifficulty(createDigest(`${prefix}${counter}`, checksum), difficulty)) {
      return counter.toString();
    }
  }
  throw createWafError(`no solution found in time for difficulty ${difficulty}`);
};

const createChallengeMetrics = (): Record<string, unknown>[] => [
  { name: '2', value: 0.5 + Math.random() / 2, unit: '2' },
  { name: '100', value: 13, unit: '2' },
  { name: '102', value: 0, unit: '2' },
  { name: '111', value: 9, unit: '2' },
  { name: '103', value: 8, unit: '2' },
  { name: '104', value: 0, unit: '2' },
  { name: '105', value: 0, unit: '2' },
  { name: '106', value: 0, unit: '2' },
  { name: '107', value: 0, unit: '2' },
  { name: '110', value: 0, unit: '2' },
  { name: '108', value: 3, unit: '2' },
  { name: '101', value: 1, unit: '2' },
  { name: '115', value: 1, unit: '2' },
  { name: '114', value: 11, unit: '2' },
  { name: '14', value: 0, unit: '4' },
  { name: '3', value: 2.4, unit: '2' },
  { name: '1', value: 41.5, unit: '2' },
];

const createMultipartBody = (
  boundary: string,
  metadataText: string,
  solutionData: string,
): string =>
  [
    `--${boundary}`,
    'Content-Disposition: form-data; name="solution_metadata"',
    '',
    metadataText,
    `--${boundary}`,
    'Content-Disposition: form-data; name="solution_data"',
    '',
    solutionData,
    `--${boundary}--`,
    '',
  ].join('\r\n');

const parseTokenResponse = (text: string | null): string | null => {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || typeof parsed.token !== 'string' || parsed.token.length === 0) {
      return null;
    }
    return parsed.token;
  } catch {
    return null;
  }
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const fetchChallengeScript = async (
  client: HttpClient,
  { challengeScriptUrl }: WafChallengePage,
  referer: string,
): Promise<WafChallengeScript> => {
  const text = await fetchWafText(client, challengeScriptUrl, {
    method: 'GET',
    headers: { referer },
  });
  const script = text === null ? null : parseChallengeScript(text);
  if (script === null) throw createWafError('unrecognized challenge script');
  return script;
};

const fetchChallengeInputs = async (
  client: HttpClient,
  { endpoint }: WafChallengePage,
  { apiVersion }: WafChallengeScript,
  referer: string,
): Promise<WafChallengeInputs> => {
  const text = await fetchWafText(
    client,
    `${endpoint}/inputs?client=browser&v=${encodeURIComponent(apiVersion)}`,
    { method: 'GET', headers: { referer } },
  );
  const inputs = text === null ? null : parseChallengeInputs(parseJson(text));
  if (inputs === null) throw createWafError('unrecognized challenge inputs');
  return inputs;
};

const createBandwidthRequest = (
  endpoint: string,
  { challenge, difficulty }: WafChallengeInputs,
  { bandwidthSizes }: WafChallengeScript,
  metadata: Record<string, unknown>,
): WafVerifyRequest => {
  const solutionData = Buffer.alloc(bandwidthSizes[difficulty - 1] ?? 1024).toString('base64');
  const boundary = `----WebKitFormBoundary${randomBytes(8).toString('hex')}`;
  const query = challenge.region ? `?region=${encodeURIComponent(challenge.region)}` : '';
  return {
    url: `${endpoint}/mp_verify${query}`,
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: createMultipartBody(boundary, JSON.stringify(metadata), solutionData),
  };
};

export const solveAwsWafChallenge = async (options: {
  client: HttpClient;
  html: string;
  domain?: string;
  userAgent?: string;
  pageUrl?: string;
  referrer?: string;
}): Promise<string> => {
  const {
    client,
    html,
    domain = 'www.goodreads.com',
    userAgent = DEFAULT_USER_AGENT,
    pageUrl = '',
    referrer = '',
  } = options;
  const page = parseWafChallengePage(html);
  if (page === null) throw createWafError('unrecognized challenge page');

  const referer = `https://${domain}/`;
  const script = await fetchChallengeScript(client, page, referer);
  const inputs = await fetchChallengeInputs(client, page, script, referer);
  const kind = CHALLENGE_KINDS[inputs.challengeType];
  if (kind === undefined) throw createWafError('unknown challenge type');

  const { checksum, present } = createFingerprint(userAgent, {
    location: pageUrl,
    referrer,
  });
  const metadata = {
    challenge: inputs.challenge,
    solution: kind === 'bandwidth' ? null : solveProofOfWork(kind, inputs, checksum),
    signals: [{ name: 'Zoey', value: { Present: present } }],
    checksum,
    metrics: createChallengeMetrics(),
    client: 'Browser',
    domain,
    goku_props: page.gokuProps,
    v: script.apiVersion,
  };
  const { url, contentType, body } =
    kind === 'bandwidth'
      ? createBandwidthRequest(page.endpoint, inputs, script, metadata)
      : {
          url: `${page.endpoint}/verify`,
          contentType: 'application/json',
          body: JSON.stringify(metadata),
        };

  const responseText = await fetchWafText(client, url, {
    method: 'POST',
    headers: { referer, 'content-type': contentType },
    body,
  });
  const token = parseTokenResponse(responseText);
  if (token === null) throw createWafError('solution was rejected');
  return token;
};
