import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const document = YAML.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../openapi.yml'),
    'utf8',
  ),
);

for (const [path, method] of [
  ['/brands', 'BrandsController_list'],
  ['/public/v1/analytics/anomalies', 'PublicAnalyticsV1Controller_listAnomalies'],
]) {
  test(`${method} preserves its JSON array response contract`, () => {
    const operation = document.paths[path].get;
    assert.equal(operation.operationId, method);
    assert.deepEqual(
      operation.responses['200'].content['application/json'].schema,
      { type: 'array', items: { type: 'object' } },
    );
  });
}

const resolveSchema = (schema) => {
  if (!schema.$ref) return schema;
  const name = schema.$ref.replace('#/components/schemas/', '');
  return document.components.schemas[name];
};

for (const [path, method, properties] of [
  [
    '/media/generate-image-with-prompt',
    'MediaController_generateImageFromText',
    ['id', 'path', 'name'],
  ],
  ['/files/bulk/move', 'FilesController_bulkMove', ['count', 'failedIds']],
]) {
  test(`${method} preserves its JSON object response contract`, () => {
    const operation = document.paths[path].post;
    assert.equal(operation.operationId, method);
    const response = operation.responses['201'];
    const schema = resolveSchema(
      response.content['application/json'].schema,
    );
    assert.equal(schema.type, 'object');
    assert.deepEqual(Object.keys(schema.properties).sort(), [...properties].sort());
    assert.deepEqual([...schema.required].sort(), [...properties].sort());
  });
}

test('FilesController_bulkMove documents failedIds as an array of strings', () => {
  const schema = resolveSchema(
    document.paths['/files/bulk/move'].post.responses['201'].content[
      'application/json'
    ].schema,
  );
  assert.equal(schema.properties.failedIds.type, 'array');
  assert.deepEqual(schema.properties.failedIds.items, { type: 'string' });
});
