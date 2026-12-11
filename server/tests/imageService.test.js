const test = require('node:test');
const assert = require('node:assert/strict');

const {
  imageEndpoint,
  generateImage,
  chooseImageModel,
} = require('../services/imageService');
const {
  ACCOUNT_IMAGE_MODEL_ID,
  IMAGE_MIN_INTERVAL_MS,
  accountImageConfig,
  toPublicImageConfig,
} = require('../config/imageGeneration');

test('image endpoint accepts base URL and full generations URL', () => {
  assert.equal(imageEndpoint('http://127.0.0.1:8787'), 'http://127.0.0.1:8787/v1/images/generations');
  assert.equal(imageEndpoint('http://127.0.0.1:8787/v1/'), 'http://127.0.0.1:8787/v1/images/generations');
  assert.equal(imageEndpoint('http://127.0.0.1:8787/v1/images/generations'), 'http://127.0.0.1:8787/v1/images/generations');
});

test('image config comes from the account and yields at most one usable route', () => {
  assert.deepEqual(accountImageConfig({}).models, [], '没填就没有线路');
  const config = accountImageConfig({
    imageBaseUrl: 'http://image.test/v1/',
    imageModel: 'wan2.7-image',
    imageApiKey: 'secret',
  });
  assert.equal(config.minIntervalMs, IMAGE_MIN_INTERVAL_MS);
  assert.equal(config.models.length, 1);
  assert.equal(config.models[0].baseUrl, 'http://image.test/v1');
  assert.equal(config.models[0].id, ACCOUNT_IMAGE_MODEL_ID);
  assert.equal(config.models[0].pointsPerImage, undefined, '创作迁移不引入按张计费');
  // 旧项目存的是平台线路 id，落到账号唯一线路而不是报错
  assert.equal(chooseImageModel(config, 'image_2').id, ACCOUNT_IMAGE_MODEL_ID);
  assert.equal(chooseImageModel(accountImageConfig({ imageBaseUrl: 'http://x.test', imageModel: 'm' }), 'account'), null);
});

test('public image config never echoes the key and says what is missing', () => {
  const view = toPublicImageConfig({ imageBaseUrl: 'https://img.test/v1', imageModel: 'wan', imageApiKey: 'sealed-value' });
  assert.equal(JSON.stringify(view).includes('sealed-value'), false);
  assert.equal(view.models[0].apiKeyConfigured, true);
  assert.equal(view.models[0].configured, true);
  assert.equal(toPublicImageConfig({}).models[0].configured, false);
});

test('image generation clamps count and parses URL and base64 responses', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({
      data: [
        { url: 'https://image.test/one.png' },
        { b64_json: 'YWJj' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await generateImage({
      model: { baseUrl: 'http://image.test/v1', model: 'wan2.7-image', apiKey: 'key' },
      prompt: 'test',
      size: 'not-allowed',
      n: 99,
      minIntervalMs: 0,
    });
    assert.equal(requests[0].size, '1024x1024');
    assert.equal(requests[0].n, 4);
    assert.deepEqual(result.urls, ['https://image.test/one.png', 'data:image/png;base64,YWJj']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('image generation queue serializes requests', async () => {
  const originalFetch = global.fetch;
  let active = 0;
  let maxActive = 0;
  global.fetch = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return new Response(JSON.stringify({ data: [{ url: 'https://image.test/ok.png' }] }), { status: 200 });
  };
  try {
    await Promise.all([
      generateImage({ model: { baseUrl: 'http://image.test/v1', model: 'm', apiKey: 'k' }, prompt: 'a', minIntervalMs: 0 }),
      generateImage({ model: { baseUrl: 'http://image.test/v1', model: 'm', apiKey: 'k' }, prompt: 'b', minIntervalMs: 0 }),
    ]);
    assert.equal(maxActive, 1);
  } finally {
    global.fetch = originalFetch;
  }
});
