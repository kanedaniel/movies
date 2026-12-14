const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { findProblem, checkSite, alertBody } = require('../scripts/check-site');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const page = read('index.html');
const listings = read('data/sessions.json');

test('the real page and listings are fine', () => {
  assert.strictEqual(findProblem(page, listings), null);
});

test('blank, damaged and empty files are caught', () => {
  assert.match(findProblem(page, ''), /blank/); // what happened on 14 December 2026
  assert.match(findProblem('', listings), /page is blank/);
  assert.match(findProblem(page, listings.slice(0, 5000)), /damaged/);
  for (const empty of ['null', '{}', '{"days":[]}', '{"days":[{"cinemas":[{"sessions":[]}]}]}']) {
    assert.match(findProblem(page, empty), /no films/);
  }
});

// Runs the check against a list of what each look at the site finds
async function run(looks, publish = () => {}) {
  let published = 0;
  const left = await checkSite({
    look: async () => (looks.length > 1 ? looks.shift() : looks[0]),
    publish: () => { published++; publish(); },
    pause: async () => {},
    log: () => {}
  });
  return { left, published };
}

test('a working site, or a brief blip, is left alone', async () => {
  assert.deepStrictEqual(await run([null]), { left: null, published: 0 });
  assert.deepStrictEqual(await run(['timed out', null]), { left: null, published: 0 });
});

test('a blank site is published again once', async () => {
  assert.deepStrictEqual(await run(['blank', 'blank', 'blank', 'blank', null]), { left: null, published: 1 });
});

test('a site that stays broken raises the alert', async () => {
  const refuse = () => { throw new Error('refused'); };
  assert.deepStrictEqual(await run(['blank']), { left: 'blank', published: 1 });
  assert.deepStrictEqual(await run(['blank'], refuse), { left: 'blank', published: 1 });
  assert.match(alertBody('blank'), /isn't working: blank/);
  assert.strictEqual(alertBody(null), null);
});
