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
