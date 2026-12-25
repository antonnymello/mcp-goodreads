import { createDecipheriv, createHash, scryptSync } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CookieJar } from 'tough-cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_USER_AGENT, solveAwsWafChallenge } from '../src/goodreads/aws-waf.js';
import { AccessBlockedError } from '../src/goodreads/errors.js';
import {
  createImpitClient,
  type HttpClient,
  type HttpResponseLike,
} from '../src/goodreads/goodreads-http.js';

const ENDPOINT = 'https://abc.def.sa-east-1.token.awswaf.com/abc/def/ghi';
const CHALLENGE_HTML = `
  <html>
    <head>
      <script type="text/javascript">
        window.gokuProps = { "key": "invented-key", "iv": "invented-iv", "context": "invented-context" };
      </script>
      <script src="${ENDPOINT}/challenge.js"></script>
    </head>
    <body></body>
  </html>
`;
const CHALLENGE_SCRIPT = `
  var config = {
    'apiVersion': function() { return '20261224'; },
    'networkBandwidthSizes': function() { return '1024,10240,102400,1048576'; }
  };
`;

const createResponse = (url: string, body: string, status = 200): HttpResponseLike => ({
  status,
  ok: status >= 200 && status < 300,
  url,
  headers: new Headers(),
  text: async () => body,
});

const HASH_CHALLENGE_TYPE = 'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f';
const SCRYPT_CHALLENGE_TYPE = 'h72f957df656e80ba55f5d8ce2e8c7ccb59687dba3bfb273d54b08a261b2f3002';

