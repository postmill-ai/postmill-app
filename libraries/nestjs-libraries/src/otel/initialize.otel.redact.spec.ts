import { describe, expect, it } from 'vitest';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { SemconvStability } from '@opentelemetry/instrumentation';
import { getIncomingRequestAttributes } from '@opentelemetry/instrumentation-http/build/src/utils';
import { redactMcpPathCredential } from './initialize.otel';

// A path API key, which /mcp/:id, /sse/:id and /message/:id carry verbatim.
const CREDENTIAL = 'pos_live_path_credential_0123456789';

const makeRequest = (url: string): any => ({
  url,
  method: 'POST',
  httpVersion: '1.1',
  headers: { host: 'localhost:3000' },
  socket: { remoteAddress: '203.0.113.7', remotePort: 54321 },
});

// Reproduce exactly what the HTTP instrumentation sets on an incoming server
// span before the request hook runs. DUPLICATE emits both the old (`http.target`,
// `http.url`) and stable (`url.path`) semantic conventions.
const incomingAttributes = (pathWithQuery: string) =>
  getIncomingRequestAttributes(
    makeRequest(pathWithQuery),
    {
      component: 'http',
      semconvStability: SemconvStability.DUPLICATE,
      enableSyntheticSourceDetection: false,
    },
    { verbose: () => undefined } as any,
  );

const redactOnRealSpan = (pathWithQuery: string) => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const span = provider.getTracer('test').startSpan('incoming');
  for (const [key, value] of Object.entries(incomingAttributes(pathWithQuery))) {
    span.setAttribute(key, value as any);
  }
  redactMcpPathCredential(span);
  span.end();
  return exporter.getFinishedSpans()[0];
};

describe('redactMcpPathCredential', () => {
  it('documents the leak: incoming HTTP attributes contain the raw path key', () => {
    const attrs = incomingAttributes(`/sse/${CREDENTIAL}`);
    expect(JSON.stringify(attrs)).toContain(CREDENTIAL);
    expect(attrs['http.target']).toBe(`/sse/${CREDENTIAL}`);
    expect(attrs['url.path']).toBe(`/sse/${CREDENTIAL}`);
  });

  it.each([
    [`/mcp/${CREDENTIAL}`, `/mcp/:id`],
    [`/sse/${CREDENTIAL}`, `/sse/:id`],
    [`/message/${CREDENTIAL}?sessionId=s1`, `/message/:id?sessionId=s1`],
  ])('redacts %s on a real span', (pathWithQuery, expectedPath) => {
    const span = redactOnRealSpan(pathWithQuery);

    expect(JSON.stringify(span.attributes)).not.toContain(CREDENTIAL);
    expect(span.attributes['http.target']).toBe(expectedPath);
    expect(span.attributes['http.url']).toBe(`http://localhost:3000${expectedPath}`);
    expect(span.attributes['url.path']).toBe(
      expectedPath.split('?')[0]
    );
  });

  it('redacts the stable url.full attribute when present', () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const span = provider.getTracer('test').startSpan('incoming');
    span.setAttribute('url.full', `http://localhost:3000/mcp/${CREDENTIAL}`);
    redactMcpPathCredential(span);
    span.end();

    const [exported] = exporter.getFinishedSpans();
    expect(exported.attributes['url.full']).toBe('http://localhost:3000/mcp/:id');
    expect(JSON.stringify(exported.attributes)).not.toContain(CREDENTIAL);
  });

  it.each([['/mcp'], ['/mcp-oauth']])(
    'leaves the credential-free entrypoint %s unchanged',
    (path) => {
      const before = incomingAttributes(path);
      const span = redactOnRealSpan(path);

      for (const key of ['http.target', 'http.url', 'url.path', 'url.full']) {
        expect(span.attributes[key]).toEqual(before[key]);
      }
      expect(span.attributes['http.target']).toBe(path);
    },
  );
});
