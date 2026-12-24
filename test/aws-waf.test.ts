import { describe, expect, it, vi } from 'vitest';
import { solveAwsWafChallenge } from '../src/goodreads/aws-waf.js';
import type { HttpClient, HttpResponseLike } from '../src/goodreads/goodreads-http.js';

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

  it('solves the hash challenge through the JSON verify endpoint', async () => {
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) => {
      if (url === `${ENDPOINT}/challenge.js`) {
        return createResponse(url, CHALLENGE_SCRIPT);
      }
      if (url.includes('/inputs?client=browser')) {
        return createResponse(
          url,
          JSON.stringify({
            challenge: { input: 'invented-hash-input' },
            challenge_type: 'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f',
            difficulty: 8,
          }),
        );
      }
      if (url === `${ENDPOINT}/verify`) {
        return createResponse(url, JSON.stringify({ token: 'hash-token', inputs: null }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const token = await solveAwsWafChallenge({
      client: { fetch: fetchMock },
      html: CHALLENGE_HTML,
    });

    expect(token).toBe('hash-token');
  });

  it('refuses a challenge script served from outside the AWS WAF token hosts', async () => {
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) => createResponse(url, ''));
    const html = CHALLENGE_HTML.replace(ENDPOINT, 'https://attacker.example.test/waf');

    const token = await solveAwsWafChallenge({
      client: { fetch: fetchMock },
      html,
    });

    expect(token).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