const createProofOfWorkClient = (challengeType: string, difficulty: number) => {
  const verifyBodies: string[] = [];
  const fetch: HttpClient['fetch'] = async (url, init) => {
    if (url === `${ENDPOINT}/challenge.js`) return createResponse(url, CHALLENGE_SCRIPT);
    if (url.includes('/inputs?client=browser')) {
      return createResponse(
        url,
        JSON.stringify({
          challenge: { input: 'invented-input' },
          challenge_type: challengeType,
          difficulty,
        }),
      );
    }
    if (url === `${ENDPOINT}/verify` && typeof init?.body === 'string') {
      verifyBodies.push(init.body);
      return createResponse(url, JSON.stringify({ token: 'solved-token' }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  return { client: { fetch }, verifyBodies };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('solveAwsWafChallenge', () => {
  it('solves the AWS WAF bandwidth challenge with a trusted token endpoint', async () => {
    const inputsUrl = `${ENDPOINT}/inputs?client=browser&v=20261224`;
    const verifyUrl = `${ENDPOINT}/mp_verify?region=sa-east-1`;
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url, init) => {
      const bodyText = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method: init?.method, body: bodyText });
      if (url === `${ENDPOINT}/challenge.js`) {
        return createResponse(url, CHALLENGE_SCRIPT);
      }
      if (url === inputsUrl) {
        return createResponse(
          url,
          JSON.stringify({
            challenge: { input: 'invented-challenge-input', region: 'sa-east-1' },
            challenge_type: 'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25',
            difficulty: 3,
          }),
        );
      }
      if (url === verifyUrl) {
        return createResponse(url, JSON.stringify({ token: 'solved-token', inputs: null }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const token = await solveAwsWafChallenge({
      client: { fetch: fetchMock },
      html: CHALLENGE_HTML,
      domain: 'www.goodreads.com',
    });

    expect(token).toBe('solved-token');
    expect(requests.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: `${ENDPOINT}/challenge.js`, method: 'GET' },
      { url: inputsUrl, method: 'GET' },
      { url: verifyUrl, method: 'POST' },
    ]);

    const postBody = requests[2]?.body ?? '';
    expect(postBody).toContain('name="solution_metadata"');
    expect(postBody).toContain('name="solution_data"');
    const metadataText = postBody.split('\r\n\r\n')[1]?.split('\r\n--')[0] ?? '';
    const metadata = JSON.parse(metadataText) as {
      challenge: { input: string; region: string };
      solution: unknown;
      checksum: string;
      signals: Array<{ value: { Present: string } }>;
      client: string;
      domain: string;
      goku_props: { key: string };
      v: string;
    };
    expect(metadata.challenge).toEqual({
      input: 'invented-challenge-input',
      region: 'sa-east-1',
    });
    expect(metadata.solution).toBeNull();
    expect(metadata.checksum).toMatch(/^[0-9A-F]+$/);
    expect(metadata.signals[0]?.value.Present).toContain('::');
    expect(metadata.client).toBe('Browser');
    expect(metadata.domain).toBe('www.goodreads.com');
    expect(metadata.goku_props.key).toBe('invented-key');
    expect(metadata.v).toBe('20261224');

    const solutionData = postBody.split('name="solution_data"\r\n\r\n')[1]?.split('\r\n--')[0];
    expect(Buffer.from(solutionData ?? '', 'base64')).toHaveLength(102400);
  });

  it.each([
    {
      name: 'hash',
      challengeType: HASH_CHALLENGE_TYPE,
      digest: (text: string) => createHash('sha256').update(text).digest(),
    },
    {
      name: 'scrypt',
      challengeType: SCRYPT_CHALLENGE_TYPE,
      digest: (text: string, checksum: string) =>
        scryptSync(text, checksum, 16, { N: 128, r: 8, p: 1 }),
    },
  ])('submits a valid $name solution', async ({ challengeType, digest }) => {
    const { client, verifyBodies } = createProofOfWorkClient(challengeType, 8);

    const token = await solveAwsWafChallenge({ client, html: CHALLENGE_HTML });

    expect(token).toBe('solved-token');
    const { solution, checksum } = JSON.parse(verifyBodies[0] ?? '') as {
      solution: string;
      checksum: string;
    };
    expect(digest(`invented-input${checksum}${solution}`, checksum)[0]).toBe(0);
  });

  it('sends a coherent browser fingerprint with the requested page location and referrer', async () => {
    const { client, verifyBodies } = createProofOfWorkClient(HASH_CHALLENGE_TYPE, 4);
    const pageUrl = 'https://www.goodreads.com/review/edit/456';
    const referrer = 'https://www.goodreads.com/review/list';

    await solveAwsWafChallenge({
      client,
      html: CHALLENGE_HTML,
      pageUrl,
      referrer,
    });

    const metadata = JSON.parse(verifyBodies[0] ?? '') as {
      checksum: string;
      signals: Array<{ value: { Present: string } }>;
    };
    const present = metadata.signals[0]?.value.Present ?? '';
    const [ivText, encryptedHex] = present.split('::');
    const encrypted = Buffer.from(encryptedHex ?? '', 'hex');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from('6f71a512b1e035eaab53d8be73120d3fb68a0ca346b9560aab3e5cdf753d5e98', 'hex'),
      Buffer.from(ivText ?? '', 'base64'),
    );
    decipher.setAuthTag(encrypted.subarray(encrypted.length - 16));
    const plaintext = Buffer.concat([
      decipher.update(encrypted.subarray(0, encrypted.length - 16)),
      decipher.final(),
    ]).toString('utf8');
    const [, serialized = ''] = plaintext.split('#');
    const fingerprint = JSON.parse(serialized) as {
      location: string;
      referrer: string;
      start: number;
      end: number;
      capabilities: { elapsed: number };
      webDriver: boolean;
    };
    expect(fingerprint.location).toBe(pageUrl);
    expect(fingerprint.referrer).toBe(referrer);
    expect(fingerprint.webDriver).toBe(false);
    expect(fingerprint.end).toBeGreaterThan(fingerprint.start);
    expect(fingerprint.end - fingerprint.start).toBe(fingerprint.capabilities.elapsed);
  });

  it('always sends an eight-character checksum', async () => {
    const { client, verifyBodies } = createProofOfWorkClient(HASH_CHALLENGE_TYPE, 1);

    for (let attempt = 0; attempt < 300; attempt += 1) {
      await solveAwsWafChallenge({ client, html: CHALLENGE_HTML });
    }

    const checksums = verifyBodies.map(
      (body) => (JSON.parse(body) as { checksum: string }).checksum,
    );
    expect(checksums.filter((checksum) => !/^[0-9A-F]{8}$/.test(checksum))).toEqual([]);
  });

  it.each([HASH_CHALLENGE_TYPE, SCRYPT_CHALLENGE_TYPE])(
    'gives up when the difficulty cannot be solved in time (%s)',
    async (challengeType) => {
      const { client, verifyBodies } = createProofOfWorkClient(challengeType, 1000);
      let now = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        now += 1000;
        return now;
      });

      const solving = solveAwsWafChallenge({ client, html: CHALLENGE_HTML });

      await expect(solving).rejects.toThrow(/no solution found in time/);
      expect(verifyBodies).toEqual([]);
    },
  );

  it('reports an unknown challenge type', async () => {
    const { client } = createProofOfWorkClient('rotated-type', 1);

    const solving = solveAwsWafChallenge({ client, html: CHALLENGE_HTML });

    await expect(solving).rejects.toThrow(AccessBlockedError);
    await expect(solving).rejects.toThrow(/unknown challenge type/);
  });

  it('uses the same user agent in the fingerprint and in HTTP requests', async () => {
    const server = createServer((request, response) => {
      response.end(request.headers['user-agent']);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await createImpitClient(new CookieJar()).fetch(`http://127.0.0.1:${port}/`);
      expect(await response.text()).toBe(DEFAULT_USER_AGENT);
    } finally {
      server.close();
    }
  });

  it('refuses a challenge script served from outside the AWS WAF token hosts', async () => {
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) => createResponse(url, ''));
    const html = CHALLENGE_HTML.replace(ENDPOINT, 'https://attacker.example.test/waf');

    const solving = solveAwsWafChallenge({ client: { fetch: fetchMock }, html });

    await expect(solving).rejects.toThrow(AccessBlockedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
